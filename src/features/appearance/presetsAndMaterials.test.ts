import { describe, expect, it } from "vitest";
import {
  clearMaterialTileCache,
  getMaterialById,
  getMaterialTileBackground,
  isValidMaterialId,
  MATERIAL_SOURCE_ATTRIBUTION,
  MATERIAL_SPECS,
} from "./materials";
import {
  APPEARANCE_PRESETS,
  DEFAULT_PRESET_ID,
  findPresetById,
  getPresetById,
  isValidPresetId,
} from "./presets";

describe("A1 色卡与静态材质数据契约", () => {
  it("包含 20 张色卡、100 个合规六位十六进制色标且保留原始方向", () => {
    expect(APPEARANCE_PRESETS).toHaveLength(20);
    const ids = new Set(APPEARANCE_PRESETS.map((p) => p.id));
    const slugs = new Set(APPEARANCE_PRESETS.map((p) => p.slug));
    expect(ids.size).toBe(20);
    expect(slugs.size).toBe(20);

    for (const preset of APPEARANCE_PRESETS) {
      expect(preset.stops).toHaveLength(5);
      for (const hex of preset.stops) {
        expect(hex).toMatch(/^#[0-9A-F]{6}$/);
      }
      expect(isValidMaterialId(preset.defaultMaterialId)).toBe(true);
    }

    // Preserve original directional stops (must not sort by luminance)
    const moonHaze = getPresetById("03");
    expect(moonHaze.stops).toEqual(["#3A404E", "#A19D98", "#E2D8C7", "#747883", "#232836"]);

    const lowTide = getPresetById("11");
    expect(lowTide.stops).toEqual(["#C8D5C7", "#86B1AC", "#3E767E", "#173C4A", "#0A1A24"]);

    const plumEmber = getPresetById("18");
    expect(plumEmber.stops).toEqual(["#2A0E16", "#8F302B", "#BB866C", "#8CBBC4", "#D8D3DC"]);

    expect(isValidPresetId("11")).toBe(true);
    expect(isValidPresetId("99")).toBe(false);
    expect(findPresetById("unknown")).toBeUndefined();
    expect(getPresetById("unknown").id).toBe(DEFAULT_PRESET_ID);
  });

  it("包含 20 种唯一 ID 的静态材质，按需生成且对非法 ID 安全回退", () => {
    clearMaterialTileCache();
    expect(MATERIAL_SPECS).toHaveLength(20);
    const matIds = new Set(MATERIAL_SPECS.map((m) => m.id));
    expect(matIds.size).toBe(20);
    expect(MATERIAL_SOURCE_ATTRIBUTION).toContain("@heydamir");

    for (const mat of MATERIAL_SPECS) {
      const darkTile = getMaterialTileBackground(mat.id, "dark");
      const lightTile = getMaterialTileBackground(mat.id, "light");
      expect(darkTile).toContain("data:image/svg+xml");
      expect(lightTile).toContain("data:image/svg+xml");
      expect(darkTile).toContain(`${mat.tileSize}px ${mat.tileSize}px repeat`);
      // Repeated calls hit deterministic cache
      expect(getMaterialTileBackground(mat.id, "dark")).toBe(darkTile);
    }

    expect(getMaterialById("nonexistent").id).toBe("wave-lines");
  });
});
