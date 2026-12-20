import { useEffect, useRef, useState, type ReactNode } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { desktopBridgeAvailable } from "../../lib/api";
import type { Settings } from "../../lib/types";

type AddMediaModalProps = {
  onClose: () => void;
  busy: boolean;
  settings?: Settings;
  onSettings?: (next: Settings) => void;
  message: string | null;
  progress: number | null;
  error: string | null;
  preview?: { volumeLabel: string; newCount: number; knownCount: number; names: string[] } | null;
  onBrowse: () => void;
  onPaths: (paths: string[]) => void;
  onFiles: (files: File[]) => void;
  onIndexAnyway?: () => void;
  onCopyThenIndex?: () => void;
  onEject?: () => void;
};

export function AddMediaModal({
  onClose,
  busy,
  settings,
  onSettings,
  message,
  progress,
  error,
  preview,
  onBrowse,
  onPaths,
  onFiles,
  onIndexAnyway,
  onCopyThenIndex,
  onEject,
}: AddMediaModalProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const onPathsRef = useRef(onPaths);
  onPathsRef.current = onPaths;
  const [over, setOver] = useState(false);
  const desktop = desktopBridgeAvailable();

  useEffect(() => {
    inputRef.current?.setAttribute("webkitdirectory", "");
    inputRef.current?.setAttribute("directory", "");
  }, []);

  useEffect(() => {
    if (!desktop) return;
    let unlisten: (() => void) | undefined;
    let cancel = false;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "drop" && event.payload.paths.length > 0) {
          onPathsRef.current(event.payload.paths);
        }
        if (event.payload.type === "leave") setOver(false);
        if (event.payload.type === "enter" || event.payload.type === "over") setOver(true);
      })
      .then((stop) => {
        if (cancel) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      cancel = true;
      unlisten?.();
    };
  }, [desktop]);

  return (
    <Modal title="Add media" onClose={busy ? () => undefined : onClose}>
      <p className="text-sm text-mute">
        Choose a card or folder. Shelf shows what is new versus already indexed, then writes previews in the background.
      </p>
      {preview ? (
        <div className="mt-3 rounded-2xl border border-line px-3 py-2 text-sm">
          <p>
            {preview.volumeLabel}: <span className="text-teal">{preview.newCount} new</span>
            {preview.knownCount ? ` · ${preview.knownCount} already in the library` : ""}
          </p>
          {preview.names.length > 0 ? (
            <p className="mt-1 truncate text-xs text-mute">{preview.names.slice(0, 4).join(" · ")}</p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            {onIndexAnyway ? (
              <button
                type="button"
                disabled={busy}
                onClick={onIndexAnyway}
                className="rounded-full bg-teal px-3 py-1.5 text-xs font-medium text-teal-ink disabled:opacity-40"
              >
                Index in place
              </button>
            ) : null}
            {onCopyThenIndex ? (
              <button
                type="button"
                disabled={busy}
                onClick={onCopyThenIndex}
                className="rounded-full border border-line px-3 py-1.5 text-xs text-foam hover:border-teal disabled:opacity-40"
              >
                Copy new files to a folder
              </button>
            ) : null}
            {onEject ? (
              <button
                type="button"
                disabled={busy}
                onClick={onEject}
                className="rounded-full border border-line px-3 py-1.5 text-xs text-mute hover:text-foam disabled:opacity-40"
              >
                Eject this volume
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <div
        className={`mt-4 rounded-2xl border border-dashed px-4 py-8 text-center ${
          over ? "border-teal bg-teal/10" : "border-line"
        }`}
        onDragOver={(event) => {
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(event) => {
          event.preventDefault();
          setOver(false);
          if (desktop) return;
          const files = [...event.dataTransfer.files];
          if (files.length > 0) onFiles(files);
        }}
      >
        <p className="text-sm">{over ? "Drop to index" : "Drop a folder or files"}</p>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (desktop) {
              onBrowse();
              return;
            }
            inputRef.current?.click();
          }}
          className="mt-4 rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink disabled:opacity-40"
        >
          {busy ? "Indexing…" : "Browse Folders"}
        </button>
        <input
          ref={inputRef}
          type="file"
          multiple
          className="sr-only"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = "";
            if (files.length > 0) onFiles(files);
          }}
        />
      </div>
      {settings && onSettings ? (
        <div className="mt-4 rounded-2xl border border-line px-3 py-3">
          <p className="text-xs uppercase tracking-wide text-mute">When importing</p>
          <div className="mt-2 flex flex-col gap-2.5">
            <MiniToggle
              label="Run AI scan (search tags)"
              checked={settings.run_vision}
              onChange={(value) => onSettings({ ...settings, run_vision: value })}
            />
            <MiniToggle
              label="Write previews"
              checked={settings.generate_previews}
              onChange={(value) => onSettings({ ...settings, generate_previews: value })}
            />
          </div>
        </div>
      ) : null}
      {message ? <p className="mt-3 text-sm text-mute">{message}</p> : null}
      {progress != null ? (
        <div className="mt-3" role="progressbar" aria-label={message ?? "Import progress"} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
          <div className="h-1.5 overflow-hidden rounded-full bg-line">
            <div className="h-full bg-teal" style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
          <p className="mt-1 text-right font-mono text-xs text-teal">{Math.round(progress * 100)}%</p>
        </div>
      ) : null}
      {error ? <p role="alert" className="mt-3 text-sm text-danger">{error}</p> : null}
      <div className="mt-4 flex justify-end">
        <button type="button" onClick={onClose} disabled={busy} className="rounded-full px-3 py-2 text-sm text-mute disabled:opacity-40">
          Cancel
        </button>
      </div>
    </Modal>
  );
}

function MiniToggle({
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
        aria-label={label}
        onClick={() => onChange(!checked)}
        className={`h-5 w-9 shrink-0 rounded-full border ${checked ? "border-teal bg-teal/40" : "border-line bg-studio"}`}
      >
        <span className={`block h-4 w-4 rounded-full bg-foam transition ${checked ? "translate-x-4" : "translate-x-0.5"}`} />
      </button>
    </label>
  );
}

export function Modal({
  title,
  onClose,
  children,
  wide = false,
  layer = "default",
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  layer?: "default" | "top";
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Escape closes; focus starts inside and stays inside. Runs once per mount, so
  // parent re-renders never steal focus back to the dialog.
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusables = () =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
    const first = focusables()[0];
    (first ?? dialog).focus();

    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const firstItem = items[0];
      const lastItem = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === firstItem || active === dialog)) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && active === lastItem) {
        event.preventDefault();
        firstItem.focus();
      }
    }
    dialog.addEventListener("keydown", onKey);
    return () => {
      dialog.removeEventListener("keydown", onKey);
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, []);

  return (
    <div
      className={`fixed inset-0 grid place-items-center bg-black/60 p-4 ${layer === "top" ? "z-[70]" : "z-50"}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`w-full rounded-2xl border border-line bg-card p-5 outline-none ${wide ? "max-w-2xl" : "max-w-md"}`}
      >
        <h2 className="text-lg font-medium">{title}</h2>
        <div className="mt-3">{children}</div>
      </div>
    </div>
  );
}
