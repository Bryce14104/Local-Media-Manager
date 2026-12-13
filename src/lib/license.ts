import { openUrl } from "@tauri-apps/plugin-opener";
import {
  activateLicense,
  deactivateLicense,
  desktopBridgeAvailable,
  fetchEntitlement,
  validateLicense,
} from "./api";
import type { Entitlement } from "./types";

/** Public marketing site. */
export const SHELF_SITE = "https://shelf-media.netlify.app";
export const SHELF_PRICING_URL = `${SHELF_SITE}/#pricing`;
export const SHELF_SUPPORT_EMAIL = "shelf.brycehill@hotmail.com";

/** Polar checkout links, one per tier. */
export const CHECKOUT = {
  earlyBird: "https://buy.polar.sh/polar_cl_IJimzrm8qJYzFTA5vngIQbeQPyAUMMAk6TSTL0nkwvW",
  standard: "https://buy.polar.sh/polar_cl_DsWrB2BRgOpHyOcNgCtwLDtLsrPXJQtwlWM1Q0MAo3K",
  studio: "https://buy.polar.sh/polar_cl_zrzbJBg1Mr671hR0SzdyBwACHf667LXYHw1Lw4Z2Utj",
} as const;

/**
 * Permissive placeholder used until the first real read lands, so the UI never
 * flashes a lock while the backend is being queried.
 */
export const INITIAL_ENTITLEMENT: Entitlement = {
  mode: "trial",
  trial_days_left: 14,
  trial_days_total: 14,
  trial_imports_left: 2000,
  trial_imports_total: 2000,
  license_key_masked: null,
  device_label: null,
  activations_used: null,
  activations_limit: null,
  can_deactivate: false,
  offline: false,
  message: null,
};

export function isLocked(entitlement: Entitlement): boolean {
  return entitlement.mode === "expired";
}

/** Short label for the top bar / status area. */
export function entitlementLabel(entitlement: Entitlement): string {
  if (entitlement.mode === "licensed") {
    return entitlement.offline ? "Licensed · offline" : "Licensed";
  }
  if (entitlement.mode === "trial") {
    const days = entitlement.trial_days_left;
    return days <= 1 ? "Trial: last day" : `Trial: ${days} days left`;
  }
  return "Trial ended";
}

/** Read the current state without touching the network. */
export async function readEntitlement(): Promise<Entitlement> {
  if (!desktopBridgeAvailable()) return INITIAL_ENTITLEMENT;
  try {
    return await fetchEntitlement();
  } catch {
    return INITIAL_ENTITLEMENT;
  }
}

/** Re-validate the stored licence (launch time), then report the fresh state. */
export async function refreshEntitlement(): Promise<Entitlement> {
  if (!desktopBridgeAvailable()) return INITIAL_ENTITLEMENT;
  try {
    return await validateLicense();
  } catch {
    return readEntitlement();
  }
}

export function activateKey(key: string): Promise<Entitlement> {
  return activateLicense(key);
}

export function releaseDevice(): Promise<Entitlement> {
  return deactivateLicense();
}

/** Open a URL in the OS browser (or a new tab in a plain browser build). */
export async function openExternal(url: string): Promise<void> {
  try {
    if (desktopBridgeAvailable()) {
      await openUrl(url);
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function openSupport(subject = "Shelf support"): Promise<void> {
  return openExternal(`mailto:${SHELF_SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}`);
}
