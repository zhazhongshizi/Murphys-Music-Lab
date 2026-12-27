import type { AppearancePreset, MaterialId, PresetId } from "./types";

/**
 * 20 immutable album-identity gradient cards.
 * Stop order (0%..100%) is preserved verbatim from the design specification.
 */
export const APPEARANCE_PRESETS: readonly AppearancePreset[] = Object.freeze([
  {
    id: "01",
    slug: "indigo-hour",
    name: "暮蓝时分",
    stops: ["#23284F", "#403D6E", "#826897", "#DBA29E", "#F4C99E"],
    defaultMaterialId: "hatching",
    recommendedTone: "dark",
  },
  {
    id: "02",
    slug: "cedar-smoke",
    name: "雪松烟",
    stops: ["#1E1A17", "#3A312A", "#685B50", "#A09487", "#CFC6BA"],
    defaultMaterialId: "flow-lines",
    recommendedTone: "light",
  },
  {
    id: "03",
    slug: "moon-haze",
    name: "月雾",
    stops: ["#3A404E", "#A19D98", "#E2D8C7", "#747883", "#232836"],
    defaultMaterialId: "film-grain",
    recommendedTone: "light",
  },
  {
    id: "04",
    slug: "kyoto-dusk",
    name: "京都暮色",
    stops: ["#0A1633", "#1E3D6E", "#8294A8", "#EBAE7E", "#E66C27"],
    defaultMaterialId: "digits",
    recommendedTone: "dark",
  },
  {
    id: "05",
    slug: "harbor-dawn",
    name: "港湾破晓",
    stops: ["#0F1A30", "#263953", "#62687C", "#B28887", "#D9AB9E"],
    defaultMaterialId: "ring-halftone",
    recommendedTone: "dark",
  },
  {
    id: "06",
    slug: "moss-light",
    name: "苔光",
    stops: ["#DFE3D3", "#A6B79C", "#5D765D", "#223225", "#090D0A"],
    defaultMaterialId: "engraving",
    recommendedTone: "dark",
  },
  {
    id: "07",
    slug: "yuzu-grove",
    name: "柚子林",
    stops: ["#F3EFD2", "#E9DEA1", "#CFC770", "#99A454", "#5B6E3B"],
    defaultMaterialId: "triangle-dots",
    recommendedTone: "light",
  },
  {
    id: "08",
    slug: "aurora-field",
    name: "极光原野",
    stops: ["#8AAEDB", "#9BC79F", "#487F48", "#0F271A", "#050807"],
    defaultMaterialId: "led-matrix",
    recommendedTone: "dark",
  },
  {
    id: "09",
    slug: "sage-horizon",
    name: "鼠尾草地平线",
    stops: ["#0E1A31", "#2B4872", "#7C9FC4", "#9DBB87", "#6F9658"],
    defaultMaterialId: "hex-dots",
    recommendedTone: "dark",
  },
  {
    id: "10",
    slug: "kelp-forest",
    name: "海藻森林",
    stops: ["#08130F", "#15332F", "#51664D", "#A5A36E", "#E3D7A4"],
    defaultMaterialId: "fluted-glass",
    recommendedTone: "dark",
  },
  {
    id: "11",
    slug: "low-tide",
    name: "低潮",
    stops: ["#C8D5C7", "#86B1AC", "#3E767E", "#173C4A", "#0A1A24"],
    defaultMaterialId: "wave-lines",
    recommendedTone: "dark",
  },
  {
    id: "12",
    slug: "fuji-morning",
    name: "富士清晨",
    stops: ["#F4EAE2", "#ECC8B8", "#C0B7BE", "#7989A7", "#3E5079"],
    defaultMaterialId: "contour-bands",
    recommendedTone: "light",
  },
  {
    id: "13",
    slug: "snow-country",
    name: "雪国",
    stops: ["#D6DADF", "#C7CDD4", "#9BA2AC", "#59606B", "#252A32"],
    defaultMaterialId: "ascii",
    recommendedTone: "light",
  },
  {
    id: "14",
    slug: "lantern-dusk",
    name: "灯火黄昏",
    stops: ["#28344F", "#65637A", "#C1AC9A", "#BDA6A3", "#8E939E"],
    defaultMaterialId: "braille",
    recommendedTone: "light",
  },
  {
    id: "15",
    slug: "tottori-dunes",
    name: "鸟取沙丘",
    stops: ["#1A2B4A", "#476285", "#B2B4AF", "#CCA371", "#A9733F"],
    defaultMaterialId: "mezzotint",
    recommendedTone: "dark",
  },
  {
    id: "16",
    slug: "autumn-ridge",
    name: "秋岭",
    stops: ["#24160F", "#5D2E1C", "#A45631", "#D38D5C", "#EAC08C"],
    defaultMaterialId: "diamond-dots",
    recommendedTone: "dark",
  },
  {
    id: "17",
    slug: "persimmon-haze",
    name: "柿色薄雾",
    stops: ["#C4CCD3", "#D3BEB8", "#E0A68F", "#E28058", "#D45530"],
    defaultMaterialId: "bayer-dither",
    recommendedTone: "light",
  },
  {
    id: "18",
    slug: "plum-ember",
    name: "梅烬",
    stops: ["#2A0E16", "#8F302B", "#BB866C", "#8CBBC4", "#D8D3DC"],
    defaultMaterialId: "pixel-dither",
    recommendedTone: "dark",
  },
  {
    id: "19",
    slug: "shrine-gate",
    name: "朱门",
    stops: ["#10121E", "#2D1827", "#7C2D32", "#C57B71", "#E2D3CE"],
    defaultMaterialId: "crt-scanlines",
    recommendedTone: "dark",
  },
  {
    id: "20",
    slug: "red-horizon",
    name: "绯红地平线",
    stops: ["#0C0B0C", "#7A2621", "#D7585E", "#EEB0BD", "#C2C6CD"],
    defaultMaterialId: "halftone",
    recommendedTone: "dark",
  },
]);

export const DEFAULT_PRESET_ID: PresetId = "11";

const PRESET_BY_ID = new Map<string, AppearancePreset>(
  APPEARANCE_PRESETS.map((preset) => [preset.id, preset]),
);

const PRESET_BY_MATERIAL = new Map<MaterialId, AppearancePreset>(
  APPEARANCE_PRESETS.map((preset) => [preset.defaultMaterialId, preset]),
);

export function isValidPresetId(value: unknown): value is PresetId {
  return typeof value === "string" && PRESET_BY_ID.has(value);
}

export function getPresetById(id: string | null | undefined): AppearancePreset {
  if (id && PRESET_BY_ID.has(id)) {
    return PRESET_BY_ID.get(id)!;
  }
  return PRESET_BY_ID.get(DEFAULT_PRESET_ID)!;
}

export function findPresetById(id: string | null | undefined): AppearancePreset | undefined {
  return id ? PRESET_BY_ID.get(id) : undefined;
}

export function getPresetForMaterial(materialId: MaterialId): AppearancePreset | undefined {
  return PRESET_BY_MATERIAL.get(materialId);
}
