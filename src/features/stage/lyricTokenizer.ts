import type { TimedLyricWord } from "../../contracts/lyrics";

export interface RenderableLyricToken {
  readonly index: number;
  readonly text: string;
  readonly atMs: number;
  readonly durationMs: number;
  /** Soft-edge gradient feather width percentage (wider on single glyphs, tighter on long words). */
  readonly featherPct: number;
  readonly isWhitespaceOnly: boolean;
}

export interface LyricWrapGroup {
  /** Contiguous Latin/ASCII word fragments stay inside one inline-block wrap group to prevent mid-word breaks. */
  readonly unbreakable: boolean;
  readonly tokens: readonly RenderableLyricToken[];
}

const CJK_OR_SPACE_BOUNDARY = /[\s\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

function computeFeatherPct(text: string): number {
  const trimmedLen = [...text.trim()].length;
  if (trimmedLen <= 1) return 18;
  if (trimmedLen === 2) return 13;
  if (trimmedLen <= 4) return 10;
  return 7;
}

function isPureAsciiWordFragment(text: string): boolean {
  if (!text || text.trim().length === 0) return false;
  return !CJK_OR_SPACE_BOUNDARY.test(text);
}

/**
 * Groups word-timed tokens so CJK characters wrap naturally per character while
 * multi-syllable Latin/English words (e.g. `Yo` + `ru` + `shi` + `ka`) never wrap mid-word.
 */
export function groupLyricWordsForLayout(words: readonly TimedLyricWord[]): readonly LyricWrapGroup[] {
  if (words.length === 0) return [];
  const groups: LyricWrapGroup[] = [];
  let pendingAscii: RenderableLyricToken[] = [];

  const flushAscii = () => {
    if (pendingAscii.length === 0) return;
    groups.push({
      unbreakable: pendingAscii.length > 1,
      tokens: pendingAscii,
    });
    pendingAscii = [];
  };

  words.forEach((word, index) => {
    const isWhitespaceOnly = word.text.trim().length === 0;
    const token: RenderableLyricToken = {
      index,
      text: word.text,
      atMs: word.atMs,
      durationMs: word.durationMs,
      featherPct: isWhitespaceOnly ? 0 : computeFeatherPct(word.text),
      isWhitespaceOnly,
    };

    if (isPureAsciiWordFragment(word.text)) {
      pendingAscii.push(token);
      if (/\s$/u.test(word.text)) {
        flushAscii();
      }
      return;
    }

    flushAscii();
    groups.push({ unbreakable: false, tokens: [token] });
  });

  flushAscii();
  return groups;
}
