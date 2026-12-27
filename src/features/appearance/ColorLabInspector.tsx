import { useId } from "react";
import type { SystemFontFamily, SystemFontsResult } from "../../backend/systemFontsAdapter";
import { getMonetStyle } from "./appearancePreferences";
import {
  ColorLabFontSection,
  type FontInstallNotice,
  type FontPreviewState,
} from "./ColorLabFontSection";
import { getLyricFonts } from "./lyricFonts";
import { MATERIAL_SOURCE_ATTRIBUTION, MATERIAL_SPECS, getMaterialById } from "./materials";
import { getMonetStyleMeta, MONET_STYLE_OPTIONS } from "./monetEngine";
import { APPEARANCE_PRESETS, getPresetById } from "./presets";
import type { ResolvedAppearance } from "./resolveAppearance";
import type {
  AppearanceMode,
  AppearancePreset,
  AppearanceV1,
  Five,
  LyricColorSource,
  LyricFontPreferences,
  MaterialId,
  MaterialStrength,
  PresetId,
  StageTonePreference,
  Stroke,
} from "./types";

export interface ColorLabInspectorProps {
  readonly draft: AppearanceV1;
  readonly effectiveMaterial?: AppearanceV1["material"];
  readonly resolved: ResolvedAppearance;
  readonly draftMonetSmartPreset?: AppearancePreset | null;
  readonly scene: "stage" | "immersive" | "rhine";
  readonly hoveredPreset: AppearancePreset | null;
  readonly comparingOriginal: boolean;
  readonly displayStops: Five;
  readonly inert?: boolean;
  readonly fontsResult: SystemFontsResult;
  readonly fontsLoading: boolean;
  readonly installingFonts: boolean;
  readonly installNotice: FontInstallNotice | null;
  readonly fontPickerCloseSignal: number;
  readonly onUpdateDraft: (updater: (prev: AppearanceV1) => AppearanceV1) => void;
  readonly onUpdateFonts: (next: LyricFontPreferences) => void;
  readonly onPreviewFont: (preview: FontPreviewState | null) => void;
  readonly onRefreshFonts: () => void;
  readonly onInstallFonts: (slot: FontPreviewState["slot"]) => void;
  readonly onInstallBrowserFiles: (
    files: FileList | null,
    slot: FontPreviewState["slot"],
  ) => void;
  readonly onDeleteCustomFont: (font: SystemFontFamily) => void;
  readonly onDismissInstallNotice: () => void;
  readonly onFontPickerOpenChange: (open: boolean) => void;
  readonly onPinMatched: () => void;
}

const MODE_OPTIONS: readonly { readonly id: AppearanceMode; readonly label: string }[] = [
  { id: "native", label: "原生" },
  { id: "fixed", label: "自选" },
  { id: "smart", label: "智能" },
  { id: "monet", label: "莫奈" },
];

const STRENGTH_OPTIONS: readonly { readonly id: MaterialStrength; readonly label: string }[] = [
  { id: "off", label: "关闭" },
  { id: "subtle", label: "轻微" },
  { id: "standard", label: "标准" },
  { id: "strong", label: "明显" },
];

const TONE_OPTIONS: readonly { readonly id: StageTonePreference; readonly label: string }[] = [
  { id: "auto", label: "自动" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

const LYRIC_SOURCE_OPTIONS: readonly { readonly id: LyricColorSource; readonly label: string }[] = [
  { id: "theme", label: "跟随界面" },
  { id: "cover", label: "跟随封面" },
  { id: "fixed", label: "独立自选" },
];

const STROKE_OPTIONS: readonly { readonly value: Stroke; readonly label: string }[] = [
  { value: "existing", label: "原有效果" },
  { value: "solid", label: "纯色" },
  { value: "line", label: "整行渐变" },
  { value: "sweep", label: "逐字流光" },
  { value: "wash", label: "水彩晕染" },
];

export function ColorLabInspector({
  draft,
  effectiveMaterial = draft.material,
  resolved,
  draftMonetSmartPreset = null,
  scene,
  hoveredPreset,
  comparingOriginal,
  displayStops,
  inert = false,
  fontsResult,
  fontsLoading,
  installingFonts,
  installNotice,
  fontPickerCloseSignal,
  onUpdateDraft,
  onUpdateFonts,
  onPreviewFont,
  onRefreshFonts,
  onInstallFonts,
  onInstallBrowserFiles,
  onDeleteCustomFont,
  onDismissInstallNotice,
  onFontPickerOpenChange,
  onPinMatched,
}: ColorLabInspectorProps) {
  const uid = useId();
  const modeName = `${uid}-mode`;
  const monetStyleName = `${uid}-monet-style`;
  const strengthName = `${uid}-strength`;
  const toneName = `${uid}-tone`;
  const lyricSourceName = `${uid}-lyric-source`;
  const materialId = `${uid}-material`;
  const lyricPresetId = `${uid}-lyric-preset`;
  const stageStrokeId = `${uid}-stage-stroke`;
  const immersiveStrokeId = `${uid}-immersive-stroke`;

  const displayPreset = resolved.resolvedPreset;
  const monetInfo = resolved.monetInfo;
  const isMonetResolved = Boolean(monetInfo) || resolved.paletteSource.startsWith("monet-");
  const isNative = resolved.paletteSource === "native";
  const toneDisabled = draft.mode === "native" && !resolved.resolvedStops;
  const activeMonetStyle = getMonetStyle(draft);
  const lyricPreset = getPresetById(draft.lyricId);
  const activeMaterial = resolved.materialId ? getMaterialById(resolved.materialId) : null;

  const specimenIndex = displayPreset
    ? `${displayPreset.id} / 20`
    : isMonetResolved
      ? "MONET"
      : isNative
        ? "NATIVE"
        : "SMART";
  const specimenTitle = displayPreset
    ? displayPreset.name
    : monetInfo
      ? `莫奈 · ${monetInfo.shortLabel}`
      : isNative && resolved.resolvedStops
        ? "封面取色"
        : resolved.statusLabel;
  const specimenSlug = displayPreset
    ? displayPreset.slug.replaceAll("-", " ").toUpperCase()
    : monetInfo
      ? `${monetInfo.grayGuard === "monochrome" ? "MONOCHROME" : monetInfo.grayGuard === "neutral" ? "NEUTRAL" : monetInfo.englishLabel.toUpperCase()} · ${monetInfo.seedHex} · H${Math.round(monetInfo.seedHct.h)}° C${Math.round(monetInfo.seedHct.c)}`
      : isMonetResolved
        ? `${getMonetStyleMeta(activeMonetStyle).englishLabel.toUpperCase()} · FALLBACK`
        : isNative
          ? "COVER COLORS"
          : "AUTO MATCH";

  const materialMetaText = (() => {
    if (monetInfo) {
      if (activeMaterial) {
        if (effectiveMaterial === "preset" && monetInfo.smartMaterialPreset) {
          return `材质：${activeMaterial.name}（跟随智能色卡 ${monetInfo.smartMaterialPreset.id} ${monetInfo.smartMaterialPreset.name}）`;
        }
        return `材质：${activeMaterial.name} · ${activeMaterial.paramText}`;
      }
      if (effectiveMaterial === "preset" && monetInfo.smartMaterialPreset) {
        return `材质：无附加纹理（已关闭 · 原跟随 ${monetInfo.smartMaterialPreset.id} ${monetInfo.smartMaterialPreset.name}）`;
      }
      return "材质：无附加纹理";
    }
    return activeMaterial
      ? `材质：${activeMaterial.name} · ${activeMaterial.paramText}`
      : "材质：无附加纹理";
  })();

  const toneHint =
    toneDisabled
      ? "读取封面后可调整画面明暗"
      : scene === "rhine"
        ? "莱茵模式始终保留浅色档案纸面"
        : scene === "immersive"
          ? "作用于标准舞台；沉浸明暗请在预览栏切换"
          : null;

  return (
    <aside
      className="color-lab__inspector"
      aria-label="配色与材质参数"
      aria-hidden={inert ? "true" : undefined}
      inert={inert || undefined}
    >
      <div className="color-lab__inspector-scroll">
        {/* 1. Interface Palette Source */}
        <fieldset className="color-lab__group">
          <legend className="color-lab__label">界面配色来源</legend>
          <div className="color-lab-seg color-lab-seg--4">
            {MODE_OPTIONS.map((option) => {
              const checked = draft.mode === option.id;
              return (
                <label key={option.id} className="color-lab-seg__item" data-checked={checked ? "true" : "false"}>
                  <input
                    type="radio"
                    name={modeName}
                    value={option.id}
                    checked={checked}
                    onChange={() => onUpdateDraft((prev) => ({ ...prev, mode: option.id }))}
                  />
                  <span>{option.label}</span>
                </label>
              );
            })}
          </div>
        </fieldset>

        {/* 1B. Monet Style Selector */}
        {draft.mode === "monet" ? (
          <fieldset className="color-lab__group">
            <legend className="color-lab__label">莫奈风格</legend>
            <div className="color-lab-seg color-lab-seg--3 color-lab-seg--monet">
              {MONET_STYLE_OPTIONS.map((option) => {
                const checked = activeMonetStyle === option.id;
                return (
                  <label
                    key={option.id}
                    className="color-lab-seg__item color-lab-seg__item--stacked"
                    data-checked={checked ? "true" : "false"}
                  >
                    <input
                      type="radio"
                      name={monetStyleName}
                      value={option.id}
                      checked={checked}
                      onChange={() =>
                        onUpdateDraft((prev) => ({
                          ...prev,
                          mode: "monet",
                          monetStyle: option.id,
                        }))
                      }
                    />
                    <span className="color-lab-seg__title">{option.shortLabel}</span>
                    <span className="color-lab-seg__sub">{option.englishLabel}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        ) : null}

        {/* 2. Current Theme Specimen */}
        <section className="color-lab-specimen" aria-live="polite" aria-label="当前主题信息">
          <div className="color-lab-specimen__top">
            <span className="color-lab-specimen__index">{specimenIndex}</span>
            {comparingOriginal ? (
              <span className="color-lab-specimen__flag color-lab-specimen__flag--compare">对比原效果</span>
            ) : hoveredPreset ? (
              <span className="color-lab-specimen__flag color-lab-specimen__flag--hover">悬停预览</span>
            ) : monetInfo && monetInfo.grayGuard !== "none" ? (
              <span className="color-lab-specimen__flag color-lab-specimen__flag--guard">
                {monetInfo.grayGuard === "monochrome" ? "灰阶保护" : "低彩保护"}
              </span>
            ) : null}
          </div>
          <div className="color-lab-specimen__name">
            <h3>{specimenTitle}</h3>
            <p>{specimenSlug}</p>
          </div>
          <div className="color-lab-specimen__swatches" aria-label="五阶色标">
            {displayStops.map((hex, i) => (
              <span key={`${hex}-${i}`} className="color-lab-specimen__chip">
                <i style={{ backgroundColor: hex }} />
                <span>{hex.slice(1)}</span>
              </span>
            ))}
          </div>
          <p className="color-lab-specimen__meta">{materialMetaText}</p>

          {monetInfo?.grayReason ? (
            <p className="color-lab-specimen__note">{monetInfo.grayReason}</p>
          ) : isMonetResolved && !monetInfo ? (
            <p className="color-lab-specimen__note">{resolved.detailReason}</p>
          ) : null}

          {draft.mode === "smart" ? (
            <div className="color-lab-specimen__smart">
              <div className="color-lab-specimen__smart-text">
                <strong>{resolved.statusLabel}</strong>
                <span>{resolved.detailReason}</span>
              </div>
              <button
                type="button"
                className="color-lab-btn color-lab-btn--compact"
                disabled={!resolved.canPinMatch || comparingOriginal || Boolean(hoveredPreset)}
                onClick={onPinMatched}
              >
                固定这套配色
              </button>
            </div>
          ) : null}

          {draft.mode === "fixed" && draft.frozenStops ? (
            <p className="color-lab-specimen__note">已固定智能微调色带 · 切歌保留当前五色</p>
          ) : null}
        </section>

        <div className="color-lab__rule" role="separator" />

        {/* 3. Material Select */}
        <div className="color-lab__field">
          <label className="color-lab__label" htmlFor={materialId}>
            材质
          </label>
          <select
            id={materialId}
            className="color-lab-select"
            value={draft.material}
            onChange={(event) =>
              onUpdateDraft((prev) => ({
                ...prev,
                material: event.target.value === "preset" ? "preset" : (event.target.value as MaterialId),
              }))
            }
          >
            <option value="preset">
              {draft.mode === "native"
                ? "无附加纹理"
                : draft.mode === "monet"
                  ? "跟随智能色卡"
                  : "随色卡"}
            </option>
            {MATERIAL_SPECS.map((mat, index) => (
              <option key={mat.id} value={mat.id}>
                {String(index + 1).padStart(2, "0")} · {mat.name}（{mat.paramText}）
              </option>
            ))}
          </select>
          {draft.mode === "monet" && draft.material === "preset" ? (
            <p className="color-lab__hint">
              {draftMonetSmartPreset
                ? `当前跟随智能色卡 ${draftMonetSmartPreset.id} ${draftMonetSmartPreset.name} 的默认纹理，不改变莫奈配色`
                : "跟随当前封面智能匹配色卡的默认纹理，不改变莫奈配色"}
            </p>
          ) : null}
        </div>

        {/* 4. Material Strength */}
        <fieldset className="color-lab__group">
          <legend className="color-lab__label">纹理强度</legend>
          <div className="color-lab-seg color-lab-seg--4">
            {STRENGTH_OPTIONS.map((option) => {
              const checked = draft.strength === option.id;
              return (
                <label key={option.id} className="color-lab-seg__item" data-checked={checked ? "true" : "false"}>
                  <input
                    type="radio"
                    name={strengthName}
                    value={option.id}
                    checked={checked}
                    onChange={() => onUpdateDraft((prev) => ({ ...prev, strength: option.id }))}
                  />
                  <span>{option.label}</span>
                </label>
              );
            })}
          </div>
        </fieldset>

        {/* 5. Screen Tone */}
        <fieldset className="color-lab__group" disabled={toneDisabled}>
          <legend className="color-lab__label">画面明暗</legend>
          <div className="color-lab-seg color-lab-seg--3">
            {TONE_OPTIONS.map((option) => {
              const checked = (toneDisabled ? "auto" : draft.stageTone) === option.id;
              return (
                <label
                  key={option.id}
                  className="color-lab-seg__item"
                  data-checked={checked ? "true" : "false"}
                  data-disabled={toneDisabled ? "true" : undefined}
                >
                  <input
                    type="radio"
                    name={toneName}
                    value={option.id}
                    checked={checked}
                    disabled={toneDisabled}
                    onChange={() => onUpdateDraft((prev) => ({ ...prev, stageTone: option.id }))}
                  />
                  <span>{option.label}</span>
                </label>
              );
            })}
          </div>
          {toneHint ? <p className="color-lab__hint">{toneHint}</p> : null}
        </fieldset>

        <div className="color-lab__rule" role="separator" />

        {/* 6. Lyric Color Source */}
        <fieldset className="color-lab__group">
          <legend className="color-lab__label">歌词取色</legend>
          <div className="color-lab-seg color-lab-seg--3">
            {LYRIC_SOURCE_OPTIONS.map((option) => {
              const checked = draft.lyricSource === option.id;
              return (
                <label key={option.id} className="color-lab-seg__item" data-checked={checked ? "true" : "false"}>
                  <input
                    type="radio"
                    name={lyricSourceName}
                    value={option.id}
                    checked={checked}
                    onChange={() => onUpdateDraft((prev) => ({ ...prev, lyricSource: option.id }))}
                  />
                  <span>{option.label}</span>
                </label>
              );
            })}
          </div>
          {draft.lyricSource === "fixed" ? (
            <div className="color-lab__lyric-preset">
              <span
                aria-hidden="true"
                className="color-lab__lyric-strip"
                style={{ background: `linear-gradient(90deg, ${lyricPreset.stops.join(", ")})` }}
              />
              <select
                id={lyricPresetId}
                aria-label="歌词指定色卡"
                className="color-lab-select"
                value={draft.lyricId}
                onChange={(event) =>
                  onUpdateDraft((prev) => ({
                    ...prev,
                    lyricSource: "fixed",
                    lyricId: event.target.value as PresetId,
                  }))
                }
              >
                {APPEARANCE_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.id} · {preset.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
        </fieldset>

        {/* 7. Standard Stage Lyric Stroke */}
        <div className="color-lab__field">
          <label className="color-lab__label" htmlFor={stageStrokeId}>
            标准舞台歌词笔触
          </label>
          <select
            id={stageStrokeId}
            className="color-lab-select"
            value={draft.stageStroke}
            onChange={(event) =>
              onUpdateDraft((prev) => ({
                ...prev,
                stageStroke: event.target.value as Stroke,
              }))
            }
          >
            {STROKE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* 8. Immersive Lyric Stroke */}
        <div className="color-lab__field">
          <label className="color-lab__label" htmlFor={immersiveStrokeId}>
            沉浸歌词笔触
          </label>
          <select
            id={immersiveStrokeId}
            className="color-lab-select"
            value={draft.immersiveStroke}
            onChange={(event) =>
              onUpdateDraft((prev) => ({
                ...prev,
                immersiveStroke: event.target.value as Stroke,
              }))
            }
          >
            {STROKE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="color-lab__rule" role="separator" />

        {/* 9. Custom Lyric Fonts */}
        <ColorLabFontSection
          lyricFonts={getLyricFonts(draft)}
          fontsResult={fontsResult}
          fontsLoading={fontsLoading}
          installingFonts={installingFonts}
          installNotice={installNotice}
          closeSignal={fontPickerCloseSignal}
          onUpdateFonts={onUpdateFonts}
          onPreviewFont={onPreviewFont}
          onRefreshFonts={onRefreshFonts}
          onInstallFonts={onInstallFonts}
          onInstallBrowserFiles={onInstallBrowserFiles}
          onDeleteCustomFont={onDeleteCustomFont}
          onDismissInstallNotice={onDismissInstallNotice}
          onPickerOpenChange={onFontPickerOpenChange}
        />

        <p className="color-lab__attribution">{MATERIAL_SOURCE_ATTRIBUTION}</p>
      </div>
    </aside>
  );
}
