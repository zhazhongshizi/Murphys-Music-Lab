//! App-local custom font installation and storage.
//!
//! Stores user-selected TTF/OTF/WOFF2/WOFF font files inside the application's
//! managed `custom-fonts/` directory indexed by SHA-256 content hash. Never
//! elevates privileges, never writes into Windows system font folders, never
//! accepts arbitrary filesystem paths from the renderer, and never exposes host
//! paths in DTOs.

use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use rfd::FileDialog;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::system_fonts::{build_font_entry, sanitize_font_name};

pub const MAX_FONT_FILE_BYTES: usize = 40 * 1024 * 1024;
pub const MAX_CUSTOM_FONTS: usize = 200;
const MAX_SIDECAR_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CustomFontFormat {
    Ttf,
    Otf,
    Woff2,
    Woff,
}

impl CustomFontFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Ttf => "ttf",
            Self::Otf => "otf",
            Self::Woff2 => "woff2",
            Self::Woff => "woff",
        }
    }

    fn from_magic(bytes: &[u8]) -> Option<Self> {
        if bytes.len() < 4 {
            return None;
        }
        match &bytes[..4] {
            [0x00, 0x01, 0x00, 0x00] | b"true" => Some(Self::Ttf),
            b"OTTO" => Some(Self::Otf),
            b"wOFF" => Some(Self::Woff),
            b"wOF2" => Some(Self::Woff2),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomFontMetadata {
    pub id: String,
    pub family: String,
    pub display_name: String,
    pub aliases: Vec<String>,
    pub has_cjk_name: bool,
    pub format: CustomFontFormat,
    pub weight: u16,
    pub italic: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomFontImportFailure {
    pub file_name: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomFontImportResult {
    pub imported: Vec<CustomFontMetadata>,
    pub duplicate_count: usize,
    pub failures: Vec<CustomFontImportFailure>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CustomFontError {
    InvalidId,
    NotFound,
    LimitExceeded,
    FileTooLarge,
    UnsupportedFormat,
    Io,
}

impl CustomFontError {
    pub fn message(self) -> &'static str {
        match self {
            Self::InvalidId => "invalid_font_id",
            Self::NotFound => "font_not_found",
            Self::LimitExceeded => "font_limit_exceeded",
            Self::FileTooLarge => "font_file_too_large",
            Self::UnsupportedFormat => "font_unsupported_format",
            Self::Io => "font_io_failed",
        }
    }
}

pub struct CustomFontsService {
    root: PathBuf,
    lock: Mutex<()>,
}

impl CustomFontsService {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            lock: Mutex::new(()),
        }
    }

    pub fn list(&self) -> Result<Vec<CustomFontMetadata>, CustomFontError> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.list_unlocked()
    }

    fn list_unlocked(&self) -> Result<Vec<CustomFontMetadata>, CustomFontError> {
        if !self.root.exists() {
            return Ok(Vec::new());
        }
        let entries = fs::read_dir(&self.root).map_err(|_| CustomFontError::Io)?;
        let mut fonts = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !is_valid_font_id(stem) {
                continue;
            }
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if meta.len() == 0 || meta.len() as usize > MAX_SIDECAR_BYTES {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(font) = serde_json::from_str::<CustomFontMetadata>(&raw) else {
                continue;
            };
            if font.id != stem || sanitize_font_name(&font.family).is_none() {
                continue;
            }
            let bin_path = self.root.join(format!("{}.{}", font.id, font.format.extension()));
            if !bin_path.is_file() {
                continue;
            }
            fonts.push(font);
        }
        fonts.sort_by(|a, b| {
            a.display_name
                .to_lowercase()
                .cmp(&b.display_name.to_lowercase())
                .then_with(|| a.family.to_lowercase().cmp(&b.family.to_lowercase()))
                .then_with(|| a.weight.cmp(&b.weight))
                .then_with(|| a.italic.cmp(&b.italic))
        });
        Ok(fonts)
    }

    pub fn import_selected(&self) -> Result<Option<CustomFontImportResult>, CustomFontError> {
        let selected = FileDialog::new()
            .set_title("选择要安装的字体文件")
            .add_filter("字体文件 (TTF/OTF/WOFF2/WOFF)", &["ttf", "otf", "woff2", "woff"])
            .pick_files();
        let Some(paths) = selected else {
            return Ok(None);
        };
        if paths.is_empty() {
            return Ok(None);
        }
        self.import_paths(&paths).map(Some)
    }

    pub fn import_paths(&self, paths: &[PathBuf]) -> Result<CustomFontImportResult, CustomFontError> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        fs::create_dir_all(&self.root).map_err(|_| CustomFontError::Io)?;
        let mut existing_count = self.list_unlocked()?.len();
        let mut imported = Vec::new();
        let mut duplicate_count = 0usize;
        let mut failures = Vec::new();

        for path in paths {
            let file_name = path
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "未知文件".to_owned());

            if existing_count >= MAX_CUSTOM_FONTS {
                failures.push(CustomFontImportFailure {
                    file_name,
                    reason: format!("已达到自定义字体上限（最多 {MAX_CUSTOM_FONTS} 个）"),
                });
                continue;
            }

            let bytes = match read_bounded_file(path, MAX_FONT_FILE_BYTES) {
                Ok(b) => b,
                Err(CustomFontError::FileTooLarge) => {
                    failures.push(CustomFontImportFailure {
                        file_name,
                        reason: "字体文件超过 40 MB 上限".to_owned(),
                    });
                    continue;
                }
                Err(_) => {
                    failures.push(CustomFontImportFailure {
                        file_name,
                        reason: "无法读取字体文件".to_owned(),
                    });
                    continue;
                }
            };

            let Some(format) = CustomFontFormat::from_magic(&bytes) else {
                failures.push(CustomFontImportFailure {
                    file_name,
                    reason: "不支持的字体格式（仅支持 TTF/OTF/WOFF2/WOFF）".to_owned(),
                });
                continue;
            };

            let id = hex_sha256(&bytes);
            let sidecar_path = self.root.join(format!("{id}.json"));
            let bin_path = self.root.join(format!("{id}.{}", format.extension()));

            if sidecar_path.is_file() && bin_path.is_file() {
                duplicate_count += 1;
                continue;
            }

            let fallback_stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Custom Font");
            let Some(meta) = extract_font_metadata(&id, format, &bytes, fallback_stem) else {
                failures.push(CustomFontImportFailure {
                    file_name,
                    reason: "无法识别可用于歌词的字体名称".to_owned(),
                });
                continue;
            };

            let Ok(json_bytes) = serde_json::to_vec(&meta) else {
                failures.push(CustomFontImportFailure {
                    file_name,
                    reason: "写入字体元数据失败".to_owned(),
                });
                continue;
            };

            if write_atomic(&bin_path, &bytes).is_err() {
                failures.push(CustomFontImportFailure {
                    file_name,
                    reason: "保存字体文件失败".to_owned(),
                });
                continue;
            }
            if write_atomic(&sidecar_path, &json_bytes).is_err() {
                let _ = fs::remove_file(&bin_path);
                failures.push(CustomFontImportFailure {
                    file_name,
                    reason: "保存字体信息失败".to_owned(),
                });
                continue;
            }

            existing_count += 1;
            imported.push(meta);
        }

        Ok(CustomFontImportResult {
            imported,
            duplicate_count,
            failures,
        })
    }

    pub fn read_bytes(&self, id: &str) -> Result<Vec<u8>, CustomFontError> {
        if !is_valid_font_id(id) {
            return Err(CustomFontError::InvalidId);
        }
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        for ext in ["ttf", "otf", "woff2", "woff"] {
            let candidate = self.root.join(format!("{id}.{ext}"));
            if candidate.is_file() {
                return read_bounded_file(&candidate, MAX_FONT_FILE_BYTES);
            }
        }
        Err(CustomFontError::NotFound)
    }

    pub fn delete(&self, id: &str) -> Result<bool, CustomFontError> {
        if !is_valid_font_id(id) {
            return Err(CustomFontError::InvalidId);
        }
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut removed = false;
        let sidecar = self.root.join(format!("{id}.json"));
        if sidecar.exists() {
            fs::remove_file(&sidecar).map_err(|_| CustomFontError::Io)?;
            removed = true;
        }
        for ext in ["ttf", "otf", "woff2", "woff"] {
            let bin = self.root.join(format!("{id}.{ext}"));
            if bin.exists() {
                fs::remove_file(&bin).map_err(|_| CustomFontError::Io)?;
                removed = true;
            }
        }
        Ok(removed)
    }
}

pub fn is_valid_font_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn read_bounded_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, CustomFontError> {
    let meta = fs::metadata(path).map_err(|_| CustomFontError::Io)?;
    if !meta.is_file() {
        return Err(CustomFontError::UnsupportedFormat);
    }
    if meta.len() as usize > max_bytes || meta.len() == 0 {
        return if meta.len() == 0 {
            Err(CustomFontError::UnsupportedFormat)
        } else {
            Err(CustomFontError::FileTooLarge)
        };
    }
    let file = File::open(path).map_err(|_| CustomFontError::Io)?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|_| CustomFontError::Io)?;
    if buf.is_empty() {
        return Err(CustomFontError::UnsupportedFormat);
    }
    if buf.len() > max_bytes {
        return Err(CustomFontError::FileTooLarge);
    }
    Ok(buf)
}

fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), CustomFontError> {
    let parent = target.parent().ok_or(CustomFontError::Io)?;
    let temp = parent.join(format!(".tmp-{}.part", Uuid::new_v4()));
    let write_res = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&temp);
        return Err(CustomFontError::Io);
    }
    if fs::rename(&temp, target).is_err() {
        let _ = fs::remove_file(&temp);
        return Err(CustomFontError::Io);
    }
    Ok(())
}

fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset.checked_add(2)?)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn windows_lcid_to_locale(lcid: u16) -> &'static str {
    match lcid {
        0x0409 => "en-us",
        0x0804 => "zh-cn",
        0x0404 => "zh-tw",
        0x0C04 => "zh-hk",
        0x1004 => "zh-sg",
        0x0411 => "ja-jp",
        0x0412 => "ko-kr",
        _ => "und",
    }
}

fn decode_utf16be(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || !bytes.len().is_multiple_of(2) {
        return None;
    }
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]]))
        .collect();
    Some(String::from_utf16_lossy(&units))
}

fn find_sfnt_table(bytes: &[u8], tag: &[u8; 4]) -> Option<(usize, usize)> {
    let num_tables = read_u16_be(bytes, 4)? as usize;
    let dir_start = 12usize;
    for idx in 0..num_tables {
        let entry = dir_start.checked_add(idx.checked_mul(16)?)?;
        let entry_tag = bytes.get(entry..entry.checked_add(4)?)?;
        if entry_tag == tag {
            let offset = read_u32_be(bytes, entry.checked_add(8)?)? as usize;
            let length = read_u32_be(bytes, entry.checked_add(12)?)? as usize;
            let end = offset.checked_add(length)?;
            if end <= bytes.len() {
                return Some((offset, length));
            }
            return None;
        }
    }
    None
}

fn parse_os2_style(bytes: &[u8]) -> (u16, bool) {
    let Some((offset, length)) = find_sfnt_table(bytes, b"OS/2") else {
        return (400, false);
    };
    let weight = if length >= 6 {
        read_u16_be(bytes, offset + 4)
            .map(|w| w.clamp(100, 900))
            .unwrap_or(400)
    } else {
        400
    };
    let italic = if length >= 64 {
        read_u16_be(bytes, offset + 62)
            .map(|fs| (fs & 0x0001) != 0)
            .unwrap_or(false)
    } else {
        false
    };
    (weight, italic)
}

fn parse_name_table_localized(bytes: &[u8]) -> Vec<(String, String)> {
    let Some((table_offset, table_len)) = find_sfnt_table(bytes, b"name") else {
        return Vec::new();
    };
    let Some(table) = bytes.get(table_offset..table_offset.saturating_add(table_len)) else {
        return Vec::new();
    };
    let Some(count) = read_u16_be(table, 2) else {
        return Vec::new();
    };
    let Some(string_offset) = read_u16_be(table, 4) else {
        return Vec::new();
    };
    let storage_base = string_offset as usize;
    let mut preferred_16: Vec<(String, String)> = Vec::new();
    let mut fallback_1: Vec<(String, String)> = Vec::new();

    for idx in 0..(count as usize) {
        let Some(rec) = 6usize.checked_add(idx.checked_mul(12).unwrap_or(usize::MAX)) else {
            break;
        };
        let (Some(platform_id), Some(encoding_id), Some(language_id), Some(name_id), Some(len), Some(offset)) = (
            read_u16_be(table, rec),
            read_u16_be(table, rec + 2),
            read_u16_be(table, rec + 4),
            read_u16_be(table, rec + 6),
            read_u16_be(table, rec + 8),
            read_u16_be(table, rec + 10),
        ) else {
            break;
        };

        if name_id != 1 && name_id != 16 {
            continue;
        }
        let Some(start) = storage_base.checked_add(offset as usize) else {
            continue;
        };
        let Some(end) = start.checked_add(len as usize) else {
            continue;
        };
        let Some(raw_slice) = table.get(start..end) else {
            continue;
        };

        let (locale, decoded) = match platform_id {
            3 if encoding_id == 1 || encoding_id == 10 || encoding_id == 0 => {
                (windows_lcid_to_locale(language_id), decode_utf16be(raw_slice))
            }
            0 => ("und", decode_utf16be(raw_slice)),
            1 if encoding_id == 0 => {
                let ascii = raw_slice
                    .iter()
                    .take_while(|b| **b != 0)
                    .map(|b| if b.is_ascii() { *b as char } else { '?' })
                    .collect::<String>();
                (if language_id == 0 { "en-us" } else { "und" }, Some(ascii))
            }
            _ => continue,
        };

        let Some(text) = decoded else {
            continue;
        };
        if let Some(safe) = sanitize_font_name(&text) {
            if name_id == 16 {
                preferred_16.push((locale.to_owned(), safe));
            } else {
                fallback_1.push((locale.to_owned(), safe));
            }
        }
    }

    if !preferred_16.is_empty() {
        preferred_16
    } else {
        fallback_1
    }
}

fn extract_font_metadata(
    id: &str,
    format: CustomFontFormat,
    bytes: &[u8],
    fallback_stem: &str,
) -> Option<CustomFontMetadata> {
    let is_sfnt = matches!(format, CustomFontFormat::Ttf | CustomFontFormat::Otf);
    let localized = if is_sfnt {
        parse_name_table_localized(bytes)
    } else {
        Vec::new()
    };
    let (weight, italic) = if is_sfnt {
        parse_os2_style(bytes)
    } else {
        (400, false)
    };

    let entry = build_font_entry(&localized).or_else(|| {
        let stem = sanitize_font_name(fallback_stem)
            .unwrap_or_else(|| "Custom Font".to_owned());
        build_font_entry(&[("en-us".to_owned(), stem)])
    });

    let entry = entry?;
    Some(CustomFontMetadata {
        id: id.to_owned(),
        family: entry.family,
        display_name: entry.display_name,
        aliases: entry.aliases,
        has_cjk_name: entry.has_cjk_name,
        format,
        weight,
        italic,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_synthetic_ttf(en_name: &str, zh_name: &str, weight: u16, italic: bool) -> Vec<u8> {
        let en_utf16: Vec<u8> = en_name.encode_utf16().flat_map(u16::to_be_bytes).collect();
        let zh_utf16: Vec<u8> = zh_name.encode_utf16().flat_map(u16::to_be_bytes).collect();

        let mut name_table = Vec::new();
        name_table.extend_from_slice(&0u16.to_be_bytes()); // format
        name_table.extend_from_slice(&2u16.to_be_bytes()); // count
        name_table.extend_from_slice(&(6u16 + 2 * 12).to_be_bytes()); // stringOffset

        // Record 0: en-US, nameId 16 (Typographic Family)
        name_table.extend_from_slice(&3u16.to_be_bytes());
        name_table.extend_from_slice(&1u16.to_be_bytes());
        name_table.extend_from_slice(&0x0409u16.to_be_bytes());
        name_table.extend_from_slice(&16u16.to_be_bytes());
        name_table.extend_from_slice(&(en_utf16.len() as u16).to_be_bytes());
        name_table.extend_from_slice(&0u16.to_be_bytes());

        // Record 1: zh-CN, nameId 16 (Typographic Family)
        name_table.extend_from_slice(&3u16.to_be_bytes());
        name_table.extend_from_slice(&1u16.to_be_bytes());
        name_table.extend_from_slice(&0x0804u16.to_be_bytes());
        name_table.extend_from_slice(&16u16.to_be_bytes());
        name_table.extend_from_slice(&(zh_utf16.len() as u16).to_be_bytes());
        name_table.extend_from_slice(&(en_utf16.len() as u16).to_be_bytes());

        name_table.extend_from_slice(&en_utf16);
        name_table.extend_from_slice(&zh_utf16);

        let mut os2_table = vec![0u8; 64];
        os2_table[4..6].copy_from_slice(&weight.to_be_bytes());
        let fs_sel: u16 = if italic { 1 } else { 0 };
        os2_table[62..64].copy_from_slice(&fs_sel.to_be_bytes());

        let header_len = 12 + 2 * 16;
        let name_offset = header_len;
        let os2_offset = name_offset + name_table.len();

        let mut out = Vec::new();
        out.extend_from_slice(&[0x00, 0x01, 0x00, 0x00]); // TTF magic
        out.extend_from_slice(&2u16.to_be_bytes()); // numTables
        out.extend_from_slice(&[0u8; 6]); // searchRange, entrySelector, rangeShift

        // Table dir: OS/2
        out.extend_from_slice(b"OS/2");
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(&(os2_offset as u32).to_be_bytes());
        out.extend_from_slice(&(os2_table.len() as u32).to_be_bytes());

        // Table dir: name
        out.extend_from_slice(b"name");
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(&(name_offset as u32).to_be_bytes());
        out.extend_from_slice(&(name_table.len() as u32).to_be_bytes());

        out.extend_from_slice(&name_table);
        out.extend_from_slice(&os2_table);
        out
    }

    #[test]
    fn parses_bilingual_ttf_name_and_os2_style() {
        let bytes = build_synthetic_ttf("Dream Sans", "梦境黑体", 700, true);
        let id = hex_sha256(&bytes);
        let meta = extract_font_metadata(&id, CustomFontFormat::Ttf, &bytes, "fallback-file").unwrap();
        assert_eq!(meta.family, "Dream Sans");
        assert_eq!(meta.display_name, "梦境黑体");
        assert!(meta.has_cjk_name);
        assert!(meta.aliases.contains(&"Dream Sans".to_owned()));
        assert_eq!(meta.weight, 700);
        assert!(meta.italic);
        assert_eq!(meta.format, CustomFontFormat::Ttf);
    }

    #[test]
    fn woff2_uses_magic_detection_and_sanitized_stem_fallback() {
        let bytes = b"wOF2\x00\x01\x00\x00mock-woff2-body".to_vec();
        assert_eq!(CustomFontFormat::from_magic(&bytes), Some(CustomFontFormat::Woff2));
        assert!(extract_font_metadata(&hex_sha256(&bytes), CustomFontFormat::Woff2, &bytes, "Segoe Fluent Icons").is_none());
        let meta = extract_font_metadata(&hex_sha256(&bytes), CustomFontFormat::Woff2, &bytes, "My Display Font").unwrap();
        assert_eq!(meta.family, "My Display Font");
        assert_eq!(meta.display_name, "My Display Font");
        assert_eq!(meta.format, CustomFontFormat::Woff2);
        assert_eq!(meta.weight, 400);
        assert!(!meta.italic);
    }

    #[test]
    fn rejects_corrupt_truncated_tables_and_path_traversal_ids() {
        let mut bad = vec![0x00, 0x01, 0x00, 0x00];
        bad.extend_from_slice(&100u16.to_be_bytes());
        let meta = extract_font_metadata(&hex_sha256(&bad), CustomFontFormat::Ttf, &bad, "SafeStem").unwrap();
        assert_eq!(meta.family, "SafeStem");
        assert_eq!(CustomFontFormat::from_magic(b"GIF89a"), None);
        assert!(!is_valid_font_id("../secret"));
        assert!(!is_valid_font_id("ABCDEF"));
    }

    #[test]
    fn import_list_dedup_read_and_delete_round_trip() {
        let temp_root = std::env::temp_dir().join(format!("qqmusic-custom-fonts-{}", Uuid::new_v4()));
        let src_dir = temp_root.join("src");
        let store_dir = temp_root.join("store");
        fs::create_dir_all(&src_dir).expect("create src dir");

        let ttf_path = src_dir.join("dream.ttf");
        let ttf_bytes = build_synthetic_ttf("Dream Sans", "梦境黑体", 500, false);
        fs::write(&ttf_path, &ttf_bytes).expect("write ttf");

        let bad_path = src_dir.join("fake.ttf");
        fs::write(&bad_path, b"not-a-font").expect("write bad");

        let service = CustomFontsService::new(store_dir);
        let first = service.import_paths(&[ttf_path.clone(), bad_path]).expect("import");
        assert_eq!(first.imported.len(), 1);
        assert_eq!(first.duplicate_count, 0);
        assert_eq!(first.failures.len(), 1);
        assert_eq!(first.failures[0].file_name, "fake.ttf");

        let id = first.imported[0].id.clone();
        assert!(is_valid_font_id(&id));

        let listed = service.list().expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].display_name, "梦境黑体");

        let dup = service.import_paths(&[ttf_path]).expect("dup import");
        assert_eq!(dup.imported.len(), 0);
        assert_eq!(dup.duplicate_count, 1);

        let read_back = service.read_bytes(&id).expect("read bytes");
        assert_eq!(read_back, ttf_bytes);
        assert_eq!(service.read_bytes("../evil"), Err(CustomFontError::InvalidId));

        assert!(service.delete(&id).expect("delete"));
        assert!(!service.delete(&id).expect("delete again"));
        assert!(service.list().expect("list empty").is_empty());

        let _ = fs::remove_dir_all(&temp_root);
    }

    #[cfg(windows)]
    #[test]
    fn custom_font_commands_are_scoped_to_local_main_window() {
        use tauri::ipc::Origin;

        let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let authority = context.runtime_authority_mut();
        let remote = Origin::Remote {
            url: "https://example.invalid/".parse().unwrap(),
        };

        for command in [
            "custom_fonts_list",
            "custom_fonts_import",
            "custom_font_bytes",
            "custom_font_delete",
        ] {
            assert!(
                authority
                    .resolve_access(command, "main", "main", &Origin::Local)
                    .is_some(),
                "{command} must be allowed for local main window"
            );
            assert!(
                authority
                    .resolve_access(command, "tray-menu", "tray-menu", &Origin::Local)
                    .is_none(),
                "{command} must be denied for tray-menu"
            );
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} must be denied for remote origins"
            );
        }
    }
}
