import { useEffect, useMemo, useState, type ReactNode } from "react";
import { formatBytes } from "../../lib/format";
import type { ConceptIndex } from "../../lib/types";
import { libraryOverview, presentConcepts, type InsightGroup, type LibraryBucket } from "../../studio/concepts";
import type { StudioItem } from "../../studio/types";
import { tripGroups } from "../../studio/trips";
import { FrameStill } from "./FrameStill";

type Props = {
  items: StudioItem[];
  index: ConceptIndex | null;
  pending: boolean;
  onOpen: (id: string) => void;
  onShowFrames: (ids: string[], label: string) => void;
};

type Focus = { type: "burst"; id: string } | { type: "bucket"; id: string };

export function InsightsView({ items, index, pending, onOpen, onShowFrames }: Props) {
  const [query, setQuery] = useState("");
  const [focus, setFocus] = useState<Focus | null>(null);
  const trips = useMemo(() => tripGroups(items), [items]);
  const presented = useMemo(() => (pending ? null : presentConcepts(items, index)), [items, index, pending]);
  const overview = useMemo(() => (pending ? null : libraryOverview(items)), [items, pending]);
  const totalBytes = useMemo(() => items.reduce((sum, item) => sum + item.fileSize, 0), [items]);
  const range = useMemo(() => {
    let first = Infinity;
    let last = -Infinity;
    for (const item of items) {
      const time = Date.parse(item.capturedAt);
      if (!Number.isFinite(time)) continue;
      if (time < first) first = time;
      if (time > last) last = time;
    }
    return first <= last ? { first, last } : null;
  }, [items]);

  const filtered = useMemo(() => {
    if (!presented || !overview) return null;
    const needle = query.trim().toLowerCase();
    const match = (label: string, summary: string, files: StudioItem[]) => {
      if (!needle) return true;
      if (label.toLowerCase().includes(needle) || summary.toLowerCase().includes(needle)) return true;
      return files.some((item) => item.fileName.toLowerCase().includes(needle));
    };
    return {
      trips: trips.filter((trip) => match(trip.label, trip.summary, trip.items)),
      bursts: presented.bursts.filter((group) => match(group.label, group.summary, group.items)),
      semantic: presented.semantic.filter((group) => match(group.label, group.summary, group.items)),
      cameras: overview.cameras.filter((bucket) => match(bucket.label, bucket.summary, bucket.items)),
      folders: overview.folders.filter((bucket) => match(bucket.label, bucket.summary, bucket.items)),
      months: overview.months.filter((bucket) => match(bucket.label, bucket.summary, bucket.items)),
    };
  }, [overview, presented, query, trips]);

  useEffect(() => {
    if (!filtered || !focus) return;
    const alive =
      focus.type === "burst"
        ? filtered.bursts.some((group) => group.id === focus.id)
        : [...filtered.cameras, ...filtered.folders, ...filtered.months].some(
            (bucket) => bucket.id === focus.id,
          );
    if (!alive) setFocus(null);
  }, [filtered, focus]);

  if (!filtered || !presented || !overview) {
    return (
      <div data-insights-view className="grid min-h-0 flex-1 place-items-center px-6 text-sm text-mute">
        Reading the library…
      </div>
    );
  }

  const active = resolveFocus(filtered, focus);
  const visibleCount =
    filtered.trips.length +
    filtered.bursts.length +
    filtered.semantic.length +
    filtered.cameras.length +
    filtered.folders.length +
    filtered.months.length;

  function reveal(target: { kind: string; raw: string; label: string; items: StudioItem[] }) {
    onShowFrames(
      target.items.map((item) => item.id),
      target.label,
    );
  }

  return (
    <div data-insights-view className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="border-b border-line px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0">
            <h1 className="text-sm font-medium tracking-wide">Library</h1>
            <p className="text-[11px] text-mute">
              {items.length} files · {formatBytes(totalBytes)}
              {range ? ` · ${shortDate(range.first)} → ${shortDate(range.last)}` : ""}
            </p>
          </div>
          <label className="ml-auto w-full sm:w-72">
            <span className="sr-only">Search collections</span>
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search cameras, folders, months"
              className="w-full rounded-full border border-line bg-card px-3 py-1.5 text-sm outline-none placeholder:text-mute focus:border-teal"
            />
          </label>
        </div>
        <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
          <Stat label="Files" value={items.length} />
          <Stat label="Size" value={formatBytes(totalBytes)} />
          <Stat label="Stills" value={overview.stills} />
          <Stat label="Videos" value={overview.videos} />
          <Stat label="RAW" value={overview.raw} />
          <Stat label="Rated" value={overview.rated} />
        </dl>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {visibleCount === 0 ? (
          <EmptyState
            title={query.trim() ? "No matches" : "Nothing grouped yet"}
            body={
              query.trim()
                ? `Nothing matches “${query.trim()}”.`
                : "Add media and Shelf will group trips, bursts, cameras, and folders here."
            }
          />
        ) : (
          <div className="space-y-8">
            {active ? (
              <FocusTray
                title={active.label}
                summary={active.summary}
                items={active.items}
                onOpen={onOpen}
                onReveal={() => reveal(active)}
              />
            ) : null}


            {filtered.trips.length > 0 ? (
              <Section title="Trips" hint="GPS clusters a day or two apart" count={filtered.trips.length}>
                <Row>
                  {filtered.trips.map((trip) => (
                    <GroupCard
                      key={trip.id}
                      pressed={false}
                      items={trip.items}
                      label={trip.label}
                      summary={trip.summary}
                      onClick={() => onShowFrames(trip.items.map((item) => item.id), trip.label)}
                    />
                  ))}
                </Row>
              </Section>
            ) : null}

            {filtered.bursts.length > 0 ? (
              <Section title="Smart collections" hint="Sequences shot within a few minutes" count={filtered.bursts.length}>
                <Row>
                  {filtered.bursts.map((group) => (
                    <GroupCard
                      key={group.id}
                      pressed={focus?.type === "burst" && focus.id === group.id}
                      items={group.items}
                      label={group.label}
                      summary={group.summary}
                      onClick={() =>
                        setFocus((current) =>
                          current?.type === "burst" && current.id === group.id ? null : { type: "burst", id: group.id },
                        )
                      }
                    />
                  ))}
                </Row>
              </Section>
            ) : null}

            {filtered.semantic.length > 0 ? (
              <Section title="Scenes" hint="Automatic scene and object groups" count={filtered.semantic.length}>
                <Row>
                  {filtered.semantic.map((group) => (
                    <GroupCard
                      key={group.id}
                      pressed={false}
                      items={group.items}
                      label={group.label}
                      summary={group.summary}
                      onClick={() => onShowFrames(group.items.map((item) => item.id), group.label)}
                    />
                  ))}
                </Row>
              </Section>
            ) : null}

            {filtered.cameras.length > 0 ? (
              <Section title="Cameras" hint="Jump to every frame from a body" count={filtered.cameras.length}>
                <Row>
                  {filtered.cameras.map((bucket) => (
                    <GroupCard
                      key={bucket.id}
                      pressed={focus?.type === "bucket" && focus.id === bucket.id}
                      items={bucket.items}
                      label={bucket.label}
                      summary={bucket.summary}
                      onClick={() =>
                        setFocus((current) =>
                          current?.type === "bucket" && current.id === bucket.id ? null : { type: "bucket", id: bucket.id },
                        )
                      }
                    />
                  ))}
                </Row>
              </Section>
            ) : null}

            {filtered.folders.length > 0 ? (
              <Section title="Folders" hint="Where the files live on disk" count={filtered.folders.length}>
                <ChipRow
                  buckets={filtered.folders}
                  selectedId={focus?.type === "bucket" ? focus.id : null}
                  onSelect={(id) =>
                    setFocus((current) => (current?.type === "bucket" && current.id === id ? null : { type: "bucket", id }))
                  }
                />
              </Section>
            ) : null}

            {filtered.months.length > 0 ? (
              <Section title="Timeline" hint="Frames captured per month" count={filtered.months.length}>
                <Timeline
                  buckets={filtered.months}
                  selectedId={focus?.type === "bucket" ? focus.id : null}
                  onSelect={(id) =>
                    setFocus((current) => (current?.type === "bucket" && current.id === id ? null : { type: "bucket", id }))
                  }
                />
              </Section>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-xl border border-line bg-card px-3 py-2">
      <dt className="text-[10px] uppercase tracking-[0.14em] text-mute">{label}</dt>
      <dd className="font-mono text-sm">{value}</dd>
    </div>
  );
}

function shortDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short" });
}

function shortMonth(raw: string): string {
  const [year, month] = raw.split("-");
  const index = Number(month) - 1;
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  if (!year || Number.isNaN(index) || !names[index]) return raw;
  return `${names[index]} ’${year.slice(2)}`;
}

function Timeline({
  buckets,
  selectedId,
  onSelect,
}: {
  buckets: LibraryBucket[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const ordered = [...buckets].sort((left, right) => left.raw.localeCompare(right.raw));
  const max = Math.max(1, ...ordered.map((bucket) => bucket.items.length));
  return (
    <div className="flex items-end gap-1 overflow-x-auto pb-1">
      {ordered.map((bucket) => {
        const height = Math.max(8, Math.round((bucket.items.length / max) * 104));
        return (
          <button
            key={bucket.id}
            type="button"
            title={`${bucket.label} · ${bucket.summary}`}
            onClick={() => onSelect(bucket.id)}
            className={`flex w-11 shrink-0 flex-col items-center gap-1 rounded-lg px-1 pt-1 transition ${
              selectedId === bucket.id ? "bg-teal/15" : "hover:bg-raised"
            }`}
          >
            <span className="font-mono text-[10px] text-mute">{bucket.items.length}</span>
            <span
              className={`w-full rounded-t ${selectedId === bucket.id ? "bg-teal" : "bg-teal/60"}`}
              style={{ height }}
            />
            <span className="text-[9px] text-mute">{shortMonth(bucket.raw)}</span>
          </button>
        );
      })}
    </div>
  );
}

function FocusTray({
  title,
  summary,
  items,
  onOpen,
  onReveal,
}: {
  title: string;
  summary: string;
  items: StudioItem[];
  onOpen: (id: string) => void;
  onReveal: () => void;
}) {
  const MAX_PREVIEW = 60;
  const shown = items.length > MAX_PREVIEW ? items.slice(0, MAX_PREVIEW) : items;
  return (
    <section className="rounded-2xl border border-line bg-card p-3">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-medium">{title}</h2>
          <p className="text-[11px] text-mute">
            {summary}
            {items.length > MAX_PREVIEW ? ` · showing first ${MAX_PREVIEW}` : ""}
          </p>
        </div>
        <button
          type="button"
          data-show-library
          onClick={onReveal}
          className="rounded-full border border-line px-2.5 py-1 text-[11px] hover:border-teal hover:text-teal"
        >
          Show in library
        </button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-2">
        {shown.map((item) => (
          <button key={item.id} type="button" onClick={() => onOpen(item.id)} className="block w-full text-left" title={item.fileName}>
            <div className="aspect-square overflow-hidden rounded-xl border border-line bg-studio">
              <FrameStill id={item.id} fileName={item.fileName} src={item.previewUrl} />
            </div>
            <p className="mt-1 truncate text-[11px] text-mute">{item.fileName}</p>
          </button>
        ))}
      </div>
    </section>
  );
}

function Section({ title, hint, count, children }: { title: string; hint: string; count: number; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 className="text-xs uppercase tracking-[0.16em] text-mute">{title}</h2>
        <span className="text-[11px] text-mute">{count}</span>
      </div>
      <p className="mb-3 text-[11px] text-mute">{hint}</p>
      {children}
    </section>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div className="flex gap-3 overflow-x-auto pb-1">{children}</div>;
}

function GroupCard({
  pressed,
  items,
  label,
  summary,
  onClick,
}: {
  pressed: boolean;
  items: StudioItem[];
  label: string;
  summary: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={`w-60 shrink-0 rounded-2xl border p-2 text-left ${
        pressed ? "border-teal bg-teal/5" : "border-line bg-card hover:border-mute"
      }`}
    >
      <Stack items={items} />
      <p className="mt-2 truncate text-sm">{label}</p>
      <p className="truncate text-[11px] text-mute">{summary}</p>
    </button>
  );
}

function ChipRow({
  buckets,
  selectedId,
  onSelect,
}: {
  buckets: LibraryBucket[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {buckets.map((bucket) => {
        const selected = selectedId === bucket.id;
        return (
          <button
            key={bucket.id}
            type="button"
            aria-pressed={selected}
            onClick={() => onSelect(bucket.id)}
            className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-xs ${
              selected ? "border-teal bg-teal/15 text-teal" : "border-line hover:border-teal hover:text-teal"
            }`}
          >
            {bucket.label}
            <span className={selected ? "text-teal/80" : "text-mute"}>{bucket.items.length}</span>
          </button>
        );
      })}
    </div>
  );
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-2xl border border-dashed border-line px-5 py-12 text-center">
      <p className="text-sm">{title}</p>
      <p className="mx-auto mt-2 max-w-md text-sm text-mute">{body}</p>
    </div>
  );
}

function Stack({ items }: { items: StudioItem[] }) {
  const preview = items.slice(0, 3);
  return (
    <div className="relative h-28">
      {preview.map((item, index) => (
        <div
          key={item.id}
          className="absolute top-1 h-24 overflow-hidden rounded-xl border border-line bg-studio"
          style={{ left: `${index * 12}%`, width: "76%", zIndex: preview.length - index }}
        >
          <FrameStill id={item.id} fileName="" src={item.previewUrl} />
        </div>
      ))}
    </div>
  );
}

function resolveFocus(
  filtered: {
    bursts: InsightGroup[];
    cameras: LibraryBucket[];
    folders: LibraryBucket[];
    months: LibraryBucket[];
  },
  focus: Focus | null,
): { kind: string; label: string; summary: string; raw: string; items: StudioItem[] } | null {
  if (!focus) return null;
  if (focus.type === "burst") {
    const group = filtered.bursts.find((entry) => entry.id === focus.id);
    if (!group) return null;
    return { kind: "burst", label: group.label, summary: group.summary, raw: group.raw, items: group.items };
  }
  const bucket = [...filtered.cameras, ...filtered.folders, ...filtered.months].find(
    (entry) => entry.id === focus.id,
  );
  if (!bucket) return null;
  return { kind: bucket.kind, label: bucket.label, summary: bucket.summary, raw: bucket.raw, items: bucket.items };
}
