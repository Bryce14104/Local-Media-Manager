import { captureMillis } from "./catalog";
import type { StudioItem } from "./types";

const GAP_MS = 10 * 60 * 1000;

export type BurstGroup = {
  id: string;
  items: StudioItem[];
};

export function burstGroups(items: StudioItem[]): BurstGroup[] {
  // Group within each folder so two frames taken minutes apart in different
  // places (or on different drives) are never treated as one burst.
  const byFolder = new Map<string, StudioItem[]>();
  for (const item of items) {
    const list = byFolder.get(item.folder) ?? [];
    list.push(item);
    byFolder.set(item.folder, list);
  }
  const groups: { id: string; items: StudioItem[]; lastMs: number }[] = [];
  for (const folderItems of byFolder.values()) {
    const ordered = folderItems
      .map((item) => ({ item, ms: captureMillis(item.capturedAt) }))
      .sort((left, right) => left.ms - right.ms);
    for (const { item, ms } of ordered) {
      const last = groups[groups.length - 1];
      if (last && Number.isFinite(ms) && ms - last.lastMs <= GAP_MS) {
        last.items.push(item);
        last.lastMs = ms;
        continue;
      }
      groups.push({ id: `burst-${item.id}`, items: [item], lastMs: ms });
    }
  }
  return groups.map(({ id, items: members }) => ({ id, items: members }));
}

export function collapseBursts(items: StudioItem[]): StudioItem[] {
  const groups = burstGroups(items);
  return groups.map((group) => {
    if (group.items.length === 1) return group.items[0] as StudioItem;
    const hero =
      group.items.find((item) => item.flag === "pick") ??
      group.items.find((item) => (item.rating ?? 0) >= 4) ??
      group.items[0];
    if (!hero) return group.items[0] as StudioItem;
    return { ...hero, burstSize: group.items.length, burstIds: group.items.map((item) => item.id) };
  });
}

export function burstStrip(items: StudioItem[], current: StudioItem): StudioItem[] {
  const group = burstGroups(items).find((entry) => entry.items.some((item) => item.id === current.id));
  return group?.items ?? [current];
}
