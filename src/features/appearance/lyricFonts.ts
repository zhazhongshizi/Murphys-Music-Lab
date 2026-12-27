import type { CSSProperties } from "react";
import type { SystemFontFamily } from "../../backend/systemFontsAdapter";
import type {
  AppearanceV1,
  LyricFontPreferences,
  LyricSubFontMode,
  LyricSubFontSelection,
} from "./types";

export const DEFAULT_LYRIC_FONT_PREFERENCES: LyricFontPreferences = Object.freeze({
  original: null,
  translation: Object.freeze({ mode: "default" }),
  romanized: Object.freeze({ mode: "default" }),
});

export const LYRIC_FALLBACK_STACK =
  '"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "Yu Gothic UI", "Meiryo", "Malgun Gothic", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif';

const MAX_FONT_NAME_CHARS = 128;
const INVALID_FONT_CHARS_RE = /[\u0000-\u001F\u007F;{}\\"'<>]/;
const CSS_RESERVED_KEYWORDS = new Set([
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "default",
  "none",
]);
const VALID_SUB_MODES = new Set<LyricSubFontMode>(["default", "follow", "custom"]);

export interface ResolvedLyricFonts {
  readonly style: CSSProperties;
  readonly fontKey: string;
  readonly hasCustomFont: boolean;
}

export interface MissingLyricFontEntry {
  readonly slot: "original" | "translation" | "romanized";
  readonly label: string;
  readonly family: string;
}

export function sanitizeFontFamilyName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_FONT_NAME_CHARS) return null;
  if (trimmed.startsWith("@")) return null;
  if (INVALID_FONT_CHARS_RE.test(trimmed)) return null;
  if (CSS_RESERVED_KEYWORDS.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

function parseSubSelection(raw: unknown): LyricSubFontSelection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { mode: "default" };
  }
  const record = raw as Record<string, unknown>;
  const mode: LyricSubFontMode =
    typeof record.mode === "string" && VALID_SUB_MODES.has(record.mode as LyricSubFontMode)
      ? (record.mode as LyricSubFontMode)
      : "default";

  if (mode === "custom") {
    const family = sanitizeFontFamilyName(record.family);
    if (!family) return { mode: "default" };
    return { mode: "custom", family };
  }
  return { mode };
}

export function isDefaultLyricFonts(fonts: LyricFontPreferences | undefined): boolean {
  if (!fonts) return true;
  return (
    fonts.original === null &&
    fonts.translation.mode === "default" &&
    fonts.romanized.mode === "default"
  );
}

export function parseLyricFontPreferences(raw: unknown): LyricFontPreferences | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const original = sanitizeFontFamilyName(record.original);
  const translation = parseSubSelection(record.translation);
  const romanized = parseSubSelection(record.romanized);

  const parsed: LyricFontPreferences = {
    original,
    translation,
    romanized,
  };
  return isDefaultLyricFonts(parsed) ? undefined : parsed;
}

export function getLyricFonts(prefs: AppearanceV1): LyricFontPreferences {
  return prefs.lyricFonts ?? DEFAULT_LYRIC_FONT_PREFERENCES;
}

export function withLyricFonts(
  prefs: AppearanceV1,
  nextFonts: LyricFontPreferences | undefined,
): AppearanceV1 {
  const { lyricFonts: _drop, ...rest } = prefs;
  if (!nextFonts || isDefaultLyricFonts(nextFonts)) {
    return rest;
  }
  return {
    ...rest,
    lyricFonts: nextFonts,
  };
}

export function stripLyricFonts(prefs: AppearanceV1): AppearanceV1 {
  if (!prefs.lyricFonts) return prefs;
  const { lyricFonts: _drop, ...rest } = prefs;
  return rest;
}

export function buildLyricFontStack(family: string): string {
  const safe = sanitizeFontFamilyName(family);
  if (!safe) return LYRIC_FALLBACK_STACK;
  return `"${safe}", ${LYRIC_FALLBACK_STACK}`;
}

export function resolveLyricFontStyle(lyricFonts: LyricFontPreferences): ResolvedLyricFonts {
  const vars: Record<string, string> = {};
  const original = sanitizeFontFamilyName(lyricFonts.original);

  if (original) {
    vars["--lyric-font-original"] = buildLyricFontStack(original);
  }

  if (lyricFonts.translation.mode === "custom") {
    const family = sanitizeFontFamilyName(lyricFonts.translation.family);
    if (family) {
      vars["--lyric-font-translation"] = buildLyricFontStack(family);
    }
  } else if (lyricFonts.translation.mode === "follow" && original) {
    vars["--lyric-font-translation"] = buildLyricFontStack(original);
  }

  if (lyricFonts.romanized.mode === "custom") {
    const family = sanitizeFontFamilyName(lyricFonts.romanized.family);
    if (family) {
      vars["--lyric-font-romanized"] = buildLyricFontStack(family);
    }
  } else if (lyricFonts.romanized.mode === "follow") {
    vars["--lyric-font-romanized"] = original
      ? buildLyricFontStack(original)
      : 'var(--font-body, "Segoe UI", "Microsoft YaHei UI", sans-serif)';
  }

  const hasCustomFont = !isDefaultLyricFonts(lyricFonts);
  const fontKey = hasCustomFont
    ? JSON.stringify([
        original ?? "",
        lyricFonts.translation.mode,
        lyricFonts.translation.mode === "custom" ? (sanitizeFontFamilyName(lyricFonts.translation.family) ?? "") : "",
        lyricFonts.romanized.mode,
        lyricFonts.romanized.mode === "custom" ? (sanitizeFontFamilyName(lyricFonts.romanized.family) ?? "") : "",
      ])
    : "";

  return {
    style: vars as CSSProperties,
    fontKey,
    hasCustomFont,
  };
}

export function findFontEntry(
  family: string | null | undefined,
  fonts: readonly SystemFontFamily[],
): SystemFontFamily | null {
  const safe = sanitizeFontFamilyName(family);
  if (!safe) return null;
  const target = safe.toLowerCase();
  for (const font of fonts) {
    if (font.family.toLowerCase() === target || font.displayName.toLowerCase() === target) {
      return font;
    }
    if (font.aliases.some((alias) => alias.toLowerCase() === target)) {
      return font;
    }
  }
  return null;
}

export function findMissingLyricFonts(
  lyricFonts: LyricFontPreferences,
  fonts: readonly SystemFontFamily[],
): readonly MissingLyricFontEntry[] {
  if (fonts.length === 0) return [];
  const missing: MissingLyricFontEntry[] = [];
  const seen = new Set<string>();

  const check = (
    slot: MissingLyricFontEntry["slot"],
    label: string,
    family: string | null | undefined,
  ) => {
    const safe = sanitizeFontFamilyName(family);
    if (!safe) return;
    if (!findFontEntry(safe, fonts)) {
      const key = `${slot}:${safe.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        missing.push({ slot, label, family: safe });
      }
    }
  };

  check("original", "原文", lyricFonts.original);
  if (lyricFonts.translation.mode === "custom") {
    check("translation", "译文", lyricFonts.translation.family);
  }
  if (lyricFonts.romanized.mode === "custom") {
    check("romanized", "罗马音", lyricFonts.romanized.family);
  }
  return missing;
}

function scoreFontMatch(font: SystemFontFamily, tokens: readonly string[]): number {
  const names = [font.displayName, font.family, ...font.aliases].map((name) => name.toLowerCase());
  let total = 0;

  for (const token of tokens) {
    let best = -1;
    for (let i = 0; i < names.length; i += 1) {
      const candidate = names[i]!;
      const idx = candidate.indexOf(token);
      if (idx === -1) continue;
      let score = 10;
      if (candidate === token) score = 100;
      else if (idx === 0) score = 60;
      else if (candidate.includes(` ${token}`)) score = 35;
      // Slight preference for primary displayName/family matches
      if (i === 0) score += 4;
      else if (i === 1) score += 2;
      if (score > best) best = score;
    }
    if (best < 0) return -1;
    total += best;
  }
  return total;
}

export function searchSystemFonts(
  fonts: readonly SystemFontFamily[],
  query: string,
): readonly SystemFontFamily[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return fonts;
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return fonts;

  const ranked: { font: SystemFontFamily; score: number }[] = [];
  for (const font of fonts) {
    const score = scoreFontMatch(font, tokens);
    if (score >= 0) {
      ranked.push({ font, score });
    }
  }
  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.font.displayName.localeCompare(b.font.displayName, "zh-Hans-CN");
  });
  return ranked.map((item) => item.font);
}

export function formatFontLabel(
  family: string | null | undefined,
  fonts: readonly SystemFontFamily[],
  defaultLabel: string,
): string {
  const safe = sanitizeFontFamilyName(family);
  if (!safe) return defaultLabel;
  return findFontEntry(safe, fonts)?.displayName ?? safe;
}
