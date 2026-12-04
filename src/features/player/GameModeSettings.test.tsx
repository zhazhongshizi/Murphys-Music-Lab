import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invokePlayback } from "../../backend/playbackTransport";
import GameModeSettings from "./GameModeSettings";

vi.mock("../../backend/playbackTransport", () => ({
  hasPlaybackTransport: () => true,
  isRemotePlayback: () => false,
  invokePlayback: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

const cache = { enabled: false, preloadEnabled: true, available: false, usedBytes: 0, limitMib: 512 };
const scheduling = { version: 0, enabled: false, supported: true, renderer: "inactive", artwork: "inactive" };

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
});
afterEach(() => { cleanup(); vi.mocked(invokePlayback).mockReset(); });

it.each([false, true])("keeps all switch combinations and the rate draft with smoothing %s", async (enabled) => {
  let savedGame = { ...cache, enabled, gameModeEnabled: false, gameModeLimitKbPerSec: 64 };
  let savedScheduling = { ...scheduling };
  vi.mocked(invokePlayback).mockImplementation(async (command, payload) => {
    const request = payload?.request as { action: string; enabled: boolean; limitKbPerSec: number };
    if (command === "game_scheduling_control") {
      if (request.action === "set") savedScheduling = { ...savedScheduling, version: savedScheduling.version + 1, enabled: request.enabled, renderer: "applied", artwork: "pending" };
      return savedScheduling;
    }
    if (request.action === "configureGameMode") savedGame = { ...savedGame, gameModeEnabled: request.enabled, gameModeLimitKbPerSec: request.limitKbPerSec };
    return savedGame;
  });

  render(<GameModeSettings presentation="rhine" />);
  const trigger = screen.getByRole("button", { name: "游戏模式" });
  trigger.focus();
  fireEvent.click(trigger);
  const game = await screen.findByRole<HTMLInputElement>("checkbox", { name: "启用游戏模式" });
  const eco = screen.getByRole<HTMLInputElement>("checkbox", { name: "偏向 E 核调度" });
  const rate = screen.getByRole<HTMLInputElement>("spinbutton", { name: "总限速（KB/s）" });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "保存限速" });
  await waitFor(() => expect(eco.disabled).toBe(false));
  expect([game.checked, eco.checked, rate.value]).toEqual([false, false, "64"]);
  fireEvent.change(rate, { target: { value: "15" } });
  expect(save.disabled).toBe(true);
  fireEvent.change(rate, { target: { value: "96" } });
  fireEvent.click(eco);
  expect(invokePlayback).toHaveBeenLastCalledWith("game_scheduling_control", { request: { action: "set", enabled: true } });
  await waitFor(() => expect([game.checked, eco.checked, rate.value]).toEqual([false, true, "96"]));
  fireEvent.click(game);
  expect(invokePlayback).toHaveBeenLastCalledWith("media_cache_control", { request: { action: "configureGameMode", enabled: true, limitKbPerSec: 64 } });
  await waitFor(() => expect([game.checked, eco.checked, rate.value]).toEqual([true, true, "96"]));
  fireEvent.click(eco);
  await waitFor(() => expect([game.checked, eco.checked]).toEqual([true, false]));
  fireEvent.click(game);
  await waitFor(() => expect([game.checked, eco.checked]).toEqual([false, false]));
  fireEvent.click(save);
  await waitFor(() => expect(savedGame.gameModeLimitKbPerSec).toBe(96));
  fireEvent(screen.getByRole("dialog", { name: "游戏模式" }), new Event("cancel", { cancelable: true }));
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  expect((await screen.findByRole<HTMLInputElement>("spinbutton", { name: "总限速（KB/s）" })).value).toBe("96");
});

it("keeps the original controls usable when scheduling reads or writes fail", async () => {
  const game = { ...cache, gameModeEnabled: true, gameModeLimitKbPerSec: 256 };
  const invoke = vi.mocked(invokePlayback);
  invoke.mockResolvedValueOnce(game).mockRejectedValueOnce("read failed");
  render(<GameModeSettings />);
  const trigger = screen.getByRole("menuitem", { name: "游戏模式" });
  fireEvent.click(trigger);
  expect((await screen.findByRole("alert")).textContent).toContain("读取 E 核");
  expect((screen.getByRole<HTMLInputElement>("checkbox", { name: "启用游戏模式" })).checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  invoke.mockResolvedValueOnce(game).mockResolvedValueOnce(scheduling).mockRejectedValueOnce("write failed");
  fireEvent.click(trigger);
  const eco = screen.getByRole<HTMLInputElement>("checkbox", { name: "偏向 E 核调度" });
  await waitFor(() => expect(eco.disabled).toBe(false));
  fireEvent.click(eco);
  expect((await screen.findByRole("alert")).textContent).toContain("保存 E 核");
  expect(eco.checked).toBe(false);
  expect(screen.getByRole<HTMLInputElement>("spinbutton", { name: "总限速（KB/s）" }).value).toBe("256");
});
