import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from "react";
import { getPlaylistImage } from "../../backend/coverAdapter";
import { thumbnailKey } from "../../backend/neteaseThumbnail";
import { Icon } from "../../components/Icon";
import { PlaylistActions, type Management } from "./PlaylistControls";
import { TurntableArm } from "./TurntableArm";
import "./playlist-turntable.css";

export interface RecordItem {
  id: string;
  title: string;
  count: number;
  coverCacheKey?: string;
  folder?: boolean;
  system?: boolean;
  description?: string;
  open: () => void;
  play: () => void;
  action?: Management;
}

type Label = Pick<RecordItem, "id" | "title" | "coverCacheKey">;
type Print = Label & { url?: string };

// The same playlist keeps its artwork across sort, paging and theme changes.
function artwork(item: Label) {
  let seed = 0;
  for (const c of item.id) seed = (Math.imul(seed, 31) + c.charCodeAt(0)) >>> 0;
  if (/^我喜欢(的音乐)?$/.test(item.title)) return 0;
  if (/车载|夜航|夜行|开车/.test(item.title)) return 1;
  if (/运动|跑步/.test(item.title)) return 2;
  return 1 + seed % 6;
}

const inks = ["#ed98a7", "#f39c94", "#c7e685", "#91b9dd", "#9cdec9", "#c4abe3", "#e9bc86"];

function LabelArt({ item }: { item: Print }) {
  const gradient = useId();
  const kind = artwork(item);

  return (
    <span className="tt-print">
      <svg viewBox="0 0 100 100">
        <defs>
          <linearGradient id={gradient} x1="0" x2=".2" y1="0" y2="1">
            <stop stopColor={["#803359", "#0e1d44", "#21333c", "#427cb5", "#185656", "#483c72", "#ad4542"][kind]} />
            {kind === 1 && <stop offset=".51" stopColor="#6677ab" />}
            <stop offset={kind === 1 ? ".7" : "1"} stopColor={inks[kind]} />
          </linearGradient>
        </defs>
        <rect width="100" height="100" fill={`url(#${gradient})`} />
        {kind === 0 && <path fill="#fff2e6" d="M50 76C46 72 20 55 20 38A16 16 0 0 1 50 31A16 16 0 0 1 80 38C80 55 54 72 50 76Z" />}
        {kind === 1 && <>
          {Array.from({ length: 56 }, (_, i) => <circle key={i} cx={i * 41 % 97} cy={i * 19 % 47} r=".23" fill="#fff9de" />)}
          <circle cx="66" cy="38" r="12" fill="#ffe2b2"/>
          <path fill="#6c587c" d="M0 42L28 64 42 59 54 68 82 50 100 58V100H0Z"/>
          <path fill="#141d34" d="M0 54L33 70 65 72 100 51V100H0Z"/>
          <path stroke="#ff9373" fill="none" strokeWidth="1.7" d="M0 99Q17 86 55 81T52 71"/>
          <path stroke="#fff4bd" fill="none" d="M49 100Q97 81 53 71M56 100Q98 82 53 71"/>
          <path fill="none" stroke="#1a243b" strokeWidth="1.2" d="M15 80V42L24 38M10 48H20M29 78V55L34 53M26 60H32"/>
        </>}
        {kind === 2 && <>
          <g transform="rotate(32 50 50)">{Array.from({ length: 18 }, (_, i) =>
            <rect key={i} x={i * 8 - 15} y="-40" height="190" width={i % 5 + 1} fill="#c8e881" />)}</g>
          <path fill="#f1ffdf" d="M57 5L20 57H44L35 96 81 37H55Z"/>
        </>}
        {kind === 3 && <>
          <circle cx="65" cy="27" r="16" fill="#fff7de"/>
          {Array.from({ length: 6 }, (_, i) => <path key={i} fill={`hsl(207 38% ${72-i*8}%)`}
            d={`M0 ${38+i*9}q25 ${i%2?22:-16} 50 0t50 0V101H0Z`} />)}
        </>}
        {kind === 4 && Array.from({ length: 24 }, (_, i) => <ellipse key={i} cx="50" cy="50" rx="24" ry="48"
          transform={`rotate(${i*7.5} 50 50)`} stroke="#ebffdb" strokeWidth=".65" fill="none" />)}
        {kind === 5 && Array.from({ length: 81 }, (_, i) => <circle key={i} cx={10 + i%9*10}
          cy={10 + Math.floor(i/9)*10} r={1.9 + 1.6*Math.cos(i*.34)} fill="#f8ebff"/>)}
        {kind === 6 && <><circle cx="36" cy="32" r="21" fill="#ffe29c"/>
          <path fill="#873938" d="M0 80L100 29V100H0Z"/><path fill="#e67947" d="M0 65L100 90V100H0Z"/></>}
      </svg>
      {item.url && <img alt="" src={item.url} onError={event => { event.currentTarget.hidden = true; }} />}
    </span>
  );
}

function reducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function RecordLabel({ id, title, coverCacheKey }: Label) {
  const [disc, setDisc] = useState<{ current: Print; previous?: Print }>({ current: { id, title } });
  const urls = useRef(new Set<string>());
  useLayoutEffect(() => {
    const owned = urls.current;
    return () => {
      owned.forEach(url => URL.revokeObjectURL(url));
      owned.clear();
    };
  }, []);
  useEffect(() => {
    for (const url of urls.current) {
      if (url !== disc.current.url && url !== disc.previous?.url) {
        URL.revokeObjectURL(url);
        urls.current.delete(url);
      }
    }
    if (!disc.previous) return;
    const timer = window.setTimeout(() => setDisc(latest =>
      latest === disc ? { current: disc.current } : latest), 200);
    return () => window.clearTimeout(timer);
  }, [disc]);

  useLayoutEffect(() => {
    if (id === disc.current.id && title === disc.current.title && coverCacheKey === disc.current.coverCacheKey) return;
    let disposed = false;
    let pending: string | undefined;
    const reduced = reducedMotion();
    const show = (url?: string) => {
      if (disposed) return;
      if (url) urls.current.add(url);
      pending = undefined;
      const current = { id, title, coverCacheKey, url };
      setDisc(old => ({
        current,
        previous: reduced || (!url && !old.current.url && old.current.id === id) ? undefined : old.current,
      }));
    };
    const load = async () => {
      if (!coverCacheKey) return show();
      try {
        const image = await getPlaylistImage(thumbnailKey(coverCacheKey));
        if (disposed) return;
        pending = URL.createObjectURL(new Blob([new Uint8Array(image.bytes).buffer], { type: image.mimeType }));
        const preview = new Image();
        preview.src = pending;
        await preview.decode?.();
        show(pending);
      } catch {
        if (pending) URL.revokeObjectURL(pending);
        show();
      }
    };
    // Skip transient rows without delaying the selection or the turntable.
    const timer = reduced || id === disc.current.id ? undefined : window.setTimeout(load, 100);
    if (timer === undefined) void load();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      if (pending) URL.revokeObjectURL(pending);
      pending = undefined;
    };
  }, [id, title, coverCacheKey, disc.current]);

  return (
    <span className="tt-label">
      {[disc.previous, disc.current].map(label => label &&
        <LabelArt key={label.url ?? label.id} item={label} />)}
    </span>
  );
}

function Turntable({ item, next }: { item: Label; next: () => void }) {
  const spin = useRef<HTMLSpanElement>(null);
  const lastId = useRef(item.id);
  const turn = useRef<{ animation: Animation; start: number; end: number } | null>(null);
  const [changing, setChanging] = useState(false);
  useLayoutEffect(() => {
    if (lastId.current === item.id) return;
    lastId.current = item.id;
    const prior = turn.current;
    // Sample the eased angle before replacing a running turn. Never queue revolutions.
    const progress = prior?.animation.effect?.getComputedTiming().progress;
    const moving = prior && progress != null && progress < 1;
    const start = moving ? (prior.start + (prior.end - prior.start) * progress) % 360 : 0;
    prior?.animation.cancel();
    turn.current = null;
    if (reducedMotion()) {
      setChanging(false);
      return;
    }
    const end = start > 120 ? 720 : 360;
    if (spin.current?.animate) {
      const animation = spin.current.animate(
        [{ transform: `rotate(${start}deg)` }, { transform: `rotate(${end}deg)` }],
        { duration: 730, delay: moving ? 0 : 54, fill: "backwards",
          easing: moving ? "cubic-bezier(.33,.5,.6,1)" : "cubic-bezier(.65,0,.35,1)" },
      );
      turn.current = { animation, start, end };
    }
    setChanging(true);
    const timer = window.setTimeout(() => setChanging(false), 640);
    return () => window.clearTimeout(timer);
  }, [item.id]);
  useLayoutEffect(() => () => turn.current?.animation.cancel(), []);

  return (
    <div className="tt-deck" data-changing={changing} style={{ "--tt-ink": inks[artwork(item)] } as CSSProperties}>
      <div className="tt-plinth" />
      <button type="button" className="tt-platter" aria-label="预览下一张唱片" title="预览下一张唱片" onClick={next}>
        <span className="tt-spin" ref={spin} aria-hidden="true">
          <span className="tt-dots" /><span className="tt-grooves" />
          <RecordLabel id={item.id} title={item.title} coverCacheKey={item.coverCacheKey} />
        </span>
        <span className="tt-light" /><span className="tt-pin" />
      </button>
      <TurntableArm />
      <div className="tt-wheel" />
    </div>
  );
}

export function PlaylistTurntable({ items, busy, initialId, returnRef }: {
  items: readonly RecordItem[];
  busy: boolean;
  initialId?: string;
  returnRef?: Ref<HTMLButtonElement>;
}) {
  const [selected, select] = useState(initialId);
  const index = Math.max(0, items.findIndex(row => row.id === selected));
  const current = items[index];
  const timer = useRef<number | undefined>(undefined);
  const list = useRef<HTMLDivElement>(null);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  if (!current) return null;

  function move(n: number, focus: boolean) {
    cancel();
    const i = (n + items.length) % items.length;
    select(items[i]!.id);
    const button = list.current?.querySelectorAll<HTMLButtonElement>(".playlist-open")[i];
    if (focus) button?.focus();
    else button?.scrollIntoView?.({ block: "nearest" });
  }

  return (
    <div className="record-shelf">
      <div className="record-layout">
        <div className="record-stage">
          <Turntable item={current} next={() => move(index + 1, false)} />
          <div className="record-caption">
            <div>
              <strong title={current.title}>{current.title}</strong>
              <small>{current.count} {current.folder ? "个视频" : "首歌曲"}</small>
            </div>
            <button type="button" disabled={busy || !current.count} className="record-play" onClick={current.play}
              aria-label={`播放全部 ${current.title}`} title={current.folder ? "播放收藏夹各视频第一 P" : "播放全部"}>
              <Icon name="play" size={21} />
            </button>
          </div>
        </div>
        <div className="record-index" ref={list} style={{ "--position": index } as CSSProperties}>
          <div className="record-needle" aria-hidden="true" />
          {items.map((row, i) => (
            <article className="record-row" key={row.id} data-active={i === index}
              onPointerEnter={event => {
                if (event.pointerType !== "mouse") return;
                cancel();
                timer.current = window.setTimeout(() => select(row.id), 100);
              }}
              onPointerLeave={cancel}
              onFocus={() => { cancel(); select(row.id); }}
              onKeyDown={event => {
                if (!(event.target as HTMLElement).matches(".playlist-open")) return;
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                move(i + (event.key === "ArrowDown" ? 1 : -1), true);
              }}>
              <i aria-hidden="true">{String(i + 1).padStart(2, "0")}</i>
              <h3>{row.title}</h3>
              {row.system && <small>系统歌单</small>}
              <span>{row.count} {row.folder ? "项" : "首"}</span>
              <PlaylistActions open={row.open} action={row.action} folder={row.folder} title={row.title}
                current={i === index} openRef={i === index ? returnRef : undefined} />
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}
