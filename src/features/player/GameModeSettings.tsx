import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { hasPlaybackTransport, invokePlayback, isRemotePlayback } from "../../backend/playbackTransport";
import { useAppearanceContext } from "../appearance/AppearanceContext";
import { APPEARANCE_MODE_LABELS } from "../appearance/appearanceModes";
import { MAX_GAME_MODE_LIMIT, MIN_GAME_MODE_LIMIT, readMediaCacheStatus, validGameModeLimit, type CacheStatus } from "./gameModeState";
import "./update-settings.css";

type TargetStatus = "inactive" | "pending" | "applied" | "limited" | "unsupported";
interface SchedulingStatus {
  version: number;
  enabled: boolean;
  supported: boolean;
  renderer: TargetStatus;
  artwork: TargetStatus;
}

async function readScheduling(enabled?: boolean): Promise<SchedulingStatus> {
  const request = enabled === undefined ? { action: "status" } : { action: "set", enabled };
  return await invokePlayback("game_scheduling_control", { request }) as SchedulingStatus;
}

const targetLabels: Record<TargetStatus, string> = {
  inactive: "沿用原策略",
  pending: "待应用",
  applied: "系统已接受",
  limited: "部分或全部目标未能应用或恢复",
  unsupported: "不可用",
};

function newerScheduling(previous: SchedulingStatus | null, current: SchedulingStatus) {
  return previous && previous.version > current.version ? previous : current;
}

export default function GameModeSettings({ presentation = "normal" }: { presentation?: "normal" | "rhine" }) {
  const [open, setOpen] = useState(false);
  const title = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  if (!hasPlaybackTransport() || isRemotePlayback()) return null;
  return <>
    <button ref={trigger} type="button" className={presentation === "rhine" ? "rhine-update-trigger" : undefined}
      role={presentation === "normal" ? "menuitem" : undefined} onClick={() => setOpen(true)}>游戏模式</button>
    {open && createPortal(<GameModeDialog title={title} close={() => { setOpen(false); trigger.current?.focus(); }} />, document.body)}
  </>;
}

function GameModeDialog({ title, close }: { title: string; close: () => void }) {
  const colorMode = useAppearanceContext()?.committed.mode;
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<CacheStatus | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [scheduling, setScheduling] = useState<SchedulingStatus | null>(null);
  const [schedulingBusy, setSchedulingBusy] = useState(false);
  const [schedulingError, setSchedulingError] = useState("");
  useEffect(() => {
    dialog.current?.showModal();
    let active = true;
    readMediaCacheStatus({ action: "status" }).then(value => {
      if (active) setStatus(value);
    }).catch(() => { if (active) setError("暂时无法读取游戏模式设置。"); });
    let unlisten: (() => void) | undefined;
    void listen<SchedulingStatus>("game-scheduling-status", ({ payload }) => {
      if (active) setScheduling(previous => newerScheduling(previous, payload));
    }).then(remove => { if (active) unlisten = remove; else remove(); }).catch(() => {});
    readScheduling().then(value => {
      if (active) setScheduling(previous => newerScheduling(previous, value));
    }).catch(() => { if (active) setSchedulingError("暂时无法读取 E 核调度偏好。"); });
    return () => { active = false; unlisten?.(); };
  }, []);

  async function saveGameMode(enabled: boolean, limitKbPerSec: number, saveRate = false) {
    setBusy(true);
    setError("");
    try {
      setStatus(await readMediaCacheStatus({ action: "configureGameMode", enabled, limitKbPerSec }));
      if (saveRate) setDraft(null);
    } catch {
      setError("暂时无法保存游戏模式设置。");
    } finally {
      setBusy(false);
    }
  }

  async function saveScheduling(enabled: boolean) {
    setSchedulingBusy(true);
    setSchedulingError("");
    try {
      const value = await readScheduling(enabled);
      setScheduling(previous => newerScheduling(previous, value));
    } catch {
      setSchedulingError("暂时无法保存 E 核调度偏好。");
    } finally {
      setSchedulingBusy(false);
    }
  }

  function dismiss() {
    dialog.current?.close();
    close();
  }

  const rate = draft ?? String(status?.gameModeLimitKbPerSec ?? "");
  const limit = Number(rate);
  const canSave = status !== null && validGameModeLimit(limit) && limit !== status.gameModeLimitKbPerSec;
  return <dialog ref={dialog} className="update-dialog" aria-labelledby={title}
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); dismiss(); }}>
    <header><h2 id={title}>游戏模式</h2><button type="button" onClick={dismiss}>关闭</button></header>
    {status ? <section className="game-mode-rate">
      <label className="update-auto">
        <input type="checkbox" checked={status.gameModeEnabled} disabled={busy}
          onChange={event => void saveGameMode(event.target.checked, status.gameModeLimitKbPerSec)} />
        启用游戏模式
      </label>
      {colorMode && (
        <p aria-live="polite">
          <strong>{APPEARANCE_MODE_LABELS[colorMode]}配色</strong>
          {colorMode === "fixed" ? " · 切歌保持固定" : " · 随封面变化"}
          {status.gameModeEnabled ? "。游戏模式已暂停背景和歌词动效。" : "。开启后暂停背景和歌词动效。"}
        </p>
      )}
      <p>开启后，在线音频、封面和预加载共用此上限。调整在分段播放中生效，正在直连的 QQ 歌曲需重新点播。</p>
      <form onSubmit={event => {
        event.preventDefault();
        if (!busy && canSave) void saveGameMode(status.gameModeEnabled, limit, true);
      }}>
        <label>总限速（KB/s） <input type="number" min={MIN_GAME_MODE_LIMIT} max={MAX_GAME_MODE_LIMIT} value={rate}
          disabled={busy} onChange={event => setDraft(event.target.value)} required /></label>
        <button type="submit" disabled={busy || !canSave}>保存限速</button>
      </form>
    </section> : !error && <p role="status">正在读取游戏模式设置…</p>}
    {error && <p role="alert">{error}</p>}
    <section className="game-mode-scheduling">
      <label className="update-auto">
        <input type="checkbox" checked={scheduling?.enabled ?? false} disabled={!scheduling?.supported || schedulingBusy}
          onChange={event => void saveScheduling(event.target.checked)} />
        偏向 E 核调度
      </label>
      <p>让 Windows 优先为播放器的网页渲染和后台封面处理选择节能核心。可单独开启，实际分配由系统决定。</p>
      <p role="status">{schedulingBusy ? "正在保存并应用…" : scheduling ? (
        scheduling.supported
          ? `已保存为${scheduling.enabled ? "开启" : "关闭"}。网页渲染：${targetLabels[scheduling.renderer]}；后台封面：${targetLabels[scheduling.artwork]}。`
          : "当前系统不支持 Windows EcoQoS。"
      ) : !schedulingError && "正在读取调度偏好…"}</p>
      {schedulingError && <p role="alert">{schedulingError}</p>}
    </section>
  </dialog>;
}
