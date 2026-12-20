//! Automatic backup: copy a source volume's files to a destination folder.
//!
//! Copies are atomic (write `*.shelfpart`, then rename) and tracked in a
//! per-file ledger, so re-running only copies what is new or changed.
//!
//! Each source drive gets its own folder under the destination, so two drives
//! that contain the same relative paths never overwrite each other. Runs are
//! serialized (see `BACKUP_JOB`) and respect the global pause/stop controls.

use crate::db::Library;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::{catalog_control, scanner, volumes};

const K_DESTINATION: &str = "backup.destination";

/// Serializes backup runs, and lets a library reopen wait for an in-flight run.
pub static BACKUP_JOB: Mutex<()> = Mutex::new(());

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
    let volumes = super::list_volumes_online(library);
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

/// Block until no backup is running — used before swapping the open library.
pub fn wait_for_idle() {
    let _guard = BACKUP_JOB.lock().unwrap_or_else(|err| err.into_inner());
}

/// A readable, unique folder name for a source drive.
fn source_folder(label: &str, fingerprint: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(fingerprint.as_bytes());
    let tag: String = hasher.finalize().iter().take(4).map(|byte| format!("{byte:02x}")).collect();
    let cleaned: String = label
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == ' ' || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let cleaned = cleaned.trim();
    let name = if cleaned.is_empty() { "drive" } else { cleaned };
    format!("{name}-{tag}")
}

/// Copy a source volume's files to the destination. `progress(done, total, label)`.
pub fn run_backup<F>(library: &Library, fingerprint: &str, progress: F) -> Result<BackupReport, String>
where
    F: Fn(usize, usize, &str),
{
    let _guard = BACKUP_JOB.lock().unwrap_or_else(|err| err.into_inner());
    catalog_control::begin_backup();

    let destination = destination(library).ok_or("Choose a backup destination first.")?;
    let dest = PathBuf::from(&destination);
    std::fs::create_dir_all(&dest).map_err(|err| err.to_string())?;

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
    if !mount.is_dir() || volumes::detect(&mount).fingerprint != volume.fingerprint {
        return Err(format!("{} is not connected.", volume.label));
    }

    // Refuse a destination inside an external source, and always exclude the
    // destination when scanning the root filesystem so backups never self-recurse.
    let dest_real = std::fs::canonicalize(&dest).unwrap_or_else(|_| dest.clone());
    let mount_real = std::fs::canonicalize(&mount).unwrap_or_else(|_| mount.clone());
    if mount_real != Path::new("/") && dest_real.starts_with(&mount_real) {
        return Err("The backup destination is inside the source drive. Pick a different folder.".into());
    }

    // One folder per source, so two drives never overwrite each other.
    let source_dir = dest.join(source_folder(&volume.label, fingerprint));
    std::fs::create_dir_all(&source_dir).map_err(|err| err.to_string())?;
    sweep_partials(&source_dir);

    let batch = scanner::scan_directory_excluding(&mount, Some(&dest_real)).map_err(|err| err.to_string())?;
    let run_id = library.start_backup_run(rule.id).map_err(|err| err.to_string())?;
    let total = batch.files.len();
    let mut report = BackupReport::default();
    // Surface scan failures (unreadable folders) as well as copy failures.
    let mut errors: Vec<String> = batch.errors.iter().take(50).cloned().collect();
    report.failed = batch.errors.len() as i64;

    for (index, file) in batch.files.iter().enumerate() {
        if catalog_control::backup_canceled() {
            break;
        }
        catalog_control::wait_if_backup_paused();
        if catalog_control::backup_canceled() {
            break;
        }
        progress(index, total, "Backing up");

        let relative = volumes::relative_to(&file.path, &volume.last_mount);
        let Ok(target) = safe_target(&source_dir, &relative) else {
            report.failed += 1;
            if errors.len() < 50 {
                errors.push(format!("{relative}: unsafe target path"));
            }
            continue;
        };
        let Ok(meta) = std::fs::metadata(&file.path) else {
            report.failed += 1;
            if errors.len() < 50 {
                errors.push(format!("{relative}: unreadable metadata"));
            }
            continue;
        };
        let size = meta.len() as i64;
        let modified = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|dur| dur.as_secs() as i64)
            .unwrap_or(0);

        if let Ok(Some((known_size, known_modified, known_target))) = library.backup_file(rule.id, &relative) {
            if known_target == target.to_string_lossy()
                && known_size == size
                && known_modified == modified
                && target.is_file()
            {
                report.skipped += 1;
                continue;
            }
        }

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
    let was_canceled = catalog_control::backup_canceled();
    let state = if was_canceled { "canceled" } else { "done" };
    if let Err(error) = library.finish_backup_run(
        run_id,
        state,
        report.copied,
        report.skipped,
        report.failed,
        report.bytes,
        message.as_deref(),
    ) {
        eprintln!("shelf backup: could not record the run: {error}");
    }
    if !was_canceled
        && let Err(error) = library.touch_backup_rule(rule.id)
    {
        eprintln!("shelf backup: could not update the rule: {error}");
    }
    report.errors = errors;
    Ok(report)
}

/// Join `relative` under `root`, refusing anything that escapes it.
fn safe_target(root: &Path, relative: &str) -> Result<PathBuf, ()> {
    use std::path::Component;
    let normalized = relative.replace('\\', "/");
    let trimmed = normalized.trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(());
    }
    let rel_path = Path::new(trimmed);
    let mut clean = PathBuf::new();
    for component in rel_path.components() {
        match component {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return Err(()),
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(());
    }
    let target = root.join(clean);
    if target.starts_with(root) {
        Ok(target)
    } else {
        Err(())
    }
}

/// Copy `source` to `target` via a `*.shelfpart` temp file so an interrupted
/// copy never leaves a half-written file in place.
fn copy_atomic(source: &Path, target: &Path) -> std::io::Result<()> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut part = target.as_os_str().to_owned();
    part.push(format!(".{}.shelfpart", std::process::id()));
    let part = PathBuf::from(part);
    if let Err(error) = std::fs::copy(source, &part) {
        let _ = std::fs::remove_file(&part);
        return Err(error);
    }
    if let Err(error) = super::replace_file(&part, target) {
        let _ = std::fs::remove_file(&part);
        return Err(error);
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_target_allows_double_dots_in_filenames_but_blocks_parent_dir() {
        let root = Path::new("/tmp/backups/drive-1234");
        assert!(safe_target(root, "DCIM/trip..2026.jpg").is_ok());
        assert!(safe_target(root, "../escape.jpg").is_err());
        assert!(safe_target(root, "DCIM/../../escape.jpg").is_err());
    }
}
