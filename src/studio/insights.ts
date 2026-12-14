import type { InsightSnapshot } from "../lib/types";
import type { StudioItem, SubjectTag } from "./types";

export function applyInsights(items: StudioItem[], snapshot: InsightSnapshot): StudioItem[] {
  const labels = groupBy(snapshot.labels, (label) => label.mediaId);
  return items.map((item) => {
    const mediaId = libraryMediaId(item.id);
    if (mediaId == null) return item;
    return {
      ...item,
      subjects: (labels.get(mediaId) ?? []).map((label) => ({
        kind: subjectKind(label.kind),
        label: label.label,
        score: label.score,
      })),
    };
  });
}

export function numericSuffix(value: string, prefix: string): number | null {
  if (!value.startsWith(prefix)) return null;
  const rest = value.slice(prefix.length);
  if (!/^\d+$/.test(rest)) return null;
  return Number(rest);
}

function libraryMediaId(id: string): number | null {
  return numericSuffix(id, "library-");
}

function subjectKind(kind: string): SubjectTag["kind"] {
  if (kind === "pet" || kind === "wildlife" || kind === "scene" || kind === "animal" || kind === "object") return kind;
  return "animal";
}

function groupBy<T>(rows: T[], key: (row: T) => number): Map<number, T[]> {
  const grouped = new Map<number, T[]>();
  for (const row of rows) {
    const id = key(row);
    const list = grouped.get(id) ?? [];
    list.push(row);
    grouped.set(id, list);
  }
  return grouped;
}
