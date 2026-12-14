import type { VolumeRecord } from "../lib/types";
import type { LayoutPreset, SortKey, ViewMode } from "./types";
const AUTO_SCAN_KEY = "shelf-auto-scan-on-plug";

export const AUTO_SCAN_POLL_MS = 2500;

export function readAutoScanOnPlug(): boolean {
  try {
    return localStorage.getItem(AUTO_SCAN_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeAutoScanOnPlug(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_SCAN_KEY, enabled ? "1" : "0");
  } catch {
    // The toggle still applies for this visit.
  }
}

/** Drives that were remembered while unplugged and are connected again. */
export function newlyPlugged(previous: VolumeRecord[], current: VolumeRecord[]): VolumeRecord[] {
  const wasOnline = new Map(previous.map((volume) => [volume.fingerprint, volume.online]));
  return current.filter((volume) => volume.online && wasOnline.get(volume.fingerprint) === false);
}

/* ---- remembered view state ---- */

function readString(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeString(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Local only.
  }
}

const VIEW_KEY = "shelf-view-mode";
const SORT_KEY = "shelf-sort";
const PRESET_KEY = "shelf-preset";

export function readViewMode(): ViewMode {
  const raw = readString(VIEW_KEY);
  return raw === "timeline" || raw === "map" || raw === "compact" || raw === "insights" ? raw : "compact";
}

export function writeViewMode(mode: ViewMode): void {
  writeString(VIEW_KEY, mode);
}

export function readSort(): SortKey {
  const raw = readString(SORT_KEY);
  return raw === "captured" || raw === "name" || raw === "size" || raw === "camera" ? raw : "captured";
}

export function writeSort(sort: SortKey): void {
  writeString(SORT_KEY, sort);
}

export function readPreset(): LayoutPreset {
  const raw = readString(PRESET_KEY);
  return raw === "browse" || raw === "inspect" || raw === "compare" || raw === "map" ? raw : "browse";
}

export function writePreset(preset: LayoutPreset): void {
  writeString(PRESET_KEY, preset);
}
