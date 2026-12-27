import type { TimedLyricWord } from "../../contracts/lyrics";
import type { LyricLine } from "../player/fixtures";
import {
  coverToneFromLuminance,
  derivePaletteFromAccent,
  relativeLuminance,
  type CoverAnalysisState,
  type CoverPalette,
} from "../stage/coverPalette";
import { parseHex } from "./colorMath";
import { extractMonetCoverSeed } from "./monetEngine";
import type { MonetCoverSeed, RgbTuple } from "./types";

export interface ColorLabSampleAlbum {
  readonly id: string;
  readonly index: number;
  readonly title: string;
  readonly subtitle: string;
  readonly artist: string;
  readonly album: string;
  readonly primaryHex: string;
  readonly accentHex: string;
  readonly averageHex: string;
  readonly primaryRaw: RgbTuple;
  readonly accentRaw: RgbTuple;
  readonly averageRgb: RgbTuple;
  readonly coverPalette: CoverPalette;
  readonly coverAnalysis: CoverAnalysisState;
  readonly durationMs: number;
  readonly defaultPositionMs: number;
  readonly lyrics: readonly LyricLine[];
}

function buildTimedLine(
  atMs: number,
  endMs: number,
  segments: readonly string[],
  translation: string,
  romanized: string,
): LyricLine {
  const count = segments.length;
  const span = Math.max(1_000, endMs - atMs - 800);
  const step = Math.round(span / Math.max(1, count));
  const words: TimedLyricWord[] = segments.map((text, idx) => ({
    text,
    atMs: atMs + idx * step,
    durationMs: Math.max(240, idx === count - 1 ? endMs - (atMs + idx * step) - 400 : step),
  }));
  return {
    atMs,
    endMs,
    original: segments.join(""),
    words,
    translation,
    romanized,
  };
}

interface RawSampleDef {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly artist: string;
  readonly primaryHex: string;
  readonly accentHex: string;
  readonly averageHex: string;
  readonly lines: readonly [
    string,
    readonly [readonly string[], string, string],
    readonly [readonly string[], string, string],
    string,
    string,
  ];
}

const RAW_SAMPLES: readonly RawSampleDef[] = [
  {
    id: "sample-tide",
    title: "潮汐以北",
    subtitle: "NORTH OF TIDE",
    artist: "海风唱片",
    primaryHex: "#326D79",
    accentHex: "#93BFB4",
    averageHex: "#487F85",
    lines: [
      "风吹过蓝色的海面，远处的雾灯轻晃",
      [
        ["我", "听", "见", "潮", "汐", "缓", "缓", "靠", "岸"],
        "I hear the slow tide drawing near the shore",
        "wǒ tīng jiàn cháo xī huǎn huǎn kào àn",
      ],
      [
        ["一", "盏", "灯", "留", "在", "无", "声", "的", "远", "方"],
        "A single lantern remains in the quiet distance",
        "yī zhǎn dēng liú zài wú shēng de yuǎn fāng",
      ],
      "盐粒在礁石上写下昨夜的回信",
      "天亮之前，我们把海风折进唱片封套",
    ],
  },
  {
    id: "sample-dusk",
    title: "电车向晚",
    subtitle: "LAST LIGHT",
    artist: "暮色电台",
    primaryHex: "#1B3968",
    accentHex: "#EF985B",
    averageHex: "#756F7B",
    lines: [
      "天色落在玻璃两面，站台渐渐亮起",
      [
        ["穿", "过", "暮", "色", "的", "最", "后", "一", "班", "车"],
        "The final tram glides through the amber dusk",
        "chuān guò mù sè de zuì hòu yī bān chē",
      ],
      [
        ["载", "着", "一", "座", "城", "市", "轻", "轻", "的", "回", "声"],
        "Carrying the soft echoes of a resting city",
        "zài zhe yī zuò chéng shì qīng qīng de huí shēng",
      ],
      "晚霞把铁轨染成温暖的旧铜色",
      "下一站之前，请先听完这一小节",
    ],
  },
  {
    id: "sample-grove",
    title: "松间来信",
    subtitle: "IN THE GROVE",
    artist: "山谷信使",
    primaryHex: "#537258",
    accentHex: "#B1BB9D",
    averageHex: "#647963",
    lines: [
      "每一步都比风更慢，苔痕收拢清晨的露",
      [
        ["把", "叶", "脉", "里", "的", "光", "寄", "给", "你"],
        "Sending you the light gathered inside the leaves",
        "bǎ yè mài lǐ de guāng jì gěi nǐ",
      ],
      [
        ["直", "到", "安", "静", "的", "山", "谷", "轻", "声", "回", "信"],
        "Until the quiet valley writes softly back",
        "zhí dào ān jìng de shān gǔ qīng shēng huí xìn",
      ],
      "松针在窗台铺开一张绿色的五线谱",
      "风停下来，刚好停在副歌的第一拍",
    ],
  },
  {
    id: "sample-snow",
    title: "雪线以外",
    subtitle: "WINTER INDEX",
    artist: "冬日索引",
    primaryHex: "#C8CBCD",
    accentHex: "#626569",
    averageHex: "#C1C4C7",
    lines: [
      "窗上一层浅浅的白，时间变得很轻",
      [
        ["我", "们", "走", "过", "无", "声", "的", "雪", "原"],
        "We walked across the silent field of snow",
        "wǒ men zǒu guò wú shēng de xuě yuán",
      ],
      [
        ["只", "留", "下", "并", "排", "渐", "远", "的", "脚", "印"],
        "Leaving only two quiet rows of footprints",
        "zhǐ liú xià bìng pái jiàn yuǎn de jiǎo yìn",
      ],
      "远处屋檐亮起极淡的铅灰色微光",
      "等春天翻页，雪会记住今天的旋律",
    ],
  },
  {
    id: "sample-gate",
    title: "山门入夜",
    subtitle: "CRIMSON GATE",
    artist: "红檐乐队",
    primaryHex: "#772D3B",
    accentHex: "#C68379",
    averageHex: "#704647",
    lines: [
      "夜色在山门外停留，木格窗透出暖意",
      [
        ["晚", "风", "沿", "着", "石", "阶", "缓", "缓", "向", "上", "走"],
        "Evening wind climbs slowly along the stone steps",
        "wǎn fēng yán zhe shí jiē huǎn huǎn xiàng shàng zǒu",
      ],
      [
        ["灯", "火", "散", "落", "在", "微", "凉", "的", "衣", "袖"],
        "Lantern light scatters across the cool sleeves",
        "dēng huǒ sàn luò zài wēi liáng de yī xiù",
      ],
      "钟声穿过朱红檐角，沉进深色的云",
      "余音未散，这一面黑胶刚好转到尾声",
    ],
  },
];

function buildSampleMonetSeed(
  primaryRaw: RgbTuple,
  accentRaw: RgbTuple,
  averageRgb: RgbTuple,
): MonetCoverSeed {
  // Deterministic 32×32 representative grid mirroring each sample sleeve's primary/accent/average balance.
  // Because identical pixels deduplicate in QuantizerWsmeans, this runs in <0.5ms and exercises
  // the real official MCU QuantizerCelebi + Score + gray-guard pipeline (including Snow Country gray protection).
  const total = 1024;
  const rgba = new Uint8ClampedArray(total * 4);
  const primaryCount = Math.round(total * 0.56);
  const accentCount = Math.round(total * 0.26);
  for (let i = 0; i < total; i += 1) {
    const rgb =
      i < primaryCount
        ? primaryRaw
        : i < primaryCount + accentCount
          ? accentRaw
          : averageRgb;
    const off = i * 4;
    rgba[off] = rgb[0];
    rgba[off + 1] = rgb[1];
    rgba[off + 2] = rgb[2];
    rgba[off + 3] = 255;
  }
  return extractMonetCoverSeed(rgba);
}

export const COLOR_LAB_SAMPLE_ALBUMS: readonly ColorLabSampleAlbum[] = Object.freeze(
  RAW_SAMPLES.map((def, index) => {
    const primaryRaw = parseHex(def.primaryHex) ?? [50, 109, 121];
    const accentRaw = parseHex(def.accentHex) ?? [147, 191, 180];
    const averageRgb = parseHex(def.averageHex) ?? [72, 127, 133];
    const avgLum = relativeLuminance(averageRgb[0], averageRgb[1], averageRgb[2]);
    const primaryLum = relativeLuminance(primaryRaw[0], primaryRaw[1], primaryRaw[2]);
    const tone = coverToneFromLuminance(avgLum, primaryLum);
    const basePalette = derivePaletteFromAccent(def.primaryHex);
    const coverPalette: CoverPalette = {
      ...basePalette,
      tone,
    };
    const monetSeed = buildSampleMonetSeed(primaryRaw, accentRaw, averageRgb);
    const coverAnalysis: CoverAnalysisState = {
      kind: "image",
      analysis: {
        source: "image",
        key: def.id,
        primaryRaw,
        accentRaw,
        averageRgb,
        tone,
        primaryCoverage: 0.62,
        accentCoverage: 0.24,
        monetSeed,
      },
    };
    const lyrics: readonly LyricLine[] = [
      { atMs: 0, endMs: 28_000, original: def.lines[0] },
      buildTimedLine(30_000, 66_000, def.lines[1][0], def.lines[1][1], def.lines[1][2]),
      buildTimedLine(68_000, 108_000, def.lines[2][0], def.lines[2][1], def.lines[2][2]),
      { atMs: 112_000, endMs: 146_000, original: def.lines[3] },
      { atMs: 148_000, endMs: 180_000, original: def.lines[4] },
    ];
    return {
      id: def.id,
      index,
      title: def.title,
      subtitle: def.subtitle,
      artist: def.artist,
      album: def.title,
      primaryHex: def.primaryHex,
      accentHex: def.accentHex,
      averageHex: def.averageHex,
      primaryRaw,
      accentRaw,
      averageRgb,
      coverPalette,
      coverAnalysis,
      durationMs: 180_000,
      // Land ~55% through line 2 so word-level sweep / wash highlight is immediately legible.
      defaultPositionMs: 49_500,
      lyrics,
    };
  }),
);
