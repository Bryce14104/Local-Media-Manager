import { useEffect, useState, type ReactNode } from "react";
import { listVisionModels, setVisionModel, visionStatus } from "../../lib/api";
import { formatBytes, formatTimestamp } from "../../lib/format";
import { openExternal, SHELF_PRICING_URL, SHELF_SITE } from "../../lib/license";
import {
  PREVIEW_PRESETS,
  POWER_PRESETS,
  applyPowerPreset,
  applyPreviewPreset,
  powerPresetId,
  previewPresetId,
} from "../../lib/settings";
import type { BackupStatus, Entitlement, Settings, VisionModelInfo, VisionStatus, VolumeRecord } from "../../lib/types";
import { formatLatitude, formatLongitude } from "../../studio/geo";
import { TILE_ATTRIBUTION, TILE_BUDGET, cacheRegion, clearAllRegions, clearRegion, planRegion } from "../../studio/mapLibrary";
import { ZOOM_STEPS, type MapZoom } from "../../studio/mapRegions";
import { useMapLibrary } from "../../studio/useMapLibrary";
import type { SlideshowSettings } from "../../studio/slideshow";
import type { GeoBounds } from "../../studio/types";
import { SlideshowControls } from "../workspace/SlideshowControls";
import { Modal } from "./AddMediaModal";

const GROUPS = [
  { id: "library", label: "Library" },
  { id: "playback", label: "Playback" },
  { id: "map", label: "Map" },
  { id: "backup", label: "Backup" },
  { id: "processing", label: "Processing" },
  { id: "licence", label: "Licence" },
] as const;

export type PrefGroup = (typeof GROUPS)[number]["id"];

export function PreferencesModal({
  onClose,
  maxZoom,
  onMaxZoom,
  bounds,
  onSelectArea,
  slideshow,
  onSlideshow,
  autoScanOnPlug,
  onAutoScanOnPlug,
  onRelink,
  healthLine,
  ffmpegOk,
  onRebuildPreviews,
  entitlement,
  onOpenLibrary,
  onNewLibrary,
  onExportTravel,
  onActivate,
  onDeactivate,
  initialGroup = "library",
  settings,
  onSettings,
  backup,
  volumes,
  onChooseBackupDestination,
  onToggleBackupRule,
  onRunBackup,
}: {
  onClose: () => void;
  maxZoom: MapZoom;
  onMaxZoom: (zoom: MapZoom) => void;
  bounds: GeoBounds | null;
  onSelectArea: () => void;
  slideshow: SlideshowSettings;
  onSlideshow: (settings: SlideshowSettings) => void;
  autoScanOnPlug: boolean;
  onAutoScanOnPlug: (enabled: boolean) => void;
  onRelink?: () => void;
  healthLine?: string | null;
  ffmpegOk?: boolean | null;
  onOpenLibrary?: () => void;
  onNewLibrary?: () => void;
  onExportTravel?: () => void;
  onRebuildPreviews?: () => void;
  entitlement?: Entitlement;
  onActivate?: (key: string) => Promise<void>;
  onDeactivate?: () => Promise<void>;
  initialGroup?: PrefGroup;
  settings?: Settings;
  onSettings?: (next: Settings) => void;
  backup?: BackupStatus;
  volumes?: VolumeRecord[];
  onChooseBackupDestination?: () => void;
  onToggleBackupRule?: (fingerprint: string, label: string, enabled: boolean) => void;
  onRunBackup?: (fingerprint: string) => void;
}) {
  const [group, setGroup] = useState<PrefGroup>(initialGroup);
  const library = useMapLibrary();
  const plan = bounds ? planRegion(bounds, maxZoom) : null;
  const zoomLabel = ZOOM_STEPS.find((step) => step.zoom === maxZoom)?.label ?? "Detail";

  return (
    <Modal title="Preferences" onClose={onClose} wide>
      <div className="flex gap-1 rounded-full border border-line p-1" role="tablist" aria-label="Preference groups">
        {GROUPS.map((item) => (
          <button
            key={item.id}
            id={`pref-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={group === item.id}
            aria-controls={`pref-panel-${item.id}`}
            tabIndex={group === item.id ? 0 : -1}
            onClick={() => setGroup(item.id)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
              event.preventDefault();
              const index = GROUPS.findIndex((entry) => entry.id === group);
              const delta = event.key === "ArrowRight" ? 1 : -1;
              const next = GROUPS[(index + delta + GROUPS.length) % GROUPS.length];
              setGroup(next.id);
              document.getElementById(`pref-tab-${next.id}`)?.focus();
            }}
            className={`flex-1 rounded-full px-3 py-1.5 text-sm ${
              group === item.id ? "bg-teal text-teal-ink" : "text-mute hover:text-foam"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div
        className="mt-4 max-h-[60vh] overflow-auto pr-1"
        role="tabpanel"
        id={`pref-panel-${group}`}
        aria-labelledby={`pref-tab-${group}`}
      >
        {group === "library" ? (
          <div className="space-y-3">
          <PrefCard title="Drives" hint="Previews stay in Shelf when a disk is unplugged. This only indexes new files on a drive you already added.">
            <PrefToggle
              label="Scan when a remembered drive is plugged in"
              checked={autoScanOnPlug}
              onChange={onAutoScanOnPlug}
            />
            {healthLine ? <p className="mt-3 text-xs text-mute">{healthLine}</p> : null}
            {onRelink ? (
              <button
                type="button"
                onClick={onRelink}
                className="mt-3 rounded-full border border-line px-3 py-1.5 text-xs text-foam hover:border-teal"
              >
                Relink files from a folder
              </button>
            ) : null}
            {onRebuildPreviews ? (
              <button
                type="button"
                onClick={onRebuildPreviews}
                className="mt-2 rounded-full border border-line px-3 py-1.5 text-xs text-foam hover:border-teal"
              >
                Rebuild previews
              </button>
            ) : null}
            {ffmpegOk === false ? (
              <p className="mt-3 text-xs text-mute">Install ffmpeg to play video proxies.</p>
            ) : null}
          </PrefCard>
          <PrefCard title="Libraries" hint="Another computer can open a travel pack of 720p previews. Originals stay on the archive disk.">
            <div className="flex flex-wrap gap-2">
              {onOpenLibrary ? (
                <button type="button" onClick={onOpenLibrary} className="rounded-full border border-line px-3 py-1.5 text-xs text-foam hover:border-teal">
                  Open library
                </button>
              ) : null}
              {onNewLibrary ? (
                <button type="button" onClick={onNewLibrary} className="rounded-full border border-line px-3 py-1.5 text-xs text-foam hover:border-teal">
                  New library
                </button>
              ) : null}
              {onExportTravel ? (
                <button type="button" onClick={onExportTravel} className="rounded-full border border-line px-3 py-1.5 text-xs text-foam hover:border-teal">
                  Export travel pack
                </button>
              ) : null}
            </div>
          </PrefCard>
          <PrefCard title="Keyboard" hint="Culling happens in fullscreen. Grid stays viewing-first.">
            <p className="text-xs leading-relaxed text-mute">
              J/K or arrows move · Enter opens · E develops · Z 1:1 hold-to-zoom · C two-up · P pick · X reject · 1–5 rate · I/O video marks · F fullscreen
            </p>
          </PrefCard>
          </div>
        ) : null}

        {group === "playback" ? (
          <PrefCard title="Slideshow" hint="Used when you press Play on a still. Videos can wait until they finish, or follow the same timer.">
            <SlideshowControls settings={slideshow} onChange={onSlideshow} />
          </PrefCard>
        ) : null}

        {group === "map" ? (
          <PrefCard
            title="Offline map tiles"
            hint="Choose the highest zoom to keep, then draw the area on the map. Nothing is requested until you start the download."
          >
            <p className="text-xs text-mute" id="map-zoom-label">
              Maximum zoom · {zoomLabel}
            </p>
            <div role="radiogroup" aria-labelledby="map-zoom-label" className="mt-1 grid grid-cols-5 gap-1">
              {ZOOM_STEPS.map((step) => (
                <button
                  key={step.zoom}
                  type="button"
                  role="radio"
                  aria-checked={maxZoom === step.zoom}
                  onClick={() => onMaxZoom(step.zoom)}
                  className={`rounded-xl border px-1 py-2 text-center ${
                    maxZoom === step.zoom ? "border-teal bg-teal text-teal-ink" : "border-line text-mute hover:text-foam"
                  }`}
                >
                  <span className="block font-mono text-xs">{step.zoom}</span>
                  <span className="block text-[10px] leading-tight">{step.label}</span>
                </button>
              ))}
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={onSelectArea}
                className="rounded-full border border-teal px-4 py-2 text-sm font-medium text-teal hover:bg-teal/10"
              >
                Select area to cache
              </button>
              {bounds ? (
                <p className="min-w-0 text-xs text-mute">
                  {formatLatitude(bounds.south)}–{formatLatitude(bounds.north)}, {formatLongitude(bounds.west)}–
                  {formatLongitude(bounds.east)}
                </p>
              ) : (
                <p className="text-xs text-mute">No area selected.</p>
              )}
            </div>
            <p className={`mt-2 text-xs ${plan?.overBudget ? "text-danger" : "text-mute"}`}>
              {!bounds
                ? "Select an area on the map. The zoom above is used for that box."
                : plan?.overBudget
                  ? `Zoom ${maxZoom} needs ${plan.needed} tiles. The limit is ${TILE_BUDGET}. Lower the maximum zoom or draw a smaller box.`
                  : plan && plan.tiles.length > 0
                    ? `${plan.tiles.length} tiles · zoom ${plan.minZoom === plan.maxZoom ? plan.maxZoom : `${plan.minZoom}–${plan.maxZoom}`} · up to ${TILE_BUDGET}`
                    : "That box does not cover any map tiles."}
            </p>
            {library.error ? <p className="mt-2 text-sm text-danger">{library.error}</p> : null}
            {library.job ? (
              <div className="mt-3 rounded-2xl border border-line px-3 py-3">
                <p className="text-sm">Downloading {library.job.label}</p>
                <p className="mt-1 font-mono text-[10px] text-teal">
                  {library.job.done}/{library.job.total}
                </p>
                <div className="mt-2 h-1 overflow-hidden rounded-full bg-line">
                  <div
                    className="h-full bg-teal"
                    style={{ width: `${Math.round((library.job.done / library.job.total) * 100)}%` }}
                  />
                </div>
              </div>
            ) : null}
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                disabled={!bounds || !plan || plan.tiles.length === 0 || plan.overBudget || library.job != null}
                onClick={() => {
                  if (!bounds) return;
                  void cacheRegion(bounds, { maxZoom });
                }}
                className="rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink disabled:opacity-40"
              >
                Download region
              </button>
            </div>
            {library.regions.length === 0 && !library.job ? (
              <p className="mt-3 rounded-2xl border border-dashed border-line px-3 py-4 text-sm text-mute">
                No regions cached yet. Choose a maximum zoom, select an area on the map, then download.
              </p>
            ) : library.regions.length > 0 ? (
              <ul className="mt-3 divide-y divide-line rounded-2xl border border-line">
                {library.regions.map((region) => (
                  <li key={region.id} className="flex items-center gap-3 px-3 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm">{region.label}</p>
                      <p className="truncate text-xs text-mute">
                        {formatLatitude(region.south)}–{formatLatitude(region.north)}, {formatLongitude(region.west)}–
                        {formatLongitude(region.east)}
                      </p>
                      <p className="truncate text-xs text-mute">
                        Zoom {region.minZoom === region.maxZoom ? region.maxZoom : `${region.minZoom}–${region.maxZoom}`}
                        {" · "}
                        {region.tileCount} tiles · {formatBytes(region.bytes)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void clearRegion(region.id)}
                      className="shrink-0 rounded-full border border-line px-3 py-1 text-xs text-mute hover:text-foam"
                    >
                      Clear
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="mt-3 text-[11px] text-mute">{TILE_ATTRIBUTION}</p>
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={() => void clearAllRegions()}
                disabled={library.regions.length === 0 && library.job == null}
                className="rounded-full border border-line px-3 py-1.5 text-xs text-mute hover:text-foam disabled:opacity-40"
              >
                Clear all map data
              </button>
            </div>
          </PrefCard>
        ) : null}
        {group === "licence" ? (
          <LicencePanel entitlement={entitlement} onActivate={onActivate} onDeactivate={onDeactivate} />
        ) : null}
        {group === "processing" ? (
          <ProcessingPanel settings={settings} onSettings={onSettings} onRebuildPreviews={onRebuildPreviews} />
        ) : null}
        {group === "backup" ? (
          <BackupPanel
            backup={backup}
            volumes={volumes}
            onChooseDestination={onChooseBackupDestination}
            onToggleRule={onToggleBackupRule}
            onRun={onRunBackup}
          />
        ) : null}
      </div>

      <div className="mt-4 flex justify-end">
        <button type="button" onClick={onClose} className="rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink">
          Done
        </button>
      </div>
    </Modal>
  );
}

function PrefCard({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line px-4 py-4">
      <h3 className="text-sm font-medium">{title}</h3>
      <p className="mt-1 mb-3 text-sm text-mute">{hint}</p>
      {children}
    </section>
  );
}

function PrefToggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex items-center justify-between gap-3 text-sm">
      {label}
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`h-6 w-10 shrink-0 rounded-full border ${checked ? "border-teal bg-teal/40" : "border-line bg-studio"}`}
      >
        <span className={`block h-5 w-5 rounded-full bg-foam transition ${checked ? "translate-x-4" : "translate-x-0.5"}`} />
      </button>
    </label>
  );
}

function LicencePanel({
  entitlement,
  onActivate,
  onDeactivate,
}: {
  entitlement?: Entitlement;
  onActivate?: (key: string) => Promise<void>;
  onDeactivate?: () => Promise<void>;
}) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!entitlement) {
    return (
      <PrefCard title="Licence" hint="Licensing is available in the desktop app.">
        <p className="text-sm text-mute">Run the desktop build to manage your licence.</p>
      </PrefCard>
    );
  }

  const licensed = entitlement.mode === "licensed";
  const expired = entitlement.mode === "expired";

  async function activate() {
    const trimmed = key.trim();
    if (!trimmed || busy || !onActivate) return;
    setBusy(true);
    setError(null);
    try {
      await onActivate(trimmed);
      setKey("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function deactivate() {
    if (!onDeactivate || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onDeactivate();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <PrefCard
        title={licensed ? "Licensed" : expired ? "Trial ended" : "Free trial"}
        hint={
          licensed
            ? "Thanks for supporting Shelf. Your key is stored on this machine only."
            : expired
              ? "Browsing and exporting still work. Importing unlocks as soon as you add a key."
              : "Shelf is fully featured during the trial — no account needed."
        }
      >
        {licensed ? (
          <div className="space-y-1 text-sm">
            <p>
              <span className="text-mute">Key</span> · {entitlement.license_key_masked ?? "—"}
            </p>
            <p>
              <span className="text-mute">Device</span> · {entitlement.device_label ?? "this device"}
            </p>
            {entitlement.activations_limit != null ? (
              <p>
                <span className="text-mute">Seats</span> · {entitlement.activations_used ?? "?"} of{" "}
                {entitlement.activations_limit}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="space-y-3">
            <TrialMeter label="Days left" value={entitlement.trial_days_left} total={entitlement.trial_days_total} />
            <TrialMeter
              label="Imports left"
              value={entitlement.trial_imports_left}
              total={entitlement.trial_imports_total}
            />
          </div>
        )}
      </PrefCard>

      {licensed ? (
        <PrefCard title="This device" hint="Freeing this device lets you activate Shelf on another machine.">
          <button
            type="button"
            onClick={() => void deactivate()}
            disabled={busy || !entitlement.can_deactivate}
            className="rounded-full border border-line px-3 py-1.5 text-xs text-foam hover:border-mute disabled:opacity-40"
          >
            {busy ? "Working…" : "Deactivate this device"}
          </button>
        </PrefCard>
      ) : (
        <>
          <PrefCard
            title="Get a licence key"
            hint="Buy on the Shelf site. Polar shows your key in the order email — click “Access purchase” — and in your Polar customer portal."
          >
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void openExternal(SHELF_PRICING_URL)}
                className="rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink"
              >
                Get licence key
              </button>
              <button
                type="button"
                onClick={() => void openExternal(SHELF_SITE)}
                className="rounded-full border border-line px-4 py-2 text-sm text-foam hover:border-mute"
              >
                See plans
              </button>
            </div>
          </PrefCard>

          <PrefCard
            title="Enter a licence key"
            hint="Already bought? Open your Polar order email, click “Access purchase”, then copy the licence key and paste it here."
          >
            <div className="flex gap-2">
              <input
                value={key}
                onChange={(event) => setKey(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void activate();
                }}
                placeholder="Paste your licence key"
                spellCheck={false}
                autoComplete="off"
                className="min-w-0 flex-1 rounded-lg border border-line bg-studio px-3 py-2 text-sm outline-none focus:border-teal"
              />
              <button
                type="button"
                onClick={() => void activate()}
                disabled={busy || !key.trim()}
                className="rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink disabled:opacity-40"
              >
                {busy ? "Activating…" : "Activate"}
              </button>
            </div>
          </PrefCard>
        </>
      )}

      {error ? <p className="text-sm text-danger">{error}</p> : null}
    </div>
  );
}

function TrialMeter({ label, value, total }: { label: string; value: number; total: number }) {
  const percent = total > 0 ? Math.max(0, Math.min(1, value / total)) : 0;
  return (
    <div>
      <div className="flex items-center justify-between text-xs text-mute">
        <span>{label}</span>
        <span>
          {value} of {total}
        </span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-line">
        <div
          className="h-full rounded-full bg-teal transition-[width] duration-300"
          style={{ width: `${percent * 100}%` }}
        />
      </div>
    </div>
  );
}

function PresetRow({
  options,
  activeId,
  onPick,
}: {
  options: readonly { id: string; label: string; note: string }[];
  activeId: string;
  onPick: (id: string) => void;
}) {
  return (
    <div className="grid grid-cols-4 gap-1">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          onClick={() => onPick(option.id)}
          title={option.note}
          className={`rounded-lg border px-2 py-1.5 text-xs ${
            option.id === activeId ? "border-teal bg-teal/10 text-teal" : "border-line text-mute hover:text-foam"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function ProcessingPanel({
  settings,
  onSettings,
  onRebuildPreviews,
}: {
  settings?: Settings;
  onSettings?: (next: Settings) => void;
  onRebuildPreviews?: () => void;
}) {
  if (!settings || !onSettings) {
    return (
      <PrefCard title="Processing" hint="Available in the desktop app.">
        <p className="text-sm text-mute">Run the desktop build to change these settings.</p>
      </PrefCard>
    );
  }
  const previewId = previewPresetId(settings);
  const powerId = powerPresetId(settings);
  const preview = PREVIEW_PRESETS.find((entry) => entry.id === previewId);
  const power = POWER_PRESETS.find((entry) => entry.id === powerId);

  return (
    <div className="space-y-3">
      <PrefCard title="After an import" hint="Choose what Shelf does once files are indexed.">
        <div className="space-y-3">
          <PrefToggle
            label="Run AI scan (search tags)"
            checked={settings.run_vision}
            onChange={(value) => onSettings({ ...settings, run_vision: value })}
          />
          <PrefToggle
            label="Write previews"
            checked={settings.generate_previews}
            onChange={(value) => onSettings({ ...settings, generate_previews: value })}
          />
        </div>
      </PrefCard>

      <PrefCard
        title="Preview quality"
        hint="How large the previews saved on this computer are. Higher is sharper but uses more disk."
      >
        <PresetRow
          options={PREVIEW_PRESETS}
          activeId={previewId}
          onPick={(id) => onSettings(applyPreviewPreset(settings, id))}
        />
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-mute">
          <span>
            {preview?.note ?? "Custom"} · {settings.preview_max_edge}px · JPEG q{settings.preview_jpeg_quality}
          </span>
          {onRebuildPreviews ? (
            <button type="button" onClick={onRebuildPreviews} className="underline hover:text-foam">
              Rebuild previews
            </button>
          ) : null}
        </div>
      </PrefCard>

      <PrefCard
        title="AI power"
        hint="How much CPU the local tagging uses. Balanced adapts to your machine."
      >
        <PresetRow options={POWER_PRESETS} activeId={powerId} onPick={(id) => onSettings(applyPowerPreset(settings, id))} />
        <p className="mt-2 text-[11px] text-mute">
          {power?.note ?? "Custom"} ·{" "}
          {settings.vision_threads == null ? "auto threads" : `${settings.vision_threads} threads`}
        </p>
      </PrefCard>

      <VisionModelCard settings={settings} onSettings={onSettings} />
    </div>
  );
}

function VisionModelCard({ settings, onSettings }: { settings: Settings; onSettings: (next: Settings) => void }) {
  const [models, setModels] = useState<VisionModelInfo[]>([]);
  const [status, setStatus] = useState<VisionStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const active = settings.vision_model;

  useEffect(() => {
    let cancel = false;
    void listVisionModels()
      .then((rows) => {
        if (!cancel) setModels(rows);
      })
      .catch(() => undefined);
    return () => {
      cancel = true;
    };
  }, [active]);

  useEffect(() => {
    let cancel = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const row = await visionStatus();
        if (cancel) return;
        setStatus(row);
        if (row.gpuRequested && row.gpuActive == null) {
          timer = window.setTimeout(() => void tick(), 2000);
        }
      } catch {
        // Not on the desktop bridge, or no library is open.
      }
    };
    void tick();
    return () => {
      cancel = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [active, settings.use_gpu]);

  const options: VisionModelInfo[] =
    models.length > 0
      ? models
      : [
          { id: "fast", label: "Fast", dim: 768, downloadMb: 210, active: active === "fast" },
          { id: "best", label: "Best", dim: 1024, downloadMb: 640, active: active === "best" },
        ];

  return (
    <PrefCard
      title="AI model"
      hint="Fast is small and runs anywhere. Best is sharper at hard queries but needs a bigger one-time download and a re-index."
    >
      <div className="grid grid-cols-2 gap-1">
        {options.map((model) => (
          <button
            key={model.id}
            type="button"
            disabled={busy}
            onClick={async () => {
              if (model.id === active || busy) return;
              setBusy(true);
              try {
                const saved = await setVisionModel(model.id);
                onSettings(saved);
              } catch {
                // Keep the current choice if the switch fails.
              } finally {
                setBusy(false);
              }
            }}
            className={`rounded-lg border px-2 py-1.5 text-left text-xs disabled:opacity-50 ${
              model.id === active ? "border-teal bg-teal/10 text-teal" : "border-line text-mute hover:text-foam"
            }`}
          >
            <span className="block">{model.label}</span>
            <span className="mt-0.5 block text-[10px] text-mute">
              ~{model.downloadMb} MB · {model.dim}-d
            </span>
          </button>
        ))}
      </div>
      <p className="mt-2 text-[11px] text-mute">
        Switching clears the stored vectors and re-indexes in the background — search keeps working on what is already
        indexed.
      </p>
      <div className="mt-2 border-t border-line pt-2">
        {status && !status.gpuSupported ? (
          <p className="text-[11px] text-mute">GPU acceleration (CoreML) is macOS-only.</p>
        ) : (
          <>
            <PrefToggle
              label="Use GPU acceleration (Apple Neural Engine / GPU)"
              checked={settings.use_gpu}
              onChange={(value) => onSettings({ ...settings, use_gpu: value })}
            />
            {status ? (
              <p className="mt-1 text-[11px] text-mute">
                {status.gpuActive === true
                  ? "Accelerated — CoreML (Neural Engine / GPU)"
                  : !status.gpuRequested
                    ? "CPU"
                    : status.gpuActive == null
                      ? "Checking GPU…"
                      : "CPU — GPU acceleration unavailable on this build"}
                {status.pending > 0
                  ? ` · re-indexing ${status.pending} ${status.pending === 1 ? "photo" : "photos"}…`
                  : ""}
              </p>
            ) : null}
          </>
        )}
      </div>
    </PrefCard>
  );
}

function BackupPanel({
  backup,
  volumes,
  onChooseDestination,
  onToggleRule,
  onRun,
}: {
  backup?: BackupStatus;
  volumes?: VolumeRecord[];
  onChooseDestination?: () => void;
  onToggleRule?: (fingerprint: string, label: string, enabled: boolean) => void;
  onRun?: (fingerprint: string) => void;
}) {
  if (!backup) {
    return (
      <PrefCard title="Backup" hint="Available in the desktop app.">
        <p className="text-sm text-mute">Run the desktop build to set up backups.</p>
      </PrefCard>
    );
  }

  const last = backup.last_run;
  return (
    <div className="space-y-3">
      <PrefCard title="Destination" hint="Every enabled drive copies its new files here.">
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 truncate text-sm">{backup.destination ?? "No destination chosen yet."}</p>
          <button
            type="button"
            onClick={onChooseDestination}
            className="rounded-full border border-line px-3 py-1.5 text-xs text-foam hover:border-teal"
          >
            {backup.destination ? "Change folder" : "Choose folder"}
          </button>
        </div>
      </PrefCard>

      <PrefCard
        title="Drives to back up"
        hint="Tick a drive to copy it to the destination whenever it is plugged in."
      >
        {volumes && volumes.length > 0 ? (
          <ul className="space-y-2.5">
            {volumes.map((volume) => {
              const rule = backup.rules.find((entry) => entry.source_fingerprint === volume.fingerprint);
              const enabled = rule?.enabled ?? false;
              return (
                <li key={volume.fingerprint} className="flex items-center justify-between gap-3 text-sm">
                  <span className="min-w-0">
                    <span className="block truncate">{volume.label}</span>
                    <span className="text-xs text-mute">
                      {volume.online ? "Connected" : "Not connected"} · {volume.mediaCount} files
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    {enabled ? (
                      <button
                        type="button"
                        onClick={() => onRun?.(volume.fingerprint)}
                        disabled={!volume.online}
                        className="rounded-full border border-line px-3 py-1 text-xs text-mute hover:text-teal disabled:opacity-40"
                      >
                        Back up now
                      </button>
                    ) : null}
                    <button
                      type="button"
                      role="switch"
                      aria-checked={enabled}
                      aria-label={`Back up ${volume.label}`}
                      onClick={() => onToggleRule?.(volume.fingerprint, volume.label, !enabled)}
                      className={`h-5 w-9 shrink-0 rounded-full border ${enabled ? "border-teal bg-teal/40" : "border-line bg-studio"}`}
                    >
                      <span
                        className={`block h-4 w-4 rounded-full bg-foam transition ${enabled ? "translate-x-4" : "translate-x-0.5"}`}
                      />
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-mute">No drives yet. Add media from a drive first.</p>
        )}
      </PrefCard>

      {last ? (
        <PrefCard title="Last backup" hint="The most recent run across all drives.">
          <p className="text-sm">
            {last.copied} copied · {last.skipped} already there
            {last.failed ? ` · ${last.failed} failed` : ""} · {formatBytes(last.bytes)}
          </p>
          <p className="mt-0.5 text-xs text-mute">{formatTimestamp(last.started_at)}</p>
          {last.message ? <p className="mt-1 text-xs text-danger">{last.message}</p> : null}
        </PrefCard>
      ) : null}
    </div>
  );
}
