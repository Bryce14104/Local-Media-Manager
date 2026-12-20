import type { ConceptIndex } from "../lib/types";
import { placeName, captureMillis } from "./catalog";
import { numericSuffix } from "./insights";
import type { StudioItem } from "./types";

const BURST_GAP_MS = 10 * 60 * 1000;

export type InsightGroup = {
  id: string;
  kind: "burst" | "semantic";
  label: string;
  summary: string;
  raw: string;
  items: StudioItem[];
};

export type CaptionChip = {
  tag: string;
  label: string;
  caption: string;
  count: number;
  items: StudioItem[];
};

export type PresentedConcepts = {
  bursts: InsightGroup[];
  semantic: InsightGroup[];
  captions: CaptionChip[];
};

export type LibraryBucket = {
  id: string;
  kind: "camera" | "scene" | "folder" | "month";
  label: string;
  summary: string;
  raw: string;
  items: StudioItem[];
};

export type LibraryOverview = {
  cameras: LibraryBucket[];
  scenes: LibraryBucket[];
  folders: LibraryBucket[];
  months: LibraryBucket[];
  stills: number;
  videos: number;
  raw: number;
  rated: number;
  geotagged: number;
};

export function libraryOverview(items: StudioItem[]): LibraryOverview {
  return {
    cameras: buckets(items, (item) => item.camera || "Unknown camera", "camera"),
    scenes: buckets(
      items.flatMap((item) =>
        item.subjects.map((subject) => ({ key: subject.label.trim().toLowerCase(), item })),
      ),
      "scene",
    ),
    folders: buckets(items, (item) => item.folder || "Inbox", "folder"),
    months: buckets(items, (item) => item.capturedAt.slice(0, 7), "month"),
    stills: items.filter((item) => item.format !== "video").length,
    videos: items.filter((item) => item.format === "video").length,
    raw: items.filter((item) => item.format === "raw").length,
    rated: items.filter((item) => item.rating != null).length,
    geotagged: items.filter((item) => item.geotagged).length,
  };
}

function buckets(items: StudioItem[], keyOf: (item: StudioItem) => string, kind: LibraryBucket["kind"]): LibraryBucket[];
function buckets(
  pairs: { key: string; item: StudioItem }[],
  kind: LibraryBucket["kind"],
): LibraryBucket[];
function buckets(
  source: StudioItem[] | { key: string; item: StudioItem }[],
  keyOfOrKind: ((item: StudioItem) => string) | LibraryBucket["kind"],
  kind?: LibraryBucket["kind"],
): LibraryBucket[] {
  const grouped = new Map<string, { items: StudioItem[]; seen: Set<string> }>();
  if (typeof keyOfOrKind === "function") {
    for (const item of source as StudioItem[]) {
      const key = keyOfOrKind(item).trim();
      if (!key) continue;
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { items: [], seen: new Set() };
        grouped.set(key, bucket);
      }
      if (!bucket.seen.has(item.id)) {
        bucket.seen.add(item.id);
        bucket.items.push(item);
      }
    }
  } else {
    for (const pair of source as { key: string; item: StudioItem }[]) {
      const key = pair.key.trim();
      if (!key) continue;
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { items: [], seen: new Set() };
        grouped.set(key, bucket);
      }
      if (!bucket.seen.has(pair.item.id)) {
        bucket.seen.add(pair.item.id);
        bucket.items.push(pair.item);
      }
    }
    kind = keyOfOrKind;
  }
  const resolvedKind = kind ?? "folder";
  return [...grouped.entries()]
    .filter(([, bucket]) => bucket.items.length > 0)
    .sort((left, right) => right[1].items.length - left[1].items.length || left[0].localeCompare(right[0]))
    .slice(0, resolvedKind === "scene" ? 24 : 48)
    .map(([key, bucket]) => ({
      id: `${resolvedKind}:${key}`,
      kind: resolvedKind,
      label: resolvedKind === "month" ? monthLabel(key) : titleCase(key),
      summary: frameSummary(bucket.items.length),
      raw: key,
      items: bucket.items,
    }));
}

function monthLabel(value: string): string {
  const [year, month] = value.split("-");
  if (!year || !month) return value;
  const date = new Date(Number(year), Number(month) - 1, 1);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(date);
}

export function presentConcepts(items: StudioItem[], index: ConceptIndex | null): PresentedConcepts {
  if (index == null) return deriveConcepts(items);
  return conceptsFromIndex(items, index);
}

function conceptsFromIndex(items: StudioItem[], index: ConceptIndex): PresentedConcepts {
  const byMedia = new Map<number, StudioItem>();
  for (const item of items) {
    const id = numericSuffix(item.id, "library-");
    if (id != null) byMedia.set(id, item);
  }
  const resolve = (ids: number[]) => ids.flatMap((id) => {
    const item = byMedia.get(id);
    return item ? [item] : [];
  });

  const bursts: InsightGroup[] = [];
  const semantic: InsightGroup[] = [];
  for (const cluster of index.clusters) {
    const members = resolve(cluster.mediaIds);
    if (members.length === 0) continue;
    const summary = cluster.summary?.trim() || frameSummary(members.length);
    if (cluster.kind === "burst") {
      bursts.push(group("burst", cluster.label, summary, cluster.label, members));
    } else {
      semantic.push(group("semantic", cluster.label, summary, cluster.label, members));
    }
  }

  const captions = chipsFromCaptions(index, byMedia);
  return { bursts, semantic, captions };
}

function chipsFromCaptions(index: ConceptIndex, byMedia: Map<number, StudioItem>): CaptionChip[] {
  const grouped = new Map<string, { items: StudioItem[]; seen: Set<string>; captions: Map<string, number> }>();
  for (const row of index.captions) {
    const tag = row.tag.trim().toLowerCase();
    if (!tag) continue;
    const item = byMedia.get(row.mediaId);
    if (!item) continue;
    let entry = grouped.get(tag);
    if (!entry) {
      entry = { items: [], seen: new Set(), captions: new Map() };
      grouped.set(tag, entry);
    }
    if (!entry.seen.has(item.id)) {
      entry.seen.add(item.id);
      entry.items.push(item);
    }
    const sentence = row.caption?.trim();
    if (sentence) entry.captions.set(sentence, (entry.captions.get(sentence) ?? 0) + 1);
  }
  return [...grouped.entries()]
    .map(([tag, entry]) => ({
      tag,
      label: titleCase(tag),
      caption: topCaption(entry.captions) || titleCase(tag),
      count: entry.items.length,
      items: entry.items,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function deriveConcepts(items: StudioItem[]): PresentedConcepts {
  return {
    bursts: burstGroups(items),
    semantic: [],
    captions: captionChips(items),
  };
}

function burstGroups(items: StudioItem[]): InsightGroup[] {
  const ordered = items
    .filter((item) => Number.isFinite(captureMillis(item.capturedAt)))
    .slice()
    .sort((a, b) => captureMillis(a.capturedAt) - captureMillis(b.capturedAt) || a.id.localeCompare(b.id));
  const byFolder = new Map<string, StudioItem[]>();
  for (const item of ordered) {
    const list = byFolder.get(item.folder) ?? [];
    list.push(item);
    byFolder.set(item.folder, list);
  }
  const groups: InsightGroup[] = [];
  for (const folderItems of byFolder.values()) {
    let index = 0;
    while (index < folderItems.length) {
      let end = index + 1;
      while (
        end < folderItems.length &&
        captureMillis(folderItems[end].capturedAt) - captureMillis(folderItems[end - 1].capturedAt) <= BURST_GAP_MS
      ) {
        end += 1;
      }
      const run = folderItems.slice(index, end);
      if (run.length >= 2) {
        const start = captureMillis(run[0].capturedAt);
        const span = Math.max(0, Math.round((captureMillis(run[run.length - 1].capturedAt) - start) / 1000));
        const place = titleCase(placeName(run[0].folder));
        const label = `${place} · ${clock(run[0].capturedAt)}`;
        groups.push(group("burst", label, burstSummary(run.length, span), label, run));
      }
      index = end;
    }
  }
  return groups.sort(
    (a, b) => captureMillis(b.items[0].capturedAt) - captureMillis(a.items[0].capturedAt) || a.label.localeCompare(b.label),
  );
}

function captionChips(items: StudioItem[]): CaptionChip[] {
  const grouped = new Map<string, { items: StudioItem[]; seen: Set<string>; captions: Map<string, number> }>();
  for (const item of items) {
    const tags = uniqueTags(item);
    if (tags.length === 0) continue;
    const sentence = captionSentence(tags);
    for (const tag of tags) {
      let entry = grouped.get(tag);
      if (!entry) {
        entry = { items: [], seen: new Set(), captions: new Map() };
        grouped.set(tag, entry);
      }
      if (!entry.seen.has(item.id)) {
        entry.seen.add(item.id);
        entry.items.push(item);
      }
      entry.captions.set(sentence, (entry.captions.get(sentence) ?? 0) + 1);
    }
  }
  return [...grouped.entries()]
    .map(([tag, entry]) => ({
      tag,
      label: titleCase(tag),
      caption: topCaption(entry.captions) || titleCase(tag),
      count: entry.items.length,
      items: entry.items,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function uniqueTags(item: StudioItem): string[] {
  const tags: { tag: string; score: number }[] = [];
  for (const subject of item.subjects) {
    const tag = subject.label.trim().toLowerCase();
    if (!tag || tags.some((entry) => entry.tag === tag)) continue;
    tags.push({ tag, score: subject.score });
  }
  return tags.sort((a, b) => b.score - a.score || a.tag.localeCompare(b.tag)).map((entry) => entry.tag);
}

export function captionSentence(tags: string[]): string {
  const words = [...new Set(tags.map((tag) => titleCase(tag.trim())).filter(Boolean))];
  if (words.length === 0) return "";
  if (words.length === 1) return words[0];
  if (words.length === 2) return `${words[0]} and ${words[1]}`;
  return `${words.slice(0, -1).join(", ")}, and ${words[words.length - 1]}`;
}

export function titleCase(value: string): string {
  return value.replace(/\b[\p{L}\p{N}]+/gu, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
}

function group(
  kind: InsightGroup["kind"],
  label: string,
  summary: string,
  raw: string,
  items: StudioItem[],
): InsightGroup {
  const anchor = items[0]?.id ?? label;
  return { id: `${kind}:${label}:${anchor}`, kind, label, summary, raw, items };
}

function frameSummary(count: number): string {
  return count === 1 ? "1 frame" : `${count} frames`;
}

function burstSummary(count: number, spanSeconds: number): string {
  const frames = frameSummary(count);
  if (spanSeconds < 90) return `${frames} · sequence`;
  const minutes = Math.floor(spanSeconds / 60);
  if (minutes < 1) return `${frames} · sequence`;
  return `${frames} · ${minutes} min`;
}

function clock(capturedAt: string): string {
  const match = /T(\d{2}):(\d{2})/.exec(capturedAt);
  if (!match) return capturedAt.slice(11, 16) || "";
  return `${match[1]}:${match[2]}`;
}

function topCaption(captions: Map<string, number>): string {
  return [...captions.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? "";
}
