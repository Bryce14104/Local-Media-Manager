//! Trial clock and Polar licence checks.
//!
//! Shelf is local-first, so the trial lives entirely on this machine, and the
//! licence is checked straight against Polar's public customer-portal API —
//! the endpoints are designed for desktop clients, so no secret is shipped and
//! there is no licence server to run.

use crate::db::Library;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Public Polar organization id. Safe to embed in a shipped binary.
const POLAR_ORG_ID: &str = "2917fbb2-c55b-4bef-90fa-1c391c12abe4";
const POLAR_VALIDATE: &str = "https://api.polar.sh/v1/customer-portal/license-keys/validate";
const POLAR_ACTIVATE: &str = "https://api.polar.sh/v1/customer-portal/license-keys/activate";
const POLAR_DEACTIVATE: &str = "https://api.polar.sh/v1/customer-portal/license-keys/deactivate";

/// Full-featured trial length, in days. Change this one number to adjust.
pub const TRIAL_DAYS: i64 = 14;
/// Trial import ceiling — the trial ends at whichever of the two comes first.
pub const TRIAL_IMPORT_LIMIT: i64 = 2000;
/// How long a validated licence keeps working with no network.
const OFFLINE_GRACE_SECS: i64 = 30 * 86_400;
const DAY_SECS: i64 = 86_400;

const K_TRIAL_START: &str = "trial.started_at";
const K_TRIAL_SEEN: &str = "trial.last_seen_at";
const K_TRIAL_HIGH: &str = "trial.imports_high_water";
const K_LICENSE_KEY: &str = "license.key";
const K_ACTIVATION_ID: &str = "license.activation_id";
const K_DEVICE_ID: &str = "license.device_id";
const K_DEVICE_LABEL: &str = "license.device_label";
const K_LAST_VALIDATED: &str = "license.last_validated_at";
const K_STATUS: &str = "license.status";

#[derive(Debug, Clone, Serialize)]
pub struct Entitlement {
    /// "licensed" | "trial" | "expired"
    pub mode: String,
    pub trial_days_left: i64,
    pub trial_days_total: i64,
    pub trial_imports_left: i64,
    pub trial_imports_total: i64,
    pub license_key_masked: Option<String>,
    pub device_label: Option<String>,
    pub activations_used: Option<i64>,
    pub activations_limit: Option<i64>,
    pub can_deactivate: bool,
    pub offline: bool,
    pub message: Option<String>,
}

impl Entitlement {
    fn base(mode: &str, days_left: i64, imports_left: i64) -> Self {
        Entitlement {
            mode: mode.to_string(),
            trial_days_left: days_left,
            trial_days_total: TRIAL_DAYS,
            trial_imports_left: imports_left,
            trial_imports_total: TRIAL_IMPORT_LIMIT,
            license_key_masked: None,
            device_label: None,
            activations_used: None,
            activations_limit: None,
            can_deactivate: false,
            offline: false,
            message: None,
        }
    }
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn short_hash(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hasher
        .finalize()
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| format!("{} device", std::env::consts::OS))
}

fn mask_key(key: &str) -> String {
    let trimmed = key.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 10 {
        return trimmed.to_string();
    }
    let head: String = chars.iter().take(5).collect();
    let tail: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{head}…{tail}")
}

fn device_id(library: &Library) -> String {
    if let Ok(Some(id)) = library.state_get(K_DEVICE_ID) {
        if !id.trim().is_empty() {
            return id;
        }
    }
    let seed = format!("{}-{}-{}", hostname(), std::process::id(), now_unix());
    let id = short_hash(&seed);
    let _ = library.state_set(K_DEVICE_ID, &id);
    id
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(12))
        .build()
}

/// POST JSON and parse a JSON object back. Returns the parsed body, or an error
/// string that includes the HTTP status and any body Polar returned.
fn post_json(url: &str, body: &serde_json::Value) -> Result<serde_json::Value, String> {
    let payload = body.to_string();
    let result = agent()
        .post(url)
        .set("Content-Type", "application/json")
        .set("Accept", "application/json")
        .send_string(&payload);
    match result {
        Ok(response) => {
            let text = response.into_string().map_err(|err| err.to_string())?;
            serde_json::from_str(&text).map_err(|err| err.to_string())
        }
        Err(ureq::Error::Status(code, response)) => {
            let text = response.into_string().unwrap_or_default();
            Err(format!("HTTP {code}: {text}"))
        }
        Err(err) => Err(err.to_string()),
    }
}

fn is_granted(status: &str) -> bool {
    status.eq_ignore_ascii_case("granted")
}

/// Current entitlement. Never fails: on a database error it reports "expired".
pub fn entitlement(library: &Library) -> Entitlement {
    let now = now_unix();

    // Trial clock. First run stamps the start; the "seen" mark guards against a
    // rolled-back system clock (we never let the effective time move backwards).
    let start = match library.state_get(K_TRIAL_START).ok().flatten() {
        Some(raw) => raw.parse::<i64>().unwrap_or(now),
        None => {
            let _ = library.state_set(K_TRIAL_START, &now.to_string());
            now
        }
    };
    let seen = library
        .state_get(K_TRIAL_SEEN)
        .ok()
        .flatten()
        .and_then(|raw| raw.parse::<i64>().ok())
        .unwrap_or(now);
    let effective = now.max(seen);
    if effective != seen {
        let _ = library.state_set(K_TRIAL_SEEN, &effective.to_string());
    }
    let elapsed_days = ((effective - start).max(0)) / DAY_SECS;
    let days_left = (TRIAL_DAYS - elapsed_days).max(0);

    let used = library.media_count().unwrap_or(0);
    // Remember the highest count ever seen, so deleting media cannot extend
    // the trial.
    let high_water = library
        .state_get(K_TRIAL_HIGH)
        .ok()
        .flatten()
        .and_then(|raw| raw.parse::<i64>().ok())
        .unwrap_or(0);
    let effective_used = used.max(high_water);
    if effective_used > high_water {
        let _ = library.state_set(K_TRIAL_HIGH, &effective_used.to_string());
    }
    let imports_left = (TRIAL_IMPORT_LIMIT - effective_used).max(0);

    // Licence.
    let key = library.state_get(K_LICENSE_KEY).ok().flatten();
    let status = library.state_get(K_STATUS).ok().flatten().unwrap_or_default();

    if let Some(ref key) = key {
        if is_granted(&status) {
            let last_validated = library
                .state_get(K_LAST_VALIDATED)
                .ok()
                .flatten()
                .and_then(|raw| raw.parse::<i64>().ok())
                .unwrap_or(0);
            let stale = now - last_validated > OFFLINE_GRACE_SECS;
            let mut ent = Entitlement::base("licensed", days_left, imports_left);
            ent.license_key_masked = Some(mask_key(key));
            ent.device_label = library.state_get(K_DEVICE_LABEL).ok().flatten();
            // A stored key can always be released, even if no seat was reserved
            // (e.g. the benefit had no activation limit).
            ent.can_deactivate = true;
            ent.offline = stale;
            if stale {
                ent.message =
                    Some("Reconnect to verify your licence (working offline for now).".into());
            }
            return ent;
        }
    }

    let mode = if days_left > 0 && imports_left > 0 {
        "trial"
    } else {
        "expired"
    };
    Entitlement::base(mode, days_left, imports_left)
}

/// Activate a licence key on this device. Requires the network.
pub fn license_activate(library: &Library, key: &str) -> Result<Entitlement, String> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("Enter a licence key first.".into());
    }
    let label = format!("Shelf on {}", hostname());
    let did = device_id(library);

    let activate_body = serde_json::json!({
        "key": key,
        "organization_id": POLAR_ORG_ID,
        "label": label,
    });

    // Prefer activation (reserves a device seat). If the benefit has no
    // activation limit Polar answers 403 — fall back to a plain validation.
    let (value, activation_id) = match post_json(POLAR_ACTIVATE, &activate_body) {
        Ok(value) => {
            let id = value.get("id").and_then(|v| v.as_str()).map(|s| s.to_string());
            (value, id)
        }
        Err(error) => {
            let validate_body = serde_json::json!({ "key": key, "organization_id": POLAR_ORG_ID });
            let value = post_json(POLAR_VALIDATE, &validate_body)
                .map_err(|_| friendly_activation_error(&error))?;
            (value, None)
        }
    };

    let status = value
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if !is_granted(&status) {
        return Err(format!(
            "That key is {}. Check the key and try again, or contact support.",
            if status.is_empty() { "not valid" } else { &status }
        ));
    }

    library.state_set(K_LICENSE_KEY, &key).map_err(|e| e.to_string())?;
    library.state_set(K_STATUS, "granted").map_err(|e| e.to_string())?;
    library.state_set(K_DEVICE_ID, &did).map_err(|e| e.to_string())?;
    library.state_set(K_DEVICE_LABEL, &label).map_err(|e| e.to_string())?;
    library
        .state_set(K_LAST_VALIDATED, &now_unix().to_string())
        .map_err(|e| e.to_string())?;
    if let Some(id) = activation_id {
        library.state_set(K_ACTIVATION_ID, &id).map_err(|e| e.to_string())?;
    } else {
        let _ = library.state_clear(K_ACTIVATION_ID);
    }

    let mut ent = entitlement(library);
    ent.activations_limit = value.get("limit_activations").and_then(|v| v.as_i64());
    ent.activations_used = value
        .get("activations")
        .and_then(|v| v.as_array())
        .map(|rows| rows.len() as i64);
    Ok(ent)
}

fn friendly_activation_error(raw: &str) -> String {
    if raw.contains("403") {
        "This licence has no free device seats left. Free one in the Polar customer portal, then try again."
            .into()
    } else if raw.contains("404") {
        "That licence key wasn't found. Check for typos.".into()
    } else {
        "Could not reach Polar to activate. Check your connection and try again.".into()
    }
}

/// Re-check the stored licence against Polar. Safe to call on every launch.
pub fn license_validate(library: &Library) -> Result<Entitlement, String> {
    let key = match library.state_get(K_LICENSE_KEY).ok().flatten() {
        Some(key) if !key.trim().is_empty() => key,
        _ => return Ok(entitlement(library)),
    };

    let mut body = serde_json::json!({ "key": key, "organization_id": POLAR_ORG_ID });
    if let Some(activation_id) = library.state_get(K_ACTIVATION_ID).ok().flatten() {
        body["activation_id"] = serde_json::Value::String(activation_id);
    }

    match post_json(POLAR_VALIDATE, &body) {
        Ok(value) => {
            let status = value
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let _ = library.state_set(K_STATUS, if is_granted(&status) { "granted" } else { &status });
            let _ = library.state_set(K_LAST_VALIDATED, &now_unix().to_string());
            let mut ent = entitlement(library);
            ent.activations_limit = value.get("limit_activations").and_then(|v| v.as_i64());
            ent.activations_used = value
                .get("activations")
                .and_then(|v| v.as_array())
                .map(|rows| rows.len() as i64);
            Ok(ent)
        }
        Err(_) => {
            // Offline: keep working on the cached status.
            let mut ent = entitlement(library);
            ent.offline = true;
            Ok(ent)
        }
    }
}

/// Release this device's seat and sign the licence out of the app.
pub fn license_deactivate(library: &Library) -> Result<Entitlement, String> {
    let key = library.state_get(K_LICENSE_KEY).ok().flatten();
    let activation_id = library.state_get(K_ACTIVATION_ID).ok().flatten();

    if let (Some(key), Some(activation_id)) = (key.as_deref(), activation_id.as_deref()) {
        let body = serde_json::json!({
            "key": key,
            "organization_id": POLAR_ORG_ID,
            "activation_id": activation_id,
        });
        // Even if Polar is unreachable we still clear locally, so the user can
        // re-activate elsewhere. Log the outcome either way.
        match post_json(POLAR_DEACTIVATE, &body) {
            Ok(_) => eprintln!("shelf licence: released the device seat on Polar"),
            Err(error) => {
                eprintln!("shelf licence: could not release the seat, clearing locally: {error}")
            }
        }
    }

    let _ = library.state_clear(K_LICENSE_KEY);
    let _ = library.state_clear(K_ACTIVATION_ID);
    let _ = library.state_clear(K_STATUS);
    let _ = library.state_clear(K_LAST_VALIDATED);
    Ok(entitlement(library))
}
