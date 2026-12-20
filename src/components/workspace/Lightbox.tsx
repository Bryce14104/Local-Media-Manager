import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { formatTimestamp } from "../../lib/format";
import type { SlideshowSettings } from "../../studio/slideshow";
import type { StudioItem } from "../../studio/types";
import { DownloadCloudButton } from "./DownloadCloudButton";
import { ProgressiveMedia } from "./ProgressiveMedia";
import { SlideshowControls } from "./SlideshowControls";

type LightboxProps = {
  item: StudioItem;
  before: StudioItem | null;
  after: StudioItem | null;
  index: number;
  count: number;
  strip?: StudioItem[];
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
  onJump?: (id: string) => void;
  onRotate?: () => void;
  onReveal?: () => void;
  onOriginal?: () => void;
  onCopyPath?: () => void;
  onEdit?: () => void;
  onSimilar?: () => void;
  comparePrevious?: boolean;
  onToggleCompare?: () => void;
  poolIds?: string[];
  slideshow: SlideshowSettings;
  onSlideshow: (settings: SlideshowSettings) => void;
  onMarkIn?: (ms: number) => void;
  onMarkOut?: (ms: number) => void;
  onDownload?: () => void;
  autoPlay?: boolean;
  suspended?: boolean;
};

export function Lightbox({
  item,
  before,
  after,
  index,
  count,
  strip = [],
  onClose,
  onPrev,
  onNext,
  onJump,
  onRotate,
  onReveal,
  onOriginal,
  onCopyPath,
  onEdit,
  onSimilar,
  comparePrevious = false,
  onToggleCompare,
  poolIds = [],
  slideshow: slideshowSettings,
  onSlideshow,
  onMarkIn,
  onMarkOut,
  onDownload,
  autoPlay = false,
  suspended = false,
}: LightboxProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dragX = useRef<number | null>(null);
  const wheel = useRef({ at: 0, carry: 0 });
  const onNextRef = useRef(onNext);
  const onPrevRef = useRef(onPrev);
  const onJumpRef = useRef(onJump);
  const onMarkInRef = useRef(onMarkIn);
  const onMarkOutRef = useRef(onMarkOut);
  const onToggleCompareRef = useRef(onToggleCompare);
  onNextRef.current = onNext;
  onPrevRef.current = onPrev;
  onJumpRef.current = onJump;
  onMarkInRef.current = onMarkIn;
  onMarkOutRef.current = onMarkOut;
  onToggleCompareRef.current = onToggleCompare;
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [immersive, setImmersive] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const holdTimer = useRef<number | null>(null);
  const holding = useRef(false);
  const origin = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const [slideshow, setSlideshow] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [videoState, setVideoState] = useState({ playing: false, current: 0, duration: 0, muted: false });

  useEffect(() => {
    closeRef.current?.focus();
    return () => {
      if (holdTimer.current != null) {
        window.clearTimeout(holdTimer.current);
        holdTimer.current = null;
      }
    };
  }, []);

  // Keep keyboard focus inside the lightbox while it is open (role="dialog"
  // promises modality; without this, Tab walks into the app behind the overlay).
  useEffect(() => {
    if (suspended) return;
    const root = rootRef.current;
    if (!root) return;
    const focusables = () =>
      Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === root)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }
    root.addEventListener("keydown", onKey);
    return () => root.removeEventListener("keydown", onKey);
  }, [suspended]);

  useEffect(() => {
    if (autoPlay) setSlideshow(true);
  }, [autoPlay]);

  // Keep the transport row in step with the playing element.
  useEffect(() => {
    if (!videoEl) return;
    const sync = () =>
      setVideoState({
        playing: !videoEl.paused && !videoEl.ended,
        current: videoEl.currentTime || 0,
        duration: Number.isFinite(videoEl.duration) ? videoEl.duration : 0,
        muted: videoEl.muted,
      });
    sync();
    const events = ["timeupdate", "play", "pause", "ended", "volumechange", "loadedmetadata", "seeked"] as const;
    for (const name of events) videoEl.addEventListener(name, sync);
    return () => {
      for (const name of events) videoEl.removeEventListener(name, sync);
    };
  }, [videoEl]);

  useEffect(() => {
    if (!showSettings) return;
    function onPointer(event: PointerEvent) {
      if (settingsRef.current?.contains(event.target as Node)) return;
      setShowSettings(false);
    }
    window.addEventListener("pointerdown", onPointer);
    return () => window.removeEventListener("pointerdown", onPointer);
  }, [showSettings]);

  useEffect(() => {
    setNatural(null);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [item.id]);

  // Stable key for the slideshow pool so the advance timer is not torn down on
  // every parent render (Workspace passes a fresh array each time).
  const poolKey = poolIds.join("|");

  useEffect(() => {
    if (!slideshow) return;
    const ids = poolKey ? poolKey.split("|") : [item.id];

    function advance() {
      if (slideshowSettings.shuffle && ids.length > 1) {
        const others = ids.filter((id) => id !== item.id);
        const pick = others[Math.floor(Math.random() * others.length)];
        if (pick) onJumpRef.current?.(pick);
        return;
      }
      if (index + 1 < count) {
        onNextRef.current?.();
        return;
      }
      if (slideshowSettings.loop && ids[0]) {
        onJumpRef.current?.(ids[0]);
        return;
      }
      setSlideshow(false);
    }

    const video = rootRef.current?.querySelector("video");
    if (slideshowSettings.waitForVideo && video && item.format === "video") {
      video.muted = false;
      void video.play().catch(() => undefined);
      // Advance on `ended`, but never stall forever if playback fails silently.
      const fallback = window.setTimeout(advance, Math.max(6000, (item.durationMs ?? 0) + 2000));
      const onEnded = () => {
        window.clearTimeout(fallback);
        advance();
      };
      video.addEventListener("ended", onEnded);
      return () => {
        window.clearTimeout(fallback);
        video.removeEventListener("ended", onEnded);
      };
    }
    const timer = window.setTimeout(advance, slideshowSettings.intervalMs);
    return () => window.clearTimeout(timer);
  }, [count, index, item.format, item.id, poolKey, slideshow, slideshowSettings]);

  useEffect(() => {
    const sync = () => setImmersive(document.fullscreenElement === rootRef.current);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  const beforeUrl = before ? (before.proxyUrl ?? before.previewUrl ?? null) : null;
  const afterUrl = after ? (after.proxyUrl ?? after.previewUrl ?? null) : null;
  const itemPreloadUrl = item.proxyUrl ?? item.previewUrl ?? null;
  useEffect(() => {
    // Depend on the URL strings, not the item objects, so a fresh object from
    // the parent (e.g. with `wantOriginal` on) does not re-download neighbours.
    const images = [beforeUrl, afterUrl, itemPreloadUrl]
      .filter((url): url is string => Boolean(url))
      .map((url) => {
        const img = new Image();
        img.decoding = "async";
        img.src = url;
        return img;
      });
    return () => {
      for (const img of images) img.src = "";
    };
  }, [beforeUrl, afterUrl, itemPreloadUrl]);

  useEffect(() => {
    if (suspended) return;
    const onKey = (event: KeyboardEvent) => {
      const typing =
        event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
      if (typing) return;
      if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        void toggleFullscreen();
      }
      if (event.key === " ") {
        const video = rootRef.current?.querySelector("video");
        if (video) {
          event.stopPropagation();
          event.preventDefault();
          video.muted = false;
          if (video.paused) void video.play().catch(() => undefined);
          else video.pause();
          return;
        }
        event.preventDefault();
        setSlideshow((current) => !current);
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setZoom((current) => Math.min(4, current + 0.25));
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        setZoom((current) => Math.max(1, current - 0.25));
      }
      if (event.key === "z" || event.key === "Z") {
        event.preventDefault();
        setZoom((current) => {
          if (current > 1.05) {
            setPan({ x: 0, y: 0 });
            return 1;
          }
          return 3;
        });
      }
      if ((event.key === "i" || event.key === "I") && item.format === "video" && onMarkInRef.current) {
        const video = rootRef.current?.querySelector("video");
        event.preventDefault();
        onMarkInRef.current?.(Math.round((video?.currentTime ?? 0) * 1000));
      }
      if ((event.key === "o" || event.key === "O") && item.format === "video" && onMarkOutRef.current) {
        const video = rootRef.current?.querySelector("video");
        event.preventDefault();
        onMarkOutRef.current?.(Math.round((video?.currentTime ?? 0) * 1000));
      }
      if ((event.key === "c" || event.key === "C") && onToggleCompareRef.current) {
        event.preventDefault();
        onToggleCompareRef.current?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [item.format, suspended]);

  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      // Let the filmstrip scroll horizontally instead of changing frames.
      if ((event.target as Element | null)?.closest?.("[data-strip-scroll]")) return;
      event.preventDefault();
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (delta === 0) return;
      const now = performance.now();
      if (now - wheel.current.at > 160) wheel.current.carry = 0;
      wheel.current.at = now;
      wheel.current.carry += delta;
      if (wheel.current.carry >= 40) {
        wheel.current.carry = 0;
        onNextRef.current();
      } else if (wheel.current.carry <= -40) {
        wheel.current.carry = 0;
        onPrevRef.current();
      }
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, []);

  const width = item.width ?? natural?.width ?? null;
  const height = item.height ?? natural?.height ?? null;
  const captured = formatCapture(item.capturedAt);
  const atStart = index <= 0;
  const atEnd = index >= count - 1;
  const clip = item.format === "video";

  function toggleVideoTransport(el: HTMLVideoElement) {
    if (el.paused || el.ended) {
      el.muted = false;
      void el.play().catch(() => undefined);
    } else {
      el.pause();
    }
  }

  async function toggleFullscreen() {
    const node = rootRef.current;
    if (!node) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await node.requestFullscreen();
    } catch {
      setImmersive((current) => !current);
    }
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture is unavailable for this pointer type.
    }
    dragX.current = event.clientX;
    origin.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
    holding.current = false;
    if (holdTimer.current) window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => {
      holding.current = true;
      setZoom(3);
    }, 180);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (dragX.current == null) return;
    if (holding.current || zoom > 1.05) {
      setPan({
        x: origin.current.panX + (event.clientX - origin.current.x),
        y: origin.current.panY + (event.clientY - origin.current.y),
      });
    }
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (holdTimer.current) {
      window.clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
    if (dragX.current == null) return;
    const delta = event.clientX - dragX.current;
    dragX.current = null;
    if (holding.current) {
      holding.current = false;
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    if (Math.abs(delta) < 10) {
      if (zoom > 1) {
        setZoom(1);
        setPan({ x: 0, y: 0 });
        return;
      }
      setImmersive((current) => !current);
      return;
    }
    if (zoom > 1) return;
    if (delta > 72) onPrev();
    else if (delta < -72) onNext();
  }

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label={item.fileName}
      className="fixed inset-0 z-50 bg-black text-foam"
    >
      <div
        className="absolute inset-0"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          dragX.current = null;
          holding.current = false;
          if (holdTimer.current) window.clearTimeout(holdTimer.current);
        }}
      >
        <div
          className={`relative h-full w-full bg-black ${comparePrevious && before ? "grid grid-cols-2" : ""}`}
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "center center",
          }}
        >
          {comparePrevious && before ? (
            <ProgressiveMedia item={before} fit="contain" playback="hold" quality="full" />
          ) : null}
          <ProgressiveMedia
            item={item}
            fit="contain"
            playback="play"
            quality={immersive || zoom > 1.05 ? "full" : "proxy"}
            onSize={(nextWidth, nextHeight) => setNatural({ width: nextWidth, height: nextHeight })}
            onVideo={setVideoEl}
          />
        </div>
      </div>

      {onDownload && item.originalOnline ? (
        <div className="absolute bottom-28 right-5 z-30 md:bottom-24">
          <DownloadCloudButton onClick={onDownload} className="h-10 w-10" />
        </div>
      ) : null}

      <header
        className={`pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center gap-2 px-3 py-3 md:px-4 ${
          immersive ? "bg-transparent" : "bg-gradient-to-b from-black/70 to-transparent"
        }`}
      >
        {immersive ? null : (
          <p className="min-w-0 flex-1 truncate text-sm text-white/80">
            {item.fileName}
            <span className="ml-2 font-mono text-[11px] text-white/60">
              {index + 1} / {count}
              {slideshow ? " · playing" : ""}
            </span>
          </p>
        )}
        <div
          className={`pointer-events-auto flex max-w-full flex-wrap items-center justify-end gap-0.5 rounded-full border border-white/12 bg-black/50 p-1 backdrop-blur-md ${
            immersive ? "ml-auto" : ""
          }`}
        >
          {onEdit && !immersive ? (
            <BarLabel onClick={onEdit} accent>
              Edit
            </BarLabel>
          ) : null}
          {onSimilar && !immersive ? <BarLabel onClick={onSimilar}>Similar</BarLabel> : null}
          <div className="relative" ref={settingsRef}>
            <div className="flex overflow-hidden rounded-full border border-white/10">
              <button
                type="button"
                onClick={() => setSlideshow((current) => !current)}
                className={`px-3 py-1.5 text-xs ${slideshow ? "bg-teal text-teal-ink" : "text-foam hover:bg-white/10"}`}
              >
                {slideshow ? "Pause" : "Slideshow"}
              </button>
              <button
                type="button"
                aria-label="Slideshow settings"
                aria-expanded={showSettings}
                onClick={() => setShowSettings((current) => !current)}
                className="border-l border-white/10 px-2 text-foam hover:bg-white/10"
              >
                <Caret />
              </button>
            </div>
            {showSettings ? (
              <div className="absolute right-0 top-[calc(100%+0.5rem)] z-30 w-72 rounded-2xl border border-white/12 bg-[#171b22] p-3 text-foam shadow-2xl">
                <p className="mb-2 text-[11px] uppercase tracking-[0.14em] text-mute">Slideshow</p>
                <SlideshowControls settings={slideshowSettings} onChange={onSlideshow} />
              </div>
            ) : null}
          </div>
          {immersive ? null : <span className="mx-0.5 hidden h-4 w-px bg-white/15 sm:block" />}
          {immersive ? null : onRotate ? (
            <BarAction label="Rotate" onClick={onRotate}>
              <RotateIcon />
            </BarAction>
          ) : null}
          {immersive ? null : onCopyPath ? (
            <BarAction label="Copy path" onClick={onCopyPath}>
              <CopyIcon />
            </BarAction>
          ) : null}
          {immersive ? null : onReveal ? (
            <BarAction label="Show file" onClick={onReveal}>
              <RevealIcon />
            </BarAction>
          ) : null}
          {immersive ? null : onOriginal ? (
            <BarLabel onClick={onOriginal}>{item.originalOnline ? "Original" : "Full res"}</BarLabel>
          ) : null}
          {!clip ? (
            <BarAction label={immersive ? "Exit fullscreen" : "Full screen"} onClick={() => void toggleFullscreen()}>
              {immersive ? <ExitFullIcon /> : <FullIcon />}
            </BarAction>
          ) : null}
          {immersive ? null : (
            <>
              <span className="mx-0.5 hidden h-4 w-px bg-white/15 sm:block" />
              <BarIcon label="Close" onClick={onClose} buttonRef={closeRef}>
                <CloseIcon />
              </BarIcon>
            </>
          )}
        </div>
      </header>

      {immersive ? null : (
        <>
          <button
            type="button"
            aria-label="Previous frame"
            disabled={atStart}
            onClick={onPrev}
            className="absolute left-2 top-1/2 z-20 hidden h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-white/10 bg-black/35 text-foam backdrop-blur-sm transition hover:border-teal hover:text-teal disabled:pointer-events-none disabled:opacity-20 md:grid"
          >
            <Chevron direction="left" />
          </button>
          <button
            type="button"
            aria-label="Next frame"
            disabled={atEnd}
            onClick={onNext}
            className="absolute right-2 top-1/2 z-20 hidden h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-white/10 bg-black/35 text-foam backdrop-blur-sm transition hover:border-teal hover:text-teal disabled:pointer-events-none disabled:opacity-20 md:grid"
          >
            <Chevron direction="right" />
          </button>
        </>
      )}

      {immersive ? null : (
      <footer
        className={`pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/80 to-transparent px-3 pt-12 ${
          clip ? "pb-16 md:pb-20" : "pb-3"
        }`}
      >
        {onToggleCompare && before ? (
          <div className="pointer-events-auto mb-2 flex justify-center gap-1">
            <Hud onClick={onToggleCompare} active={comparePrevious}>
              Two-up
            </Hud>
          </div>
        ) : null}
        {videoEl ? (
          <div className="pointer-events-auto mx-auto mb-2 flex w-fit max-w-full items-center gap-1.5 rounded-full border border-white/12 bg-black/55 px-2 py-1 backdrop-blur-md">
            <TransportButton label={videoState.playing ? "Pause" : "Play"} onClick={() => toggleVideoTransport(videoEl)}>
              {videoState.playing ? <PauseIcon /> : <PlayIcon />}
            </TransportButton>
            <span className="w-10 text-right font-mono text-[11px] text-white/70">{formatClock(videoState.current)}</span>
            <input
              type="range"
              min={0}
              max={Math.max(0.1, videoState.duration)}
              step={0.05}
              value={Math.min(videoState.current, videoState.duration || 0)}
              onChange={(event) => {
                videoEl.currentTime = Number(event.currentTarget.value);
              }}
              aria-label="Seek"
              className="h-1.5 w-48 cursor-pointer accent-teal md:w-72"
            />
            <span className="w-10 font-mono text-[11px] text-white/70">{formatClock(videoState.duration)}</span>
            <TransportButton
              label={videoState.muted ? "Unmute" : "Mute"}
              onClick={() => {
                videoEl.muted = !videoEl.muted;
              }}
            >
              {videoState.muted ? <MutedIcon /> : <SoundIcon />}
            </TransportButton>
            <TransportButton label="Full screen" onClick={() => void toggleFullscreen()}>
              <FullIcon />
            </TransportButton>
          </div>
        ) : null}
        {item.format === "video" ? (
          <p className="mb-1 text-center text-[11px] text-white/55">
            {item.durationMs ? `${Math.round(item.durationMs / 1000)}s` : "clip"}
            {item.videoCodec ? ` · ${item.videoCodec}` : ""}
            {item.markInMs != null ? ` · in ${(item.markInMs / 1000).toFixed(1)}s` : ""}
            {item.markOutMs != null ? ` · out ${(item.markOutMs / 1000).toFixed(1)}s` : ""}
            {" · I in / O out"}
          </p>
        ) : null}
        {item.matchReasons && item.matchReasons.length > 0 ? (
          <p className="mb-1 text-center text-[11px] text-white/55">{item.matchReasons.join(" · ")}</p>
        ) : null}
        <p className="pointer-events-none mb-2 hidden truncate px-1 font-mono text-[11px] text-white/50 md:block">
          {captured}
          {width && height ? ` · ${width} × ${height}` : ""}
          {item.camera && item.camera !== "Unknown camera" ? ` · ${item.camera}` : ""}
        </p>
        {strip.length > 1 ? (
          <Filmstrip items={strip} currentId={item.id} onJump={onJump} />
        ) : null}
        <div className="pointer-events-auto mt-2 flex justify-center md:hidden">
          <button
            type="button"
            aria-label="Previous frame"
            disabled={atStart}
            onClick={onPrev}
            className="grid h-10 w-10 place-items-center rounded-full border border-white/10 text-foam disabled:opacity-20"
          >
            <Chevron direction="left" />
          </button>
          <button
            type="button"
            aria-label="Next frame"
            disabled={atEnd}
            onClick={onNext}
            className="ml-2 grid h-10 w-10 place-items-center rounded-full border border-white/10 text-foam disabled:opacity-20"
          >
            <Chevron direction="right" />
          </button>
        </div>
      </footer>
      )}
    </div>
  );
}

const STRIP_STRIDE = 60;
const STRIP_WINDOW = 30;

function stripWindow(items: StudioItem[], currentId: string): { start: number; end: number } {
  const index = items.findIndex((item) => item.id === currentId);
  if (index < 0) return { start: 0, end: Math.min(items.length, STRIP_WINDOW * 2) };
  return {
    start: Math.max(0, index - STRIP_WINDOW),
    end: Math.min(items.length, index + STRIP_WINDOW + 1),
  };
}

function Filmstrip({
  items,
  currentId,
  onJump,
}: {
  items: StudioItem[];
  currentId: string;
  onJump?: (id: string) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [windowed, setWindowed] = useState(() => stripWindow(items, currentId));

  useEffect(() => {
    setWindowed(stripWindow(items, currentId));
  }, [items, currentId]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      const start = Math.max(0, Math.floor(el.scrollLeft / STRIP_STRIDE) - 8);
      const end = Math.min(items.length, start + Math.ceil(el.clientWidth / STRIP_STRIDE) + 16);
      setWindowed((cur) => (cur.start === start && cur.end === end ? cur : { start, end }));
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [items.length]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const node = el.querySelector<HTMLElement>(`[data-strip="${CSS.escape(currentId)}"]`);
    if (!node) return;
    // Scroll only the strip itself (never ancestor containers, which made the
    // whole lightbox jump) so the active frame stays centred as you navigate.
    const elRect = el.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();
    const delta = nodeRect.left - elRect.left - (elRect.width - nodeRect.width) / 2;
    el.scrollTo({ left: Math.max(0, el.scrollLeft + delta), behavior: "smooth" });
  }, [currentId]);

  const start = Math.min(windowed.start, items.length);
  const end = Math.min(windowed.end, items.length);
  const slice = items.slice(start, end);
  return (
    <div ref={scroller} data-strip-scroll className="pointer-events-auto flex gap-1 overflow-x-auto">
      <span aria-hidden style={{ width: start * STRIP_STRIDE, flexShrink: 0 }} />
      {slice.map((frame) => (
        <button
          key={frame.id}
          type="button"
          data-strip={frame.id}
          aria-label={frame.fileName}
          aria-current={frame.id === currentId ? "true" : undefined}
          onClick={() => onJump?.(frame.id)}
          className={`h-14 w-14 shrink-0 overflow-hidden rounded-md [content-visibility:auto] ${
            frame.id === currentId ? "ring-2 ring-teal ring-offset-1 ring-offset-black" : "opacity-65 hover:opacity-100"
          }`}
        >
          {frame.previewUrl ? (
            <img src={frame.previewUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
          ) : null}
        </button>
      ))}
      <span aria-hidden style={{ width: Math.max(0, items.length - end) * STRIP_STRIDE, flexShrink: 0 }} />
    </div>
  );
}

function Hud({
  children,
  onClick,
  active,
}: {
  children: ReactNode;
  onClick: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full px-2.5 py-1 text-[11px] ${active ? "bg-teal text-teal-ink" : "border border-white/15 bg-black/40 text-white/80"}`}
    >
      {children}
    </button>
  );
}

function TransportButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-foam hover:bg-white/15"
    >
      {children}
    </button>
  );
}

function BarLabel({
  children,
  onClick,
  accent,
}: {
  children: ReactNode;
  onClick: () => void;
  accent?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full px-3 py-1.5 text-xs font-medium ${
        accent ? "bg-teal text-teal-ink" : "text-foam hover:bg-white/10"
      }`}
    >
      {children}
    </button>
  );
}

function BarAction({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-xs text-foam/90 hover:bg-white/10 hover:text-teal"
    >
      <span className="opacity-80">{children}</span>
      {label}
    </button>
  );
}

function BarIcon({
  label,
  onClick,
  children,
  buttonRef,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="grid h-8 w-8 place-items-center rounded-full text-foam hover:bg-white/10 hover:text-teal"
    >
      {children}
    </button>
  );
}

function Caret() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
      <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      <path d="M3 3l8 8M11 3l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function RotateIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden>
      <path
        d="M3.5 8A4.5 4.5 0 1 0 8 3.5h1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path d="M7 1.5 9.5 3.5 7 5.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      <rect x="4.5" y="4.5" width="7" height="8" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2.5 9.5V2.8A1.3 1.3 0 0 1 3.8 1.5H9" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function RevealIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      <path d="M2 11.5V4.2L6.2 2.5H12v9H2z" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2 6.5h10" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function FullIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
      <path
        d="M2.5 6.5V2.5h4M13.5 6.5V2.5h-4M2.5 9.5v4h4M13.5 9.5v4h-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ExitFullIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
      <path
        d="M6.5 2.5v4h-4M9.5 2.5v4h4M6.5 13.5v-4h-4M9.5 13.5v-4h4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function PlayIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      <path d="M3 1.5v11L12 7 3 1.5Z" fill="currentColor" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      <rect x="3" y="2" width="3" height="10" rx="0.6" fill="currentColor" />
      <rect x="8" y="2" width="3" height="10" rx="0.6" fill="currentColor" />
    </svg>
  );
}

function SoundIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
      <path d="M3 6h2l3-2.6v9.2L5 10H3V6Z" fill="currentColor" />
      <path d="M10.4 5.4a4 4 0 0 1 0 5.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function MutedIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
      <path d="M3 6h2l3-2.6v9.2L5 10H3V6Z" fill="currentColor" />
      <path d="m10.4 6 3 4M13.4 6l-3 4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function Chevron({ direction }: { direction: "left" | "right" }) {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden className={direction === "left" ? "rotate-180" : ""}>
      <path d="M6.5 3.5 12 9l-5.5 5.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function formatCapture(value: string): string {
  const millis = Date.parse(value);
  if (Number.isNaN(millis) || millis <= 0) return "Undated";
  return formatTimestamp(Math.floor(millis / 1000));
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const remainder = total % 60;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}
