mod policy;
mod renderer;

use std::sync::Mutex;
use tauri::Emitter;
use windows::Win32::System::SystemInformation::OSVERSIONINFOW;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TargetStatus {
    Inactive,
    Pending,
    Applied,
    Limited,
    Unsupported,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    version: u64,
    pub(crate) enabled: bool,
    pub(crate) supported: bool,
    renderer: TargetStatus,
    artwork: TargetStatus,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Preference {
    revision: u64,
    pub(crate) enabled: bool,
}

pub(crate) struct Scheduling {
    app: tauri::AppHandle,
    loaded: bool,
    state: Mutex<(Preference, Status)>,
    pub(crate) save_queue: tokio::sync::Mutex<()>,
}

impl Scheduling {
    pub(crate) fn new(app: tauri::AppHandle, saved: Option<bool>) -> Self {
        let supported = supported();
        let enabled = saved.unwrap_or(false);
        let initial = if !supported {
            TargetStatus::Unsupported
        } else if enabled {
            TargetStatus::Pending
        } else {
            TargetStatus::Inactive
        };
        Self {
            app,
            loaded: saved.is_some(),
            save_queue: tokio::sync::Mutex::new(()),
            state: Mutex::new((
                Preference {
                    revision: 0,
                    enabled,
                },
                Status {
                    version: 0,
                    enabled,
                    supported,
                    renderer: initial,
                    artwork: initial,
                },
            )),
        }
    }

    pub(crate) fn status(&self) -> Result<Status, &'static str> {
        self.loaded
            .then(|| self.state.lock().unwrap().1)
            .ok_or("eco_qos_storage_unavailable")
    }

    pub(crate) fn preference(&self) -> Preference {
        self.state.lock().unwrap().0
    }

    pub(crate) fn active_preference(&self) -> Option<Preference> {
        let (preference, status) = *self.state.lock().unwrap();
        (status.supported && preference.enabled).then_some(preference)
    }

    // Called on the webview STA, only after the database write has succeeded.
    pub(crate) fn set_saved(&self, enabled: bool) -> Preference {
        let mut state = self.state.lock().unwrap();
        state.0 = Preference {
            revision: state.0.revision.wrapping_add(1),
            enabled,
        };
        state.1.enabled = enabled;
        state.1.version += 1;
        state.1.renderer = TargetStatus::Pending;
        state.1.artwork = TargetStatus::Pending;
        state.0
    }

    fn report(&self, preference: Preference, update: impl FnOnce(&mut Status)) {
        let mut state = self.state.lock().unwrap();
        if state.0 != preference || !state.1.supported {
            return;
        }
        let previous = state.1;
        update(&mut state.1);
        // Emit under the same lock as the revision check so an old worker
        // acknowledgement cannot arrive after a newer preference.
        if previous != state.1 {
            state.1.version += 1;
            if self.loaded {
                let _ = self.app.emit_to("main", "game-scheduling-status", state.1);
            }
        }
    }

    pub(crate) fn report_artwork(&self, preference: Preference, status: TargetStatus) {
        self.report(preference, |current| current.artwork = status);
    }

    fn report_renderer(&self, preference: Preference, status: TargetStatus) {
        self.report(preference, |current| current.renderer = status);
    }
}

fn supported() -> bool {
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn RtlGetVersion(version: *mut OSVERSIONINFOW) -> i32;
    }
    let mut version = OSVERSIONINFOW {
        dwOSVersionInfoSize: size_of::<OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    (unsafe { RtlGetVersion(&mut version) }) == 0 && version.dwBuildNumber >= 22000
}

#[derive(Default)]
pub(crate) struct ArtworkPolicy(policy::Change);

impl ArtworkPolicy {
    pub(crate) fn apply(&mut self, preference: Preference) -> TargetStatus {
        let target = policy::WinTarget::CurrentThread;
        let (result, success) = if preference.enabled {
            (self.0.apply(target), TargetStatus::Applied)
        } else {
            (self.0.restore(target), TargetStatus::Inactive)
        };
        result.map_or(TargetStatus::Limited, |_| success)
    }
}

impl Drop for ArtworkPolicy {
    fn drop(&mut self) {
        let _ = self.0.restore(policy::WinTarget::CurrentThread);
    }
}

pub(crate) use renderer::{build_windows, shutdown, sync_renderer};
