//! Check the GitHub releases API for a newer build.
//!
//! This is a plain version comparison — it tells the user an update exists and
//! links them to it. It does not download or install anything.

use serde::Serialize;
use std::time::Duration;

const REPO: &str = "Bryce14104/Local-Media-Manager";
const CURRENT: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize)]
pub struct UpdateCheck {
    pub current: String,
    pub latest: String,
    pub update_available: bool,
    pub url: String,
    pub notes: Option<String>,
}

/// Compare dotted numeric versions. Pre-release and build suffixes are ignored.
fn parse_version(value: &str) -> Vec<i64> {
    let core = value
        .trim()
        .trim_start_matches('v')
        .split(['-', '+'])
        .next()
        .unwrap_or("");
    core.split('.')
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse::<i64>().ok())
        .collect()
}

fn version_gt(a: &str, b: &str) -> bool {
    let left = parse_version(a);
    let right = parse_version(b);
    for index in 0..left.len().max(right.len()) {
        let x = left.get(index).copied().unwrap_or(0);
        let y = right.get(index).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

pub fn check() -> Result<UpdateCheck, String> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(12))
        .build();
    let response = agent
        .get(&url)
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", "Shelf")
        .call()
        .map_err(|err| err.to_string())?;
    let text = response.into_string().map_err(|err| err.to_string())?;
    let value: serde_json::Value = serde_json::from_str(&text).map_err(|err| err.to_string())?;

    let tag = value
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let url = value
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let notes = value
        .get("body")
        .and_then(|v| v.as_str())
        .filter(|body| !body.trim().is_empty())
        .map(|body| body.to_string());

    let latest = tag.trim_start_matches('v').to_string();
    if latest.is_empty() {
        return Err("GitHub did not return a release tag.".into());
    }
    // Never offer a pre-release as an update.
    let prerelease = value.get("prerelease").and_then(|v| v.as_bool()).unwrap_or(false);
    let update_available = !prerelease && version_gt(&latest, CURRENT);

    Ok(UpdateCheck {
        current: CURRENT.to_string(),
        latest,
        update_available,
        url,
        notes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newer_patch_wins() {
        assert!(version_gt("0.2.1", "0.2.0"));
        assert!(version_gt("v0.3.0", "0.2.9"));
        assert!(!version_gt("0.2.0", "0.2.0"));
        assert!(!version_gt("0.1.9", "0.2.0"));
    }

    #[test]
    fn ignores_prerelease_suffix() {
        assert!(version_gt("v0.3.0-beta", "0.2.0"));
        assert!(!version_gt("v0.2.0-beta", "0.2.0"));
        assert!(!version_gt("v0.2.0-beta.1", "0.2.0"));
        assert!(!version_gt("v0.4.1-rc.2+123", "0.4.1"));
    }
}
