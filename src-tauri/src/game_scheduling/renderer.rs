use super::{
    policy::{Change, WinTarget},
    Preference, Scheduling, TargetStatus,
};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{Manager, WebviewWindowBuilder};
use webview2_com::{
    CoTaskMemPWSTR, CoreWebView2EnvironmentOptions, CreateCoreWebView2EnvironmentCompletedHandler,
    Microsoft::Web::WebView2::Win32::*, ProcessInfosChangedEventHandler,
};
use windows::{
    core::{Interface, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, WAIT_TIMEOUT},
        Globalization::{
            GetUserDefaultUILanguage, LCIDToLocaleName, LOCALE_ALLOW_NEUTRAL_NAMES, MAX_LOCALE_NAME,
        },
        System::{
            Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
            SystemInformation::GetSystemTimePreciseAsFileTime,
            Threading::{
                GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
                PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION,
                PROCESS_SYNCHRONIZE,
            },
        },
    },
};

// The two app windows share one exclusive environment. COM objects and the
// listening token stay on the WebView STA, including during final cleanup.
thread_local! {
    static RENDERERS: RefCell<Option<Renderers>> = const { RefCell::new(None) };
}

pub(crate) fn build_windows(
    app: &tauri::AppHandle,
    smoke_root: Option<&Path>,
    hidden: bool,
) -> tauri::Result<()> {
    // Unlike Wry's default environment creation, this happens before its
    // controller initialization has entered the COM apartment.
    let apartment = (unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) })
        .is_ok()
        .then(|| Apartment);
    let configured_root = smoke_root
        .map(Path::to_path_buf)
        .or_else(|| app.path().app_local_data_dir().ok());
    let exclusive = apartment
        .as_ref()
        .and(configured_root.as_deref())
        .and_then(|root| {
            exclusive_environment(root)
                .inspect_err(|_| {
                    crate::file_logging::event("eco_qos_webview_environment_unavailable")
                })
                .ok()
        });
    for config in &app.config().app.windows {
        let mut builder = WebviewWindowBuilder::from_config(app, config)?;
        if let Some(root) = smoke_root {
            builder = builder.data_directory(root.to_path_buf());
        }
        if hidden {
            builder = builder.visible(false);
        }
        if let Some(environment) = &exclusive {
            builder = builder.with_environment(environment.clone());
        }
        if exclusive.is_some() {
            builder = builder.on_page_load(|window, payload| {
                if payload.event() == tauri::webview::PageLoadEvent::Finished {
                    let app = window.app_handle().clone();
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || sync_saved_renderer(&handle));
                }
            });
        }
        builder.build()?;
    }
    if let (Some(_), Some(root), Some(window)) =
        (exclusive, configured_root, app.get_webview_window("main"))
    {
        // Both app controllers have now been created. Navigation completion and
        // ProcessInfosChanged cover renderers which become available later.
        let app = app.clone();
        window.with_webview(move |webview| {
            RENDERERS.with_borrow_mut(|slot| {
                *slot = Renderers::new(webview.environment(), &root).ok();
            });
            sync_saved_renderer(&app);
        })?;
    } else {
        sync_saved_renderer(app);
    }
    Ok(())
}

fn sync_saved_renderer(app: &tauri::AppHandle) {
    if let Some(scheduling) = &app.state::<crate::AppState>().game_scheduling {
        if let Some(preference) = scheduling.active_preference() {
            sync_renderer(scheduling, preference);
        }
    }
}

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn exclusive_environment(root: &Path) -> Result<ICoreWebView2Environment, ()> {
    std::fs::create_dir_all(root).map_err(|_| ())?;
    let options = CoreWebView2EnvironmentOptions::default();
    // Match Wry's defaults for the two configured windows and preserve their
    // existing data directory. Exclusivity is the only option we override.
    unsafe {
        options.set_additional_browser_arguments("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required".to_owned());
        let mut lang = [0; MAX_LOCALE_NAME as usize];
        LCIDToLocaleName(
            GetUserDefaultUILanguage() as u32,
            Some(&mut lang),
            LOCALE_ALLOW_NEUTRAL_NAMES,
        );
        options.set_language(String::from_utf16_lossy(&lang));
        options.set_exclusive_user_data_folder_access(true);
    }
    let options: ICoreWebView2EnvironmentOptions = options.into();
    let root = HSTRING::from(root);
    let (send, receive) = std::sync::mpsc::channel();
    let handler =
        CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |result, value| {
            let _ = send.send(result.map(|()| value));
            Ok(())
        }));
    unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &root, &options, &handler) }
        .map_err(|_| ())?;
    webview2_com::wait_with_pump(receive)
        .map_err(|_| ())?
        .map_err(|_| ())?
        .ok_or(())
}

pub(crate) fn sync_renderer(scheduling: &Arc<Scheduling>, preference: Preference) {
    let status = RENDERERS.with(|cell| {
        let mut slot = cell.try_borrow_mut().ok()?;
        Some(match slot.as_mut() {
            Some(renderers) if preference.enabled => renderers.enable(scheduling),
            Some(renderers) => renderers.disable(),
            None if preference.enabled => TargetStatus::Unsupported,
            None => TargetStatus::Inactive,
        })
    });
    if let Some(status) = status {
        scheduling.report_renderer(preference, status);
    }
}

pub(crate) fn shutdown() {
    RENDERERS.with_borrow_mut(|slot| {
        if let Some(mut renderers) = slot.take() {
            renderers.disable();
        }
    });
}

struct Renderers {
    environment: ICoreWebView2Environment8,
    token: Option<i64>,
    targets: HashMap<u32, Renderer>,
}

impl Renderers {
    fn new(environment: ICoreWebView2Environment, expected_root: &Path) -> Result<Self, ()> {
        let api = environment
            .cast::<ICoreWebView2Environment7>()
            .map_err(|_| ())?;
        let mut actual = PWSTR::null();
        unsafe { api.UserDataFolder(&mut actual) }.map_err(|_| ())?;
        let actual = CoTaskMemPWSTR::from(actual);
        if std::fs::canonicalize(actual.to_string()).map_err(|_| ())?
            != std::fs::canonicalize(expected_root).map_err(|_| ())?
        {
            return Err(());
        }
        Ok(Self {
            environment: environment.cast().map_err(|_| ())?,
            token: None,
            targets: HashMap::new(),
        })
    }

    fn enable(&mut self, scheduling: &Arc<Scheduling>) -> TargetStatus {
        if self.token.is_none() {
            let scheduling = Arc::downgrade(scheduling);
            let event = ProcessInfosChangedEventHandler::create(Box::new(move |_, _| {
                if let Some(scheduling) = scheduling.upgrade() {
                    if let Some(preference) = scheduling.active_preference() {
                        let status = RENDERERS.with(|cell| {
                            let mut slot = cell.try_borrow_mut().ok()?;
                            slot.as_mut()
                                .filter(|renderers| renderers.token.is_some())
                                .map(Renderers::refresh)
                        });
                        if let Some(status) = status {
                            scheduling.report_renderer(preference, status);
                        }
                    }
                }
                Ok(())
            }));
            let mut token = 0;
            if unsafe { self.environment.add_ProcessInfosChanged(&event, &mut token) }.is_err() {
                return TargetStatus::Limited;
            }
            self.token = Some(token);
        }
        self.refresh()
    }

    fn refresh(&mut self) -> TargetStatus {
        self.targets.retain(|_, renderer| renderer.handle.alive());
        let Ok((browser, pids, observed_at)) = self.process_infos() else {
            return TargetStatus::Limited;
        };
        if pids.is_empty() {
            return TargetStatus::Pending;
        }
        let Some(browser_pid) = browser else {
            return TargetStatus::Limited;
        };
        let Ok(parents) = process_parents() else {
            return TargetStatus::Limited;
        };
        if parents.get(&browser_pid) != Some(&std::process::id()) {
            return TargetStatus::Limited;
        }
        let Ok(browser) = OwnedHandle::open(browser_pid, false) else {
            return TargetStatus::Limited;
        };
        let Ok((browser_path, browser_started)) = browser.identity() else {
            return TargetStatus::Limited;
        };
        if !browser_path
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("msedgewebview2.exe"))
            || browser_started > observed_at
        {
            return TargetStatus::Limited;
        }
        let mut limited = false;
        for pid in pids {
            let result = (|| {
                if parents.get(&pid) != Some(&browser_pid) || !browser.alive() {
                    return Err(());
                }
                let renderer = match self.targets.entry(pid) {
                    std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        let handle = OwnedHandle::open(pid, true)?;
                        let (path, started) = handle.identity()?;
                        if path != browser_path
                            || started < browser_started
                            || started > observed_at
                            || !handle.alive()
                        {
                            return Err(());
                        }
                        entry.insert(Renderer {
                            handle,
                            change: Change::default(),
                        })
                    }
                };
                renderer.change.apply(WinTarget::Process(renderer.handle.0))
            })();
            limited |= result.is_err();
        }
        if limited {
            TargetStatus::Limited
        } else {
            TargetStatus::Applied
        }
    }

    fn process_infos(&self) -> Result<(Option<u32>, HashSet<u32>, u64), ()> {
        let observed_at = filetime(unsafe { GetSystemTimePreciseAsFileTime() });
        let infos = unsafe { self.environment.GetProcessInfos() }.map_err(|_| ())?;
        let mut count = 0;
        unsafe { infos.Count(&mut count) }.map_err(|_| ())?;
        let mut browser = None;
        let mut pids = HashSet::new();
        for index in 0..count {
            let info = unsafe { infos.GetValueAtIndex(index) }.map_err(|_| ())?;
            let mut kind = COREWEBVIEW2_PROCESS_KIND_BROWSER;
            let mut pid = 0;
            unsafe { info.Kind(&mut kind).and_then(|_| info.ProcessId(&mut pid)) }
                .map_err(|_| ())?;
            let pid = u32::try_from(pid).map_err(|_| ())?;
            if kind == COREWEBVIEW2_PROCESS_KIND_BROWSER && browser.replace(pid).is_some() {
                return Err(());
            }
            if kind == COREWEBVIEW2_PROCESS_KIND_RENDERER {
                pids.insert(pid);
            }
        }
        Ok((browser, pids, observed_at))
    }

    fn disable(&mut self) -> TargetStatus {
        let mut limited = false;
        if let Some(token) = self.token {
            if unsafe { self.environment.remove_ProcessInfosChanged(token) }.is_ok() {
                self.token = None;
            } else {
                // Keep the token for a later cleanup attempt. The callback
                // checks the current saved preference before any mutation.
                limited = true;
            }
        }
        self.targets.retain(|_, renderer| {
            let retry = renderer.handle.alive()
                && renderer
                    .change
                    .restore(WinTarget::Process(renderer.handle.0))
                    .is_err();
            limited |= retry;
            retry
        });
        if limited {
            TargetStatus::Limited
        } else {
            TargetStatus::Inactive
        }
    }
}

struct Renderer {
    handle: OwnedHandle,
    change: Change,
}
struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

impl OwnedHandle {
    fn open(pid: u32, write: bool) -> Result<Self, ()> {
        let mut access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
        if write {
            access |= PROCESS_SET_INFORMATION;
        }
        unsafe { OpenProcess(access, false, pid) }
            .map(Self)
            .map_err(|_| ())
    }

    fn alive(&self) -> bool {
        (unsafe { WaitForSingleObject(self.0, 0) }) == WAIT_TIMEOUT
    }

    fn identity(&self) -> Result<(PathBuf, u64), ()> {
        let (mut created, mut exited, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        let mut path = vec![0; 32768];
        let mut size = path.len() as u32;
        unsafe {
            GetProcessTimes(self.0, &mut created, &mut exited, &mut kernel, &mut user)
                .map_err(|_| ())?;
            QueryFullProcessImageNameW(
                self.0,
                PROCESS_NAME_WIN32,
                PWSTR(path.as_mut_ptr()),
                &mut size,
            )
            .map_err(|_| ())?;
        }
        use std::os::windows::ffi::OsStringExt;
        Ok((
            std::ffi::OsString::from_wide(&path[..size as usize]).into(),
            filetime(created),
        ))
    }
}

fn filetime(value: FILETIME) -> u64 {
    (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime)
}

fn process_parents() -> Result<HashMap<u32, u32>, ()> {
    let snapshot =
        OwnedHandle(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.map_err(|_| ())?);
    let mut process = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    unsafe { Process32FirstW(snapshot.0, &mut process) }.map_err(|_| ())?;
    let mut parents = HashMap::new();
    loop {
        parents.insert(process.th32ProcessID, process.th32ParentProcessID);
        if unsafe { Process32NextW(snapshot.0, &mut process) }.is_err() {
            break;
        }
    }
    Ok(parents)
}
