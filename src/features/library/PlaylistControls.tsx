import { useId, useRef, useState, type Ref } from "react";
import { Icon } from "../../components/Icon";
import "./playlist-controls.css";

export function PlaylistCreator({ name, change, submit, disabled }: {
  name: string | null;
  change: (name: string | null) => void;
  submit: () => void;
  disabled: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  function cancel() {
    change(null);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  if (name === null) return (
    <button className="playlist-new" type="button" disabled={disabled} ref={trigger} onClick={() => change("")}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
        <path d="M3 6h15M3 12h9M3 18h7m8-6v9m-4.5-4.5h9" />
      </svg>
      新建歌单
    </button>
  );
  return (
    <form className="playlist-inline" onSubmit={event => {
      event.preventDefault();
      if (!disabled && name.trim()) submit();
    }} onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !disabled) {
        event.stopPropagation();
        cancel();
      }
    }}>
      <label>
        <Icon name="playlist-add" size={16} />
        <input autoFocus aria-label="新建歌单" placeholder="输入歌单名称" maxLength={100}
          disabled={disabled} value={name} onChange={event => change(event.currentTarget.value)} />
      </label>
      <button type="submit" disabled={disabled || !name.trim()}>创建</button>
      <button type="button" aria-label="取消新建歌单" disabled={disabled} onClick={cancel}><Icon name="close" size={17} /></button>
    </form>
  );
}

export type Management = {
  label: string;
  run: () => void;
  disabled?: boolean;
  confirming?: boolean;
  cancel?: () => void;
};

export function PlaylistActions({ title, open, openRef, action, folder, current }: {
  folder?: boolean;
  current?: boolean;
  title: string;
  open: () => void;
  openRef?: Ref<HTMLButtonElement>;
  action?: Management;
}) {
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  function close(restoreFocus = false) {
    setExpanded(false);
    if (action?.confirming) action.cancel?.();
    if (restoreFocus) trigger.current?.focus();
  }

  return (
    <>
      <button type="button" className="playlist-open" ref={openRef} onClick={open}
        aria-label={folder ? "打开收藏夹" : "打开歌单"} aria-current={current} aria-description={title} title={title} />
      {action && (
        <div className="playlist-manage" onBlur={event => {
          if (expanded && !event.currentTarget.contains(event.relatedTarget)) close();
        }} onKeyDown={event => {
          if (expanded && event.key === "Escape") {
            event.stopPropagation();
            close(true);
          }
        }}>
          <button type="button" className="playlist-more" ref={trigger} aria-label={`管理歌单 ${title}`}
            aria-expanded={expanded} aria-controls={expanded ? menuId : undefined} disabled={action.disabled}
            onClick={() => {
              if (expanded) close();
              else {
                if (action.confirming) action.cancel?.();
                setExpanded(true);
              }
            }}>
            <Icon name="more" size={19} />
          </button>
          {expanded && (
            <div id={menuId} className="playlist-popover" role="group" aria-label={`管理歌单 ${title}`}
              onMouseDown={event => { if (!(event.target as Element).closest("button")) event.preventDefault(); }}>
              {action.confirming && <span className="playlist-delete-title" title={title}>删除「{title}」？</span>}
              <button type="button" disabled={action.disabled} aria-label={action.confirming ? `确认删除 ${title}` : undefined} onClick={() => {
                if (!action.cancel || action.confirming) {
                  setExpanded(false);
                  trigger.current?.focus();
                }
                action.run();
              }}>{action.confirming ? "确认删除" : action.label}</button>
              {action.confirming && <button type="button" onClick={() => close(true)}>取消</button>}
            </div>
          )}
        </div>
      )}
    </>
  );
}
