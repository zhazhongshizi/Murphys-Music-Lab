//! Read-only enumeration of installed Windows font families via DirectWrite.
//! Returns displayable family names and aliases only — never filesystem paths,
//! raw font binaries, or user profile metadata.

use serde::Serialize;
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

const MAX_FONT_NAME_CHARS: usize = 128;

const EXCLUDED_ICON_FAMILIES: &[&str] = &[
    "segoe mdl2 assets",
    "segoe fluent icons",
    "hololens mdl2 assets",
];

static FONT_CACHE: OnceLock<Mutex<Option<Vec<SystemFontFamily>>>> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFontFamily {
    pub family: String,
    pub display_name: String,
    pub aliases: Vec<String>,
    pub has_cjk_name: bool,
}

fn cache() -> &'static Mutex<Option<Vec<SystemFontFamily>>> {
    FONT_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn list_system_fonts(refresh: bool) -> Result<Vec<SystemFontFamily>, String> {
    if !refresh {
        let guard = cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.as_ref() {
            return Ok(cached.clone());
        }
    }

    let fonts = enumerate_platform_fonts()?;
    let mut guard = cache().lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(fonts.clone());
    Ok(fonts)
}

pub(crate) fn sanitize_font_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('@') {
        return None;
    }
    if trimmed.chars().count() > MAX_FONT_NAME_CHARS {
        return None;
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || matches!(c, ';' | '{' | '}' | '\\' | '"' | '\'' | '<' | '>'))
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn is_excluded_icon_family(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    EXCLUDED_ICON_FAMILIES.iter().any(|item| *item == lower)
}

fn contains_cjk_char(value: &str) -> bool {
    value.chars().any(|c| {
        matches!(
            c as u32,
            0x3040..=0x30FF // Hiragana & Katakana
                | 0x3400..=0x4DBF // CJK Unified Ideographs Ext A
                | 0x4E00..=0x9FFF // CJK Unified Ideographs
                | 0xAC00..=0xD7AF // Hangul Syllables
                | 0xF900..=0xFAFF // CJK Compatibility Ideographs
        )
    })
}

fn locale_matches_prefix(locale: &str, prefix: &str) -> bool {
    locale == prefix || locale.starts_with(&format!("{prefix}-"))
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn build_font_entry(localized: &[(String, String)]) -> Option<SystemFontFamily> {
    let mut cleaned: Vec<(String, String)> = Vec::new();
    for (locale, name) in localized {
        if let Some(safe) = sanitize_font_name(name) {
            cleaned.push((locale.trim().to_ascii_lowercase(), safe));
        }
    }
    if cleaned.is_empty() {
        return None;
    }

    let family = cleaned
        .iter()
        .find(|(loc, _)| loc == "en-us")
        .or_else(|| cleaned.iter().find(|(loc, _)| locale_matches_prefix(loc, "en")))
        .map(|(_, name)| name.clone())
        .unwrap_or_else(|| cleaned[0].1.clone());

    if is_excluded_icon_family(&family) {
        return None;
    }

    let display_name = cleaned
        .iter()
        .find(|(loc, _)| matches!(loc.as_str(), "zh-cn" | "zh-hans" | "zh-hans-cn"))
        .or_else(|| cleaned.iter().find(|(loc, _)| loc == "zh-sg"))
        .or_else(|| {
            cleaned
                .iter()
                .find(|(loc, _)| matches!(loc.as_str(), "zh-tw" | "zh-hk" | "zh-hant" | "zh-hant-tw" | "zh-hant-hk"))
        })
        .or_else(|| cleaned.iter().find(|(loc, _)| loc == "ja-jp"))
        .map(|(_, name)| name.clone())
        .unwrap_or_else(|| family.clone());

    if is_excluded_icon_family(&display_name) {
        return None;
    }

    let has_cjk_name = cleaned.iter().any(|(loc, name)| {
        locale_matches_prefix(loc, "zh")
            || locale_matches_prefix(loc, "ja")
            || locale_matches_prefix(loc, "ko")
            || contains_cjk_char(name)
    });

    let mut seen_aliases = HashSet::new();
    let display_lower = display_name.to_lowercase();
    let mut aliases = Vec::new();

    for name in std::iter::once(&family).chain(cleaned.iter().map(|(_, n)| n)) {
        let lower = name.to_lowercase();
        if lower == display_lower || !seen_aliases.insert(lower) {
            continue;
        }
        aliases.push(name.clone());
    }

    Some(SystemFontFamily {
        family,
        display_name,
        aliases,
        has_cjk_name,
    })
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn deduplicate_and_sort(entries: Vec<SystemFontFamily>) -> Vec<SystemFontFamily> {
    let mut seen = HashSet::new();
    let mut result = Vec::with_capacity(entries.len());
    for entry in entries {
        let key = entry.family.to_lowercase();
        if seen.insert(key) {
            result.push(entry);
        }
    }
    result.sort_by(|a, b| {
        a.display_name
            .to_lowercase()
            .cmp(&b.display_name.to_lowercase())
            .then_with(|| a.family.to_lowercase().cmp(&b.family.to_lowercase()))
    });
    result
}

#[cfg(windows)]
fn enumerate_platform_fonts() -> Result<Vec<SystemFontFamily>, String> {
    use windows::Win32::Graphics::DirectWrite::{
        DWriteCreateFactory, IDWriteFactory, IDWriteFontCollection, IDWriteLocalizedStrings,
        DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL,
        DWRITE_FONT_WEIGHT_REGULAR,
    };

    fn read_localized_strings(strings: &IDWriteLocalizedStrings) -> Vec<(String, String)> {
        let count = unsafe { strings.GetCount() };
        let mut pairs = Vec::with_capacity(count as usize);
        for index in 0..count {
            let Ok(locale_len) = (unsafe { strings.GetLocaleNameLength(index) }) else {
                continue;
            };
            let Ok(name_len) = (unsafe { strings.GetStringLength(index) }) else {
                continue;
            };
            let mut locale_buf = vec![0u16; locale_len as usize + 1];
            let mut name_buf = vec![0u16; name_len as usize + 1];
            if unsafe { strings.GetLocaleName(index, &mut locale_buf) }.is_err() {
                continue;
            }
            if unsafe { strings.GetString(index, &mut name_buf) }.is_err() {
                continue;
            }
            let locale = String::from_utf16_lossy(&locale_buf[..locale_len as usize]);
            let name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
            pairs.push((locale, name));
        }
        pairs
    }

    let factory: IDWriteFactory = unsafe { DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED) }
        .map_err(|_| "dwrite_factory_failed".to_owned())?;

    let mut collection: Option<IDWriteFontCollection> = None;
    unsafe { factory.GetSystemFontCollection(&mut collection, true) }
        .map_err(|_| "dwrite_collection_failed".to_owned())?;
    let collection = collection.ok_or_else(|| "dwrite_collection_missing".to_owned())?;

    let family_count = unsafe { collection.GetFontFamilyCount() };
    let mut entries = Vec::with_capacity(family_count as usize);

    for index in 0..family_count {
        let Ok(family) = (unsafe { collection.GetFontFamily(index) }) else {
            continue;
        };
        if let Ok(font) = unsafe {
            family.GetFirstMatchingFont(
                DWRITE_FONT_WEIGHT_REGULAR,
                DWRITE_FONT_STRETCH_NORMAL,
                DWRITE_FONT_STYLE_NORMAL,
            )
        } {
            if unsafe { font.IsSymbolFont() }.as_bool() {
                continue;
            }
        }
        let Ok(names) = (unsafe { family.GetFamilyNames() }) else {
            continue;
        };
        let localized = read_localized_strings(&names);
        if let Some(entry) = build_font_entry(&localized) {
            entries.push(entry);
        }
    }

    Ok(deduplicate_and_sort(entries))
}

#[cfg(not(windows))]
fn enumerate_platform_fonts() -> Result<Vec<SystemFontFamily>, String> {
    Ok(Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_rejects_vertical_control_and_css_breakers() {
        assert_eq!(sanitize_font_name("@Microsoft YaHei"), None);
        assert_eq!(sanitize_font_name("   "), None);
        assert_eq!(sanitize_font_name("Foo;color:red"), None);
        assert_eq!(sanitize_font_name("Foo{bar}"), None);
        assert_eq!(sanitize_font_name("Foo\"Bar"), None);
        assert_eq!(sanitize_font_name("Foo'Bar"), None);
        assert_eq!(sanitize_font_name("Foo<bar>"), None);
        assert_eq!(sanitize_font_name("Foo\\bar"), None);
        assert_eq!(sanitize_font_name("Foo\nBar"), None);
        assert_eq!(sanitize_font_name(&"A".repeat(129)), None);
        assert_eq!(
            sanitize_font_name("  Microsoft YaHei UI  "),
            Some("Microsoft YaHei UI".to_owned())
        );
    }

    #[test]
    fn build_font_entry_prefers_zh_cn_display_and_en_us_family() {
        let entry = build_font_entry(&[
            ("en-US".to_owned(), "Microsoft YaHei".to_owned()),
            ("zh-CN".to_owned(), "微软雅黑".to_owned()),
            ("zh-TW".to_owned(), "微軟雅黑".to_owned()),
            ("ja-JP".to_owned(), "@ignored".to_owned()),
        ])
        .expect("valid bilingual family");

        assert_eq!(entry.family, "Microsoft YaHei");
        assert_eq!(entry.display_name, "微软雅黑");
        assert!(entry.has_cjk_name);
        assert!(entry.aliases.contains(&"Microsoft YaHei".to_owned()));
        assert!(entry.aliases.contains(&"微軟雅黑".to_owned()));
        assert!(!entry.aliases.contains(&"@ignored".to_owned()));
    }

    #[test]
    fn build_font_entry_excludes_icon_only_families() {
        assert!(build_font_entry(&[("en-US".to_owned(), "Segoe Fluent Icons".to_owned())]).is_none());
        assert!(build_font_entry(&[("en-US".to_owned(), "Segoe MDL2 Assets".to_owned())]).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn live_directwrite_enumeration_returns_sanitized_windows_fonts() {
        let fonts = list_system_fonts(true).expect("enumerate system fonts");
        assert!(!fonts.is_empty(), "expected installed Windows fonts");

        let has_segoe = fonts.iter().any(|f| f.family.eq_ignore_ascii_case("Segoe UI"));
        let has_cjk = fonts.iter().any(|f| {
            f.family.eq_ignore_ascii_case("Microsoft YaHei")
                || f.family.eq_ignore_ascii_case("Microsoft YaHei UI")
                || f.family.eq_ignore_ascii_case("SimSun")
                || f.has_cjk_name
        });
        assert!(has_segoe, "expected Segoe UI in DirectWrite collection");
        assert!(has_cjk, "expected at least one CJK font in DirectWrite collection");

        for font in &fonts {
            assert!(!font.family.starts_with('@'));
            assert!(!font.display_name.starts_with('@'));
            assert!(sanitize_font_name(&font.family).is_some());
            assert!(sanitize_font_name(&font.display_name).is_some());
            assert!(
                !font.family.eq_ignore_ascii_case("Segoe MDL2 Assets")
                    && !font.family.eq_ignore_ascii_case("Segoe Fluent Icons")
            );
        }

        let sample: Vec<String> = fonts
            .iter()
            .filter(|f| {
                f.has_cjk_name
                    || f.family.eq_ignore_ascii_case("Segoe UI")
                    || f.family.eq_ignore_ascii_case("Georgia")
            })
            .take(12)
            .map(|f| format!("{} ({})", f.display_name, f.family))
            .collect();
        println!(
            "DirectWrite enumerated {} sanitized font families; sample: {}",
            fonts.len(),
            sample.join(", ")
        );
    }

    #[cfg(windows)]
    #[test]
    fn system_fonts_list_command_is_scoped_to_local_main_window() {
        use tauri::ipc::Origin;

        let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let authority = context.runtime_authority_mut();
        let remote = Origin::Remote {
            url: "https://example.invalid/".parse().unwrap(),
        };

        assert!(
            authority
                .resolve_access("system_fonts_list", "main", "main", &Origin::Local)
                .is_some(),
            "system_fonts_list must be allowed for local main window"
        );
        assert!(
            authority
                .resolve_access("system_fonts_list", "tray-menu", "tray-menu", &Origin::Local)
                .is_none(),
            "system_fonts_list must be denied for tray-menu"
        );
        assert!(
            authority
                .resolve_access("system_fonts_list", "main", "main", &remote)
                .is_none(),
            "system_fonts_list must be denied for remote origins"
        );
    }
}
