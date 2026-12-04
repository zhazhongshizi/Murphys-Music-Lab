import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { hasPlaybackTransport, isRemotePlayback } from "../../backend/playbackTransport";
import { readMediaCacheStatus, type CacheRequest, type CacheStatus } from "./gameModeState";
import "./update-settings.css";

export default function MediaCacheSettings({ presentation = "normal" }: { presentation?: "normal" | "rhine" }) {
  const [open, setOpen] = useState(false);
  const title = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  if (!hasPlaybackTransport() || isRemotePlayback()) return null;
  return <>
    <button ref={trigger} type="button" className={presentation === "rhine" ? "rhine-update-trigger" : undefined}
      role={presentation === "normal" ? "menuitem" : undefined} onClick={() => setOpen(true)}>平滑播放与缓存</button>
    {open && createPortal(<CacheDialog title={title} close={() => { setOpen(false); trigger.current?.focus(); }} />, document.body)}
  </>;
}

function CacheDialog({ title, close }: { title: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<CacheStatus | null>(null);
  const [limitDraft, setLimitDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    dialog.current?.showModal();
    let active = true;
    readMediaCacheStatus({ action: "status" }).then(value => {
      if (active) setStatus(value);
    }).catch(() => { if (active) setError("暂时无法读取播放缓存设置。"); });
    return () => { active = false; };
  }, []);

  async function run(request: Exclude<CacheRequest, { action: "configureGameMode" }>, afterSaved?: () => void) {
    setBusy(true);
    setError("");
    try {
      const next = await readMediaCacheStatus(request);
      setStatus(next);
      afterSaved?.();
    } catch {
      const messages = {
        status: "暂时无法读取播放缓存设置。",
        clear: "暂时无法清理播放缓存。",
        configure: "暂时无法保存播放缓存设置。",
      };
      setError(messages[request.action]);
    } finally {
      setBusy(false);
    }
  }

  const limit = limitDraft ?? String(status?.limitMib ?? "");
  const size = Number(limit);
  const validLimit = Number.isInteger(size) && size >= 16 && size <= 16384;
  return <dialog ref={dialog} className="update-dialog" aria-labelledby={title}
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header><h2 id={title}>平滑播放与缓存</h2><button type="button" onClick={close}>关闭</button></header>
    {status ? <>
      <label className="update-auto">
        <input type="checkbox" checked={status.enabled} disabled={busy}
          onChange={event => void run({ action: "configure", enabled: event.target.checked, limitMib: status.limitMib })} />
        启用平滑播放与在线歌曲缓存
      </label>
      <p className="update-muted">切换后请重新点播。重播时仍需联网确认当前账号可播放该音质。</p>
      <label>
        <input type="checkbox" checked={status.preloadEnabled && status.enabled} disabled={busy || !status.enabled}
          onChange={event => void run({ action: "configure", enabled: status.enabled, limitMib: status.limitMib, preloadEnabled: event.target.checked })} />
        预加载下一首歌曲和封面
      </label>
      <p role="status">{status.available
        ? `程序旁 media-cache 已占用 ${(status.usedBytes / 1048576).toFixed(1)} MiB`
        : "磁盘缓存不可用，仍可在线播放。"}</p>
      <form onSubmit={event => {
        event.preventDefault();
        if (validLimit && !busy && status.available && size !== status.limitMib) {
          void run({ action: "configure", enabled: status.enabled, limitMib: size }, () => setLimitDraft(null));
        }
      }}>
        <label>容量上限（MiB） <input type="number" min={16} max={16384} value={limit}
          disabled={busy || !status.available} onChange={event => setLimitDraft(event.target.value)} required /></label>
        <div className="update-actions">
          <button type="submit" disabled={busy || !status.available || !validLimit || size === status.limitMib}>保存上限</button>
          <button type="button" disabled={busy || status.usedBytes === 0} onClick={() => void run({ action: "clear" })}>清理媒体缓存</button>
        </div>
      </form>
    </> : !error && <p role="status">正在读取播放缓存设置…</p>}
    {error && <p role="alert">{error}</p>}
  </dialog>;
}
