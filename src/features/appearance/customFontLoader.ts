import {
  loadCustomFonts,
  readCustomFontBytes,
  type SystemFontFamily,
} from "../../backend/systemFontsAdapter";
import { isDefaultLyricFonts, sanitizeFontFamilyName } from "./lyricFonts";
import type { LyricFontPreferences } from "./types";

const loadedFaces = new Map<string, FontFace>();
const pendingLoads = new Map<string, Promise<boolean>>();

function canUseFontFaceApi(): boolean {
  return (
    typeof FontFace !== "undefined" &&
    typeof document !== "undefined" &&
    "fonts" in document &&
    Boolean(document.fonts)
  );
}

export function clearLoadedCustomFonts(): void {
  if (typeof document !== "undefined" && "fonts" in document && document.fonts) {
    for (const face of loadedFaces.values()) {
      try {
        document.fonts.delete(face);
      } catch {
        // Ignore deletion errors in synthetic environments.
      }
    }
  }
  loadedFaces.clear();
  pendingLoads.clear();
}

export function unloadCustomFont(customId: string): void {
  const face = loadedFaces.get(customId);
  if (face && typeof document !== "undefined" && "fonts" in document && document.fonts) {
    try {
      document.fonts.delete(face);
    } catch {
      // Ignore deletion errors.
    }
  }
  loadedFaces.delete(customId);
  pendingLoads.delete(customId);
}

export async function ensureCustomFontLoaded(
  font: SystemFontFamily,
  catalog?: readonly SystemFontFamily[],
): Promise<boolean> {
  const customId = font.customId;
  if (!customId) return true;
  if (loadedFaces.has(customId)) return true;
  if (!canUseFontFaceApi()) return false;

  const inflight = pendingLoads.get(customId);
  if (inflight) return inflight;

  const safeFamily = sanitizeFontFamilyName(font.family);
  if (!safeFamily) return false;

  const sameFamilyCount = catalog
    ? catalog.filter(
        (item) =>
          item.source === "imported" &&
          item.family.toLowerCase() === font.family.toLowerCase(),
      ).length
    : 1;

  const descriptors: FontFaceDescriptors = {
    // Allow single-file custom fonts to render cleanly under font-weight 650/700 with font-synthesis: none.
    weight: sameFamilyCount <= 1 ? "100 900" : String(font.weight ?? 400),
    style: font.italic ? "italic" : "normal",
  };

  const task: Promise<boolean> = Promise.resolve().then(async () => {
    try {
      const bytes = await readCustomFontBytes(customId);
      const face = new FontFace(safeFamily, bytes, descriptors);
      await face.load();
      // A removal or a newer import can supersede this load while the file decodes.
      if (pendingLoads.get(customId) !== task) return false;
      if (!loadedFaces.has(customId)) {
        document.fonts.add(face);
        loadedFaces.set(customId, face);
      }
      return true;
    } catch {
      return false;
    } finally {
      if (pendingLoads.get(customId) === task) pendingLoads.delete(customId);
    }
  });

  pendingLoads.set(customId, task);
  return task;
}

export async function ensureCommittedCustomFontsLoaded(
  lyricFonts: LyricFontPreferences,
): Promise<void> {
  if (isDefaultLyricFonts(lyricFonts)) {
    return;
  }

  const wanted = new Set<string>();
  const add = (value: string | null | undefined) => {
    const safe = sanitizeFontFamilyName(value);
    if (safe) wanted.add(safe.toLowerCase());
  };

  add(lyricFonts.original);
  if (lyricFonts.translation.mode === "custom") {
    add(lyricFonts.translation.family);
  }
  if (lyricFonts.romanized.mode === "custom") {
    add(lyricFonts.romanized.family);
  }
  if (wanted.size === 0) return;

  const customFonts = await loadCustomFonts();
  if (customFonts.length === 0) return;

  const matches = customFonts.filter(
    (font) =>
      wanted.has(font.family.toLowerCase()) ||
      wanted.has(font.displayName.toLowerCase()) ||
      font.aliases.some((alias) => wanted.has(alias.toLowerCase())),
  );

  await Promise.all(matches.map((font) => ensureCustomFontLoaded(font, customFonts)));
}
