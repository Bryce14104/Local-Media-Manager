import { useEffect, useRef, useState } from "react";
import { placeName } from "../../studio/catalog";
import { FrameStill } from "./FrameStill";
import { formatLabel } from "../../studio/query";
import type { StudioItem } from "../../studio/types";

type MediaTrayProps = {
  items: StudioItem[];
  primaryId: string | null;
  onSelect: (id: string) => void;
};

const ROW_STRIDE = 98;
const OVERSCAN = 6;

export function MediaTray({ items, primaryId, onSelect }: MediaTrayProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [windowed, setWindowed] = useState({ start: 0, end: Math.min(items.length, 30) });

  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const measure = () => {
      const start = Math.max(0, Math.floor(box.scrollTop / ROW_STRIDE) - OVERSCAN);
      const end = Math.min(items.length, Math.ceil((box.scrollTop + box.clientHeight) / ROW_STRIDE) + OVERSCAN);
      setWindowed((current) => (current.start === start && current.end === end ? current : { start, end }));
    };
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    measure();
    const observer = new ResizeObserver(onScroll);
    observer.observe(box);
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      box.removeEventListener("scroll", onScroll);
    };
  }, [items.length]);

  useEffect(() => {
    const box = scroller.current;
    if (!primaryId || !box) return;
    const index = items.findIndex((item) => item.id === primaryId);
    if (index < 0) return;
    const targetTop = Math.max(0, index * ROW_STRIDE - (box.clientHeight - ROW_STRIDE) / 2);
    box.scrollTo({ top: targetTop, behavior: "smooth" });
  }, [primaryId, items]);

  const start = Math.min(windowed.start, items.length);
  const end = Math.min(windowed.end, items.length);
  const slice = items.slice(start, end);
  const padTop = start * ROW_STRIDE;
  const padBottom = Math.max(0, (items.length - end) * ROW_STRIDE);

  return (
    <aside className="flex max-h-[46%] min-h-0 w-full shrink-0 flex-col border-t border-[#2ee0c5]/25 bg-[#0f1115] lg:max-h-none lg:w-[22rem] lg:border-t-0 lg:border-l">
      <div className="px-4 pb-2 pt-4">
        <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-mute">Library</p>
        <p className="mt-1 text-sm tracking-tight text-foam">
          {items.length === 1 ? "1 frame" : `${items.length} frames`}
        </p>
      </div>
      <div
        ref={scroller}
        role="listbox"
        aria-label="Frames"
        className="min-h-0 flex-1 overflow-y-auto px-3 pb-4"
      >
        {items.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-[#2ee0c5]/25 px-4 py-8 text-center text-sm text-mute">
            No frames in this view.
          </p>
        ) : (
          <div className="space-y-2" style={{ paddingTop: padTop, paddingBottom: padBottom }}>
            {slice.map((item) => {
              const active = item.id === primaryId;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  data-tray-id={item.id}
                  aria-selected={active}
                  onClick={() => onSelect(item.id)}
                  className={`flex w-full gap-3 rounded-2xl border bg-[#171b22] p-2 text-left transition-colors ${
                    active ? "border-[#2ee0c5]" : "border-[#2ee0c5]/35 hover:border-[#2ee0c5]/70"
                  }`}
                >
                  <div className="h-[4.5rem] w-[4.5rem] shrink-0 overflow-hidden rounded-xl">
                    <FrameStill id={item.id} fileName={item.fileName} src={item.previewUrl} />
                  </div>
                  <span className="min-w-0 py-0.5">
                    <span className={`block truncate text-sm font-medium tracking-tight ${active ? "text-[#2ee0c5]" : "text-foam"}`}>
                      {item.fileName}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-mute">
                      {placeName(item.folder)} · {shortDate(item.capturedAt)}
                    </span>
                    <span className="mt-1 block truncate font-mono text-[10px] tracking-wide text-mute">
                      {item.camera} · {formatLabel(item.format)}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}

function shortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" }).format(date);
}
