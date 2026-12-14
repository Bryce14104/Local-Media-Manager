import { useState } from "react";
import { desktopBridgeAvailable, pickDirectory } from "../../lib/api";
import { Modal } from "./AddMediaModal";

type BatchExportModalProps = {
  count: number;
  onClose: () => void;
  onExport: (format: string, destination: string, watermark: string) => void;
};

export function BatchExportModal({ count, onClose, onExport }: BatchExportModalProps) {
  const [format, setFormat] = useState("JPEG");
  const [destination, setDestination] = useState("");
  const [watermark, setWatermark] = useState("");
  const desktop = desktopBridgeAvailable();
  const needsDestination = format !== "XMP";

  async function chooseDestination() {
    const picked = await pickDirectory("Export destination").catch(() => null);
    if (picked) setDestination(picked);
  }

  return (
    <Modal title="Batch export" onClose={onClose}>
      <p className="text-sm text-mute">
        {count === 0
          ? "Nothing is selected (all visible frames will export). JPEG writes graded copies; Original copies the camera file."
          : `${count} selected. JPEG writes graded copies; Original copies the file on disk.`}
      </p>
      <form
        className="mt-4 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (needsDestination && desktop && !destination.trim()) {
            void chooseDestination();
            return;
          }
          onExport(format, destination.trim(), watermark.trim());
        }}
      >
        <label className="block text-xs text-mute" htmlFor="export-format">
          Format
        </label>
        <select
          id="export-format"
          value={format}
          onChange={(event) => setFormat(event.target.value)}
          className="w-full rounded-xl border border-line bg-studio px-3 py-2 text-sm outline-none focus:border-teal"
          autoFocus
        >
          <option>JPEG</option>
          <option>Original</option>
          <option>Subclip</option>
          <option>XMP</option>
        </select>
        {needsDestination ? (
          <>
            <label className="block text-xs text-mute" htmlFor="export-dest">
              Destination folder
            </label>
            <div className="flex gap-2">
              <input
                id="export-dest"
                value={destination}
                placeholder={desktop ? "Choose a destination folder…" : "Exports/shelf"}
                onChange={(event) => setDestination(event.target.value)}
                className="min-w-0 flex-1 rounded-xl border border-line bg-studio px-3 py-2 text-sm outline-none focus:border-teal"
              />
              {desktop ? (
                <button
                  type="button"
                  onClick={() => void chooseDestination()}
                  className="shrink-0 rounded-xl border border-line px-3 py-2 text-xs text-foam hover:border-teal"
                >
                  Browse
                </button>
              ) : null}
            </div>
          </>
        ) : (
          <p className="text-xs text-mute">XMP sidecars are written beside each online original.</p>
        )}
        {format === "JPEG" ? (
          <>
            <label className="block text-xs text-mute" htmlFor="export-watermark">
              Watermark (optional)
            </label>
            <input
              id="export-watermark"
              value={watermark}
              placeholder="Leave blank for none"
              onChange={(event) => setWatermark(event.target.value)}
              className="w-full rounded-xl border border-line bg-studio px-3 py-2 text-sm outline-none focus:border-teal"
            />
          </>
        ) : null}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="rounded-full px-3 py-2 text-sm text-mute">
            Cancel
          </button>
          <button
            type="submit"
            disabled={needsDestination && desktop && !destination.trim()}
            className="rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink disabled:opacity-40"
          >
            Export
          </button>
        </div>
      </form>
    </Modal>
  );
}
