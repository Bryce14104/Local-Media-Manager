import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { mediaSrc } from "../lib/mediaSrc";
import { formatBytes } from "../lib/format";
import {
  deleteFromDisk,
  desktopBridgeAvailable,
  errorMessage,
  logSearch,
  fetchConcepts,
  fetchInsights,
  fetchLibrary,
  indexPaths,
  searchEmbeddings,
  similarTo,
  cloneVirtual,
  copyNewFromRoot,
  downloadOriginals,
  previewImport,
  relinkFolder,
  libraryHealth,
  pickImportPaths,
  pickDirectory,
  pauseCatalog,
  stopCatalog,
  ejectVolume,
  exportTravelLibrary,
  openLibrary,
  newLibrary,
  writeXmp,
  setMarks,
  exportSubclip,
  rebuildPreviews,
  ffmpegStatus,
  getSettings,
  saveSettings,
  backupStatus,
  saveBackupRule,
  runBackup,
  setBackupDestination,
  removeFromLibrary,
  revealPath,
  setColor,
  setFlags,
  setKeywords,
  setNotes,
  setRating,
  setRotation,
  setDevelop,
  albumMediaIds,
  createAlbum,
  addToAlbum,
  renameAlbum,
  deleteAlbum,
  removeFromAlbum,
  exportMedia,
  writeBytes,
  listAlbums,
  listVolumes,
  listWatches,
  rescanWatched,
  removeVolume,
} from "../lib/api";
import type { AlbumRecord, BackupStatus, ConceptIndex, Entitlement, ImportPreview, MediaKind, MediaRecord, Settings, VolumeRecord, WatchedRoot } from "../lib/types";
import { AddMediaModal, Modal } from "../components/drawers/AddMediaModal";
import { UpgradeModal } from "../components/drawers/UpgradeModal";
import { HelpModal } from "../components/drawers/HelpModal";
import { BatchExportModal } from "../components/drawers/BatchExportModal";
import { PlugDriveModal } from "../components/drawers/PlugDriveModal";
import { PreferencesModal, type PrefGroup } from "../components/drawers/PreferencesModal";
import { InspectorPanel } from "../components/panels/InspectorPanel";
import { TopBar } from "../components/shell/TopBar";
import { TelemetryBar } from "../components/shell/TelemetryBar";
import {
  activateKey,
  entitlementLabel,
  INITIAL_ENTITLEMENT,
  isLocked,
  readEntitlement,
  refreshEntitlement,
  releaseDevice,
} from "../lib/license";
import { ComparePane } from "../components/workspace/ComparePane";
import { Lightbox } from "../components/workspace/Lightbox";
import { DevelopStudio } from "../components/develop/DevelopStudio";
import { FilterRail } from "../components/workspace/FilterRail";
import { SourceList } from "../components/workspace/SourceList";
import { InsightsView } from "../components/workspace/InsightsView";
import { MediaStage } from "../components/workspace/MediaStage";
import { SelectionBar } from "../components/workspace/SelectionBar";
import { createCatalog, duplicateIds, itemFromRecord, mergeItems, otherCopies, sortItems } from "./catalog";
import { itemsFromFiles, revokeImportedUrls } from "./previews";
import { clampGridZoom, readGridZoom, writeGridZoom } from "./gridZoom";
import { applyInsights } from "./insights";
import { applySelection, type PointerMods } from "./selection";
import {
  applyGrade,
  autoGradeFromUrls,
  developSourceUrls,
  isNeutralDevelop,
  type DevelopSettings,
} from "./develop";
import { DEFAULT_EXPORT, blobToBytes, renderExportBlob } from "./exportFrame";
import {
  AUTO_SCAN_POLL_MS,
  newlyPlugged,
  readAutoScanOnPlug,
  readPreset,
  readSort,
  readViewMode,
  writeAutoScanOnPlug,
  writePreset,
  writeSort,
  writeViewMode,
} from "./libraryPrefs";
import { numericSuffix } from "./insights";
import { DEFAULT_SETTINGS } from "../lib/settings";
import { readSlideshowSettings, writeSlideshowSettings, type SlideshowSettings } from "./slideshow";
import type { MapZoom } from "./mapRegions";
import { applySearchMode, emptySuggestions, filterItems, filterLabel, parseQuery, suggestions, upsertFilter } from "./query";
import type {
  ActiveFilter,
  GeoBounds,
  ColorLabel,
  FlagStatus,
  LayoutPreset,
  SortKey,
  PanelMode,
  StudioAction,
  StudioItem,
  Suggestion,
  Telemetry,
  ViewMode,
} from "./types";

const INITIAL_TELEMETRY: Telemetry = {
  scanLabel: "Idle · catalog ready",
  scanProgress: null,
  syncLabel: "SQLite · ready",
  storageUsed: "—",
  storageFree: "—",
  exportLabel: null,
  pipeline: null,
};

/** Cheap structural compare so the 2.5 s drive poll does not re-render the app. */
function sameVolumes(a: VolumeRecord[], b: VolumeRecord[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (
      left.fingerprint !== right.fingerprint ||
      left.online !== right.online ||
      left.mediaCount !== right.mediaCount ||
      left.mediaBytes !== right.mediaBytes ||
      left.label !== right.label ||
      left.lastSeenAt !== right.lastSeenAt
    ) {
      return false;
    }
  }
  return true;
}

export function Workspace() {
  const inputRef = useRef<HTMLInputElement>(null);
  const desktop = desktopBridgeAvailable();
  const [entitlement, setEntitlement] = useState<Entitlement>(INITIAL_ENTITLEMENT);
  const locked = isLocked(entitlement);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [prefGroup, setPrefGroup] = useState<PrefGroup>("library");
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [backup, setBackup] = useState<BackupStatus | null>(null);
  const [items, setItems] = useState<StudioItem[]>(() => (desktop ? [] : createCatalog()));
  const [query, setQuery] = useState("");
  const [aiSearch, setAiSearch] = useState(storedAiSearch);
  const [filters, setFilters] = useState<ActiveFilter[]>([]);
  const [viewMode, setViewMode] = useState<ViewMode>(readViewMode);
  const [gridZoom, setGridZoom] = useState(readGridZoom);
  const [sort, setSort] = useState<SortKey>(readSort);
  const [slideshow, setSlideshow] = useState(readSlideshowSettings);
  const [autoScanOnPlug, setAutoScanOnPlug] = useState(readAutoScanOnPlug);
  const autoScanBusy = useRef(false);
  const [developOpen, setDevelopOpen] = useState(false);
  const [batchDevelop, setBatchDevelop] = useState(false);
  const [preset, setPreset] = useState<LayoutPreset>(readPreset);
  const [panelMode, setPanelMode] = useState<PanelMode>("hidden");
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [panelPosition, setPanelPosition] = useState({ x: 64, y: 72 });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [primaryId, setPrimaryId] = useState<string | null>(null);
  const [modal, setModal] = useState<"add" | "export" | "preferences" | "help" | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [lightboxId, setLightboxId] = useState<string | null>(null);
  const lightboxIdRef = useRef<string | null>(null);
  lightboxIdRef.current = lightboxId;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    body: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null>(null);
  const anchorRef = useRef<string | null>(null);
  const jobToken = useRef(0);
  const searchSeq = useRef(0);
  const [importBusy, setImportBusy] = useState(false);
  const [importMessage, setImportMessage] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [cacheZoom, setCacheZoom] = useState<MapZoom>(12);
  const [cacheBounds, setCacheBounds] = useState<GeoBounds | null>(null);
  const [selectingCache, setSelectingCache] = useState(false);
  const [volumes, setVolumes] = useState<VolumeRecord[]>([]);
  const [watches, setWatches] = useState<WatchedRoot[]>([]);
  const [albums, setAlbums] = useState<AlbumRecord[]>([]);
  const [plugHint, setPlugHint] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [pendingImportRoots, setPendingImportRoots] = useState<string[] | null>(null);
  const [collapseBursts, setCollapseBursts] = useState(false);
  const [comparePrevious, setComparePrevious] = useState(false);
  const [healthLine, setHealthLine] = useState<string | null>(null);
  const [catalogPaused, setCatalogPaused] = useState(false);
  const [ffmpegOk, setFfmpegOk] = useState<boolean | null>(null);
  const [needsLook, setNeedsLook] = useState(false);
  const [slideshowPlay, setSlideshowPlay] = useState(false);
  const itemsRef = useRef<StudioItem[]>([]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!desktopBridgeAvailable()) return;
    void ffmpegStatus()
      .then(setFfmpegOk)
      .catch(() => setFfmpegOk(null));
  }, []);

  useEffect(() => {
    if (!desktopBridgeAvailable()) return;
    let cancel = false;
    void readEntitlement().then((next) => {
      if (cancel) return;
      setEntitlement(next);
      if (isLocked(next)) setUpgradeOpen(true);
    });
    void refreshEntitlement().then((next) => {
      if (!cancel) setEntitlement(next);
    });
    return () => {
      cancel = true;
    };
  }, []);

  useEffect(() => {
    if (!desktopBridgeAvailable()) return;
    let cancel = false;
    void getSettings()
      .then((next) => {
        if (!cancel) setSettings(next);
      })
      .catch(() => undefined);
    return () => {
      cancel = true;
    };
  }, []);

  useEffect(() => {
    if (!desktopBridgeAvailable()) return;
    let cancel = false;
    void backupStatus()
      .then((next) => {
        if (!cancel) setBackup(next);
      })
      .catch(() => undefined);
    return () => {
      cancel = true;
    };
  }, []);

  useEffect(() => {
    writeViewMode(viewMode);
  }, [viewMode]);

  useEffect(() => {
    writeSort(sort);
  }, [sort]);

  useEffect(() => {
    writePreset(preset);
  }, [preset]);

  useEffect(() => {
    const bytes = volumes.reduce((sum, volume) => sum + volume.mediaBytes, 0);
    const count = volumes.reduce((sum, volume) => sum + volume.mediaCount, 0);
    setTelemetry((current) => ({
      ...current,
      storageUsed: formatBytes(bytes),
      storageFree: `${count.toLocaleString()} ${count === 1 ? "file" : "files"}`,
    }));
  }, [volumes]);

  function changeSettings(next: Settings) {
    setSettings(next);
    if (!desktopBridgeAvailable()) return;
    void saveSettings(next)
      .then(setSettings)
      .catch(reportError);
  }

  function refreshBackup() {
    if (!desktopBridgeAvailable()) return;
    void backupStatus()
      .then(setBackup)
      .catch(() => undefined);
  }

  async function chooseBackupDestination() {
    const path = await pickDirectory().catch(() => null);
    if (!path) return;
    try {
      await setBackupDestination(path);
      refreshBackup();
    } catch (error) {
      reportError(error);
    }
  }

  async function toggleBackupRule(fingerprint: string, label: string, enabled: boolean) {
    try {
      await saveBackupRule(fingerprint, label, enabled);
      refreshBackup();
    } catch (error) {
      reportError(error);
    }
  }

  async function runBackupNow(fingerprint: string) {
    try {
      setToast("Backing up…");
      const report = await runBackup(fingerprint);
      setToast(
        report.copied > 0
          ? `Backed up ${report.copied} files${report.failed ? ` · ${report.failed} failed` : ""}`
          : report.failed
            ? `Backup failed on ${report.failed} files`
            : "Backup up to date",
      );
      refreshBackup();
    } catch (error) {
      reportError(error);
    }
  }

  const [wantOriginal, setWantOriginal] = useState(false);
  const [conceptIndex, setConceptIndex] = useState<ConceptIndex | null>(null);
  const [conceptsLive, setConceptsLive] = useState(() => desktopBridgeAvailable());
  const [telemetry, setTelemetry] = useState<Telemetry>(INITIAL_TELEMETRY);

  const dupes = useMemo(() => duplicateIds(items), [items]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const resolvedFilters = useMemo(
    () =>
      [
        ...filters.map((filter) => (filter.kind === "duplicates" ? { ...filter, ids: dupes } : filter)),
        ...(needsLook ? [{ id: "cull", kind: "cull" as const }] : []),
      ],
    [dupes, filters, needsLook],
  );
  const visible = useMemo(
    () => sortItems(filterItems(items, resolvedFilters), sort),
    [items, resolvedFilters, sort],
  );
  // The command list only changes when the library's shape changes, not on every
  // thumbnail flush, so rebuild it on a coarse signal instead of each `items` identity.
  const emptyPalette = useMemo(() => emptySuggestions(items), [items.length]);
  const palette = useMemo(
    () => (query.trim() ? suggestions(query, items, aiSearch) : emptyPalette),
    [query, items, aiSearch, emptyPalette],
  );
  itemsRef.current = items;
  const primary = items.find((item) => item.id === primaryId) ?? null;
  const primaryCopies = useMemo(() => (primary ? otherCopies(items, primary) : []), [items, primary]);
  const lightboxPool = useMemo(
    () => (visible.some((item) => item.id === lightboxId) ? visible : items),
    [items, lightboxId, visible],
  );
  const lightboxIndex = lightboxPool.findIndex((item) => item.id === lightboxId);
  const lightboxItem = lightboxIndex >= 0 ? (lightboxPool[lightboxIndex] ?? null) : null;
  // The lightbox filmstrip is the whole current pool in view order — a standard
  // strip across every frame, not just those sharing a capture-time burst.
  const lightboxStrip = lightboxPool;
  const activeAlbumId = filters.reduce<number | null>(
    (found, entry) => (entry.kind === "album" ? entry.albumId : found),
    null,
  );
  const comparePair: [StudioItem | null, StudioItem | null] = [
    items.find((item) => item.id === selectedIds[0]) ?? null,
    items.find((item) => item.id === selectedIds[1]) ?? null,
  ];
  const hasEnabledBackupRules = useMemo(
    () => Boolean(backup?.destination && backup.rules.some((rule) => rule.enabled)),
    [backup],
  );
  const backupRef = useRef<BackupStatus | null>(null);
  backupRef.current = backup;

  useEffect(() => {
    if (!desktopBridgeAvailable()) return;
    let cancel = false;
    void fetchLibrary()
      .then(async ({ media }) => {
        if (cancel) return;
        const [snapshot, concepts] = await Promise.all([
          fetchInsights().catch(() => null),
          fetchConcepts().catch(() => null),
        ]);
        if (cancel) return;
        if (concepts) {
          setConceptIndex(concepts);
          setConceptsLive(true);
        } else {
          setConceptsLive(false);
        }
        const library = media.map(presentRecord);
        setItems(snapshot ? applyInsights(library, snapshot) : library);
        void refreshSources();
      })
      .catch(() => {
        if (!cancel) setConceptsLive(false);
      });
    return () => {
      cancel = true;
    };
  }, []);

  useEffect(() => {
    if (!desktopBridgeAvailable()) return;
    let stop: (() => void) | undefined;
    let cancel = false;
    const pending: ThumbnailReady[] = [];
    let timer: number | null = null;
    const flush = () => {
      timer = null;
      if (pending.length === 0) return;
      const batch = pending.splice(0, pending.length);
      const byId = new Map(batch.map((ready) => [`library-${ready.id}`, ready]));
      setItems((current) =>
        current.map((item) => {
          const ready = byId.get(item.id);
          return ready
            ? withPreview(item, ready.thumbnailPath, ready.proxyPath, ready.playPath, ready.filePath)
            : item;
        }),
      );
    };
    void listen<ThumbnailReady>("thumbnail-ready", (event) => {
      pending.push(event.payload);
      // Previews arrive far faster than the UI needs them. Coalescing into
      // ~7 updates a second keeps a big import from thrashing the whole app.
      if (timer != null) return;
      timer = window.setTimeout(flush, 150);
    }).then((unlisten) => {
      if (cancel) unlisten();
      else stop = unlisten;
    });
    return () => {
      cancel = true;
      if (timer != null) window.clearTimeout(timer);
      stop?.();
    };
  }, []);

  useEffect(() => {
    if (!desktopBridgeAvailable()) return;
    let stop: (() => void) | undefined;
    let cancel = false;
    const pending: StudioItem[] = [];
    let timer: number | null = null;
    const flush = () => {
      timer = null;
      if (cancel || pending.length === 0) return;
      const batch = pending.splice(0, pending.length);
      setItems((current) => mergeItems(batch, current));
    };
    void listen<MediaRecord>("media-ready", (event) => {
      pending.push(presentRecord(event.payload));
      if (timer != null) return;
      timer = window.setTimeout(flush, 150);
    }).then((unlisten) => {
      if (cancel) unlisten();
      else stop = unlisten;
    });
    return () => {
      cancel = true;
      if (timer != null) window.clearTimeout(timer);
      stop?.();
    };
  }, []);

  useEffect(() => {
    if (!desktopBridgeAvailable()) return;
    let stop: (() => void) | undefined;
    let cancel = false;
    let doneTimer: number | null = null;
    void listen<JobProgress>("library-progress", (event) => {
      if (cancel) return;
      const job = event.payload;
      if (job.phase === "warning") {
        setFfmpegOk(false);
        setToast(job.label);
        return;
      }
      if (job.phase === "done") {
        void fetchLibrary()
          .then(async ({ media }) => {
            if (cancel) return;
            const snapshot = await fetchInsights().catch(() => null);
            if (cancel) return;
            const library = media.map(presentRecord);
            setItems(snapshot ? applyInsights(library, snapshot) : library);
          })
          .catch(() => undefined);
        void fetchConcepts()
          .then((concepts) => {
            if (cancel) return;
            setConceptIndex(concepts);
            setConceptsLive(true);
          })
          .catch(() => {
            if (!cancel) setConceptsLive(false);
          });
        const token = jobToken.current;
        setTelemetry((current) => ({
          ...current,
          scanLabel: job.label,
          scanProgress: 1,
          syncLabel: "SQLite · ready",
          pipeline: current.pipeline
            ? { phase: job.phase, label: job.label, done: job.done, total: Math.max(job.total, 1) }
            : null,
        }));
        if (doneTimer != null) window.clearTimeout(doneTimer);
        doneTimer = window.setTimeout(() => {
          doneTimer = null;
          if (cancel || jobToken.current !== token) return;
          setTelemetry((current) => ({
            ...current,
            scanLabel: "Idle · catalog ready",
            scanProgress: null,
            pipeline: null,
          }));
          setImportMessage(null);
          setImportBusy(false);
        }, 1200);
        return;
      }
      const ratio = job.total > 0 ? Math.min(1, job.done / job.total) : 0;
      const percent = Math.round(ratio * 100);
      setTelemetry((current) => ({
        ...current,
        scanLabel: job.total > 0 ? `${job.label} · ${job.done} of ${job.total}` : job.label,
        scanProgress: job.total > 0 ? ratio : null,
        syncLabel: "SQLite · writing",
        pipeline: { phase: job.phase, label: job.label, done: job.done, total: job.total },
      }));
      setImportMessage(job.total > 0 ? `${job.label} · ${percent}%` : job.label);
    }).then((unlisten) => {
      if (cancel) unlisten();
      else stop = unlisten;
    });
    return () => {
      cancel = true;
      if (doneTimer != null) window.clearTimeout(doneTimer);
      stop?.();
    };
  }, []);

  function blockIfLocked(): boolean {
    if (!locked) return false;
    setUpgradeOpen(true);
    return true;
  }

  async function handleActivate(key: string) {
    const next = await activateKey(key);
    setEntitlement(next);
    setUpgradeOpen(false);
    if (next.mode === "licensed") setToast("Licence activated — thank you!");
  }

  async function handleDeactivate() {
    const next = await releaseDevice();
    setEntitlement(next);
    setToast("This device has been released");
  }

  function reportError(error: unknown) {
    setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
  }

  /** The status badge in the bottom bar opens Preferences → Licence. */
  function openStatusLink() {
    openLicencePreferences();
  }

  useEffect(() => {
    if (!desktopBridgeAvailable() || locked || (!autoScanOnPlug && !hasEnabledBackupRules)) return;
    let cancel = false;
    let previous: VolumeRecord[] | null = null;

    async function tick() {
      if (cancel || autoScanBusy.current) return;
      const next = await listVolumes().catch(() => null);
      if (!next || cancel) return;
      setVolumes((current) => (sameVolumes(current, next) ? current : next));
      if (previous == null) {
        previous = next;
        return;
      }
      const plugged = newlyPlugged(previous, next);
      previous = next;
      if (plugged.length === 0) return;
      autoScanBusy.current = true;
      try {
        for (const volume of plugged) {
          if (cancel) return;
          if (autoScanOnPlug) {
            setTelemetry((current) => ({
              ...current,
              scanLabel: `Scanning ${volume.label}`,
              syncLabel: "SQLite · writing",
            }));
            const report = await rescanWatched(volume.fingerprint);
            if (cancel) return;
            const { media } = await fetchLibrary();
            if (cancel) return;
            await paintLibrary(media);
            if (cancel) return;
            await refreshSources();
            if (cancel) return;
            void readEntitlement().then((ent) => {
              if (!cancel) setEntitlement(ent);
            });
            previous = await listVolumes().catch(() => next);
            const line = report.indexed
              ? `${volume.label} is back — ${report.indexed} new · ${report.unchanged} unchanged`
              : `${volume.label} is back — no new files`;
            setToast(line);
            setTelemetry((current) => ({
              ...current,
              scanLabel: line,
            }));
          }
          // Back up this drive if a rule is enabled for it, even when autoScanOnPlug is off.
          const hasRule = backupRef.current?.rules.some(
            (rule) => rule.source_fingerprint === volume.fingerprint && rule.enabled,
          );
          if (hasRule && backupRef.current?.destination) {
            void runBackup(volume.fingerprint)
              .then((backupReport) => {
                if (cancel) return;
                if (backupReport.copied > 0) {
                  setToast(`Backed up ${backupReport.copied} files from ${volume.label}`);
                }
                refreshBackup();
              })
              .catch(() => undefined);
          }
        }
      } catch (error) {
        if (!cancel) setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
      } finally {
        autoScanBusy.current = false;
      }
    }

    void tick();
    const timer = window.setInterval(() => void tick(), AUTO_SCAN_POLL_MS);
    return () => {
      cancel = true;
      window.clearInterval(timer);
    };
  }, [autoScanOnPlug, hasEnabledBackupRules, locked]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      const typing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement;
      const command = event.metaKey || event.ctrlKey;
        if (command && event.key.toLowerCase() === "a") {
        if (typing || modal || confirmDelete || lightboxId || viewMode === "map" || viewMode === "insights" || preset === "compare") return;
        event.preventDefault();
        setSelectMode(true);
        const ids = visible.map((item) => item.id);
        setSelectedIds(ids);
        if (ids[0]) {
          anchorRef.current = ids[0];
          setPrimaryId((current) => current ?? ids[0]);
        }
        return;
      }
      if (event.key === "Escape") {
        if (selectingCache) return;
        if (developOpen) return;
        if (lightboxId) {
          if (document.fullscreenElement) {
            event.preventDefault();
            void document.exitFullscreen();
            return;
          }
          event.preventDefault();
          closeLightbox();
          return;
        }
        if (confirmDelete) {
          setConfirmDelete(false);
          return;
        }
        if (modal) {
          if (modal === "add" && importBusy) return;
          setModal(null);
          return;
        }
        if (typing) return;
        if (selectMode) {
          setSelectMode(false);
          setSelectedIds([]);
          return;
        }
        if (selectedIds.length > 0) {
          setSelectedIds([]);
          return;
        }
        if (panelMode === "floating") setPanelMode("hidden");
        return;
      }
      if (typing || modal || confirmDelete) return;
      if ((event.key === "e" || event.key === "E") && lightboxId && !developOpen) {
        const current = items.find((item) => item.id === lightboxId);
        if (current) {
          event.preventDefault();
          requireOriginal(current, () => {
            setBatchDevelop(false);
            setDevelopOpen(true);
          });
          return;
        }
      }
      if (developOpen) return;
      const focusId = lightboxId ?? primaryId;
      if (lightboxId) {
        if (event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === "j" || event.key === "J") {
          event.preventDefault();
          stepLightbox(1);
          return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowUp" || event.key === "k" || event.key === "K") {
          event.preventDefault();
          stepLightbox(-1);
          return;
        }
      } else {
        if (event.key === "j" || event.key === "ArrowRight" || event.key === "ArrowDown") {
          event.preventDefault();
          movePrimary(1);
        }
        if (event.key === "k" || event.key === "ArrowLeft" || event.key === "ArrowUp") {
          event.preventDefault();
          movePrimary(-1);
        }
        if (event.key === "Enter" && primaryId) {
          event.preventDefault();
          viewItem(primaryId);
        }
        if (event.key === "i") {
          event.preventDefault();
          setPanelMode((current) => (current === "hidden" ? "docked" : "hidden"));
        }
      }
      if (/^[1-5]$/.test(event.key) && focusId) {
        event.preventDefault();
        rate(focusId, Number(event.key));
      }
      if (event.key === "0" && focusId) {
        event.preventDefault();
        rate(focusId, null);
      }
      if ((event.key === "p" || event.key === "P") && focusId) {
        event.preventDefault();
        void applyFlag(focusId, "pick");
      }
      if ((event.key === "x" || event.key === "X") && focusId) {
        event.preventDefault();
        void applyFlag(focusId, "reject");
      }
      if ((event.key === "u" || event.key === "U") && focusId) {
        event.preventDefault();
        void applyFlag(focusId, "unflagged");
      }
      if ((event.key === "r" || event.key === "R") && focusId) {
        event.preventDefault();
        void rotateItem(focusId);
      }
      if (event.key === "6" && focusId) void colorItem(focusId, "red");
      if (event.key === "7" && focusId) void colorItem(focusId, "yellow");
      if (event.key === "8" && focusId) void colorItem(focusId, "green");
      if (event.key === "9" && focusId) void colorItem(focusId, "blue");
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmDelete, developOpen, items, lightboxId, modal, panelMode, preset, primaryId, selectMode, selectedIds, selectingCache, viewMode, visible]);

  useEffect(() => {
    if (lightboxId && !items.some((item) => item.id === lightboxId)) setLightboxId(null);
  }, [lightboxId, items]);

  function applyPreset(next: LayoutPreset) {
    if (next !== "map") setSelectingCache(false);
    setPreset(next);
    setPanelCollapsed(false);
    if (next === "inspect") {
      setPanelMode("docked");
      setViewMode((mode) => (mode === "map" ? "compact" : mode));
    } else if (next === "map") {
      setPanelMode("hidden");
      setViewMode("map");
    } else {
      setPanelMode("hidden");
      if (next === "browse") setViewMode((mode) => (mode === "map" ? "compact" : mode));
    }
  }

  function chooseView(mode: ViewMode) {
    if (mode !== "map") setSelectingCache(false);
    setViewMode(mode);
    if (mode === "map") {
      setPreset("map");
      setPanelMode("hidden");
      return;
    }
    setPreset((current) => (current === "map" || current === "compare" ? "browse" : current));
  }

  function openAdd() {
    if (blockIfLocked()) return;
    setImportError(null);
    setImportMessage(null);
    setImportPreview(null);
    setPendingImportRoots(null);
    setModal("add");
  }

  function revealCopy(copy: StudioItem) {
    setPrimaryId(copy.id);
    setSelectedIds([copy.id]);
    setPanelMode((current) => (current === "hidden" ? "docked" : current));
  }

  function openPreferences() {
    setSelectingCache(false);
    setPrefGroup("library");
    setModal("preferences");
  }

  function openLicencePreferences() {
    setSelectingCache(false);
    setPrefGroup("licence");
    setModal("preferences");
  }

  /** The map asked to cache the area it is showing. */
  function requestCacheFromMap(bounds: GeoBounds) {
    setCacheBounds(bounds);
    setSelectingCache(false);
    setPrefGroup("map");
    setModal("preferences");
  }

  function beginCacheSelect() {
    setSelectingCache(true);
    setModal(null);
    setViewMode("map");
    setPreset("map");
    setPanelMode("hidden");
  }

  function finishCacheSelect(bounds: GeoBounds) {
    setCacheBounds(bounds);
    setSelectingCache(false);
    setModal("preferences");
  }

  function cancelCacheSelect() {
    setSelectingCache(false);
    setModal("preferences");
  }

  function revealMapGrid() {
    setPreset("map");
    setViewMode("map");
    setPanelMode("hidden");
    setPanelCollapsed(false);
  }

  function applyRegion(bounds: GeoBounds) {
    setFilters((current) => {
      const withoutCluster = current.filter((filter) => filter.kind !== "cluster");
      return upsertFilter(withoutCluster, { kind: "region", ...bounds });
    });
    revealMapGrid();
  }

  function applyCluster(ids: string[], label: string) {
    setFilters((current) => {
      const withoutRegion = current.filter((filter) => filter.kind !== "region");
      return upsertFilter(withoutRegion, { kind: "cluster", ids, label });
    });
    revealMapGrid();
  }

  function applyAction(action: StudioAction) {
    switch (action) {
      case "add-media":
        openAdd();
        break;
      case "batch-export":
        setModal("export");
        break;
      case "preset-browse":
        applyPreset("browse");
        break;
      case "preset-inspect":
        applyPreset("inspect");
        break;
      case "preset-compare":
        applyPreset("compare");
        break;
      case "preset-map":
        applyPreset("map");
        break;
      case "view-compact":
        chooseView("compact");
        break;
      case "view-timeline":
        chooseView("timeline");
        break;
      case "view-map":
        chooseView("map");
        break;
      case "view-library":
        chooseView("insights");
        break;
      case "preferences":
        openPreferences();
        break;
      case "help":
        setModal("help");
        break;
      case "download":
        void downloadToComputer();
        break;
      case "toggle-inspector":
        setPanelMode((current) => (current === "hidden" ? "docked" : "hidden"));
        break;
      case "clear-filters":
        setFilters([]);
        setNeedsLook(false);
        break;
      case "slideshow":
        if (primaryId) {
          viewItem(primaryId);
          setSlideshowPlay(true);
        }
        break;
      case "rotate":
        if (primaryId) void rotateItem(primaryId);
        break;
    }
  }

  function applySuggestion(suggestion: Suggestion) {
    if (suggestion.type === "action") {
      applyAction(suggestion.action);
      return;
    }
    setFilters((current) => suggestion.filters.reduce(upsertFilter, current));
    if (viewMode === "insights") chooseView("compact");
    void logSearch(
      aiSearch,
      suggestion.label,
      suggestion.filters.map((filter) => filterLabel({ ...filter, id: "logged" })).join(", "),
    );
    setQuery("");
  }

  function submitQuery() {
    if (aiSearch) {
      void runEmbeddingSearch(query);
      return;
    }
    const parsed = parseQuery(query, items, aiSearch);
    if (parsed.length === 0) {
      const trimmed = query.trim();
      setQuery("");
      if (trimmed) setToast(`No filter matched “${trimmed}”`);
      void logSearch(aiSearch, query, "no filter");
      return;
    }
    setFilters((current) => parsed.reduce(upsertFilter, current));
    void logSearch(
      aiSearch,
      query,
      parsed.map((filter) => filterLabel({ ...filter, id: "logged" })).join(", "),
    );
    setQuery("");
    if (viewMode === "insights") chooseView("compact");
  }

  async function runEmbeddingSearch(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    const token = (searchSeq.current += 1);
    setQuery("");
    if (!desktopBridgeAvailable()) {
      setToast("Smart Search runs locally in the desktop app.");
      setTelemetry((current) => ({
        ...current,
        scanLabel: "Smart Search scores ONNX embeddings in the desktop app.",
      }));
      void logSearch(true, trimmed, "no ort session in this browser preview");
      return;
    }
    const parsed = parseQuery(trimmed, items, true);
    const structured = parsed.filter(
      (filter) => filter.kind !== "subject" && filter.kind !== "text",
    );
    try {
      const hits = await searchEmbeddings(trimmed);
      if (searchSeq.current !== token) return;
      const reasons = new Map<string, string>(
        hits.map((hit) => [`library-${hit.mediaId}`, `CLIP ${hit.score.toFixed(2)}`]),
      );
      setItems((current) =>
        current.map((item) => ({
          ...item,
          matchReasons: reasons.has(item.id)
            ? [reasons.get(item.id) ?? "", ...item.subjects.slice(0, 2).map((tag) => tag.label)]
            : undefined,
        })),
      );
      const ids = hits.map((hit) => `library-${hit.mediaId}`);
      const extra = parsed.filter((filter) => filter.kind === "subject" || filter.kind === "region");
      setFilters((current) => {
        const kept = current.filter(
          (filter) =>
            filter.kind !== "visual" &&
            filter.kind !== "subject" &&
            filter.kind !== "text" &&
            filter.kind !== "region",
        );
        const visual = ids.length
          ? [{ kind: "visual" as const, ids, label: `Smart “${trimmed}”` }]
          : [];
        return [...structured, ...extra, ...visual].reduce(upsertFilter, kept);
      });
      setTelemetry((current) => ({
        ...current,
        scanLabel:
          hits.length === 0
            ? `No AI results for “${trimmed}”`
            : `AI search · ${hits.length} ${hits.length === 1 ? "result" : "results"}`,
      }));
      if (hits.length === 0) setToast(`No Smart Search match for “${trimmed}”`);
      void logSearch(true, trimmed, hits.length === 0 ? "no embedding match" : `${hits.length} embedding matches`);
      const snapshot = await fetchInsights().catch(() => null);
      if (snapshot && searchSeq.current === token) setItems((current) => applyInsights(current, snapshot));
    } catch (error) {
      if (searchSeq.current !== token) return;
      setToast(errorMessage(error));
      setTelemetry((current) => ({
        ...current,
        scanLabel: "ONNX search failed. The model did not return embeddings.",
      }));
      void logSearch(true, trimmed, errorMessage(error));
    }
    if (viewMode === "insights") chooseView("compact");
  }

  function changeAiSearch(next: boolean) {
    setAiSearch(next);
    try {
      localStorage.setItem("shelf-ai-search", next ? "1" : "0");
    } catch {
      // The choice still applies for this visit when storage is blocked.
    }
    if (!next) {
      const nextFilters = applySearchMode(filters, false, items);
      setFilters(nextFilters);
      void logSearch(false, query, nextFilters.map((filter) => filterLabel(filter)).join(", ") || "file names and paths");
      return;
    }
    const words = filters.flatMap((filter) => {
      if (filter.kind === "subject" || filter.kind === "text") return [filter.value];
      return [];
    });
    const text = [query, ...words].map((word) => word.trim()).filter(Boolean).join(" ");
    if (desktopBridgeAvailable() && text) {
      void runEmbeddingSearch(text);
      return;
    }
    const nextFilters = applySearchMode(filters, true, items);
    setFilters(nextFilters);
    void logSearch(true, query, nextFilters.map((filter) => filterLabel(filter)).join(", ") || "visual tags");
  }

  function viewItem(id: string) {
    setPrimaryId(id);
    anchorRef.current = id;
    lightboxIdRef.current = id;
    setLightboxId(id);
  }

  function closeLightbox() {
    const id = lightboxId;
    if (!id) return;
    setWantOriginal(false);
    setSlideshowPlay(false);
    setDevelopOpen(false);
    setBatchDevelop(false);
    lightboxIdRef.current = null;
    setLightboxId(null);
    requestAnimationFrame(() => {
      const card = document.getElementById(`frame-${id}`);
      card?.scrollIntoView({ block: "nearest", inline: "nearest" });
      card?.querySelector<HTMLElement>("[data-open-frame]")?.focus({ preventScroll: true });
    });
  }

  function stepLightbox(delta: number) {
    setWantOriginal(false);
    const id = lightboxIdRef.current;
    const pool = visible.some((item) => item.id === id) ? visible : items;
    const index = pool.findIndex((item) => item.id === id);
    const next = pool[index + delta];
    if (!next) return;
    lightboxIdRef.current = next.id;
    setLightboxId(next.id);
    setPrimaryId(next.id);
    anchorRef.current = next.id;
  }

  function toggleItem(id: string) {
    setPrimaryId(id);
    anchorRef.current = id;
    setSelectedIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }

  function rate(id: string, rating: number | null) {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, rating } : item)));
    setPrimaryId(id);
    const path = itemsRef.current.find((item) => item.id === id)?.sourcePath;
    if (path && desktopBridgeAvailable()) {
      void setRating(path, rating).catch(() => undefined);
    }
  }

  function applyFlag(id: string, next: FlagStatus) {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, flag: next } : item)));
    setPrimaryId(id);
    const path = itemsRef.current.find((item) => item.id === id)?.sourcePath;
    if (path && desktopBridgeAvailable()) {
      void setFlags([path], next === "unflagged" ? null : next).catch(() => undefined);
    }
  }

  function rotateItem(id: string) {
    const current = itemsRef.current.find((item) => item.id === id);
    if (!current) return;
    const rotation = (current.rotation + 90) % 360;
    setItems((list) => list.map((item) => (item.id === id ? { ...item, rotation } : item)));
    if (current.sourcePath && desktopBridgeAvailable()) {
      void setRotation(current.sourcePath, rotation).catch(() => undefined);
    }
  }

  function colorItem(id: string, color: ColorLabel | null) {
    setItems((list) => list.map((item) => (item.id === id ? { ...item, colorLabel: color } : item)));
    const path = itemsRef.current.find((item) => item.id === id)?.sourcePath;
    if (path && desktopBridgeAvailable()) {
      void setColor([path], color).catch(() => undefined);
    }
  }

  function movePrimary(delta: number) {
    if (visible.length === 0) return;
    const found = visible.findIndex((item) => item.id === primaryId);
    // No selection yet: pressing forward should land on the first frame.
    const index = found < 0 ? (delta > 0 ? -1 : 0) : found;
    const next = visible[(index + delta + visible.length) % visible.length];
    if (!next) return;
    setPrimaryId(next.id);
    anchorRef.current = next.id;
    requestAnimationFrame(() => {
      document.getElementById(`frame-${next.id}`)?.scrollIntoView({ block: "nearest" });
    });
  }

  const developQueue = useRef<Map<string, DevelopSettings>>(new Map());
  const developTimer = useRef<number | null>(null);

  function flushDevelopWrites() {
    if (developTimer.current != null) {
      window.clearTimeout(developTimer.current);
      developTimer.current = null;
    }
    if (developQueue.current.size === 0 || !desktopBridgeAvailable()) {
      developQueue.current.clear();
      return;
    }
    const entries = [...developQueue.current.entries()];
    developQueue.current.clear();
    for (const [id, next] of entries) {
      const item = itemsRef.current.find((entry) => entry.id === id);
      if (!item?.originalOnline || !item.sourcePath) continue;
      const payload = isNeutralDevelop(next) ? null : JSON.stringify(next);
      void setDevelop(item.sourcePath, payload).catch(() => undefined);
    }
  }

  useEffect(() => {
    return () => flushDevelopWrites();
  }, []);

  function persistDevelop(id: string, next: DevelopSettings) {
    developQueue.current.set(id, next);
    if (developTimer.current != null) window.clearTimeout(developTimer.current);
    developTimer.current = window.setTimeout(flushDevelopWrites, 200);
  }

  function saveDevelop(id: string, next: DevelopSettings) {
    if (batchDevelop && selectedIds.length > 1) {
      const onlineById = new Map(
        itemsRef.current.filter((item) => item.originalOnline).map((item) => [item.id, item]),
      );
      const chosen = new Set(selectedIds.filter((itemId) => onlineById.has(itemId)));
      setItems((current) =>
        current.map((item) => {
          if (!chosen.has(item.id)) return item;
          if (item.id === id) return { ...item, develop: next };
          return { ...item, develop: applyGrade(item.develop, next) };
        }),
      );
      for (const itemId of chosen) {
        const item = onlineById.get(itemId);
        if (!item) continue;
        persistDevelop(item.id, item.id === id ? next : applyGrade(item.develop, next));
      }
      return;
    }
    setItems((current) => current.map((item) => (item.id === id ? { ...item, develop: next } : item)));
    persistDevelop(id, next);
  }

  function openBatchEdit() {
    const first = items.find((item) => selectedSet.has(item.id) && item.originalOnline);
    if (!first) {
      const offline = items.find((item) => selectedSet.has(item.id));
      requireOriginal(offline ?? null, () => undefined);
      return;
    }
    const onlineCount = items.reduce(
      (sum, item) => (selectedSet.has(item.id) && item.originalOnline ? sum + 1 : sum),
      0,
    );
    setBatchDevelop(onlineCount > 1);
    setPrimaryId(first.id);
    lightboxIdRef.current = first.id;
    setLightboxId(first.id);
    setDevelopOpen(true);
  }

  async function autoGradeSelection() {
    const chosen = items.filter((item) => selectedSet.has(item.id) && item.originalOnline);
    if (chosen.length === 0) {
      const offline = items.find((item) => selectedSet.has(item.id));
      requireOriginal(offline ?? null, () => undefined);
      return;
    }
    setTelemetry((current) => ({
      ...current,
      scanLabel: `Auto grading ${chosen.length} file${chosen.length === 1 ? "" : "s"}`,
    }));
    const updates = new Map<string, DevelopSettings>();
    for (const item of chosen) {
      try {
        const next = await autoGradeFromUrls(developSourceUrls(item), item.develop.crop, item.develop.straighten);
        updates.set(item.id, next);
      } catch {
        // Skip files without a readable preview.
      }
    }
    setItems((current) =>
      current.map((item) => {
        const next = updates.get(item.id);
        return next ? { ...item, develop: next } : item;
      }),
    );
    for (const [id, next] of updates) persistDevelop(id, next);
    setTelemetry((current) => ({
      ...current,
      scanLabel: `Auto graded ${updates.size} of ${chosen.length}`,
    }));
  }

  function changeSlideshow(next: SlideshowSettings) {
    setSlideshow(next);
    writeSlideshowSettings(next);
  }

  function changeAutoScanOnPlug(enabled: boolean) {
    setAutoScanOnPlug(enabled);
    writeAutoScanOnPlug(enabled);
  }

  async function refreshSources() {
    if (!desktopBridgeAvailable()) return;
    const [nextVolumes, nextWatches, nextAlbums] = await Promise.all([
      listVolumes().catch(() => []),
      listWatches().catch(() => []),
      listAlbums().catch(() => []),
    ]);
    setVolumes((current) => (sameVolumes(current, nextVolumes) ? current : nextVolumes));
    setWatches(nextWatches);
    setAlbums(nextAlbums);
    const health = await libraryHealth().catch(() => null);
    if (health) {
      setHealthLine(
        health.missing.length > 0
          ? `${health.online} online · ${health.offline} offline · ${health.missing.length} missing on a connected drive`
          : `${health.online} originals online · ${health.offline} offline`,
      );
    }
  }

  function requireOriginal(item: StudioItem | null, action: () => void) {
    if (!item) return;
    if (item.originalOnline) {
      action();
      return;
    }
    setPlugHint(
      item.plugHint ?? `Plug in ${item.volumeLabel ?? "the remembered drive"} to edit or open the original`,
    );
  }

  function applySource(filter: ActiveFilter) {
    setFilters((current) => [
      ...current.filter((item) => item.kind !== "volume" && item.kind !== "folder" && item.kind !== "album"),
      filter,
    ]);
  }

  async function openAlbum(album: AlbumRecord) {
    if (!desktopBridgeAvailable()) {
      applySource({ id: `album-${album.id}`, kind: "album", albumId: album.id, ids: [], label: album.name });
      return;
    }
    const ids = await albumMediaIds(album.id).catch(() => [] as number[]);
    applySource({
      id: `album-${album.id}`,
      kind: "album",
      albumId: album.id,
      ids: ids.map((id) => `library-${id}`),
      label: album.name,
    });
  }

  async function downloadToComputer(targetId?: string) {
    const wanted = targetId
      ? [targetId]
      : selectedIds.length > 0
        ? selectedIds
        : primary
          ? [primary.id]
          : [];
    const chosen = items.filter((item) => wanted.includes(item.id) && item.sourcePath && item.originalOnline);
    const paths = chosen.map((item) => item.sourcePath as string);
    if (!desktopBridgeAvailable()) {
      setToast("Desktop library required");
      return;
    }
    if (paths.length === 0) {
      setToast(
        chosen.length === 0
          ? "Plug in the disk that holds this original, then tap the cloud again."
          : "Those originals are not available to download.",
      );
      return;
    }
    try {
      const destination = await pickDirectory("Save full-resolution files on this computer");
      if (!destination) return;
      const report = await downloadOriginals(paths, destination);
      await reloadLibrary();
      setToast(
        report.copied
          ? `Downloaded ${report.copied} full-resolution ${report.copied === 1 ? "file" : "files"} to ${destination}`
          : "Those originals were offline",
      );
      if (report.missing[0]) setPlugHint(report.missing[0] ?? null);
    } catch (error) {
      setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
    }
  }

  async function exportCopies(explicitDestination?: string) {
    const pool = selectedIds.length > 0 ? items.filter((item) => selectedSet.has(item.id)) : visible;
    const chosen = pool.filter((item) => item.sourcePath);
    const paths = chosen.map((item) => item.sourcePath as string);
    if (!desktopBridgeAvailable() || paths.length === 0) {
      setModal("export");
      return;
    }
    try {
      const destination = explicitDestination?.trim() || (await pickDirectory("Export copies"));
      if (!destination) return;
      const report = await exportMedia(paths, destination);
      const parts = [`${report.originals} originals`, report.proxies ? `${report.proxies} 720p copies` : null]
        .filter(Boolean)
        .join(" · ");
      setTelemetry((current) => ({ ...current, exportLabel: `Exported ${parts} to ${destination}` }));
      if (report.missing[0]) setPlugHint(report.missing[0] ?? null);
    } catch (error) {
      setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
    }
  }

  function selectItem(id: string, mods: PointerMods) {
    setPrimaryId(id);
    setSelectedIds((current) => {
      const result = applySelection(
        current,
        visible.map((item) => item.id),
        anchorRef.current,
        id,
        mods,
        selectMode,
      );
      anchorRef.current = result.anchor;
      return result.selected;
    });
  }

  function selectVisible() {
    setSelectMode(true);
    const ids = visible.map((item) => item.id);
    setSelectedIds(ids);
    if (ids[0]) anchorRef.current = ids[0];
  }

  async function removeSelected() {
    const drop = new Set(selectedIds);
    const paths = items
      .filter((item) => drop.has(item.id) && item.sourcePath)
      .map((item) => item.sourcePath as string);
    if (desktopBridgeAvailable() && paths.length > 0) {
      try {
        await removeFromLibrary(paths);
      } catch (error) {
        setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
        return;
      }
    }
    setItems((current) => current.filter((item) => !drop.has(item.id)));
    revokeImportedUrls([...drop]);
    setSelectedIds([]);
    setPrimaryId((current) => (current && drop.has(current) ? null : current));
    void refreshSources();
  }

  async function deleteSelected() {
    const chosen = items.filter((item) => selectedSet.has(item.id) && item.sourcePath);
    const paths = chosen.map((item) => item.sourcePath as string);
    setConfirmDelete(false);
    if (!desktopBridgeAvailable() || paths.length === 0) return;
    try {
      const report = await deleteFromDisk(paths);
      if (report.failed.length > 0) {
        await reloadLibrary();
        setSelectedIds([]);
        setPrimaryId(null);
        setTelemetry((current) => ({ ...current, scanLabel: report.failed[0] ?? "Some files stayed on disk" }));
        setToast(report.failed[0] ?? "Some files could not be deleted");
        return;
      }
      const removed = new Set(chosen.map((item) => item.id));
      setItems((current) => current.filter((item) => !removed.has(item.id)));
      revokeImportedUrls([...removed]);
      setSelectedIds([]);
      setPrimaryId((current) => (current && removed.has(current) ? null : current));
      void refreshSources();
    } catch (error) {
      setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
    }
  }

  function revealImported(imported: StudioItem[], label: string) {
    if (imported.length === 0) {
      setImportError("No photos or videos were found.");
      setImportMessage(null);
      return;
    }
    const known = new Set(itemsRef.current.map((item) => item.id));
    const added = imported.filter((item) => !known.has(item.id));
    setItems((current) => mergeItems(imported, current));
    if (added.length > 0) {
      setPrimaryId(added[0]?.id ?? null);
    }
    setImportError(null);
    setModal(null);
    applyPreset("browse");
    setTelemetry((current) => ({
      ...current,
      syncLabel: desktopBridgeAvailable() ? "SQLite · ready" : "Browser preview",
      scanLabel: label,
    }));
  }

  async function browseFolders() {
    if (blockIfLocked()) return;
    setImportError(null);
    setImportMessage(null);
    try {
      const paths = await pickImportPaths();
      if (!paths) return;
      if (desktopBridgeAvailable() && paths[0]) {
        try {
          const preview = await previewImport(paths[0]);
          setImportPreview(preview);
          setPendingImportRoots(paths);
          setImportMessage(
            preview.newCount === 0
              ? `${preview.volumeLabel}: everything here is already in the library`
              : `${preview.volumeLabel}: ${preview.newCount} new · ${preview.knownCount} already indexed`,
          );
          return;
        } catch {
          // Fall through to a full index if the preview command is unavailable.
        }
      }
      await ingestPaths(paths);
    } catch (error) {
      setImportError(errorMessage(error));
    }
  }

  async function copyThenIndex() {
    if (blockIfLocked()) return;
    if (!importPreview || !desktopBridgeAvailable()) return;
    try {
      const destination = await pickDirectory("Copy new files here");
      if (!destination) return;
      const roots = pendingImportRoots && pendingImportRoots.length > 0 ? pendingImportRoots : [importPreview.root];
      setImportBusy(true);
      setImportMessage(`Copying ${importPreview.newCount} new files…`);
      let totalCopied = 0;
      for (const root of roots) {
        totalCopied += await copyNewFromRoot(root, destination);
      }
      setPendingImportRoots(null);
      setImportPreview(null);
      if (totalCopied === 0) {
        setImportBusy(false);
        setImportMessage(null);
        setToast("No new files to copy");
        return;
      }
      await ingestPaths([destination]);
    } catch (error) {
      setImportError(errorMessage(error));
      setImportBusy(false);
    }
  }

  async function ejectPreviewVolume() {
    if (!importPreview?.volumeMount || !desktopBridgeAvailable()) return;
    try {
      await ejectVolume(importPreview.volumeMount);
      setToast(`Ejected ${importPreview.volumeLabel}`);
    } catch (error) {
      setImportError(errorMessage(error));
    }
  }

  async function reloadLibrary() {
    const { media } = await fetchLibrary();
    await paintLibrary(media);
    void refreshSources();
  }

  async function paintLibrary(media: MediaRecord[]) {
    const snapshot = await fetchInsights().catch(() => null);
    const library = media.map(presentRecord);
    setItems(snapshot ? applyInsights(library, snapshot) : library);
  }

  async function reloadAfterLibrarySwitch() {
    flushDevelopWrites();
    setFilters([]);
    setNeedsLook(false);
    setSelectedIds([]);
    setSelectMode(false);
    setPrimaryId(null);
    lightboxIdRef.current = null;
    setLightboxId(null);
    setDevelopOpen(false);
    setBatchDevelop(false);
    setConceptIndex(null);
    await reloadLibrary();
    const [nextEnt, nextSettings, nextBackup, nextConcepts] = await Promise.all([
      readEntitlement(),
      getSettings().catch(() => null),
      backupStatus().catch(() => null),
      fetchConcepts().catch(() => null),
    ]);
    setEntitlement(nextEnt);
    if (nextSettings) setSettings(nextSettings);
    if (nextBackup) setBackup(nextBackup);
    if (nextConcepts) {
      setConceptIndex(nextConcepts);
      setConceptsLive(true);
    } else {
      setConceptsLive(false);
    }
  }

  async function openAnotherLibrary() {
    const folder = await pickDirectory("Open a Shelf library folder");
    if (!folder) return;
    const sep = folder.includes("\\") ? "\\" : "/";
    const base = folder.replace(/[/\\]+$/, "");
    await openLibrary(`${base}${sep}library.sqlite`);
    await reloadAfterLibrarySwitch();
    setModal(null);
  }

  async function createLibrary() {
    if (blockIfLocked()) return;
    const folder = await pickDirectory("New library folder");
    if (!folder) return;
    await newLibrary(folder);
    await reloadAfterLibrarySwitch();
    setModal(null);
  }

  async function handleCreateAlbum(name: string) {
    if (!desktopBridgeAvailable()) return;
    try {
      const created = await createAlbum(name);
      setAlbums((current) => [...current, created].sort((a, b) => a.name.localeCompare(b.name)));
      setToast(`Created album “${created.name}”`);
    } catch (error) {
      reportError(error);
    }
  }

  async function handleAddToAlbum(albumId: number) {
    if (!desktopBridgeAvailable()) return;
    const mediaIds = selectedIds
      .map((id) => numericSuffix(id, "library-"))
      .filter((id): id is number => id != null);
    if (mediaIds.length === 0) return;
    try {
      const added = await addToAlbum(albumId, mediaIds);
      const nextAlbums = await listAlbums().catch(() => null);
      if (nextAlbums) setAlbums(nextAlbums);
      const album = (nextAlbums ?? albums).find((entry) => entry.id === albumId);
      setToast(
        added > 0
          ? `Added ${added} ${added === 1 ? "frame" : "frames"} to ${album?.name ?? "album"}`
          : `Already in ${album?.name ?? "album"}`,
      );
    } catch (error) {
      reportError(error);
    }
  }

  async function handleRenameAlbum(album: AlbumRecord, name: string) {
    if (!desktopBridgeAvailable()) return;
    try {
      const renamed = await renameAlbum(album.id, name);
      setAlbums((current) =>
        current
          .map((entry) => (entry.id === album.id ? renamed : entry))
          .sort((left, right) => left.name.localeCompare(right.name)),
      );
      setFilters((current) =>
        current.map((entry) =>
          entry.kind === "album" && entry.albumId === album.id ? { ...entry, label: renamed.name } : entry,
        ),
      );
      setToast(`Renamed to “${renamed.name}”`);
    } catch (error) {
      reportError(error);
    }
  }

  function handleDeleteAlbum(album: AlbumRecord) {
    if (!desktopBridgeAvailable()) return;
    setConfirmDialog({
      title: "Delete album",
      body: `Delete the album “${album.name}”? The photos stay in your library.`,
      confirmLabel: "Delete album",
      onConfirm: () => void performDeleteAlbum(album),
    });
  }

  async function performDeleteAlbum(album: AlbumRecord) {
    try {
      await deleteAlbum(album.id);
      setAlbums((current) => current.filter((entry) => entry.id !== album.id));
      setFilters((current) =>
        current.filter((entry) => !(entry.kind === "album" && entry.albumId === album.id)),
      );
      setToast(`Deleted album “${album.name}”`);
    } catch (error) {
      reportError(error);
    }
  }

  function removeVolumeWithConfirm(volumeId: number) {
    if (!desktopBridgeAvailable()) return;
    const volume = volumes.find((item) => item.id === volumeId);
    const label = volume?.label ?? "disk";
    setConfirmDialog({
      title: "Remove drive",
      body: `Remove “${label}” from the library? Shelf drops its catalog rows and watched folders. Files stay on disk.`,
      confirmLabel: "Remove drive",
      onConfirm: () => void performRemoveVolume(volumeId, label),
    });
  }

  async function performRemoveVolume(volumeId: number, label: string) {
    try {
      const removed = await removeVolume(volumeId);
      const { media } = await fetchLibrary();
      await paintLibrary(media);
      await refreshSources();
      setFilters((current) =>
        current.filter((filter) => !(filter.kind === "volume" && filter.volumeId === volumeId)),
      );
      setToast(
        removed > 0
          ? `Removed ${label} · ${removed} catalog ${removed === 1 ? "row" : "rows"}`
          : `Removed ${label}`,
      );
    } catch (error) {
      setToast(errorMessage(error));
    }
  }

  async function handleRemoveFromAlbum(albumId: number) {
    if (!desktopBridgeAvailable()) return;
    const mediaIds = selectedIds
      .map((id) => numericSuffix(id, "library-"))
      .filter((id): id is number => id != null);
    if (mediaIds.length === 0) return;
    try {
      const removed = await removeFromAlbum(albumId, mediaIds);
      const drop = new Set(mediaIds.map((id) => `library-${id}`));
      setFilters((current) =>
        current.map((entry) =>
          entry.kind === "album" && entry.albumId === albumId
            ? { ...entry, ids: entry.ids.filter((id) => !drop.has(id)) }
            : entry,
        ),
      );
      setAlbums((current) =>
        current.map((entry) =>
          entry.id === albumId ? { ...entry, count: Math.max(0, entry.count - removed) } : entry,
        ),
      );
      setSelectedIds([]);
      setToast(removed > 0 ? `Removed ${removed} from the album` : "Not in this album");
    } catch (error) {
      reportError(error);
    }
  }

  async function exportTravel() {
    const folder = await pickDirectory("Travel pack destination");
    if (!folder) return;
    const ids = selectedIds
      .map((id) => numericSuffix(id, "library-"))
      .filter((id): id is number => id != null);
    const report = await exportTravelLibrary(folder, ids);
    setToast(`Travel pack · ${report.mediaCount} frames · ${report.previews} previews`);
    setModal(null);
  }

  async function saveMarks(item: StudioItem, markInMs: number | null, markOutMs: number | null) {
    if (!item.sourcePath || !desktopBridgeAvailable()) return;
    const record = await setMarks(item.sourcePath, markInMs, markOutMs);
    setItems((current) => mergeItems([presentRecord(record)], current));
  }

  async function ingestPaths(paths: string[]) {
    if (blockIfLocked()) return;
    const folderName = paths[0]?.split(/[/\\]/).filter(Boolean).pop() ?? "folder";
    setImportBusy(true);
    setImportError(null);
    jobToken.current += 1;
    setImportMessage(`Indexing ${folderName} · 0%`);
    setTelemetry((current) => ({
      ...current,
      scanLabel: `Indexing ${folderName}`,
      scanProgress: 0,
      syncLabel: "SQLite · writing",
      pipeline: { phase: "index", label: "Indexing", done: 0, total: 0 },
    }));
    try {
      const report = await indexPaths(paths);
      if (report.discovered === 0) {
        setImportMessage(null);
        setImportError(report.errors[0] ?? "No photos or videos were found in that selection.");
        setTelemetry((current) => ({
          ...current,
          scanLabel: "Idle · catalog ready",
          scanProgress: null,
          syncLabel: "SQLite · ready",
          pipeline: null,
        }));
        setImportBusy(false);
        return;
      }
      const { media } = await fetchLibrary();
      revealImported(
        media.map(presentRecord),
        `Indexed ${report.indexed} · ${report.unchanged} already in the library`,
      );
      void refreshSources();
      void readEntitlement().then(setEntitlement);
    } catch (error) {
      setImportError(errorMessage(error));
      setImportMessage(null);
      setTelemetry((current) => ({
        ...current,
        scanLabel: "Idle · catalog ready",
        scanProgress: null,
        syncLabel: "SQLite · ready",
        pipeline: null,
      }));
    } finally {
      setImportBusy(false);
    }
  }

  async function ingestFiles(files: File[]) {
    if (blockIfLocked()) return;
    const token = (jobToken.current += 1);
    setImportBusy(true);
    setImportError(null);
    setImportMessage("Reading files · 0%");
    setTelemetry((current) => ({
      ...current,
      scanLabel: "Reading files",
      scanProgress: 0,
      syncLabel: "Browser preview",
      pipeline: { phase: "index", label: "Reading files", done: 0, total: files.length },
    }));
    try {
      const imported = await itemsFromFiles(files, (done, total) => {
        if (jobToken.current !== token) return;
        const ratio = total > 0 ? done / total : 0;
        const percent = Math.round(ratio * 100);
        setTelemetry((current) => ({
          ...current,
          scanLabel: `Reading files · ${done} of ${total}`,
          scanProgress: ratio,
          pipeline: { phase: "index", label: "Reading files", done, total },
        }));
        setImportMessage(`Reading files · ${percent}%`);
      });
      if (imported.length === 0) {
        setImportError("No photos or videos were found in that selection.");
        setImportMessage(null);
        setTelemetry((current) => ({
          ...current,
          scanLabel: "Idle · catalog ready",
          scanProgress: null,
          pipeline: null,
        }));
        return;
      }
      revealImported(imported, `Added ${imported.length} ${imported.length === 1 ? "frame" : "frames"}`);
      setTelemetry((current) => ({
        ...current,
        scanProgress: 1,
        pipeline: { phase: "done", label: "Catalog ready", done: 1, total: 1 },
      }));
      window.setTimeout(() => {
        if (jobToken.current !== token) return;
        setTelemetry((current) => ({
          ...current,
          scanLabel: "Idle · catalog ready",
          scanProgress: null,
          pipeline: null,
        }));
        setImportMessage(null);
      }, 1200);
    } finally {
      setImportBusy(false);
    }
  }

  function showFrames(ids: string[], label: string) {
    setFilters((current) => upsertFilter(current.filter((filter) => filter.kind !== "region"), { kind: "cluster", ids, label }));
    chooseView("compact");
  }

  function saveNotes(id: string, notes: string) {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, notes } : item)));
    const path = itemsRef.current.find((item) => item.id === id)?.sourcePath;
    if (path && desktopBridgeAvailable()) void setNotes(path, notes || null).catch(() => undefined);
  }

  function saveKeywords(id: string, keywords: string[]) {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, keywords } : item)));
    const path = itemsRef.current.find((item) => item.id === id)?.sourcePath;
    if (path && desktopBridgeAvailable()) void setKeywords(path, keywords).catch(() => undefined);
  }

  function copyItemPath(item: StudioItem) {
    const path = item.sourcePath ?? `${item.folder}/${item.fileName}`;
    void navigator.clipboard?.writeText(path)?.catch(() => undefined);
    setTelemetry((current) => ({ ...current, scanLabel: "Copied path" }));
  }

  async function showSimilar(item: StudioItem) {
    if (!item.sourcePath || !desktopBridgeAvailable()) return;
    try {
      const hits = await similarTo(item.sourcePath);
      if (hits.length === 0) {
        setToast(`No similar frames found for ${item.fileName}`);
        return;
      }
      const hitMap = new Map(hits.map((entry) => [`library-${entry.mediaId}`, entry]));
      setFilters((current) =>
        upsertFilter(
          current.filter((filter) => filter.kind !== "visual"),
          {
            kind: "visual",
            ids: hits.map((hit) => `library-${hit.mediaId}`),
            label: `Similar to ${item.fileName}`,
          },
        ),
      );
      setItems((current) =>
        current.map((row) => {
          const hit = hitMap.get(row.id);
          return hit
            ? { ...row, matchReasons: [`similar ${hit.score.toFixed(2)}`] }
            : { ...row, matchReasons: undefined };
        }),
      );
      chooseView("compact");
    } catch (error) {
      setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
    }
  }

  async function makeVirtualCopy() {
    const item = items.find((row) => selectedSet.has(row.id) && row.sourcePath && row.originalOnline);
    if (!item?.sourcePath) {
      requireOriginal(items.find((row) => selectedSet.has(row.id)) ?? null, () => undefined);
      return;
    }
    try {
      const record = await cloneVirtual(item.sourcePath);
      setItems((current) => mergeItems([presentRecord(record)], current));
      setToast("Virtual copy created");
    } catch (error) {
      setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
    }
  }

  async function relinkFromFolder() {
    try {
      const root = await pickDirectory("Folder to relink");
      if (!root) return;
      const report = await relinkFolder(root);
      const { media } = await fetchLibrary();
      await paintLibrary(media);
      setToast(`Relinked ${report.relinked} of ${report.scanned}`);
      setModal(null);
    } catch (error) {
      setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
    }
  }

  function exportSelection(format: string, destination: string, watermark = "") {
    const count = selectedIds.length > 0 ? selectedIds.length : visible.length;
    setModal(null);
    const chosen = selectedIds.length > 0 ? items.filter((item) => selectedSet.has(item.id)) : visible;
    const sep = destination.includes("\\") ? "\\" : "/";
    const baseDir = destination.replace(/[/\\]+$/, "");
    const usedNames = new Set<string>();
    const uniqueName = (stem: string, ext: string) => {
      let candidate = `${stem}.${ext}`;
      let n = 1;
      while (usedNames.has(candidate.toLowerCase())) {
        candidate = `${stem}-${n}.${ext}`;
        n += 1;
      }
      usedNames.add(candidate.toLowerCase());
      return candidate;
    };
    if (format === "Subclip" && desktopBridgeAvailable()) {
      void (async () => {
        let wrote = 0;
        for (const item of chosen) {
          if (item.format !== "video" || !item.sourcePath) continue;
          try {
            const stem = item.fileName.replace(/\.[^.]+$/, "") + "-clip";
            const name = uniqueName(stem, "mp4");
            await exportSubclip(item.sourcePath, `${baseDir}${sep}${name}`);
            wrote += 1;
          } catch (error) {
            setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
          }
        }
        setTelemetry((current) => ({ ...current, exportLabel: `Exported ${wrote} subclips to ${destination}` }));
      })();
      return;
    }
    if (format === "XMP" && desktopBridgeAvailable()) {
      void (async () => {
        let wrote = 0;
        for (const item of chosen) {
          if (!item.sourcePath) continue;
          try {
            const report = await writeXmp(item.sourcePath);
            if (report.wrote) wrote += 1;
          } catch {
            // Offline originals stay silent.
          }
        }
        setTelemetry((current) => ({ ...current, exportLabel: `Wrote ${wrote} XMP sidecars` }));
      })();
      return;
    }
    if (format !== "Original" && desktopBridgeAvailable()) {
      void (async () => {
        let wrote = 0;
        let failed = 0;
        for (const item of chosen) {
          try {
            const blob = await renderExportBlob(item, item.develop, {
              ...DEFAULT_EXPORT,
              format: "JPEG",
              watermark,
            });
            const stem = item.fileName.replace(/\.[^.]+$/, "") || "frame";
            const name = uniqueName(stem, "jpg");
            await writeBytes(`${baseDir}${sep}${name}`, await blobToBytes(blob));
            wrote += 1;
          } catch (error) {
            failed += 1;
            setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
          }
        }
        setTelemetry((current) => ({
          ...current,
          exportLabel:
            wrote > 0
              ? `Exported ${wrote} graded JPEG${wrote === 1 ? "" : "s"}${failed ? ` · ${failed} skipped` : ""} to ${destination}`
              : `Export failed for ${count} ${count === 1 ? "frame" : "frames"}`,
        }));
      })();
      return;
    }
    setTelemetry((current) => ({
      ...current,
      exportLabel: `Exporting ${count} · ${format} · ${destination}`,
    }));
    void exportCopies(destination);
  }

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-studio text-foam [color-gamut:p3]">
      <TopBar
        query={query}
        onQuery={setQuery}
        aiSearch={aiSearch}
        onAiSearch={changeAiSearch}
        suggestions={palette}
        filters={filters}
        onRemoveFilter={(id) => setFilters((current) => current.filter((filter) => filter.id !== id))}
        onApplySuggestion={applySuggestion}
        onSubmitQuery={submitQuery}
        viewMode={viewMode}
        onViewMode={chooseView}
        preset={preset}
        onPreset={applyPreset}
        onAdd={openAdd}
        addDisabled={locked}
        onPreferences={openPreferences}
        onHelp={() => setModal("help")}
        inputRef={inputRef}
      />

      {viewMode !== "insights" && preset !== "compare" ? (
        <FilterRail
          sort={sort}
          onSort={setSort}
          collapseBursts={collapseBursts}
          onCollapseBursts={setCollapseBursts}
          needsLook={needsLook}
          onNeedsLook={setNeedsLook}
        />
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {preset !== "compare" && viewMode !== "insights" ? (
          <SourceList
            volumes={volumes}
            watches={watches}
            albums={albums}
            items={items}
            filters={filters}
            onFilter={applySource}
            onClear={() =>
              setFilters((current) =>
                current.filter((item) => item.kind !== "volume" && item.kind !== "folder" && item.kind !== "album"),
              )
            }
            onRescan={() => {
              if (blockIfLocked()) return;
              if (!desktopBridgeAvailable()) return;
              void rescanWatched()
                .then(async (report) => {
                  const { media } = await fetchLibrary();
                  await paintLibrary(media);
                  await refreshSources();
                  void readEntitlement().then(setEntitlement);
                  setTelemetry((current) => ({
                    ...current,
                    scanLabel: `Rescanned ${report.indexed} new · ${report.unchanged} unchanged`,
                  }));
                })
                .catch((error) => {
                  setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
                });
            }}
            onRescanVolume={(fingerprint) => {
              if (blockIfLocked()) return;
              if (!desktopBridgeAvailable()) return;
              void rescanWatched(fingerprint)
                .then(async (report) => {
                  const { media } = await fetchLibrary();
                  await paintLibrary(media);
                  await refreshSources();
                  void readEntitlement().then(setEntitlement);
                  setTelemetry((current) => ({
                    ...current,
                    scanLabel: `Rescanned ${report.indexed} new · ${report.unchanged} unchanged`,
                  }));
                })
                .catch((error) => {
                  setTelemetry((current) => ({ ...current, scanLabel: errorMessage(error) }));
                });
            }}
            importsLocked={locked}
            onRevealFolder={(path) => {
              if (!desktopBridgeAvailable()) return;
              void revealPath(path).catch((error) => setToast(errorMessage(error)));
            }}
            onRemoveVolume={(volumeId) => removeVolumeWithConfirm(volumeId)}
            onOpenAlbum={(album) => void openAlbum(album)}
            onCreateAlbum={desktop ? (name) => void handleCreateAlbum(name) : undefined}
            onRenameAlbum={desktop ? (album, name) => void handleRenameAlbum(album, name) : undefined}
            onDeleteAlbum={desktop ? (album) => void handleDeleteAlbum(album) : undefined}
          />
        ) : null}
        {preset === "compare" ? (
          <ComparePane pair={comparePair} onClear={() => setSelectedIds([])} />
        ) : viewMode === "insights" ? (
          <InsightsView
            items={items}
            index={conceptsLive ? conceptIndex : null}
            pending={conceptsLive && conceptIndex == null}
            onOpen={(id) => viewItem(id)}
            onShowFrames={showFrames}
          />
        ) : (
          <MediaStage
            items={visible}
            total={items.length}
            viewMode={viewMode}
            gridZoom={gridZoom}
            selectedIds={selectedIds}
            primaryId={primaryId}
            onView={viewItem}
            selectMode={selectMode}
            onSelectMode={(enabled) => {
              setSelectMode(enabled);
              if (!enabled) setSelectedIds([]);
            }}
            onSelect={selectItem}
            onSelectVisible={selectVisible}
            onToggle={toggleItem}
            onAdd={openAdd}
            onClearFilters={() => {
              setFilters([]);
              setNeedsLook(false);
            }}
            filteredEmpty={visible.length === 0}
            onRegion={applyRegion}
            onCluster={applyCluster}
            selectingCache={selectingCache}
            onCacheBounds={finishCacheSelect}
            onCancelCache={cancelCacheSelect}
            onRequestCache={requestCacheFromMap}
            collapseBursts={collapseBursts}
            onDownload={(id) => void downloadToComputer(id)}
          />
        )}
        {panelMode === "docked" ? (
          <InspectorPanel
            item={primary}
            mode="docked"
            collapsed={panelCollapsed}
            position={panelPosition}
            onPosition={setPanelPosition}
            onCollapse={() => setPanelCollapsed((current) => !current)}
            onMode={setPanelMode}
            onRate={(rating) => {
              if (primary) rate(primary.id, rating);
            }}
            onColor={(color) => primary && colorItem(primary.id, color)}
            onRotate={() => primary && rotateItem(primary.id)}
            onNotes={(id, notes) => saveNotes(id, notes)}
            onKeywords={(id, keywords) => saveKeywords(id, keywords)}
            onCopyPath={() => primary && copyItemPath(primary)}
            otherCopies={primaryCopies}
            onRevealCopy={revealCopy}
            onReveal={() =>
              requireOriginal(primary, () => {
                if (primary?.sourcePath) void revealPath(primary.sourcePath).catch(() => undefined);
              })
            }
            onEdit={
              primary?.originalOnline
                ? () => {
                    viewItem(primary.id);
                    setBatchDevelop(false);
                    setDevelopOpen(true);
                  }
                : undefined
            }
            onWriteXmp={() => {
              if (primary?.sourcePath) void writeXmp(primary.sourcePath).then((report) => setToast(report.wrote ? "Wrote XMP sidecar" : "Original is offline")).catch(reportError);
            }}
          />
        ) : null}
      </div>

      {panelMode === "floating" ? (
        <InspectorPanel
          item={primary}
          mode="floating"
          collapsed={panelCollapsed}
          position={panelPosition}
          onPosition={setPanelPosition}
          onCollapse={() => setPanelCollapsed((current) => !current)}
          onMode={setPanelMode}
          onRate={(rating) => {
            if (primary) rate(primary.id, rating);
          }}
          onColor={(color) => primary && colorItem(primary.id, color)}
          onRotate={() => primary && rotateItem(primary.id)}
          onNotes={(id, notes) => saveNotes(id, notes)}
          onKeywords={(id, keywords) => saveKeywords(id, keywords)}
          onCopyPath={() => primary && copyItemPath(primary)}
          otherCopies={primaryCopies}
          onRevealCopy={revealCopy}
          onReveal={() =>
            requireOriginal(primary, () => {
              if (primary?.sourcePath) void revealPath(primary.sourcePath).catch(() => undefined);
            })
          }
          onEdit={
            primary?.originalOnline
              ? () => {
                  viewItem(primary.id);
                  setBatchDevelop(false);
                  setDevelopOpen(true);
                }
              : undefined
          }
            onWriteXmp={() => {
              if (primary?.sourcePath) void writeXmp(primary.sourcePath).then((report) => setToast(report.wrote ? "Wrote XMP sidecar" : "Original is offline")).catch(reportError);
            }}
        />
      ) : null}

      {selectedIds.length > 0 && !lightboxId ? (
        <SelectionBar
          count={selectedIds.length}
          canDelete={desktopBridgeAvailable() && items.some((item) => selectedSet.has(item.id) && item.sourcePath)}
          albums={albums}
          onAddToAlbum={desktop ? (albumId) => void handleAddToAlbum(albumId) : undefined}
          onRemoveFromAlbum={activeAlbumId != null ? () => void handleRemoveFromAlbum(activeAlbumId) : undefined}
          onRotate={() => selectedIds.forEach((id) => rotateItem(id))}
          onExport={() => void exportCopies()}
          canEdit={items.some((item) => selectedSet.has(item.id) && item.originalOnline)}
          onBatchEdit={openBatchEdit}
          onAutoGrade={() => void autoGradeSelection()}
          onSimilar={() => {
            const item = items.find((row) => row.id === selectedIds[0]);
            if (item) void showSimilar(item);
          }}
          onVirtual={() => void makeVirtualCopy()}
          onRemove={() => void removeSelected()}
          onDelete={() => setConfirmDelete(true)}
          onClear={() => {
            setSelectedIds([]);
            setSelectMode(false);
          }}
        />
      ) : null}

      <TelemetryBar
        telemetry={telemetry}
        gridZoom={gridZoom}
        onGridZoom={(zoom) => {
          const next = clampGridZoom(zoom);
          setGridZoom(next);
          writeGridZoom(next);
        }}
        onPreferences={openPreferences}
        paused={catalogPaused}
        statusLabel={entitlementLabel(entitlement)}
        onStatusClick={openStatusLink}
        onPause={() => {
          const next = !catalogPaused;
          setCatalogPaused(next);
          void pauseCatalog(next).catch(() => undefined);
        }}
        onStop={() => {
          void stopCatalog().catch(() => undefined);
          setCatalogPaused(false);
        }}
      />

      {modal === "add" ? (
        <AddMediaModal
          onClose={() => {
            if (importBusy) return;
            setModal(null);
            setImportError(null);
            setImportMessage(null);
          }}
          busy={importBusy}
          settings={settings}
          onSettings={changeSettings}
          message={importMessage}
          progress={importBusy ? telemetry.scanProgress : null}
          error={importError}
          onBrowse={() => void browseFolders()}
          onPaths={(paths) => void ingestPaths(paths)}
          onFiles={ingestFiles}
          preview={
            importPreview
              ? {
                  volumeLabel: importPreview.volumeLabel,
                  newCount: importPreview.newCount,
                  knownCount: importPreview.knownCount,
                  names: importPreview.newFiles.map((file) => file.name),
                }
              : null
          }
          onIndexAnyway={
            pendingImportRoots
              ? () => {
                  const roots = pendingImportRoots;
                  setPendingImportRoots(null);
                  setImportPreview(null);
                  void ingestPaths(roots);
                }
              : undefined
          }
          onCopyThenIndex={importPreview && importPreview.newCount > 0 ? () => void copyThenIndex() : undefined}
          onEject={importPreview?.volumeMount ? () => void ejectPreviewVolume() : undefined}
        />
      ) : null}
      {modal === "help" ? <HelpModal onClose={() => setModal(null)} /> : null}
      {modal === "preferences" ? (
        <PreferencesModal
          onClose={() => setModal(null)}
          maxZoom={cacheZoom}
          onMaxZoom={setCacheZoom}
          bounds={cacheBounds}
          onSelectArea={beginCacheSelect}
          slideshow={slideshow}
          onSlideshow={changeSlideshow}
          autoScanOnPlug={autoScanOnPlug}
          onAutoScanOnPlug={(value) => {
            if (value && blockIfLocked()) return;
            changeAutoScanOnPlug(value);
          }}
          onRelink={() => void relinkFromFolder()}
          healthLine={healthLine}
          ffmpegOk={ffmpegOk}
          onOpenLibrary={() => void openAnotherLibrary().catch(reportError)}
          onNewLibrary={() => void createLibrary().catch(reportError)}
          onExportTravel={() => void exportTravel().catch(reportError)}
          onRebuildPreviews={() => {
            if (blockIfLocked()) return;
            void rebuildPreviews().then(() => setToast("Rebuilding previews")).catch(reportError);
          }}
          entitlement={entitlement}
          onActivate={handleActivate}
          onDeactivate={handleDeactivate}
          initialGroup={prefGroup}
          settings={settings}
          onSettings={changeSettings}
          backup={backup ?? undefined}
          volumes={volumes}
          onChooseBackupDestination={() => void chooseBackupDestination()}
          onToggleBackupRule={(fingerprint, label, enabled) => void toggleBackupRule(fingerprint, label, enabled)}
          onRunBackup={(fingerprint) => void runBackupNow(fingerprint)}
        />
      ) : null}
      {confirmDelete ? (
        <Modal title="Delete from disk" onClose={() => setConfirmDelete(false)}>
          <p className="text-sm text-mute">
            Permanently delete{" "}
            {items.filter((item) => selectedSet.has(item.id) && item.sourcePath).length} files from disk? Shelf
            drops those catalog rows too. The originals cannot be restored.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={() => setConfirmDelete(false)} className="rounded-full px-3 py-2 text-sm text-mute">
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void deleteSelected()}
              className="rounded-full bg-danger px-3 py-2 text-sm text-studio"
            >
              Delete files
            </button>
          </div>
        </Modal>
      ) : null}
      {confirmDialog ? (
        <Modal title={confirmDialog.title} onClose={() => setConfirmDialog(null)}>
          <p className="text-sm text-mute">{confirmDialog.body}</p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirmDialog(null)}
              className="rounded-full px-3 py-2 text-sm text-mute"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                const action = confirmDialog.onConfirm;
                setConfirmDialog(null);
                action();
              }}
              className="rounded-full bg-teal px-3 py-2 text-sm font-medium text-teal-ink"
            >
              {confirmDialog.confirmLabel}
            </button>
          </div>
        </Modal>
      ) : null}
      {plugHint ? <PlugDriveModal hint={plugHint} onClose={() => setPlugHint(null)} /> : null}
      {toast ? (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none absolute bottom-20 left-1/2 z-[80] -translate-x-1/2 rounded-full border border-line bg-card px-4 py-2 text-xs text-foam"
        >
          {toast}
        </div>
      ) : null}
      {modal === "export" ? (
        <BatchExportModal
          count={selectedIds.length}
          onClose={() => setModal(null)}
          onExport={exportSelection}
        />
      ) : null}
      {lightboxItem ? (
        <Lightbox
          item={
            wantOriginal && lightboxItem.originalOnline && lightboxItem.originalUrl
              ? { ...lightboxItem, inspectUrl: lightboxItem.originalUrl, originalUrl: lightboxItem.originalUrl }
              : lightboxItem
          }
          before={lightboxIndex > 0 ? (lightboxPool[lightboxIndex - 1] ?? null) : null}
          after={lightboxPool[lightboxIndex + 1] ?? null}
          index={Math.max(0, lightboxIndex)}
          count={lightboxPool.length}
          onClose={closeLightbox}
          onPrev={() => stepLightbox(-1)}
          onNext={() => stepLightbox(1)}
          autoPlay={slideshowPlay}
          onJump={(id) => {
            setWantOriginal(false);
            lightboxIdRef.current = id;
            setLightboxId(id);
            setPrimaryId(id);
            anchorRef.current = id;
          }}
          onRotate={() => rotateItem(lightboxItem.id)}
          onCopyPath={() => copyItemPath(lightboxItem)}
          onReveal={() =>
            requireOriginal(lightboxItem, () => {
              if (lightboxItem.sourcePath) void revealPath(lightboxItem.sourcePath).catch(() => undefined);
            })
          }
          onOriginal={() =>
            requireOriginal(lightboxItem, () => {
              setWantOriginal(true);
            })
          }
          poolIds={lightboxPool.map((frame) => frame.id)}
          slideshow={slideshow}
          onSlideshow={changeSlideshow}
          onEdit={
            lightboxItem.originalOnline
              ? () => {
                  setBatchDevelop(false);
                  setDevelopOpen(true);
                }
              : undefined
          }
          onSimilar={() => void showSimilar(lightboxItem)}
          comparePrevious={comparePrevious}
          onToggleCompare={() => setComparePrevious((current) => !current)}
          strip={lightboxStrip}
          suspended={developOpen}
          onMarkIn={(ms) => void saveMarks(lightboxItem, ms, lightboxItem.markOutMs ?? null)}
          onMarkOut={(ms) => void saveMarks(lightboxItem, lightboxItem.markInMs ?? null, ms)}
          onDownload={lightboxItem.originalOnline ? () => void downloadToComputer(lightboxItem.id) : undefined}
        />
      ) : null}
      {developOpen && lightboxItem?.originalOnline ? (
        <DevelopStudio
          item={lightboxItem}
          settings={lightboxItem.develop}
          peers={batchDevelop ? items.filter((item) => selectedSet.has(item.id) && item.originalOnline) : []}
          onPick={(id) => {
            lightboxIdRef.current = id;
            setLightboxId(id);
            setPrimaryId(id);
          }}
          onChange={(next) => saveDevelop(lightboxItem.id, next)}
          onAutoEach={() => void autoGradeSelection()}
          onClose={() => {
            flushDevelopWrites();
            setDevelopOpen(false);
            setBatchDevelop(false);
          }}
        />
      ) : null}
      {upgradeOpen ? (
        <UpgradeModal
          entitlement={entitlement}
          onClose={() => setUpgradeOpen(false)}
          onActivate={handleActivate}
        />
      ) : null}
    </div>
  );
}

type JobProgress = {
  phase: string;
  done: number;
  total: number;
  label: string;
};

type ThumbnailReady = {
  id: number;
  filePath: string;
  thumbnailPath: string;
  proxyPath: string | null;
  playPath: string | null;
  mediaKind: MediaKind;
};

function storedAiSearch(): boolean {
  try {
    return localStorage.getItem("shelf-ai-search") !== "0";
  } catch {
    return true;
  }
}

function presentRecord(record: MediaRecord): StudioItem {
  const item = itemFromRecord(record);
  if (!desktopBridgeAvailable()) return item;
  if (record.thumbnailPath) {
    return withPreview(item, record.thumbnailPath, record.proxyPath, record.playPath, record.filePath);
  }
  return item;
}

function withPreview(
  item: StudioItem,
  thumbnailPath: string,
  proxyPath: string | null | undefined,
  playPath: string | null | undefined,
  filePath: string,
): StudioItem {
  const previewUrl = mediaSrc(thumbnailPath);
  const proxyUrl = mediaSrc(proxyPath) ?? previewUrl;
  const playUrl = mediaSrc(playPath);
  const original = item.originalOnline ? mediaSrc(filePath) : null;
  return {
    ...item,
    previewUrl,
    proxyUrl,
    playUrl,
    playFile: playPath ?? null,
    inspectUrl: item.format === "video" ? playUrl : (proxyUrl ?? previewUrl),
    // Stills: the true original when its drive is online (the proxy paints first).
    // Videos: the real file when online so it plays at its native frame rate;
    // playUrl/playFile stay as the 3 fps on-disk fallback.
    originalUrl: original,
  };
}
