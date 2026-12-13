//! Automatic backup: copy a source volume's files to a destination folder.
//!
//! Copies are atomic (write `*.shelfpart`, then rename) and tracked in a
//! per-file ledger, so re-running only copies what is new or changed.

use crate::db::Library;
use serde::Serialize;
use std::path::{Path, PathBuf};

use super::{scanner, volumes};

const K_DESTINATION: &str = "backup.destination";

#[derive(Debug, Clone, Serialize)]
pub struct BackupRule {
    pub source_fingerprint: String,
    pub source_label: Option<String>,
    pub enabled: bool,
    pub last_run_at: Option<i64>,
    pub online: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupRun {
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub state: String,
    pub copied: i64,
    pub skipped: i64,
    pub failed: i64,
    pub bytes: i64,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupStatus {
    pub destination: Option<String>,
    pub rules: Vec<BackupRule>,
    pub last_run: Option<BackupRun>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct BackupReport {
    pub copied: i64,
    pub skipped: i64,
    pub failed: i64,
    pub bytes: i64,
    pub errors: Vec<String>,
}

/// The configured destination folder, if any.
pub fn destination(library: &Library) -> Option<String> {
    library
        .state_get(K_DESTINATION)
        .ok()
        .flatten()
        .filter(|path| !path.trim().is_empty())
}

pub fn set_destination(library: &Library, path: &str) -> Result<(), String> {
    library
        .state_set(K_DESTINATION, path.trim())
        .map_err(|err| err.to_string())
}

pub fn status(library: &Library) -> BackupStatus {
    let destination = destination(library);
    let volumes = library.list_volumes().unwrap_or_default();
    let rules = library
        .backup_rules()
        .unwrap_or_default()
        .into_iter()
        .map(|row| {
            let online = volumes
                .iter()
                .find(|volume| volume.fingerprint == row.source_fingerprint)
                .map(|volume| volume.online)
                .unwrap_or(false);
            BackupRule {
                source_fingerprint: row.source_fingerprint,
                source_label: row.source_label,
                enabled: row.enabled,
                last_run_at: row.last_run_at,
                online,
            }
        })
        .collect();
    let last_run = library.last_backup_run().ok().flatten().map(|row| BackupRun {
        started_at: row.started_at,
        finished_at: row.finished_at,
        state: row.state,
        copied: row.copied,
        skipped: row.skipped,
        failed: row.failed,
        bytes: row.bytes,
        message: row.message,
    });
    BackupStatus {
        destination,
        rules,
        last_run,
    }
}

/// Copy a source volume's files to the destination. `progress(done, total, label)`.
pub fn run_backup<F>(library: &Library, fingerprint: &str, progress: F) -> Result<BackupReport, String>
where
    F: Fn(usize, usize, &str),
{
    let destination = destination(library).ok_or("Choose a backup destination first.")?;
    let dest = PathBuf::from(&destination);
    std::fs::create_dir_all(&dest).map_err(|err| err.to_string())?;
    sweep_partials(&dest);

    let rule = library
        .backup_rules()
        .map_err(|err| err.to_string())?
        .into_iter()
        .find(|rule| rule.source_fingerprint == fingerprint)
        .ok_or("That drive has no backup rule.")?;
    if !rule.enabled {
        return Ok(BackupReport::default());
    }

    let volume = library
        .list_volumes()
        .map_err(|err| err.to_string())?
        .into_iter()
        .find(|volume| volume.fingerprint == fingerprint)
        .ok_or("That drive is not known to Shelf.")?;
    let mount = PathBuf::from(&volume.last_mount);
    if !mount.is_dir() {
        return Err(format!("{} is not connected.", volume.label));
    }
    if dest.starts_with(&mount) {
        return Err("The backup destination is inside the source drive. Pick a different folder.".into());
    }

    let run_id = library.start_backup_run(rule.id).map_err(|err| err.to_string())?;
    let batch = scanner::scan_directory(&mount).map_err(|err| err.to_string())?;
    let total = batch.files.len();
    let mut report = BackupReport::default();
    let mut errors: Vec<String> = Vec::new();

    for (index, file) in batch.files.iter().enumerate() {
        progress(index, total, "Backing up");
        let relative = volumes::relative_to(&file.path, &volume.last_mount);
        if relative.is_empty() {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&file.path) else {
            continue;
        };
        let size = meta.len() as i64;
        let modified = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|dur| dur.as_secs() as i64)
            .unwrap_or(0);

        if let Ok(Some((known_size, known_modified, target))) = library.backup_file(rule.id, &relative) {
            if known_size == size && known_modified == modified && Path::new(&target).is_file() {
                report.skipped += 1;
                continue;
            }
        }

        let target = dest.join(&relative);
        match copy_atomic(&file.path, &target) {
            Ok(()) => {
                let _ = library.put_backup_file(rule.id, &relative, &target.to_string_lossy(), size, modified);
                report.copied += 1;
                report.bytes += size;
            }
            Err(error) => {
                report.failed += 1;
                if errors.len() < 50 {
                    errors.push(format!("{relative}: {error}"));
                }
            }
        }
    }

    let message = if errors.is_empty() { None } else { Some(errors.join("; ")) };
    let _ = library.finish_backup_run(
        run_id,
        "done",
        report.copied,
        report.skipped,
        report.failed,
        report.bytes,
        message.as_deref(),
    );
    let _ = library.touch_backup_rule(rule.id);
    report.errors = errors;
    Ok(report)
}

/// Copy `source` to `target` via a `*.shelfpart` temp file so an interrupted
/// copy never leaves a half-written file in place.
fn copy_atomic(source: &Path, target: &Path) -> std::io::Result<()> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut part = target.as_os_str().to_owned();
    part.push(".shelfpart");
    let part = PathBuf::from(part);
    std::fs::copy(source, &part)?;
    std::fs::rename(&part, target)?;
    Ok(())
}

/// Remove leftover partial files from an interrupted run.
fn sweep_partials(directory: &Path) {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            sweep_partials(&path);
        } else if path.to_string_lossy().ends_with(".shelfpart") {
            let _ = std::fs::remove_file(&path);
        }
    }
}
