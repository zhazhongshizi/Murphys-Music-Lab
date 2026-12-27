import { useId, useRef, useState } from "react";
import {
  isNativeFontInstallAvailable,
  type SystemFontFamily,
  type SystemFontsResult,
} from "../../backend/systemFontsAdapter";
import { Icon } from "../../components/Icon";
import {
  DEFAULT_LYRIC_FONT_PREFERENCES,
  findMissingLyricFonts,
  formatFontLabel,
  isDefaultLyricFonts,
} from "./lyricFonts";
import { LyricFontPicker } from "./LyricFontPicker";
import type { LyricFontPreferences, LyricSubFontMode } from "./types";

export interface FontPreviewState {
  readonly slot: "original" | "translation" | "romanized";
  readonly family: string | null;
}

export interface FontInstallNotice {
  readonly kind: "info" | "error";
  readonly text: string;
}

export interface ColorLabFontSectionProps {
  readonly lyricFonts: LyricFontPreferences;
  readonly fontsResult: SystemFontsResult;
  readonly fontsLoading: boolean;
  readonly installingFonts: boolean;
  readonly installNotice: FontInstallNotice | null;
  readonly closeSignal: number;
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
  readonly onPickerOpenChange: (open: boolean) => void;
}

const SUB_MODE_OPTIONS: readonly { readonly id: LyricSubFontMode; readonly label: string }[] = [
  { id: "default", label: "保留默认" },
  { id: "follow", label: "跟随原文" },
  { id: "custom", label: "单独选择" },
];

function summarizeSubFont(
  mode: LyricSubFontMode,
  family: string | undefined,
  fonts: SystemFontsResult["fonts"],
): string {
  if (mode === "default") return "默认";
  if (mode === "follow") return "随原文";
  return formatFontLabel(family, fonts, "默认");
}

export function ColorLabFontSection({
  lyricFonts,
  fontsResult,
  fontsLoading,
  installingFonts,
  installNotice,
  closeSignal,
  onUpdateFonts,
  onPreviewFont,
  onRefreshFonts,
  onInstallFonts,
  onInstallBrowserFiles,
  onDeleteCustomFont,
  onDismissInstallNotice,
  onPickerOpenChange,
}: ColorLabFontSectionProps) {
  const uid = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingSlotRef = useRef<FontPreviewState["slot"]>("original");
  const sectionBodyId = `${uid}-body`;
  const subBodyId = `${uid}-sub-body`;
  const originalPickerId = `${uid}-orig`;
  const translationPickerId = `${uid}-trans`;
  const romanizedPickerId = `${uid}-roman`;
  const translationModeName = `${uid}-trans-mode`;
  const romanizedModeName = `${uid}-roman-mode`;

  const hasCustomSub =
    lyricFonts.translation.mode !== "default" || lyricFonts.romanized.mode !== "default";
  const [expanded, setExpanded] = useState(true);
  const [subExpanded, setSubExpanded] = useState(hasCustomSub);

  const isDefault = isDefaultLyricFonts(lyricFonts);
  const missingFonts = fontsLoading ? [] : findMissingLyricFonts(lyricFonts, fontsResult.fonts);
  const missingBySlot = {
    original: missingFonts.find((m) => m.slot === "original")?.family ?? null,
    translation: missingFonts.find((m) => m.slot === "translation")?.family ?? null,
    romanized: missingFonts.find((m) => m.slot === "romanized")?.family ?? null,
  };

  const summaryText = isDefault
    ? "默认"
    : formatFontLabel(lyricFonts.original, fontsResult.fonts, "默认");

  const subSummary = `${summarizeSubFont(lyricFonts.translation.mode, lyricFonts.translation.family, fontsResult.fonts)} · ${summarizeSubFont(lyricFonts.romanized.mode, lyricFonts.romanized.family, fontsResult.fonts)}`;

  const handleResetFonts = () => {
    onPreviewFont(null);
    onUpdateFonts(DEFAULT_LYRIC_FONT_PREFERENCES);
  };

  const triggerInstall = (slot: FontPreviewState["slot"]) => {
    pendingSlotRef.current = slot;
    if (isNativeFontInstallAvailable()) {
      onInstallFonts(slot);
    } else {
      fileInputRef.current?.click();
    }
  };

  return (
    <section className="color-lab-font-panel" aria-label="歌词字体设置">
      <div className="color-lab-font-panel__head">
        <button
          type="button"
          className="color-lab-font-panel__toggle"
          aria-expanded={expanded}
          aria-controls={sectionBodyId}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="color-lab-font-panel__title">歌词字体</span>
          <span className="color-lab-font-panel__summary" data-custom={!isDefault ? "true" : undefined}>
            {summaryText}
          </span>
          <span className="color-lab-font-panel__chevron" data-open={expanded ? "true" : undefined} aria-hidden="true">
            <Icon name="down" size={14} />
          </span>
        </button>

        {!isDefault ? (
          <button
            type="button"
            className="color-lab-font-panel__reset"
            onClick={handleResetFonts}
          >
            恢复默认字体
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div id={sectionBodyId} className="color-lab-font-panel__body">
          <input
            ref={fileInputRef}
            type="file"
            accept=".ttf,.otf,.woff2,.woff"
            multiple
            className="sr-only"
            aria-label="选择本地字体文件"
            tabIndex={-1}
            onChange={(event) => {
              const files = event.target.files;
              onInstallBrowserFiles(files, pendingSlotRef.current);
              event.target.value = "";
            }}
          />

          <div className="color-lab__field">
            <div className="color-lab-font-field-head">
              <label className="color-lab__label" htmlFor={originalPickerId}>
                原文
              </label>
              <button
                type="button"
                className="color-lab-font-install-btn"
                disabled={installingFonts}
                onClick={() => triggerInstall("original")}
              >
                {installingFonts ? "正在安装…" : "+ 安装字体"}
              </button>
            </div>
            <LyricFontPicker
              id={originalPickerId}
              label="原文"
              value={lyricFonts.original}
              defaultLabel="跟随默认"
              fonts={fontsResult.fonts}
              loading={fontsLoading}
              installing={installingFonts}
              fontsSource={fontsResult.source}
              missingFamily={missingBySlot.original}
              closeSignal={closeSignal}
              onChange={(family) => onUpdateFonts({ ...lyricFonts, original: family })}
              onPreview={(family) =>
                onPreviewFont(family === undefined ? null : { slot: "original", family })
              }
              onRefresh={onRefreshFonts}
              onInstallFonts={() => triggerInstall("original")}
              onDeleteFont={onDeleteCustomFont}
              onOpenChange={onPickerOpenChange}
            />
          </div>

          <div className="color-lab-font-sub">
            <button
              type="button"
              className="color-lab-font-sub__toggle"
              aria-expanded={subExpanded}
              aria-controls={subBodyId}
              onClick={() => setSubExpanded((v) => !v)}
            >
              <span>译文与罗马音</span>
              <span className="color-lab-font-sub__summary">{subSummary}</span>
              <span className="color-lab-font-panel__chevron" data-open={subExpanded ? "true" : undefined} aria-hidden="true">
                <Icon name="down" size={13} />
              </span>
            </button>

            {subExpanded ? (
              <div id={subBodyId} className="color-lab-font-sub__body">
                <fieldset className="color-lab__group">
                  <legend className="color-lab__label">译文</legend>
                  <div className="color-lab-seg color-lab-seg--3">
                    {SUB_MODE_OPTIONS.map((option) => {
                      const checked = lyricFonts.translation.mode === option.id;
                      return (
                        <label key={option.id} className="color-lab-seg__item" data-checked={checked ? "true" : "false"}>
                          <input
                            type="radio"
                            name={translationModeName}
                            value={option.id}
                            checked={checked}
                            onChange={() => {
                              if (option.id === "custom") {
                                onUpdateFonts({
                                  ...lyricFonts,
                                  translation: {
                                    mode: "custom",
                                    family: lyricFonts.translation.family ?? lyricFonts.original ?? undefined,
                                  },
                                });
                              } else {
                                onUpdateFonts({
                                  ...lyricFonts,
                                  translation: { mode: option.id },
                                });
                              }
                            }}
                          />
                          <span>{option.label}</span>
                        </label>
                      );
                    })}
                  </div>
                  {lyricFonts.translation.mode === "custom" ? (
                    <LyricFontPicker
                      id={translationPickerId}
                      label="译文"
                      value={lyricFonts.translation.family ?? null}
                      defaultLabel="保留默认"
                      fonts={fontsResult.fonts}
                      loading={fontsLoading}
                      installing={installingFonts}
                      fontsSource={fontsResult.source}
                      missingFamily={missingBySlot.translation}
                      closeSignal={closeSignal}
                      onChange={(family) =>
                        onUpdateFonts({
                          ...lyricFonts,
                          translation: family ? { mode: "custom", family } : { mode: "default" },
                        })
                      }
                      onPreview={(family) =>
                        onPreviewFont(family === undefined ? null : { slot: "translation", family })
                      }
                      onRefresh={onRefreshFonts}
                      onInstallFonts={() => triggerInstall("translation")}
                      onDeleteFont={onDeleteCustomFont}
                      onOpenChange={onPickerOpenChange}
                    />
                  ) : null}
                </fieldset>

                <fieldset className="color-lab__group">
                  <legend className="color-lab__label">罗马音</legend>
                  <div className="color-lab-seg color-lab-seg--3">
                    {SUB_MODE_OPTIONS.map((option) => {
                      const checked = lyricFonts.romanized.mode === option.id;
                      return (
                        <label key={option.id} className="color-lab-seg__item" data-checked={checked ? "true" : "false"}>
                          <input
                            type="radio"
                            name={romanizedModeName}
                            value={option.id}
                            checked={checked}
                            onChange={() => {
                              if (option.id === "custom") {
                                onUpdateFonts({
                                  ...lyricFonts,
                                  romanized: {
                                    mode: "custom",
                                    family: lyricFonts.romanized.family ?? lyricFonts.original ?? undefined,
                                  },
                                });
                              } else {
                                onUpdateFonts({
                                  ...lyricFonts,
                                  romanized: { mode: option.id },
                                });
                              }
                            }}
                          />
                          <span>{option.label}</span>
                        </label>
                      );
                    })}
                  </div>
                  {lyricFonts.romanized.mode === "custom" ? (
                    <LyricFontPicker
                      id={romanizedPickerId}
                      label="罗马音"
                      value={lyricFonts.romanized.family ?? null}
                      defaultLabel="保留默认"
                      fonts={fontsResult.fonts}
                      loading={fontsLoading}
                      installing={installingFonts}
                      fontsSource={fontsResult.source}
                      missingFamily={missingBySlot.romanized}
                      closeSignal={closeSignal}
                      onChange={(family) =>
                        onUpdateFonts({
                          ...lyricFonts,
                          romanized: family ? { mode: "custom", family } : { mode: "default" },
                        })
                      }
                      onPreview={(family) =>
                        onPreviewFont(family === undefined ? null : { slot: "romanized", family })
                      }
                      onRefresh={onRefreshFonts}
                      onInstallFonts={() => triggerInstall("romanized")}
                      onDeleteFont={onDeleteCustomFont}
                      onOpenChange={onPickerOpenChange}
                    />
                  ) : null}
                </fieldset>
              </div>
            ) : null}
          </div>

          {installNotice ? (
            <div
              className={
                installNotice.kind === "error"
                  ? "color-lab-font-notice color-lab-font-notice--warn"
                  : "color-lab-font-notice color-lab-font-notice--ok"
              }
              role="note"
            >
              <span>{installNotice.text}</span>
              <button
                type="button"
                className="color-lab-btn color-lab-btn--compact"
                aria-label="关闭提示"
                onClick={onDismissInstallNotice}
              >
                知道了
              </button>
            </div>
          ) : null}

          {missingFonts.length > 0 ? (
            <div className="color-lab-font-notice color-lab-font-notice--warn" role="note">
              <span>
                未检测到字体：{missingFonts.map((item) => `${item.label}（${item.family}）`).join("、")}，已回退至中日韩与系统字体。
              </span>
              <button type="button" className="color-lab-btn color-lab-btn--compact" onClick={handleResetFonts}>
                改回默认
              </button>
            </div>
          ) : null}

          {fontsResult.source === "error" ? (
            <div className="color-lab-font-notice" role="note">
              <span>{fontsResult.errorMessage ?? "无法读取系统字体列表，已回退至常见预设字体"}</span>
              <button type="button" className="color-lab-btn color-lab-btn--compact" onClick={onRefreshFonts}>
                重试
              </button>
            </div>
          ) : null}

          {!isDefault ? (
            <p className="color-lab__hint">仅作用于歌词正文；缺失字形将自动回退至中日韩与系统字体</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
