import { useEffect, useMemo, useRef, useState } from "react";
import { needsBlobVideoWorkaround, playableUrl } from "../../lib/api";
import { stageStyle } from "../../studio/develop";
import type { StudioItem } from "../../studio/types";
import { FrameStill } from "./FrameStill";

type ProgressiveMediaProps = {
  item: StudioItem;
  fit?: "cover" | "contain";
  playback?: "hold" | "play";
  quality?: "proxy" | "full";
  className?: string;
  onSize?: (width: number, height: number) => void;
  onVideo?: (element: HTMLVideoElement | null) => void;
};

type Layer = {
  id: string;
  still: string;
};

type VideoCandidate = {
  href: string;
  file: string | null;
};

export function ProgressiveMedia({
  item,
  fit = "contain",
  playback = "hold",
  quality = "proxy",
  className,
  onSize,
  onVideo,
}: ProgressiveMediaProps) {
  const stillSrc = item.proxyUrl ?? item.previewUrl ?? null;
  const wantsVideo = item.format === "video";
  const fullSrc =
    quality === "full" && item.format !== "video"
      ? item.originalOnline
        ? (item.originalUrl ?? item.inspectUrl ?? null)
        : (item.inspectUrl ?? null)
      : null;
  const [layer, setLayer] = useState<Layer | null>(() => (stillSrc ? { id: item.id, still: stillSrc } : null));
  const [blobSrc, setBlobSrc] = useState<string | null>(null);
  const [fullReady, setFullReady] = useState<string | null>(null);
  const [paused, setPaused] = useState(true);
  const [showingVideo, setShowingVideo] = useState(false);
  const [busy, setBusy] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const wantPlay = useRef(false);
  const incoming = useRef(0);
  const onSizeRef = useRef(onSize);
  onSizeRef.current = onSize;
  const onVideoRef = useRef(onVideo);
  onVideoRef.current = onVideo;

  // Videos play the real file (native frame rate) when its drive is online, and
  // fall back to the 3 fps on-disk proxy if the codec isn't decodable here. On
  // Linux the custom-protocol video workaround needs the small proxy, so it is
  // the only candidate there.
  const videoCandidates = useMemo<VideoCandidate[]>(() => {
    if (item.format !== "video") return [];
    const list: VideoCandidate[] = [];
    if (item.originalOnline && item.originalUrl && !needsBlobVideoWorkaround()) {
      list.push({ href: item.originalUrl, file: null });
    }
    if (item.playUrl) {
      list.push({ href: item.playUrl, file: item.playFile ?? null });
    }
    return list;
  }, [item.format, item.originalOnline, item.originalUrl, item.playUrl, item.playFile]);
  const [videoAttempt, setVideoAttempt] = useState<{ id: string; attempt: number }>({ id: item.id, attempt: 0 });
  const attempt = videoAttempt.id === item.id ? videoAttempt.attempt : 0;
  const activeVideo = videoCandidates[Math.min(attempt, Math.max(0, videoCandidates.length - 1))] ?? null;
  const activeVideoHref = activeVideo?.href ?? null;
  const activeVideoFile = activeVideo?.file ?? null;

  useEffect(() => {
    const token = incoming.current + 1;
    incoming.current = token;
    wantPlay.current = false;
    setBusy(false);
    setPaused(true);
    setShowingVideo(false);
    setFullReady(null);
    setBlobSrc(null);
    // Clear any previous frame's still so the last photo does not linger.
    setLayer(null);
    if (!stillSrc) {
      return undefined;
    }
    {
      let cancel = false;
      const image = new Image();
      image.decoding = "sync";
      const commit = (src: string) => {
        if (cancel || incoming.current !== token) return;
        setLayer({ id: item.id, still: src });
        if (image.naturalWidth > 0) onSizeRef.current?.(image.naturalWidth, image.naturalHeight);
      };
      image.onload = () => {
        const decoded = image.decode?.();
        if (decoded) void decoded.then(() => commit(stillSrc)).catch(() => commit(stillSrc));
        else commit(stillSrc);
      };
      image.onerror = () => {
        if (cancel || incoming.current !== token) return;
        const fallback = item.previewUrl && item.previewUrl !== stillSrc ? item.previewUrl : null;
        if (fallback) commit(fallback);
        else setLayer(null);
      };
      image.src = stillSrc;
      if (image.complete && image.naturalWidth > 0) commit(stillSrc);
      return () => {
        cancel = true;
        image.onload = null;
        image.onerror = null;
      };
    }
  }, [item.id, stillSrc, item.previewUrl]);

  useEffect(() => {
    if (!wantsVideo || !activeVideoHref) {
      setBlobSrc(null);
      return;
    }
    let cancel = false;
    void playableUrl(activeVideoFile, activeVideoHref)
      .then((url) => {
        if (!cancel) setBlobSrc(url);
      })
      .catch(() => {
        if (!cancel) {
          setBlobSrc(null);
          setBusy(false);
        }
      });
    return () => {
      cancel = true;
    };
  }, [item.id, activeVideoHref, activeVideoFile, wantsVideo]);

  // Hand the live <video> up so the lightbox chrome can render its own transport
  // controls (native ones land under the header and are unreadable).
  useEffect(() => {
    onVideoRef.current?.(videoRef.current);
    return () => {
      onVideoRef.current?.(null);
    };
  }, [blobSrc]);

  useEffect(() => {
    if (!fullSrc || fullSrc === layer?.still) {
      setFullReady(null);
      return;
    }
    let cancel = false;
    const image = new Image();
    image.decoding = "async";
    image.onload = () => {
      const finish = () => {
        if (cancel) return;
        setFullReady(fullSrc);
        if (image.naturalWidth > 0) onSizeRef.current?.(image.naturalWidth, image.naturalHeight);
      };
      // Wait for a complete decode before showing the original, otherwise the
      // webview paints a large/progressive image top-down and leaves the rest
      // as a grey band.
      const decoded = image.decode?.();
      if (decoded) void decoded.then(finish).catch(finish);
      else finish();
    };
    image.onerror = () => {
      if (!cancel) setFullReady(null);
    };
    image.src = fullSrc;
    return () => {
      cancel = true;
    };
  }, [fullSrc, layer?.still, item.id]);

  const fitClass = fit === "cover" ? "h-full w-full object-cover" : "h-full w-full object-contain";

  async function startVideo(video: HTMLVideoElement) {
    if (video.ended || video.currentTime >= Math.max(0, (video.duration || 0) - 0.05)) {
      video.currentTime = 0;
    }
    try {
      video.muted = false;
      await video.play();
    } catch {
      video.muted = true;
      await video.play().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!blobSrc || !wantPlay.current) return;
    const video = videoRef.current;
    if (video) void startVideo(video);
  }, [blobSrc]);

  async function togglePlay(event?: { stopPropagation: () => void }) {
    event?.stopPropagation();
    const video = videoRef.current;
    if (video && !video.paused && showingVideo) {
      wantPlay.current = false;
      video.pause();
      return;
    }
    wantPlay.current = true;
    setBusy(true);
    if (!blobSrc) {
      const token = incoming.current;
      try {
        const url = await playableUrl(activeVideoFile, activeVideoHref);
        if (incoming.current !== token) return;
        if (url) setBlobSrc(url);
        else setBusy(false);
      } catch {
        if (incoming.current === token) setBusy(false);
      }
      return;
    }
    if (video) await startVideo(video);
    else setBusy(false);
  }

  if (!layer?.still && !wantsVideo) {
    return <FrameStill id={item.id} fileName={item.fileName} src={null} fit={fit} className={className} />;
  }

  return (
    <div
      className={`relative h-full w-full overflow-hidden bg-black ${className ?? ""}`}
      style={stageStyle(item.rotation, item.develop)}
    >
      {layer?.still ? (
        <img src={layer.still} alt={item.fileName} draggable={false} className={`absolute inset-0 ${fitClass}`} />
      ) : (
        <FrameStill id={item.id} fileName={item.fileName} src={null} fit={fit} />
      )}
      {fullReady && fullReady !== layer?.still ? (
        <img src={fullReady} alt="" draggable={false} className={`absolute inset-0 ${fitClass}`} />
      ) : null}
      {wantsVideo ? (
        <div
          className="absolute inset-0"
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
        >
          {blobSrc ? (
            <video
              ref={videoRef}
              key={`${item.id}:${blobSrc}`}
              src={blobSrc}
              playsInline
              preload="auto"
              className={`absolute inset-0 ${fitClass} ${showingVideo ? "opacity-100" : "opacity-0"}`}
              onLoadedMetadata={(event) => onSize?.(event.currentTarget.videoWidth, event.currentTarget.videoHeight)}
              onError={() => {
                // Original file failed to decode (unsupported codec, dropped
                // drive) — drop to the 3 fps proxy if we have one.
                setBusy(false);
                setVideoAttempt((current) => {
                  const used = current.id === item.id ? current.attempt : 0;
                  const next = Math.min(used + 1, Math.max(0, videoCandidates.length - 1));
                  return { id: item.id, attempt: next };
                });
              }}
              onPlaying={() => {
                setShowingVideo(true);
                setPaused(false);
                setBusy(false);
              }}
              onPlay={() => {
                setPaused(false);
                setBusy(false);
              }}
              onPause={() => setPaused(true)}
              onEnded={() => {
                setPaused(true);
                setShowingVideo(false);
              }}
            />
          ) : null}
          {playback === "play" && paused && !showingVideo ? (
            activeVideoHref ? (
              <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center">
                <button
                  type="button"
                  aria-label="Play"
                  disabled={busy && !blobSrc}
                  onClick={(event) => void togglePlay(event)}
                  className="pointer-events-auto grid h-20 w-20 place-items-center rounded-full bg-black/70 text-white shadow-lg ring-1 ring-white/20"
                >
                  <svg width="28" height="32" viewBox="0 0 28 32" aria-hidden>
                    <path d="M4 2.5v27L25 16 4 2.5Z" fill="currentColor" />
                  </svg>
                </button>
              </div>
            ) : (
              <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center">
                <p className="pointer-events-auto rounded-full bg-black/60 px-3 py-1 text-xs text-white/80">
                  Plug the drive in to play this clip
                </p>
              </div>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
