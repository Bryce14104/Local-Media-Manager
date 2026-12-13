import { useState } from "react";
import { Modal } from "./AddMediaModal";
import { CHECKOUT, openExternal, openSupport, SHELF_PRICING_URL } from "../../lib/license";
import type { Entitlement } from "../../lib/types";

const PLANS = [
  { name: "Early Bird", price: "A$20", note: "1 device · 1 year of updates", url: CHECKOUT.earlyBird },
  { name: "Standard", price: "A$49", note: "2 devices · 1 year of updates", url: CHECKOUT.standard, featured: true },
  { name: "Studio", price: "A$99", note: "6 devices · 2 years · priority support", url: CHECKOUT.studio },
];

export function UpgradeModal({
  entitlement,
  onClose,
  onActivate,
}: {
  entitlement: Entitlement;
  onClose: () => void;
  onActivate: (key: string) => Promise<void>;
}) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const expired = entitlement.mode === "expired";

  async function submit() {
    const trimmed = key.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onActivate(trimmed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={expired ? "Your free trial has ended" : "Shelf licence"}
      onClose={onClose}
      layer="top"
      wide
    >
      <p className="text-sm text-mute">
        {expired
          ? "Everything already in your library stays browsable and exportable. Importing and library changes unlock the moment you add a licence key."
          : "Enter your licence key to unlock Shelf on this device."}
      </p>

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        {PLANS.map((plan) => (
          <button
            key={plan.name}
            type="button"
            onClick={() => void openExternal(plan.url)}
            className={`rounded-xl border p-3 text-left transition hover:border-teal ${
              plan.featured ? "border-teal/60 bg-teal/5" : "border-line bg-raised"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">{plan.name}</span>
              <span className="text-sm font-semibold text-teal">{plan.price}</span>
            </div>
            <div className="mt-1 text-xs text-mute">{plan.note}</div>
          </button>
        ))}
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-mute">
        <button type="button" onClick={() => void openExternal(SHELF_PRICING_URL)} className="underline hover:text-foam">
          Compare all plans
        </button>
        <button type="button" onClick={() => void openSupport("Shelf licence help")} className="underline hover:text-foam">
          Need help?
        </button>
      </div>

      <div className="mt-4 border-t border-line pt-4">
        <label htmlFor="shelf-licence-key" className="text-xs uppercase tracking-wide text-mute">
          Already have a key?
        </label>
        <div className="mt-2 flex gap-2">
          <input
            id="shelf-licence-key"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submit();
            }}
            placeholder="SHELF-XXXX-XXXX-XXXX"
            spellCheck={false}
            autoComplete="off"
            className="min-w-0 flex-1 rounded-lg border border-line bg-raised px-3 py-2 text-sm text-foam outline-none placeholder:text-mute/60 focus:border-teal"
          />
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy || !key.trim()}
            className="rounded-full bg-teal px-4 py-2 text-sm font-medium text-teal-ink disabled:opacity-40"
          >
            {busy ? "Activating…" : "Activate"}
          </button>
        </div>
        {error ? <p className="mt-2 text-sm text-danger">{error}</p> : null}
      </div>

      <div className="mt-4 flex justify-end">
        <button type="button" onClick={onClose} className="rounded-full px-3 py-2 text-sm text-mute hover:text-foam">
          {expired ? "Keep viewing" : "Close"}
        </button>
      </div>
    </Modal>
  );
}
