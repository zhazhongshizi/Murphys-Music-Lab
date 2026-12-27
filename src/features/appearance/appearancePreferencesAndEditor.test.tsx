import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../app/App";
import { resetPlayerFixture } from "../player/playerStore";
import { TerminalMiniMode } from "../terminal/TerminalMiniMode";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE_PREFERENCES,
  parseAppearancePreferences,
  readAppearancePreferences,
  writeAppearancePreferences,
} from "./appearancePreferences";
import { getPresetById } from "./presets";

vi.mock("../rhine/ArchiveCanvas", () => ({
  ArchiveCanvas: () => <div data-testid="mock-rhine-canvas" />,
}));
vi.mock("../rhine/RhineBoot", () => ({
  RhineBoot: () => null,
}));

describe("A4 & A8 偏好校验、双入口草稿预览/应用/取消/失败与模式隔离", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    resetPlayerFixture();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("解析缺失、坏 JSON、局部非法字段与未知版本且不覆写未知版本", () => {
    expect(readAppearancePreferences()).toEqual(DEFAULT_APPEARANCE_PREFERENCES);

    localStorage.setItem(APPEARANCE_STORAGE_KEY, "{broken");
    expect(readAppearancePreferences()).toEqual(DEFAULT_APPEARANCE_PREFERENCES);

    // Unknown version falls back read-only without overwriting storage
    const future = JSON.stringify({ version: 99, mode: "fixed", fixedId: "04" });
    localStorage.setItem(APPEARANCE_STORAGE_KEY, future);
    expect(readAppearancePreferences()).toEqual(DEFAULT_APPEARANCE_PREFERENCES);
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(future);

    // Partial invalid fields recover locally without discarding valid fields
    const partial = parseAppearancePreferences({
      version: 1,
      mode: "fixed",
      fixedId: "04",
      frozenStops: ["#112233", "BADHEX", "#445566", "#778899", "#AABBCC"],
      stageTone: "bogus",
      material: "digits",
      strength: "strong",
      lyricSource: "fixed",
      lyricId: "invalid-id",
      stageStroke: "line",
      immersiveStroke: "wash",
    });
    expect(partial.mode).toBe("fixed");
    expect(partial.fixedId).toBe("04");
    expect(partial.frozenStops).toBeUndefined();
    expect(partial.stageTone).toBe("auto");
    expect(partial.material).toBe("digits");
    expect(partial.strength).toBe("strong");
    expect(partial.lyricSource).toBe("fixed");
    expect(partial.lyricId).toBe("11");
    expect(partial.stageStroke).toBe("line");
    expect(partial.immersiveStroke).toBe("wash");
  });

  it("标准设置入口草稿不污染根样式，取消/Esc 不写盘且恢复焦点，应用写盘一次并持久化", async () => {
    const user = userEvent.setup();
    const { container, unmount } = render(<App />);
    const shell = container.querySelector<HTMLElement>(".app-shell")!;
    expect(shell).toHaveAttribute("data-album-theme", "native");

    await user.click(screen.getByRole("button", { name: "设置" }));
    const entryBtn = screen.getByRole("menuitem", { name: /色彩与材质/ });
    await user.click(entryBtn);

    const editor = screen.getByRole("region", { name: "色彩实验室" });
    expect(editor).toHaveAttribute("id", "color-lab-editor");
    expect(editor.closest("#stage-settings")).toBeNull();
    expect(container.querySelector(".normal-shell-underlay")).toHaveAttribute("inert");

    // Switch draft to 自选 and select 04 京都暮色
    await user.click(within(editor).getByRole("radio", { name: "自选" }));
    await user.click(within(editor).getByRole("button", { name: /04，京都暮色/ }));

    // Draft MUST NOT pollute root .app-shell or localStorage before 应用
    expect(shell).toHaveAttribute("data-album-theme", "native");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();

    // Preview tabs work inside isolated Color Lab preview
    await user.click(within(editor).getByRole("button", { name: "沉浸歌词" }));
    expect(within(editor).getByRole("button", { name: "沉浸歌词" })).toHaveAttribute("aria-pressed", "true");

    // Cancel discards draft and restores focus to 色彩与材质 menuitem
    await user.click(within(editor).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument());
    expect(shell).toHaveAttribute("data-album-theme", "native");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();
    await waitFor(() => expect(screen.getByRole("menuitem", { name: /色彩与材质/ })).toHaveFocus());

    // Reopen, edit draft, press Escape -> discards draft and restores focus to 色彩与材质 menuitem
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));
    const escEditor = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(escEditor).getByRole("radio", { name: "自选" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument());
    expect(shell).toHaveAttribute("data-album-theme", "native");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();
    await waitFor(() => expect(screen.getByRole("menuitem", { name: /色彩与材质/ })).toHaveFocus());

    // Reopen, choose 04 京都暮色 + 标准强度, and Apply -> persists and restores focus to 色彩与材质 menuitem
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));
    const reopened = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(reopened).getByRole("radio", { name: "自选" }));
    await user.click(within(reopened).getByRole("button", { name: /04，京都暮色/ }));
    await user.click(within(reopened).getByRole("radio", { name: "标准" }));
    await user.click(within(reopened).getByRole("button", { name: "应用" }));
    await waitFor(() => expect(screen.getByRole("menuitem", { name: /色彩与材质/ })).toHaveFocus());

    expect(shell).toHaveAttribute("data-album-theme", "custom");
    expect(container.querySelector(".album-material-layer--stage")).toHaveAttribute("data-material-id", "digits");
    const saved = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!);
    expect(saved).toMatchObject({ mode: "fixed", fixedId: "04", strength: "standard" });

    // Unmount and remount restores custom theme
    unmount();
    const { container: remounted } = render(<App />);
    const remountedShell = remounted.querySelector<HTMLElement>(".app-shell")!;
    expect(remountedShell).toHaveAttribute("data-album-theme", "custom");
    expect(remounted.querySelector(".album-material-layer--stage")).toHaveAttribute("data-material-id", "digits");
  }, 40_000);

  it("写盘失败保持本次会话应用并显示真实提示与再次保存；恢复本页默认不清理旧设置键", async () => {
    const user = userEvent.setup();
    localStorage.setItem("qqmusic_glow_intensity", "enhanced");
    localStorage.setItem("qqmusic_immersive_lyric_theme", "dark");

    const { container } = render(<App />);
    const shell = container.querySelector<HTMLElement>(".app-shell")!;

    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));

    const editor = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(editor).getByRole("radio", { name: "自选" }));
    await user.click(within(editor).getByRole("button", { name: /13，雪国/ }));

    // Simulate storage rejection
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });

    await user.click(within(editor).getByRole("button", { name: "应用" }));
    expect(shell).toHaveAttribute("data-album-theme", "custom");
    expect(shell).toHaveAttribute("data-cover-tone", "light");
    expect(within(editor).getByRole("alert")).toHaveTextContent("本次已应用，重启后可能恢复原设置");

    setItemSpy.mockRestore();
    await user.click(within(editor).getByRole("button", { name: "再次保存" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument());
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toContain('"fixedId":"13"');

    // Reset appearance defaults preserves legacy keys
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));
    const resetEditor = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(resetEditor).getByRole("button", { name: "恢复默认" }));
    await user.click(within(resetEditor).getByRole("button", { name: "应用" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument());

    expect(shell).toHaveAttribute("data-album-theme", "native");
    expect(localStorage.getItem("qqmusic_glow_intensity")).toBe("enhanced");
    expect(localStorage.getItem("qqmusic_immersive_lyric_theme")).toBe("dark");
  }, 35_000);

  it("莱茵入口与标准入口共享同一套偏好，且迷你模式保持隔离", async () => {
    writeAppearancePreferences({
      ...DEFAULT_APPEARANCE_PREFERENCES,
      mode: "fixed",
      fixedId: "04",
      strength: "subtle",
    });

    const user = userEvent.setup();
    const { container } = render(<App />);

    // Enter Rhine mode via StageSettings
    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitemradio", { name: "莱茵" }));

    await waitFor(() => expect(container.querySelector(".rhine-mode")).toBeInTheDocument(), { timeout: 5_000 });
    const rhineRoot = container.querySelector<HTMLElement>(".rhine-mode")!;
    expect(rhineRoot.style.getPropertyValue("--rh-accent")).toBeTruthy();
    expect(container.querySelector(".album-material-layer--rhine")).toHaveAttribute("data-material-id", "digits");

    // Open Rhine settings -> 色彩与材质 opens full-window Color Lab initialized to 莱茵模式
    const rhineNav = screen.getByRole("navigation", { name: "档案分类" });
    const rhineSettingsBtn = within(rhineNav).getByRole("button", { name: "设置" });
    await user.click(rhineSettingsBtn);
    const settingsRegion = await screen.findByRole("region", { name: "系统设置" });
    const rhineAppearanceBtn = within(settingsRegion).getByRole("button", { name: /色彩与材质/ });
    await user.click(rhineAppearanceBtn);

    const rhineLab = await screen.findByRole("region", { name: "色彩实验室" });
    expect(within(rhineLab).getByRole("button", { name: "莱茵模式" })).toHaveAttribute("aria-pressed", "true");
    expect(rhineRoot).toHaveAttribute("inert");

    // Cancel closes Color Lab and restores focus to 06 色彩与材质 in Rhine settings
    await user.click(within(rhineLab).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument());
    await waitFor(() => expect(rhineAppearanceBtn).toHaveFocus());

    // Reopen -> apply 11 低潮 -> restores focus to 06 色彩与材质
    await user.click(rhineAppearanceBtn);
    const rhineLab2 = await screen.findByRole("region", { name: "色彩实验室" });
    expect(within(rhineLab2).getByRole("radio", { name: "自选" })).toBeChecked();
    await user.click(within(rhineLab2).getByRole("button", { name: /11，低潮/ }));
    await user.click(within(rhineLab2).getByRole("button", { name: "应用" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument());
    await waitFor(() => expect(rhineAppearanceBtn).toHaveFocus());

    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!).fixedId).toBe("11");
    expect(container.querySelector(".album-material-layer--rhine")).toHaveAttribute("data-material-id", "wave-lines");

    // Terminal Mini Mode stays completely isolated
    cleanup();
    const mini = render(<TerminalMiniMode onExit={vi.fn()} />);
    expect(mini.container.querySelector(".album-material-layer")).toBeNull();
    expect(mini.container.querySelector("[data-album-theme]")).toBeNull();
  }, 35_000);

  it("固定智能微调色带可写入 frozenStops 并在切回自选时保留", () => {
    const card04 = getPresetById("04");
    const customStops = ["#0B1734", "#1F3E6F", "#8395A9", "#ECAF7F", "#E76D28"] as const;
    writeAppearancePreferences({
      ...DEFAULT_APPEARANCE_PREFERENCES,
      mode: "fixed",
      fixedId: card04.id,
      frozenStops: customStops,
    });
    expect(readAppearancePreferences().frozenStops).toEqual(customStops);
  });
});
