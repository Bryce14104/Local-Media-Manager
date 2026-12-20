import { useEffect, useMemo, useRef, useState } from "react";
import { collapseBursts as collapseBurstItems } from "../../studio/bursts";
import { isUndated } from "../../studio/catalog";
import { gridMetrics } from "../../studio/gridZoom";
import { formatShootDay, shootDay } from "../../studio/trips";
import type { PointerMods } from "../../studio/selection";
import type { GeoBounds, StudioItem, ViewMode } from "../../studio/types";
import { MediaCard } from "./MediaCard";
import { MediaMap } from "./MediaMap";
import { MediaTray } from "./MediaTray";

type MediaStageProps = {
  items: StudioItem[];
  total: number;
  viewMode: ViewMode;
  gridZoom: number;
  selectedIds: string[];
  primaryId: string | null;
  onView: (id: string) => void;
  selectMode: boolean;
  onSelectMode: (enabled: boolean) => void;
  onSelect: (id: string, mods: PointerMods) => void;
  onSelectVisible: () => void;
  onToggle: (id: string) => void;
  onAdd?: () => void;
  onClearFilters: () => void;
  filteredEmpty: boolean;
  onRegion: (bounds: GeoBounds) => void;
  onCluster: (ids: string[], label: string) => void;
  selectingCache?: boolean;
  onCacheBounds?: (bounds: GeoBounds) => void;
  onCancelCache?: () => void;
  onRequestCache?: (bounds: GeoBounds) => void;
  collapseBursts?: boolean;
  onDownload?: (id: string) => void;
  className?: string;
};

export function MediaStage({
  items,
  total,
  viewMode,
  gridZoom,
  selectedIds,
  primaryId,
  onView,
  selectMode,
  onSelectMode,
  onSelect,
  onSelectVisible,
  onToggle,
  onAdd,
  onClearFilters,
  filteredEmpty,
  onRegion,
  onCluster,
  selectingCache = false,
  onCacheBounds,
  onCancelCache,
  onRequestCache,
  collapseBursts = false,
  onDownload,
  className,
}: MediaStageProps) {
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null);
  const shown = useMemo(
    () => (collapseBursts && viewMode !== "map" ? collapseBurstItems(items) : items),
    [collapseBursts, items, viewMode],
  );

  function selectOnMap(id: string) {
    onView(id);
    setFocus({ id, nonce: Date.now() });
  }

  function activate(id: string, mods: PointerMods) {
    if (selectMode || mods.shift || mods.toggle) {
      onSelect(id, mods);
      return;
    }
    onView(id);
  }

  if (viewMode === "map") {
    return (
      <section className={`flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row ${className ?? ""}`}>
        <MediaMap
          items={items}
          primaryId={primaryId}
          focusRequest={focus}
          onOpen={selectOnMap}
          onRegion={onRegion}
          onCluster={onCluster}
          selectingCache={selectingCache}
          onCacheBounds={onCacheBounds}
          onCancelCache={onCancelCache}
          onRequestCache={onRequestCache}
          className="min-h-[240px] min-w-0 flex-1"
        />
        <MediaTray items={items} primaryId={primaryId} onSelect={selectOnMap} />
      </section>
    );
  }

  return (
    <section className={`flex min-h-0 min-w-0 flex-1 flex-col ${className ?? ""}`}>
      <header className="flex items-center gap-3 px-3 py-2">
        <p className="text-xs text-mute">
          {shown.length === total ? `${total} photos` : `${shown.length} of ${total}${collapseBursts ? " · one per burst" : ""}`}
        </p>
        <button
          type="button"
          aria-pressed={selectMode}
          onClick={() => onSelectMode(!selectMode)}
          className={`ml-auto rounded-full px-2.5 py-1 text-[11px] ${
            selectMode ? "bg-teal text-teal-ink" : "text-mute hover:text-foam"
          }`}
        >
          {selectMode ? "Done" : "Select"}
        </button>
        {selectMode ? (
          <button type="button" onClick={onSelectVisible} className="text-[11px] text-mute hover:text-foam">
            All visible
          </button>
        ) : null}
      </header>

      <div data-media-scroll className="min-h-0 flex-1 overflow-auto px-4 pb-4">
        {total === 0 ? (
          <div className="rounded-2xl border border-dashed border-line px-5 py-12 text-center">
            <p className="text-sm">No photos in this library yet</p>
            <p className="mx-auto mt-2 max-w-md text-sm text-mute">
              Add media and choose a folder. Shelf indexes the files where they already are.
            </p>
            {onAdd ? (
              <button
                type="button"
                onClick={onAdd}
                className="mt-4 rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink"
              >
                Add media
              </button>
            ) : null}
          </div>
        ) : filteredEmpty ? (
          <div className="rounded-2xl border border-dashed border-line px-5 py-12 text-center">
            <p className="text-sm">No frames match these filters.</p>
            <button
              type="button"
              onClick={onClearFilters}
              className="mt-4 rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink"
            >
              Clear filters
            </button>
          </div>
        ) : viewMode === "timeline" ? (
          <Timeline
            items={shown}
            zoom={gridZoom}
            selectedIds={selectedIds}
            primaryId={primaryId}
            selectMode={selectMode}
            onOpen={activate}
            onToggle={onToggle}
            onDownload={onDownload}
          />
        ) : (
          <Grid
            items={shown}
            zoom={gridZoom}
            selectedIds={selectedIds}
            primaryId={primaryId}
            selectMode={selectMode}
            onOpen={activate}
            onToggle={onToggle}
            onDownload={onDownload}
          />
        )}
      </div>
    </section>
  );
}

function Grid({
  items,
  zoom,
  selectedIds,
  primaryId,
  selectMode,
  onOpen,
  onToggle,
  onDownload,
}: {
  items: StudioItem[];
  zoom: number;
  selectedIds: string[];
  primaryId: string | null;
  selectMode: boolean;
  onDownload?: (id: string) => void;
  onOpen: (id: string, mods: PointerMods) => void;
  onToggle: (id: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [windowed, setWindowed] = useState({
    width: 0,
    start: 0,
    end: Math.min(items.length, 60),
    padTop: 0,
    padBottom: 0,
    cols: 1,
  });
  const metricsRef = useRef({ cols: 1, stride: 240, hostTop: 0 });
  const { minPx, gapPx, roomy, dense } = gridMetrics(zoom);
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const scroller = host.closest("[data-media-scroll]");
    const measure = () => {
      const width = host.clientWidth;
      if (width <= 0) return;
      const cols = Math.max(1, Math.floor((width + gapPx) / (minPx + gapPx)));
      const cellW = (width - gapPx * (cols - 1)) / cols;
      const imageH = roomy ? cellW * 0.75 : cellW;
      const metaH = roomy ? 28 : dense ? 0 : 24;
      const rowH = imageH + metaH + 2;
      const stride = rowH + gapPx;
      const rows = Math.ceil(items.length / cols);
      const viewH = scroller instanceof HTMLElement ? scroller.clientHeight : window.innerHeight;
      const scrollTop = scroller instanceof HTMLElement ? scroller.scrollTop : 0;
      const hostTop =
        scroller instanceof HTMLElement
          ? host.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scrollTop
          : 0;
      metricsRef.current = { cols, stride, hostTop };
      const localStart = scrollTop - hostTop;
      const localEnd = localStart + viewH;
      const startRow = Math.min(rows, Math.max(0, Math.floor(localStart / stride) - 2));
      const endRow = Math.min(rows, Math.max(startRow, Math.ceil(localEnd / stride) + 2));
      const start = Math.min(items.length, startRow * cols);
      const end = Math.min(items.length, endRow * cols);
      const padTop = startRow * stride;
      const padBottom = Math.max(0, (rows - endRow) * stride);
      setWindowed((prev) =>
        prev.width === width &&
        prev.start === start &&
        prev.end === end &&
        prev.padTop === padTop &&
        prev.padBottom === padBottom &&
        prev.cols === cols
          ? prev
          : { width, start, end, padTop, padBottom, cols },
      );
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
    observer.observe(host);
    if (scroller instanceof HTMLElement) {
      scroller.addEventListener("scroll", onScroll, { passive: true });
      observer.observe(scroller);
    }
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      if (scroller instanceof HTMLElement) scroller.removeEventListener("scroll", onScroll);
    };
  }, [dense, gapPx, items.length, minPx, roomy, zoom]);

  // Keep virtualized keyboard/lightbox focus reachable even when offscreen.
  useEffect(() => {
    if (!primaryId) return;
    const host = hostRef.current;
    if (!host) return;
    const index = items.findIndex((item) => item.id === primaryId);
    if (index < 0) return;
    const scroller = host.closest("[data-media-scroll]");
    if (!(scroller instanceof HTMLElement)) return;
    const { cols, stride, hostTop } = metricsRef.current;
    const rowTop = hostTop + Math.floor(index / Math.max(1, cols)) * stride;
    const rowBottom = rowTop + stride;
    if (rowTop < scroller.scrollTop) {
      scroller.scrollTop = Math.max(0, rowTop - 8);
    } else if (rowBottom > scroller.scrollTop + scroller.clientHeight) {
      scroller.scrollTop = Math.max(0, rowBottom - scroller.clientHeight + 8);
    }
  }, [items, primaryId]);

  const slice = items.slice(windowed.start, windowed.end);

  return (
    <div ref={hostRef} style={{ paddingTop: windowed.padTop, paddingBottom: windowed.padBottom }}>
      <div
        className="grid"
        style={{
          gap: gapPx,
          gridTemplateColumns: `repeat(${windowed.cols}, minmax(0, 1fr))`,
        }}
      >
        {slice.map((item) => (
          <MediaCard
            key={item.id}
            item={item}
            zoom={zoom}
            selected={selected.has(item.id)}
            focused={primaryId === item.id && !selected.has(item.id) && selectedIds.length === 0}
            selectMode={selectMode}
            onOpen={(mods) => onOpen(item.id, mods)}
            onToggle={() => onToggle(item.id)}
            onDownload={item.originalOnline && onDownload ? () => onDownload(item.id) : undefined}
          />
        ))}
      </div>
    </div>
  );
}

function Timeline(props: Parameters<typeof Grid>[0]) {
  const days = useMemo(() => {
    const groups: { day: string; label: string; items: StudioItem[] }[] = [];
    const byDay = new Map<string, { day: string; label: string; items: StudioItem[] }>();
    for (const item of props.items) {
      const undated = isUndated(item);
      const day = undated ? "__undated__" : shootDay(item);
      let entry = byDay.get(day);
      if (!entry) {
        entry = { day, label: undated ? "Undated" : formatShootDay(day), items: [] };
        byDay.set(day, entry);
        groups.push(entry);
      }
      entry.items.push(item);
    }
    // Undated frames sit at the very top, whatever the sort.
    groups.sort((left, right) => (left.day === "__undated__" ? -1 : right.day === "__undated__" ? 1 : 0));
    return groups;
  }, [props.items]);

  return (
    <div className="space-y-6">
      {days.map((group) => (
        <section key={group.day}>
          <h2 className="sticky top-0 z-10 mb-3 flex items-baseline justify-between bg-studio/90 py-2 text-xs uppercase tracking-[0.16em] text-mute backdrop-blur-sm">
            <span>{group.label}</span>
            <span className="font-mono text-[10px]">{group.items.length}</span>
          </h2>
          <Grid {...props} items={group.items} />
        </section>
      ))}
    </div>
  );
}
