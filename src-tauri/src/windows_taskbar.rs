//! Taskbar thumbnails are separate from SMTC. The player publishes only changed
//! state; all Shell/COM and DWM work runs on the main window's owning thread.
use std::{
    cell::{Cell, RefCell},
    path::Path,
    rc::Rc,
    sync::{Arc, Mutex, OnceLock, Weak},
};

use image::{imageops::FilterType, Rgba, RgbaImage};
use tauri::{AppHandle, Manager};
use windows::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        Graphics::{
            Dwm::*,
            Gdi::{
                CreateBitmap, CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
                DIB_RGB_COLORS, HBITMAP,
            },
        },
        System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER},
        UI::{
            Shell::{
                DefSubclassProc, ITaskbarList3, RemoveWindowSubclass, SetWindowSubclass,
                TaskbarList, THBF_DISABLED, THBF_ENABLED, THBN_CLICKED, THB_FLAGS, THB_ICON,
                THB_TOOLTIP, THUMBBUTTON,
            },
            WindowsAndMessaging::{
                CreateIconIndirect, DestroyIcon, PostMessageW, RegisterWindowMessageW, HICON,
                ICONINFO, WM_APP, WM_COMMAND, WM_DWMSENDICONICLIVEPREVIEWBITMAP,
                WM_DWMSENDICONICTHUMBNAIL, WM_NCDESTROY,
            },
        },
    },
};

use crate::player::{PlayerSnapshot, PlayerState};

const UPDATE: u32 = WM_APP + 0x34a;
const SUBCLASS_ID: usize = 0x4d4c5442;
const PREVIOUS: u32 = 0x7401;
const TOGGLE: u32 = 0x7402;
const NEXT: u32 = 0x7403;

static TARGET: OnceLock<Mutex<Weak<Shared>>> = OnceLock::new();

struct Shared(Mutex<Presentation>);
struct Presentation {
    hwnd: isize,
    pending: bool,
    generation: u64,
    state: PlayerState,
    loaded: bool,
    artwork: Option<Arc<RgbaImage>>,
}

impl Presentation {
    fn apply_player(&mut self, player: &PlayerSnapshot) -> bool {
        let loaded = player.current_track.is_some();
        let changed = self.generation != player.generation
            || self.state != player.state
            || self.loaded != loaded;
        if self.generation != player.generation || !loaded {
            self.artwork = None;
        }
        self.generation = player.generation;
        self.state = player.state;
        self.loaded = loaded;
        changed
    }

    fn notify(&mut self) {
        if self.hwnd != 0 && !self.pending {
            // PostMessage is asynchronous: no UI code runs while this lock is held.
            self.pending = unsafe {
                PostMessageW(Some(HWND(self.hwnd as _)), UPDATE, WPARAM(0), LPARAM(0)).is_ok()
            };
        }
    }
}

fn target() -> Option<Arc<Shared>> {
    TARGET
        .get()?
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .upgrade()
}

pub(crate) fn publish_player(player: &PlayerSnapshot) {
    let Some(shared) = target() else { return };
    let mut state = shared
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if state.apply_player(player) {
        state.notify();
    }
}

pub(crate) fn publish_artwork(path: Option<&Path>) {
    let Some(shared) = target() else { return };
    let generation = shared
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .generation;
    // Decode an already approved local SMTC cache file off the UI thread. No
    // network requests, and no image decoding in the DWM window callback.
    let artwork = path.and_then(read_artwork).map(Arc::new);
    let mut state = shared
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if state.generation == generation {
        state.artwork = artwork;
        state.notify();
    }
}

fn read_artwork(path: &Path) -> Option<RgbaImage> {
    let mut reader = image::ImageReader::open(path)
        .ok()?
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(1024);
    limits.max_image_height = Some(1024);
    limits.max_alloc = Some(16 * 1024 * 1024);
    reader.limits(limits);
    Some(reader.decode().ok()?.thumbnail(512, 512).to_rgba8())
}

// Owned by the main HWND, never sent across threads. Rc keeps callbacks alive
// even if a nested Windows message destroys the window during a Shell call.
struct WindowState {
    dispatch: Box<dyn Fn(u32)>,
    shared: Arc<Shared>,
    placeholder: Arc<RgbaImage>,
    taskbar_created: u32,
    taskbar: RefCell<Option<ITaskbarList3>>,
    buttons_added: Cell<bool>,
}

pub(crate) fn install(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let window = app
        .get_webview_window("main")
        .ok_or("main window missing")?;
    let hwnd = HWND(window.hwnd()?.0 as _);
    let icon = app
        .default_window_icon()
        .ok_or("application icon missing")?;
    let placeholder = RgbaImage::from_raw(icon.width(), icon.height(), icon.rgba().to_vec())
        .ok_or("invalid application icon")?;
    let shared = Arc::new(Shared(Mutex::new(Presentation {
        hwnd: hwnd.0 as isize,
        pending: false,
        generation: 0,
        state: PlayerState::Idle,
        loaded: false,
        artwork: None,
    })));
    let taskbar_created = unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) };
    if taskbar_created == 0 {
        return Err("taskbar message registration failed".into());
    }
    let action_app = app.clone();
    let context = Rc::new(WindowState {
        dispatch: Box::new(move |id| dispatch(&action_app, id)),
        shared: shared.clone(),
        placeholder: Arc::new(placeholder),
        taskbar_created,
        taskbar: RefCell::new(None),
        buttons_added: Cell::new(false),
    });
    attach(hwnd, context)?;
    *TARGET
        .get_or_init(|| Mutex::new(Weak::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Arc::downgrade(&shared);
    if let Some(playback) = &app.state::<crate::AppState>().playback {
        publish_player(&playback.cached_snapshot());
    }
    shared
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .notify();
    Ok(())
}

fn attach(hwnd: HWND, context: Rc<WindowState>) -> Result<(), Box<dyn std::error::Error>> {
    let raw = Rc::into_raw(context);
    // Tauri's setup callback runs on the HWND owner thread.
    unsafe {
        if !SetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, raw as usize).as_bool() {
            drop(Rc::from_raw(raw));
            return Err("taskbar window subclass failed".into());
        }
        let enabled = 1i32;
        for attribute in [DWMWA_FORCE_ICONIC_REPRESENTATION, DWMWA_HAS_ICONIC_BITMAP] {
            if let Err(error) =
                DwmSetWindowAttribute(hwnd, attribute, (&enabled as *const i32).cast(), 4)
            {
                let disabled = 0i32;
                for attribute in [DWMWA_FORCE_ICONIC_REPRESENTATION, DWMWA_HAS_ICONIC_BITMAP] {
                    let _ =
                        DwmSetWindowAttribute(hwnd, attribute, (&disabled as *const i32).cast(), 4);
                }
                let _ = RemoveWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID);
                drop(Rc::from_raw(raw));
                return Err(error.into());
            }
        }
    }
    Ok(())
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    data: usize,
) -> LRESULT {
    let raw = data as *const WindowState;
    Rc::increment_strong_count(raw);
    let context = Rc::from_raw(raw);
    if message == WM_NCDESTROY {
        context
            .shared
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .hwnd = 0;
        let _ = RemoveWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID);
        drop(Rc::from_raw(raw)); // release the HWND's ownership
    } else if message == context.taskbar_created {
        // Explorer recreation invalidates the previous taskbar object/toolbar.
        context.buttons_added.set(false);
        context.taskbar.borrow_mut().take();
        context.update(hwnd);
    } else if message == UPDATE {
        context
            .shared
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pending = false;
        context.update(hwnd);
        return LRESULT(0);
    } else if message == WM_DWMSENDICONICTHUMBNAIL {
        let width = ((lparam.0 as u32 >> 16) & 0xffff).min(1024);
        let height = (lparam.0 as u32 & 0xffff).min(1024);
        context.thumbnail(hwnd, width, height, false);
        return LRESULT(0);
    } else if message == WM_DWMSENDICONICLIVEPREVIEWBITMAP {
        context.thumbnail(hwnd, 512, 512, true);
        return LRESULT(0);
    } else if message == WM_COMMAND && (wparam.0 >> 16) as u32 == THBN_CLICKED {
        let id = (wparam.0 & 0xffff) as u32;
        if matches!(id, PREVIOUS | TOGGLE | NEXT) {
            (context.dispatch)(id);
            return LRESULT(0);
        }
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

impl WindowState {
    fn update(&self, hwnd: HWND) {
        let (loaded, pause) = {
            let state = self
                .shared
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            (
                state.loaded,
                matches!(state.state, PlayerState::Playing | PlayerState::Loading),
            )
        };
        unsafe {
            let _ = DwmInvalidateIconicBitmaps(hwnd);
        }
        if self.taskbar.borrow().is_none() {
            let created = unsafe {
                CoCreateInstance::<_, ITaskbarList3>(&TaskbarList, None, CLSCTX_INPROC_SERVER)
            };
            if let Ok(taskbar) = created {
                if unsafe { taskbar.HrInit() }.is_ok() {
                    *self.taskbar.borrow_mut() = Some(taskbar);
                }
            }
        }
        let taskbar = self.taskbar.borrow().clone();
        let Some(taskbar) = taskbar else { return };
        let specs = [
            (PREVIOUS, Glyph::Previous, "上一首"),
            (
                TOGGLE,
                if pause { Glyph::Pause } else { Glyph::Play },
                if pause { "暂停" } else { "播放" },
            ),
            (NEXT, Glyph::Next, "下一首"),
        ];
        let mut icons = Vec::new();
        let mut buttons = Vec::new();
        for (id, glyph, tip) in specs {
            let Ok(icon) = Icon::new(glyph) else { return };
            let mut button = THUMBBUTTON {
                dwMask: THB_ICON | THB_TOOLTIP | THB_FLAGS,
                iId: id,
                hIcon: icon.0,
                dwFlags: if loaded { THBF_ENABLED } else { THBF_DISABLED },
                ..Default::default()
            };
            for (slot, ch) in button.szTip.iter_mut().zip(tip.encode_utf16()) {
                *slot = ch;
            }
            icons.push(icon);
            buttons.push(button);
        }
        let result = unsafe {
            if self.buttons_added.get() {
                taskbar.ThumbBarUpdateButtons(hwnd, &buttons)
            } else {
                taskbar.ThumbBarAddButtons(hwnd, &buttons)
            }
        };
        if result.is_ok() {
            self.buttons_added.set(true);
        }
        // Shell copies the icons; our handles are released here.
    }

    fn thumbnail(&self, hwnd: HWND, width: u32, height: u32, live: bool) {
        if width == 0 || height == 0 {
            return;
        }
        let artwork = self
            .shared
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .artwork
            .clone()
            .unwrap_or_else(|| self.placeholder.clone());
        let image = thumbnail_preserving_aspect(artwork.as_ref(), width, height);
        let Ok(bitmap) = Bitmap::new(&image) else {
            return;
        };
        unsafe {
            if live {
                let _ = DwmSetIconicLivePreviewBitmap(hwnd, bitmap.0, None, 0);
            } else {
                let _ = DwmSetIconicThumbnail(hwnd, bitmap.0, 0);
            }
        }
    }
}

fn thumbnail_preserving_aspect(artwork: &RgbaImage, width: u32, height: u32) -> RgbaImage {
    // DWM supplies maximum bounds, not the desired aspect ratio. The lower-level
    // imageops::thumbnail stretches to both dimensions; DynamicImage fits within
    // them, keeping a square album cover square even for a wide main window.
    image::DynamicImage::ImageRgba8(artwork.clone())
        .thumbnail(width, height)
        .into_rgba8()
}

fn dispatch(app: &AppHandle, id: u32) {
    let Some(session) = app.state::<crate::AppState>().playback_session.clone() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let result = crate::run_session_blocking(move || match id {
            PREVIOUS => session.previous().map(|_| ()),
            NEXT => session.next().map(|_| ()),
            _ => session.toggle_playback().map(|_| ()),
        })
        .await;
        if let Err(error) = result {
            crate::file_logging::public_error(&error);
        }
    });
}

struct Bitmap(HBITMAP);
impl Bitmap {
    fn new(image: &RgbaImage) -> windows::core::Result<Self> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: image.width() as i32,
                biHeight: -(image.height() as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap = unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0)? };
        let bytes = premultiplied_bgra(image);
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), bits.cast(), bytes.len());
        }
        Ok(Self(bitmap))
    }
}
impl Drop for Bitmap {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteObject(self.0.into());
        }
    }
}

fn premultiplied_bgra(image: &RgbaImage) -> Vec<u8> {
    image
        .pixels()
        .flat_map(|pixel| {
            let [r, g, b, a] = pixel.0;
            let scale = |v: u8| ((u16::from(v) * u16::from(a) + 127) / 255) as u8;
            [scale(b), scale(g), scale(r), a]
        })
        .collect()
}

#[derive(Clone, Copy)]
enum Glyph {
    Previous,
    Play,
    Pause,
    Next,
}
struct Icon(HICON);
impl Icon {
    fn new(glyph: Glyph) -> windows::core::Result<Self> {
        let mut image = RgbaImage::new(128, 128);
        for (x, y, pixel) in image.enumerate_pixels_mut() {
            let (mut x, y) = (x as f32 / 4.0, y as f32 / 4.0);
            if matches!(glyph, Glyph::Previous) {
                x = 31.0 - x;
            }
            let filled = match glyph {
                Glyph::Pause => (8.0..13.0).contains(&x) || (19.0..24.0).contains(&x),
                Glyph::Play => (9.0..25.0).contains(&x) && (y - 16.0).abs() <= (25.0 - x) * 0.65,
                _ => {
                    ((7.0..23.0).contains(&x) && (y - 16.0).abs() <= (23.0 - x) * 0.65)
                        || (23.0..26.0).contains(&x)
                }
            };
            if filled && (6.0..26.0).contains(&y) {
                *pixel = Rgba([128, 128, 128, 255]);
            }
        }
        let image = image::imageops::resize(&image, 32, 32, FilterType::Lanczos3);
        let color = Bitmap::new(&image)?;
        let mask = Bitmap(unsafe { CreateBitmap(32, 32, 1, 1, Some([0u8; 128].as_ptr().cast())) });
        let info = ICONINFO {
            fIcon: true.into(),
            hbmColor: color.0,
            hbmMask: mask.0,
            ..Default::default()
        };
        unsafe { CreateIconIndirect(&info).map(Self) }
    }
}
impl Drop for Icon {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyIcon(self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::player::TrackSummary;

    fn presentation() -> Presentation {
        Presentation {
            hwnd: 0,
            pending: false,
            generation: 1,
            state: PlayerState::Playing,
            loaded: true,
            artwork: Some(Arc::new(RgbaImage::new(2, 2))),
        }
    }
    fn player() -> PlayerSnapshot {
        PlayerSnapshot {
            generation: 1,
            state: PlayerState::Playing,
            current_track: Some(TrackSummary {
                id: "one".into(),
                title: "One".into(),
                artist: "Artist".into(),
                source: None,
            }),
            ..PlayerSnapshot::idle()
        }
    }

    #[test]
    fn position_ticks_do_not_refresh_shell_or_discard_cover() {
        let mut state = presentation();
        let mut player = player();
        player.position_ms = 5_000;
        assert!(!state.apply_player(&player));
        assert!(state.artwork.is_some());
        player.state = PlayerState::Paused;
        assert!(state.apply_player(&player));
        assert!(state.artwork.is_some());
    }

    #[test]
    fn switching_or_unloading_never_keeps_the_previous_cover() {
        let mut state = presentation();
        let mut player = player();
        player.generation = 2;
        assert!(state.apply_player(&player));
        assert!(state.artwork.is_none());
        state.artwork = Some(Arc::new(RgbaImage::new(2, 2)));
        player.current_track = None;
        assert!(state.apply_player(&player));
        assert!(!state.loaded);
        assert!(state.artwork.is_none());
    }

    #[test]
    fn taskbar_bounds_do_not_stretch_square_landscape_or_portrait_covers() {
        for (source, bounds, expected) in [
            ((512, 512), (280, 160), (160, 160)),
            ((600, 300), (280, 160), (280, 140)),
            ((300, 600), (280, 160), (80, 160)),
            ((600, 300), (512, 512), (512, 256)),
        ] {
            let artwork = RgbaImage::from_pixel(source.0, source.1, Rgba([20, 40, 80, 255]));
            let thumbnail = thumbnail_preserving_aspect(&artwork, bounds.0, bounds.1);
            assert_eq!(thumbnail.dimensions(), expected);
            assert!(thumbnail.width() <= bounds.0 && thumbnail.height() <= bounds.1);
        }
    }

    #[test]
    fn bitmap_uses_premultiplied_bgra() {
        let image = RgbaImage::from_raw(2, 1, vec![200, 100, 50, 128, 255, 255, 255, 0]).unwrap();
        assert_eq!(premultiplied_bgra(&image), [25, 50, 100, 128, 0, 0, 0, 0]);
    }

    #[test]
    fn native_bitmap_and_all_button_icons_can_be_created() {
        let bitmap = Bitmap::new(&RgbaImage::from_pixel(32, 32, Rgba([12, 34, 56, 255]))).unwrap();
        assert!(!bitmap.0.is_invalid());
        for glyph in [Glyph::Previous, Glyph::Play, Glyph::Pause, Glyph::Next] {
            assert!(!Icon::new(glyph).unwrap().0.is_invalid());
        }
    }

    #[test]
    fn cached_cover_formats_decode_and_invalid_files_use_placeholder() {
        let root = std::env::temp_dir().join(format!("music-lab-taskbar-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let source = image::RgbImage::from_pixel(600, 300, image::Rgb([20, 40, 80]));
        for extension in ["png", "jpg", "webp"] {
            let path = root.join(format!("cover.{extension}"));
            source.save(&path).unwrap();
            let decoded = read_artwork(&path).unwrap();
            assert_eq!(decoded.dimensions(), (512, 256));
        }
        let path = root.join("bad.png");
        std::fs::write(&path, b"invalid image").unwrap();
        assert!(read_artwork(&path).is_none());
        assert!(read_artwork(&root.join("missing.jpg")).is_none());
        image::RgbImage::new(1025, 1).save(&path).unwrap();
        assert!(read_artwork(&path).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn native_window_routes_only_toolbar_clicks_and_releases_its_context() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, SendMessageW, WINDOW_EX_STYLE, WS_OVERLAPPEDWINDOW,
        };
        // A hidden, isolated HWND: no application, Provider or user data needed.
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                w!("Music Lab taskbar test"),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                320,
                240,
                None,
                None,
                None,
                None,
            )
            .unwrap()
        };
        struct TestWindow(HWND);
        impl Drop for TestWindow {
            fn drop(&mut self) {
                unsafe {
                    let _ = DestroyWindow(self.0);
                }
            }
        }
        let window = TestWindow(hwnd);
        let shared = Arc::new(Shared(Mutex::new(Presentation {
            hwnd: hwnd.0 as isize,
            ..presentation()
        })));
        let clicks = Rc::new(RefCell::new(Vec::new()));
        let captured = clicks.clone();
        let context = Rc::new(WindowState {
            dispatch: Box::new(move |id| captured.borrow_mut().push(id)),
            shared: shared.clone(),
            placeholder: Arc::new(RgbaImage::new(32, 32)),
            taskbar_created: unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) },
            taskbar: RefCell::new(None),
            buttons_added: Cell::new(false),
        });
        let weak_context = Rc::downgrade(&context);
        attach(hwnd, context).unwrap();
        unsafe {
            // FORCE_ICONIC_REPRESENTATION and HAS_ICONIC_BITMAP are set-only
            // attributes. attach() checks both DwmSetWindowAttribute results.
            for id in [PREVIOUS, TOGGLE, NEXT, 999] {
                SendMessageW(
                    hwnd,
                    WM_COMMAND,
                    Some(WPARAM(((THBN_CLICKED as usize) << 16) | id as usize)),
                    None,
                );
            }
            SendMessageW(hwnd, WM_COMMAND, Some(WPARAM(TOGGLE as usize)), None);
            // Exercise DWM message handling at zero and non-square requested sizes.
            SendMessageW(hwnd, WM_DWMSENDICONICTHUMBNAIL, None, Some(LPARAM(0)));
            SendMessageW(
                hwnd,
                WM_DWMSENDICONICTHUMBNAIL,
                None,
                Some(LPARAM((160 << 16) | 100)),
            );
        }
        assert_eq!(*clicks.borrow(), [PREVIOUS, TOGGLE, NEXT]);
        assert!(weak_context.upgrade().is_some());
        drop(window);
        assert!(weak_context.upgrade().is_none());
        assert_eq!(shared.0.lock().unwrap().hwnd, 0);
    }
}
