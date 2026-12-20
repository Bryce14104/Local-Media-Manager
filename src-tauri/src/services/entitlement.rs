//! Trial clock and Polar licence checks.
//!
//! Shelf is local-first, so the trial lives entirely on this machine, and the
//! licence is checked straight against Polar's public customer-portal API —
//! the endpoints are designed for desktop clients, so no secret is shipped and
//! there is no licence server to run.

use crate::db::Library;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static ENTITLEMENT_DIR: OnceLock<PathBuf> = OnceLock::new();
static ENTITLEMENT_LOCK: Mutex<()> = Mutex::new(());

/// Set the app-wide directory used to persist licence and trial state across libraries.
pub fn set_entitlement_dir(dir: PathBuf) {
    let _ = ENTITLEMENT_DIR.set(dir);
}

fn store_path() -> Option<PathBuf> {
    ENTITLEMENT_DIR.get().map(|dir| dir.join("entitlement.json"))
}

fn read_global_map() -> HashMap<String, String> {
    let Some(path) = store_path() else {
        return HashMap::new();
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<HashMap<String, String>>(&raw).ok())
        .unwrap_or_default()
}

/// In-memory copy of the licence/trial map so `entitlement()` does not re-read
/// and re-parse the file several times per call. Guarded by `ENTITLEMENT_LOCK`
/// at every use, so callers must already hold it.
static MAP_CACHE: OnceLock<Mutex<Option<HashMap<String, String>>>> = OnceLock::new();

fn cache_cell() -> &'static Mutex<Option<HashMap<String, String>>> {
    MAP_CACHE.get_or_init(|| Mutex::new(None))
}

/// Read the whole map (cached after first load), migrating legacy `app_state`
/// values from the library once. Caller must hold `ENTITLEMENT_LOCK`.
fn map_locked(library: &Library) -> HashMap<String, String> {
    let mut guard = cache_cell().lock().unwrap_or_else(|err| err.into_inner());
    if let Some(map) = guard.as_ref() {
        return map.clone();
    }
    let mut map = read_global_map();
    if store_path().is_some() {
        for key in [
            K_TRIAL_START,
            K_TRIAL_SEEN,
            K_TRIAL_HIGH,
            K_LICENSE_KEY,
            K_ACTIVATION_ID,
            K_DEVICE_ID,
            K_DEVICE_LABEL,
            K_LAST_VALIDATED,
            K_STATUS,
        ] {
            if !map.contains_key(key)
                && let Ok(Some(value)) = library.state_get(key)
            {
                map.insert(key.to_string(), value);
            }
        }
    }
    *guard = Some(map.clone());
    map
}

fn cache_store(map: &HashMap<String, String>) {
    let mut guard = cache_cell().lock().unwrap_or_else(|err| err.into_inner());
    *guard = Some(map.clone());
}

fn write_global_map(map: &HashMap<String, String>) -> Result<(), String> {
    let Some(path) = store_path() else {
        return Ok(());
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let json = serde_json::to_string_pretty(map).map_err(|err| err.to_string())?;
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&tmp, json).map_err(|err| err.to_string())?;
    if let Err(err) = super::replace_file(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.to_string());
    }
    Ok(())
}

fn kv_get(library: &Library, key: &str) -> Option<String> {
    if store_path().is_some() {
        let _guard = ENTITLEMENT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        return map_locked(library).get(key).cloned();
    }
    library.state_get(key).ok().flatten()
}

fn kv_set(library: &Library, key: &str, value: &str) -> Result<(), String> {
    if store_path().is_some() {
        let _guard = ENTITLEMENT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut map = map_locked(library);
        map.insert(key.to_string(), value.to_string());
        write_global_map(&map)?;
        cache_store(&map);
        return Ok(());
    }
    library.state_set(key, value).map_err(|err| err.to_string())
}

fn kv_clear(library: &Library, key: &str) {
    if store_path().is_some() {
        let _guard = ENTITLEMENT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut map = map_locked(library);
        if map.remove(key).is_some() {
            let _ = write_global_map(&map);
            cache_store(&map);
        }
    }
    let _ = library.state_clear(key);
}

/// Public Polar organization id. Safe to embed in a shipped binary.
const POLAR_ORG_ID: &str = "2917fbb2-c55b-4bef-90fa-1c391c12abe4";
const POLAR_VALIDATE: &str = "https://api.polar.sh/v1/customer-portal/license-keys/validate";
const POLAR_ACTIVATE: &str = "https://api.polar.sh/v1/customer-portal/license-keys/activate";
const POLAR_DEACTIVATE: &str = "https://api.polar.sh/v1/customer-portal/license-keys/deactivate";

/// Full-featured trial length, in days. Change this one number to adjust.
pub const TRIAL_DAYS: i64 = 14;
/// Trial import ceiling — the trial ends at whichever of the two comes first.
pub const TRIAL_IMPORT_LIMIT: i64 = 500;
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
    if chars.len() <= 4 {
        return "…".to_string();
    }
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars.iter().skip(chars.len().saturating_sub(3)).collect();
    format!("{head}…{tail}")
}

fn device_id(library: &Library) -> String {
    let _guard = ENTITLEMENT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if store_path().is_some() {
        let mut map = map_locked(library);
        if let Some(id) = map.get(K_DEVICE_ID)
            && !id.trim().is_empty()
        {
            return id.clone();
        }
        let seed = format!("{}-{}-{}", hostname(), std::process::id(), now_unix());
        let id = short_hash(&seed);
        map.insert(K_DEVICE_ID.to_string(), id.clone());
        let _ = write_global_map(&map);
        cache_store(&map);
        return id;
    }
    if let Some(id) = library.state_get(K_DEVICE_ID).ok().flatten()
        && !id.trim().is_empty()
    {
        return id;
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

/// Licence-key status from either API shape: Polar's `activate` nests the key
/// under `license_key`, while `validate` returns it at the top level.
fn key_status(value: &serde_json::Value) -> String {
    value
        .get("status")
        .or_else(|| value.get("license_key").and_then(|key| key.get("status")))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// Seats used: newer responses expose `usage`; older ones list `activations`.
fn activations_used(value: &serde_json::Value) -> Option<i64> {
    value.get("usage").and_then(|v| v.as_i64()).or_else(|| {
        value
            .get("activations")
            .and_then(|v| v.as_array())
            .map(|rows| rows.len() as i64)
    })
}

/// Current entitlement. Never fails: on a storage error it falls back to trial defaults.
pub fn entitlement(library: &Library) -> Entitlement {
    let now = now_unix();

    // Trial clock. First run stamps the start; the "seen" mark guards against a
    // rolled-back system clock (we never let the effective time move backwards).
    let start = match kv_get(library, K_TRIAL_START) {
        Some(raw) => raw.parse::<i64>().unwrap_or(now),
        None => {
            let _ = kv_set(library, K_TRIAL_START, &now.to_string());
            now
        }
    };
    let seen = kv_get(library, K_TRIAL_SEEN)
        .and_then(|raw| raw.parse::<i64>().ok())
        .unwrap_or(now);
    let effective = now.max(seen);
    if effective != seen {
        let _ = kv_set(library, K_TRIAL_SEEN, &effective.to_string());
    }
    let elapsed_days = ((effective - start).max(0)) / DAY_SECS;
    let days_left = (TRIAL_DAYS - elapsed_days).max(0);

    let used = library.origin_count().unwrap_or(0);
    // Remember the highest count ever seen, so deleting media cannot extend
    // the trial.
    let high_water = kv_get(library, K_TRIAL_HIGH)
        .and_then(|raw| raw.parse::<i64>().ok())
        .unwrap_or(0);
    let effective_used = used.max(high_water);
    if effective_used > high_water {
        let _ = kv_set(library, K_TRIAL_HIGH, &effective_used.to_string());
    }
    let imports_left = (TRIAL_IMPORT_LIMIT - effective_used).max(0);

    // Licence.
    let key = kv_get(library, K_LICENSE_KEY);
    let status = kv_get(library, K_STATUS).unwrap_or_default();

    if let Some(ref key) = key {
        if is_granted(&status) {
            let last_validated = kv_get(library, K_LAST_VALIDATED)
                .and_then(|raw| raw.parse::<i64>().ok())
                .unwrap_or(0);
            let stale = now - last_validated > OFFLINE_GRACE_SECS;
            let mut ent = Entitlement::base("licensed", days_left, imports_left);
            ent.license_key_masked = Some(mask_key(key));
            ent.device_label = kv_get(library, K_DEVICE_LABEL);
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

fn allows_unactivated_fallback(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("does not have an activation limit")
        || lower.contains("no activation limit")
        || lower.contains("not support activation")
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

    // Reserve a device seat. Polar returns an *activation* object whose licence
    // key is nested under `license_key`, so the status is not read from here.
    // Only fall back to plain validation when Polar explicitly reports the
    // benefit has no activation limit — never on seat-exhaustion 403 errors.
    let activation_id = match post_json(POLAR_ACTIVATE, &activate_body) {
        Ok(value) => value.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()),
        Err(error) if allows_unactivated_fallback(&error) => None,
        Err(error) => return Err(friendly_activation_error(&error)),
    };

    // Record the reserved seat immediately so a later failure can still release
    // it — otherwise each retry burns another seat with no way to free it.
    if let Some(id) = activation_id.as_deref() {
        let _ = kv_set(library, K_ACTIVATION_ID, id);
    }

    // Read the authoritative licence-key object (top-level status and seat
    // counts) so a successful activation is never mistaken for an invalid key.
    let validate_body = serde_json::json!({ "key": key, "organization_id": POLAR_ORG_ID });
    let value = match post_json(POLAR_VALIDATE, &validate_body) {
        Ok(value) => value,
        Err(error) => {
            release_seat(library, &key, activation_id.as_deref());
            return Err(friendly_activation_error(&error));
        }
    };

    let status = key_status(&value);
    if !is_granted(&status) {
        release_seat(library, &key, activation_id.as_deref());
        return Err(format!(
            "That key is {}. Check the key and try again, or contact support.",
            if status.is_empty() { "not valid" } else { &status }
        ));
    }

    kv_set(library, K_LICENSE_KEY, &key)?;
    kv_set(library, K_STATUS, "granted")?;
    kv_set(library, K_DEVICE_ID, &did)?;
    kv_set(library, K_DEVICE_LABEL, &label)?;
    kv_set(library, K_LAST_VALIDATED, &now_unix().to_string())?;
    if let Some(id) = activation_id {
        kv_set(library, K_ACTIVATION_ID, &id)?;
    } else {
        kv_clear(library, K_ACTIVATION_ID);
    }

    let mut ent = entitlement(library);
    ent.activations_limit = value.get("limit_activations").and_then(|v| v.as_i64());
    ent.activations_used = activations_used(&value);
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

/// Release a seat that was reserved during a failed activation, so retries do
/// not leak device seats.
fn release_seat(library: &Library, key: &str, activation_id: Option<&str>) {
    let Some(activation_id) = activation_id else {
        return;
    };
    let body = serde_json::json!({
        "key": key,
        "organization_id": POLAR_ORG_ID,
        "activation_id": activation_id,
    });
    if let Err(error) = post_json(POLAR_DEACTIVATE, &body) {
        eprintln!("shelf licence: could not release the reserved seat: {error}");
    }
    kv_clear(library, K_ACTIVATION_ID);
}

/// Gate for commands that import media or change the library. Returns an error
/// when the trial has ended and no licence is active. This is enforced in the
/// backend so the frontend gate is not the only line of defence.
pub fn import_allowed(library: &Library) -> Result<(), String> {
    let ent = entitlement(library);
    if ent.mode == "expired" {
        return Err(
            "Your free trial has ended. Add a licence key in Preferences → Licence to keep importing."
                .into(),
        );
    }
    Ok(())
}

/// Re-check the stored licence against Polar. Safe to call on every launch.
pub fn license_validate(library: &Library) -> Result<Entitlement, String> {
    let key = match kv_get(library, K_LICENSE_KEY) {
        Some(key) if !key.trim().is_empty() => key,
        _ => return Ok(entitlement(library)),
    };

    let mut body = serde_json::json!({ "key": key, "organization_id": POLAR_ORG_ID });
    if let Some(activation_id) = kv_get(library, K_ACTIVATION_ID) {
        body["activation_id"] = serde_json::Value::String(activation_id);
    }

    match post_json(POLAR_VALIDATE, &body) {
        Ok(value) => {
            let status = key_status(&value);
            let _ = kv_set(library, K_STATUS, if is_granted(&status) { "granted" } else { &status });
            let _ = kv_set(library, K_LAST_VALIDATED, &now_unix().to_string());
            let mut ent = entitlement(library);
            ent.activations_limit = value.get("limit_activations").and_then(|v| v.as_i64());
            ent.activations_used = activations_used(&value);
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
    let key = kv_get(library, K_LICENSE_KEY);
    let activation_id = kv_get(library, K_ACTIVATION_ID);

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

    kv_clear(library, K_LICENSE_KEY);
    kv_clear(library, K_ACTIVATION_ID);
    kv_clear(library, K_STATUS);
    kv_clear(library, K_LAST_VALIDATED);
    Ok(entitlement(library))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_status_reads_flat_and_nested_shapes() {
        let flat = serde_json::json!({ "status": "granted" });
        assert_eq!(key_status(&flat), "granted");
        // Polar's `activate` nests the licence key under `license_key`.
        let nested = serde_json::json!({ "id": "act-1", "label": "Shelf on Mac", "license_key": { "status": "granted" } });
        assert_eq!(key_status(&nested), "granted");
        // A bare activation object has no status anywhere.
        let missing = serde_json::json!({ "id": "act-1", "label": "Shelf on Mac" });
        assert_eq!(key_status(&missing), "");
        assert!(!is_granted(&key_status(&missing)));
    }

    #[test]
    fn activations_used_reads_usage_or_array() {
        assert_eq!(activations_used(&serde_json::json!({ "usage": 1 })), Some(1));
        assert_eq!(
            activations_used(&serde_json::json!({ "activations": [1, 2, 3] })),
            Some(3)
        );
        assert_eq!(activations_used(&serde_json::json!({})), None);
    }
}
