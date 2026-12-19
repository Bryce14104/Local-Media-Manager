import type { Settings } from "./types";

export const DEFAULT_SETTINGS: Settings = {
  run_vision: true,
  generate_previews: true,
  preview_max_edge: 1600,
  preview_jpeg_quality: 80,
  vision_threads: null,
  vision_model: "fast",
  use_gpu: false,
};

export const PREVIEW_PRESETS = [
  { id: "draft", label: "Draft", edge: 1280, quality: 72, note: "Smallest files" },
  { id: "standard", label: "Standard", edge: 1600, quality: 80, note: "Recommended" },
  { id: "high", label: "High", edge: 2048, quality: 86, note: "Sharper 1:1" },
  { id: "max", label: "Max", edge: 2560, quality: 90, note: "Largest files" },
] as const;

export const POWER_PRESETS = [
  { id: "low", label: "Low", threads: 2, note: "Lightest on the CPU" },
  { id: "balanced", label: "Balanced", threads: null, note: "Automatic" },
  { id: "high", label: "High", threads: 4, note: "Faster tagging" },
  { id: "max", label: "Max", threads: 8, note: "Fastest, heavier" },
] as const;

/** Which preview preset the current settings match (or "" if custom). */
export function previewPresetId(settings: Settings): string {
  const match = PREVIEW_PRESETS.find(
    (preset) => preset.edge === settings.preview_max_edge && preset.quality === settings.preview_jpeg_quality,
  );
  return match?.id ?? "";
}

/** Which power preset the current settings match (or "" if custom). */
export function powerPresetId(settings: Settings): string {
  const match = POWER_PRESETS.find((preset) => preset.threads === settings.vision_threads);
  return match?.id ?? "";
}

export function applyPreviewPreset(settings: Settings, id: string): Settings {
  const preset = PREVIEW_PRESETS.find((entry) => entry.id === id);
  if (!preset) return settings;
  return { ...settings, preview_max_edge: preset.edge, preview_jpeg_quality: preset.quality };
}

export function applyPowerPreset(settings: Settings, id: string): Settings {
  const preset = POWER_PRESETS.find((entry) => entry.id === id);
  if (!preset) return settings;
  return { ...settings, vision_threads: preset.threads };
}
