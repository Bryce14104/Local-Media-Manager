import { useState } from "react";
import { Modal } from "./AddMediaModal";
import { checkForUpdate, desktopBridgeAvailable } from "../../lib/api";
import { openExternal, openSupport, SHELF_SITE } from "../../lib/license";
import type { UpdateCheck } from "../../lib/types";

const TOPICS = [
  {
    id: "start",
    title: "Start here",
    steps: [
      "Add media picks a folder. Shelf indexes the files where they already are, or copies new ones onto this computer first.",
      "The cloud on a photo copies that full-resolution original onto this computer so it stays after you eject the card.",
      "Nothing is deleted unless you choose Delete files.",
    ],
  },
  {
    id: "search",
    title: "Find a photo",
    steps: [
      "Type in the search field at the top.",
      "Smart Search on: a sentence like “dog on the beach” uses tags on this machine.",
      "Smart Search off: it only matches file names and paths.",
      "Commands work too — try “duplicates”, “rating:>=4”, or “type:raw”.",
    ],
  },
  {
    id: "grid",
    title: "Buttons on the grid",
    steps: [
      "One per burst: a burst is many frames a second apart. On, the grid shows one tile per burst instead of every shot.",
      "Review: photos the preview is not sure about. It does not delete anything.",
      "The slider in the bottom bar scales the grid from large cards to a dense layout.",
    ],
  },
  {
    id: "cull",
    title: "Pick keepers",
    steps: [
      "Open a photo, then Full screen.",
      "J / K move. P pick. X reject. 1–5 rate.",
      "Z or hold the frame for 1:1. Drag to pan. C is two-up.",
      "Picks and rejects are flags on the catalog. The file stays on disk.",
    ],
  },
  {
    id: "develop",
    title: "Edit a photo",
    steps: [
      "Edit opens Develop. Sliders, profiles, and masks are saved on the catalog row as JSON.",
      "The RAW, DNG, or camera file is never overwritten.",
      "Sky / Subject / Brush limits the grade to part of the frame on the preview.",
      "Save JPEG writes a new file. That is the only baked copy.",
    ],
  },
  {
    id: "map",
    title: "Offline maps",
    steps: [
      "Map view plots the GPS in your photos. Zoom and drag like any map.",
      "When an area has no cached tiles, Shelf offers to download them — or open Preferences → Map.",
      "Pick a maximum zoom, choose Select area to cache, then draw a box on the map.",
      "Cached tiles work with no internet, so a travel library still maps out.",
    ],
  },
  {
    id: "backup",
    title: "Automatic backup",
    steps: [
      "Preferences → Backup. Choose a destination folder on the drive you back up to.",
      "Tick the drives you want copied there.",
      "Every time one of those drives is plugged in, Shelf copies its new files across.",
      "Back up now runs it on demand. Only new or changed files are copied.",
    ],
  },
  {
    id: "files",
    title: "Travel and disks",
    steps: [
      "Preferences can export a travel pack: a catalog slice plus 720p previews. Open that library on another computer.",
      "Plug the archive disk back in at home. Relink if the path moved.",
      "Write XMP puts rating, keywords, and GPS beside the original for Lightroom or Photo Mechanic.",
    ],
  },
] as const;

export function HelpModal({ onClose }: { onClose: () => void }) {
  const [topicId, setTopicId] = useState<(typeof TOPICS)[number]["id"]>("start");
  const topic = TOPICS.find((entry) => entry.id === topicId) ?? TOPICS[0];
  const [update, setUpdate] = useState<UpdateCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);

  async function checkUpdates() {
    if (checking) return;
    setChecking(true);
    setUpdateError(null);
    try {
      setUpdate(await checkForUpdate());
    } catch (error) {
      setUpdateError(error instanceof Error ? error.message : "Could not check for updates.");
    } finally {
      setChecking(false);
    }
  }

  return (
    <Modal title="Help" onClose={onClose} wide>
      <p className="text-sm text-mute">Pick a topic. Short steps, not a manual.</p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {TOPICS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            onClick={() => setTopicId(entry.id)}
            className={`rounded-full px-3 py-1.5 text-xs ${
              entry.id === topic.id ? "bg-teal font-medium text-teal-ink" : "border border-line text-mute hover:text-foam"
            }`}
          >
            {entry.title}
          </button>
        ))}
      </div>
      <div className="mt-4 max-h-[50vh] overflow-auto pr-1">
        <h3 className="text-sm font-medium">{topic.title}</h3>
        <ol className="mt-2 list-decimal space-y-2 pl-5 text-sm text-foam/90">
          {topic.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-4">
        <button
          type="button"
          onClick={() => void openSupport("Shelf support")}
          className="rounded-full border border-line px-3 py-1.5 text-xs text-mute hover:border-mute hover:text-foam"
        >
          Contact support
        </button>
        <button
          type="button"
          onClick={() => void openExternal(`${SHELF_SITE}/#contact`)}
          className="rounded-full border border-line px-3 py-1.5 text-xs text-mute hover:border-mute hover:text-foam"
        >
          Website
        </button>
        {desktopBridgeAvailable() ? (
          <button
            type="button"
            onClick={() => void checkUpdates()}
            disabled={checking}
            className="rounded-full border border-line px-3 py-1.5 text-xs text-mute hover:border-mute hover:text-foam disabled:opacity-40"
          >
            {checking ? "Checking…" : "Check for updates"}
          </button>
        ) : null}
        <button
          type="button"
          onClick={onClose}
          className="ml-auto rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink"
        >
          Close
        </button>
      </div>

      {update ? (
        <p className={`mt-3 text-xs ${update.update_available ? "text-teal" : "text-mute"}`}>
          {update.update_available
            ? `Shelf ${update.latest} is available — you have ${update.current}.`
            : `You're on the latest version (${update.current}).`}
          {update.update_available && update.url ? (
            <button type="button" onClick={() => void openExternal(update.url)} className="ml-2 underline hover:text-foam">
              Download
            </button>
          ) : null}
        </p>
      ) : null}
      {updateError ? <p className="mt-3 text-xs text-danger">{updateError}</p> : null}
    </Modal>
  );
}
