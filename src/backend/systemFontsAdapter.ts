export interface SystemFontFamily {
  readonly family: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly hasCjkName: boolean;
  readonly customId?: string;
  readonly source?: "system" | "imported";
  readonly format?: "ttf" | "otf" | "woff2" | "woff";
  readonly weight?: number;
  readonly italic?: boolean;
}

export interface CustomFontImportFailure {
  readonly fileName: string;
  readonly reason: string;
}

export interface CustomFontImportResult {
  readonly imported: readonly SystemFontFamily[];
  readonly duplicateCount: number;
  readonly failures: readonly CustomFontImportFailure[];
}

export interface SystemFontsResult {
  readonly source: "native" | "fallback" | "error";
  readonly fonts: readonly SystemFontFamily[];
  readonly errorMessage?: string;
}

export const SYSTEM_FONTS_COMMAND = "system_fonts_list" as const;
export const CUSTOM_FONTS_LIST_COMMAND = "custom_fonts_list" as const;
export const CUSTOM_FONTS_IMPORT_COMMAND = "custom_fonts_import" as const;
export const CUSTOM_FONT_BYTES_COMMAND = "custom_font_bytes" as const;
export const CUSTOM_FONT_DELETE_COMMAND = "custom_font_delete" as const;

const MAX_FONT_NAME_CHARS = 128;
const MAX_FONT_FILE_BYTES = 40 * 1024 * 1024;
const VALID_FORMATS = new Set(["ttf", "otf", "woff2", "woff"]);

export const WINDOWS_FALLBACK_FONTS: readonly SystemFontFamily[] = Object.freeze([
  { family: "Microsoft YaHei UI", displayName: "微软雅黑 UI", aliases: ["Microsoft YaHei UI"], hasCjkName: true },
  { family: "Microsoft YaHei", displayName: "微软雅黑", aliases: ["Microsoft YaHei"], hasCjkName: true },
  { family: "SimSun", displayName: "宋体", aliases: ["SimSun"], hasCjkName: true },
  { family: "NSimSun", displayName: "新宋体", aliases: ["NSimSun"], hasCjkName: true },
  { family: "SimHei", displayName: "黑体", aliases: ["SimHei"], hasCjkName: true },
  { family: "KaiTi", displayName: "楷体", aliases: ["KaiTi"], hasCjkName: true },
  { family: "FangSong", displayName: "仿宋", aliases: ["FangSong"], hasCjkName: true },
  { family: "DengXian", displayName: "等线", aliases: ["DengXian"], hasCjkName: true },
  { family: "Yu Gothic UI", displayName: "游ゴシック UI", aliases: ["Yu Gothic UI"], hasCjkName: true },
  { family: "Meiryo", displayName: "メイリオ", aliases: ["Meiryo"], hasCjkName: true },
  { family: "Malgun Gothic", displayName: "맑은 고딕", aliases: ["Malgun Gothic"], hasCjkName: true },
  { family: "Segoe UI", displayName: "Segoe UI", aliases: [], hasCjkName: false },
  { family: "Segoe UI Variable Display", displayName: "Segoe UI Variable Display", aliases: [], hasCjkName: false },
  { family: "Georgia", displayName: "Georgia", aliases: [], hasCjkName: false },
  { family: "Cambria", displayName: "Cambria", aliases: [], hasCjkName: false },
  { family: "Times New Roman", displayName: "Times New Roman", aliases: [], hasCjkName: false },
  { family: "Arial", displayName: "Arial", aliases: [], hasCjkName: false },
  { family: "Verdana", displayName: "Verdana", aliases: [], hasCjkName: false },
  { family: "Consolas", displayName: "Consolas", aliases: [], hasCjkName: false },
  { family: "Cascadia Mono", displayName: "Cascadia Mono", aliases: [], hasCjkName: false },
  { family: "Comic Sans MS", displayName: "Comic Sans MS", aliases: [], hasCjkName: false },
]);

let cachedPromise: Promise<SystemFontsResult> | null = null;
let cachedCustomPromise: Promise<readonly SystemFontFamily[]> | null = null;

// In-memory session store used only in browser preview / Vitest when Tauri IPC is absent.
const browserCustomFonts = new Map<string, { meta: SystemFontFamily; bytes: Uint8Array }>();

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function isNativeFontInstallAvailable(): boolean {
  return isTauriRuntime();
}

function isSafeRawFontName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_FONT_NAME_CHARS || trimmed.startsWith("@")) {
    return false;
  }
  return !/[\u0000-\u001F\u007F;{}\\"'<>]/.test(trimmed);
}

function containsCjkChar(value: string): boolean {
  return /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/.test(value);
}

function parseSystemFontFamily(raw: unknown): SystemFontFamily | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!isSafeRawFontName(record.family) || !isSafeRawFontName(record.displayName)) {
    return null;
  }
  const aliasesRaw = Array.isArray(record.aliases) ? record.aliases : [];
  const aliases: string[] = [];
  const seen = new Set<string>([record.displayName.trim().toLowerCase()]);
  for (const item of aliasesRaw) {
    if (!isSafeRawFontName(item)) continue;
    const trimmed = item.trim();
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      aliases.push(trimmed);
    }
  }
  return {
    family: record.family.trim(),
    displayName: record.displayName.trim(),
    aliases,
    hasCjkName: Boolean(record.hasCjkName),
    source: "system",
  };
}

function parseCustomFontMetadata(raw: unknown): SystemFontFamily | null {
  const base = parseSystemFontFamily(raw);
  if (!base) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || !/^[0-9a-f]{64}$/.test(record.id)) {
    return null;
  }
  const format =
    typeof record.format === "string" && VALID_FORMATS.has(record.format)
      ? (record.format as SystemFontFamily["format"])
      : undefined;
  const weight =
    typeof record.weight === "number" && Number.isFinite(record.weight)
      ? Math.max(100, Math.min(900, Math.round(record.weight)))
      : 400;
  return {
    ...base,
    customId: record.id,
    source: "imported",
    format,
    weight,
    italic: Boolean(record.italic),
  };
}

export function clearSystemFontsCache(): void {
  cachedPromise = null;
  cachedCustomPromise = null;
  browserCustomFonts.clear();
}

function invalidateFontCaches(): void {
  cachedPromise = null;
  cachedCustomPromise = null;
}

function mergeFonts(
  custom: readonly SystemFontFamily[],
  base: readonly SystemFontFamily[],
): readonly SystemFontFamily[] {
  if (custom.length === 0) return base;
  const merged: SystemFontFamily[] = [];
  const seenFamily = new Set<string>();
  for (const font of custom) {
    merged.push(font);
    seenFamily.add(font.family.toLowerCase());
  }
  for (const font of base) {
    if (!seenFamily.has(font.family.toLowerCase())) {
      merged.push(font);
    }
  }
  return merged;
}

export async function loadCustomFonts(options?: {
  readonly refresh?: boolean;
}): Promise<readonly SystemFontFamily[]> {
  const refresh = Boolean(options?.refresh);
  if (!refresh && cachedCustomPromise) {
    return cachedCustomPromise;
  }

  const request = (async (): Promise<readonly SystemFontFamily[]> => {
    if (!isTauriRuntime()) {
      return Array.from(browserCustomFonts.values(), (item) => item.meta);
    }
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const raw = await invoke(CUSTOM_FONTS_LIST_COMMAND);
      if (!Array.isArray(raw)) return [];
      const parsed: SystemFontFamily[] = [];
      for (const item of raw) {
        const entry = parseCustomFontMetadata(item);
        if (entry) parsed.push(entry);
      }
      return parsed;
    } catch {
      return [];
    }
  })();

  cachedCustomPromise = request;
  return request;
}

export async function loadSystemFonts(options?: {
  readonly refresh?: boolean;
}): Promise<SystemFontsResult> {
  const refresh = Boolean(options?.refresh);
  if (!refresh && cachedPromise) {
    return cachedPromise;
  }

  const request = (async (): Promise<SystemFontsResult> => {
    const customFonts = await loadCustomFonts({ refresh });
    if (!isTauriRuntime()) {
      return {
        source: "fallback",
        fonts: mergeFonts(customFonts, WINDOWS_FALLBACK_FONTS),
      };
    }

    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const raw = await invoke(SYSTEM_FONTS_COMMAND, { refresh });
      if (!Array.isArray(raw)) {
        throw new Error("invalid_font_list");
      }
      const parsed: SystemFontFamily[] = [];
      const seen = new Set<string>();
      for (const item of raw) {
        const entry = parseSystemFontFamily(item);
        if (!entry) continue;
        const key = entry.family.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          parsed.push(entry);
        }
      }
      if (parsed.length === 0) {
        return {
          source: "error",
          fonts: mergeFonts(customFonts, WINDOWS_FALLBACK_FONTS),
          errorMessage: "无法读取系统字体列表，已回退至常见预设字体",
        };
      }
      return {
        source: "native",
        fonts: mergeFonts(customFonts, parsed),
      };
    } catch {
      return {
        source: "error",
        fonts: mergeFonts(customFonts, WINDOWS_FALLBACK_FONTS),
        errorMessage: "无法读取系统字体列表，已回退至常见预设字体",
      };
    }
  })();

  cachedPromise = request;
  return request;
}

export async function importCustomFontsFromDialog(): Promise<CustomFontImportResult | null> {
  if (!isTauriRuntime()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  const raw = await invoke(CUSTOM_FONTS_IMPORT_COMMAND);
  if (raw === null || raw === undefined) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const importedRaw = Array.isArray(record.imported) ? record.imported : [];
  const imported = importedRaw
    .map(parseCustomFontMetadata)
    .filter((entry): entry is SystemFontFamily => entry !== null);
  const failuresRaw = Array.isArray(record.failures) ? record.failures : [];
  const failures: CustomFontImportFailure[] = failuresRaw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      fileName: typeof item.fileName === "string" ? item.fileName : "未知文件",
      reason: typeof item.reason === "string" ? item.reason : "导入失败",
    }));
  const duplicateCount =
    typeof record.duplicateCount === "number" && Number.isFinite(record.duplicateCount)
      ? Math.max(0, Math.floor(record.duplicateCount))
      : 0;
  invalidateFontCaches();
  return { imported, duplicateCount, failures };
}

function detectFontFormat(bytes: Uint8Array): SystemFontFamily["format"] | null {
  if (bytes.byteLength < 4) return null;
  const b0 = bytes[0]!;
  const b1 = bytes[1]!;
  const b2 = bytes[2]!;
  const b3 = bytes[3]!;
  if (
    (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) ||
    (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) // "true"
  ) {
    return "ttf";
  }
  if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) return "otf"; // "OTTO"
  if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x46) return "woff"; // "wOFF"
  if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x32) return "woff2"; // "wOF2"
  return null;
}

function lcidToLocale(lcid: number): string {
  switch (lcid) {
    case 0x0409:
      return "en-us";
    case 0x0804:
      return "zh-cn";
    case 0x0404:
      return "zh-tw";
    case 0x0c04:
      return "zh-hk";
    case 0x1004:
      return "zh-sg";
    case 0x0411:
      return "ja-jp";
    case 0x0412:
      return "ko-kr";
    default:
      return "und";
  }
}

function decodeUtf16Be(slice: Uint8Array): string {
  const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  let out = "";
  for (let i = 0; i + 1 < slice.byteLength; i += 2) {
    out += String.fromCharCode(view.getUint16(i, false));
  }
  return out;
}

function findSfntTable(bytes: Uint8Array, tag: string): { offset: number; length: number } | null {
  if (bytes.byteLength < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = view.getUint16(4, false);
  for (let i = 0; i < numTables; i += 1) {
    const entry = 12 + i * 16;
    if (entry + 16 > bytes.byteLength) return null;
    const entryTag = String.fromCharCode(
      bytes[entry]!,
      bytes[entry + 1]!,
      bytes[entry + 2]!,
      bytes[entry + 3]!,
    );
    if (entryTag === tag) {
      const offset = view.getUint32(entry + 8, false);
      const length = view.getUint32(entry + 12, false);
      if (offset + length <= bytes.byteLength) {
        return { offset, length };
      }
      return null;
    }
  }
  return null;
}

function parseBrowserFontMetadata(
  id: string,
  format: NonNullable<SystemFontFamily["format"]>,
  bytes: Uint8Array,
  fileName: string,
): SystemFontFamily {
  const localized: { locale: string; name: string }[] = [];
  let weight = 400;
  let italic = false;

  if (format === "ttf" || format === "otf") {
    const os2 = findSfntTable(bytes, "OS/2");
    if (os2) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (os2.length >= 6) {
        weight = Math.max(100, Math.min(900, view.getUint16(os2.offset + 4, false)));
      }
      if (os2.length >= 64) {
        italic = (view.getUint16(os2.offset + 62, false) & 0x0001) !== 0;
      }
    }

    const nameTable = findSfntTable(bytes, "name");
    if (nameTable && nameTable.length >= 6) {
      const table = bytes.subarray(nameTable.offset, nameTable.offset + nameTable.length);
      const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
      const count = view.getUint16(2, false);
      const storageBase = view.getUint16(4, false);
      const preferred16: { locale: string; name: string }[] = [];
      const fallback1: { locale: string; name: string }[] = [];

      for (let i = 0; i < count; i += 1) {
        const rec = 6 + i * 12;
        if (rec + 12 > table.byteLength) break;
        const platformId = view.getUint16(rec, false);
        const encodingId = view.getUint16(rec + 2, false);
        const languageId = view.getUint16(rec + 4, false);
        const nameId = view.getUint16(rec + 6, false);
        const len = view.getUint16(rec + 8, false);
        const offset = view.getUint16(rec + 10, false);
        if (nameId !== 1 && nameId !== 16) continue;
        const start = storageBase + offset;
        const end = start + len;
        if (end > table.byteLength) continue;
        const rawSlice = table.subarray(start, end);
        let locale = "und";
        let decoded = "";
        if (platformId === 3 && (encodingId === 0 || encodingId === 1 || encodingId === 10)) {
          locale = lcidToLocale(languageId);
          decoded = decodeUtf16Be(rawSlice);
        } else if (platformId === 0) {
          decoded = decodeUtf16Be(rawSlice);
        } else if (platformId === 1 && encodingId === 0) {
          locale = languageId === 0 ? "en-us" : "und";
          for (const b of rawSlice) {
            if (b === 0) break;
            decoded += b < 128 ? String.fromCharCode(b) : "?";
          }
        } else {
          continue;
        }
        const trimmed = decoded.trim();
        if (isSafeRawFontName(trimmed)) {
          if (nameId === 16) preferred16.push({ locale, name: trimmed });
          else fallback1.push({ locale, name: trimmed });
        }
      }
      localized.push(...(preferred16.length > 0 ? preferred16 : fallback1));
    }
  }

  const stem = fileName.replace(/\.[^.]+$/, "").trim();
  const fallbackName = isSafeRawFontName(stem) ? stem : "Custom Font";
  const family =
    localized.find((p) => p.locale === "en-us")?.name ??
    localized.find((p) => p.locale.startsWith("en"))?.name ??
    localized[0]?.name ??
    fallbackName;
  const displayName =
    localized.find((p) => p.locale === "zh-cn")?.name ??
    localized.find((p) => p.locale === "zh-sg")?.name ??
    localized.find((p) => p.locale === "zh-tw" || p.locale === "zh-hk")?.name ??
    localized.find((p) => p.locale === "ja-jp")?.name ??
    family;
  const aliases: string[] = [];
  const seen = new Set<string>([displayName.toLowerCase()]);
  for (const name of [family, ...localized.map((p) => p.name)]) {
    const key = name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      aliases.push(name);
    }
  }
  const hasCjkName =
    containsCjkChar(displayName) ||
    localized.some(
      (p) =>
        p.locale.startsWith("zh") ||
        p.locale.startsWith("ja") ||
        p.locale.startsWith("ko") ||
        containsCjkChar(p.name),
    );

  return {
    family,
    displayName,
    aliases,
    hasCjkName,
    customId: id,
    source: "imported",
    format,
    weight,
    italic,
  };
}

async function computeContentId(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle?.digest) {
    const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // Deterministic fallback hash for environments without Web Crypto.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    h1 = Math.imul(h1 ^ bytes[i]!, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ bytes[bytes.byteLength - 1 - i]!, 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).repeat(4);
}

export async function importCustomFontsFromFiles(
  files: readonly File[],
): Promise<CustomFontImportResult> {
  const imported: SystemFontFamily[] = [];
  let duplicateCount = 0;
  const failures: CustomFontImportFailure[] = [];

  for (const file of files) {
    if (file.size === 0 || file.size > MAX_FONT_FILE_BYTES) {
      failures.push({
        fileName: file.name,
        reason: file.size === 0 ? "字体文件为空" : "字体文件超过 40 MB 上限",
      });
      continue;
    }
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const format = detectFontFormat(bytes);
      if (!format) {
        failures.push({
          fileName: file.name,
          reason: "不支持的字体格式（仅支持 TTF/OTF/WOFF2/WOFF）",
        });
        continue;
      }
      const id = await computeContentId(bytes);
      if (browserCustomFonts.has(id)) {
        duplicateCount += 1;
        continue;
      }
      const meta = parseBrowserFontMetadata(id, format, bytes, file.name);
      browserCustomFonts.set(id, { meta, bytes });
      imported.push(meta);
    } catch {
      failures.push({
        fileName: file.name,
        reason: "读取字体文件失败",
      });
    }
  }

  invalidateFontCaches();
  return { imported, duplicateCount, failures };
}

export async function readCustomFontBytes(id: string): Promise<ArrayBuffer> {
  if (!/^[0-9a-f]{64}$/.test(id)) {
    throw new Error("invalid_font_id");
  }
  if (!isTauriRuntime()) {
    const entry = browserCustomFonts.get(id);
    if (!entry) throw new Error("font_not_found");
    return entry.bytes.slice().buffer;
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const raw = await invoke(CUSTOM_FONT_BYTES_COMMAND, { id });
  if (raw instanceof ArrayBuffer) return raw;
  if (raw instanceof Uint8Array) return raw.slice().buffer;
  if (Array.isArray(raw)) return Uint8Array.from(raw as number[]).buffer;
  throw new Error("invalid_font_bytes");
}

export async function deleteCustomFont(id: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(id)) {
    return false;
  }
  if (!isTauriRuntime()) {
    const deleted = browserCustomFonts.delete(id);
    invalidateFontCaches();
    return deleted;
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const deleted = Boolean(await invoke(CUSTOM_FONT_DELETE_COMMAND, { id }));
  invalidateFontCaches();
  return deleted;
}
