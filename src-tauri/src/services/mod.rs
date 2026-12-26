//! File-system scanning and EXIF reading, then a write into the local catalog.

mod backup;
mod capture;
mod catalog_control;
mod clip;
mod cull;
mod entitlement;
mod exif;
mod library_ops;
mod pool;
mod scanner;
mod settings;
mod thumbs;
mod update;
mod vocab;
mod vision;
pub mod volumes;

pub use catalog_control::{begin_job, canceled, request_cancel, set_paused, wait_if_paused};
pub use clip::set_models_dir;
pub use clip::{gpu_state, spec_for, BEST_MODEL, FAST_MODEL};
pub use library_ops::{
    clone_virtual, copy_new_from_root, download_originals, eject_volume, export_subclip, export_travel_library,
    fill_video_meta, library_health, preview_import, relink_folder, write_xmp, working_preview, DownloadReport,
    ImportPreview, LibraryHealth, RelinkReport, TravelReport, XmpReport,
};
pub use thumbs::{
    attach_sidecars, attach_sidecars_batch, extract_largest_jpeg, ffmpeg_available, generate_previews,
};
pub use vision::{recognize_library, search_embeddings, similar_to, sync_model_signature, warm_vision};
pub use cull::score_library as score_cull;
pub use entitlement::{
    entitlement, import_allowed, license_activate, license_deactivate, license_validate,
    set_entitlement_dir, Entitlement,
};

/// Atomically replace `dest` with `tmp`, working around Windows' `rename` refusal on existing targets.
pub(crate) fn replace_file(tmp: &Path, dest: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        if dest.exists() {
            let _ = std::fs::remove_file(dest);
        }
    }
    std::fs::rename(tmp, dest)
}
pub use update::{check as check_for_update, UpdateCheck};
pub use settings::{apply as apply_settings, load as load_settings, save as save_settings, Settings};
pub use backup::{
    run_backup, set_destination as set_backup_destination, status as backup_status, wait_for_idle as wait_for_backup,
    BackupReport, BackupStatus,
};

use crate::db::{DbError, Library, NewMedia};
use crate::models::{ExportReport, MediaRecord, ScanReport, VolumeRecord};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use thiserror::Error;

use crate::models::ExifSnapshot;
use capture::{capture_unix_with_exif, unix_to_iso};
use exif::read_exif;
use scanner::{ScanError, describe_file, hash_file, scan_directory};

#[derive(Debug, Error)]
pub enum ServiceError {
    #[error(transparent)]
    Scan(#[from] ScanError),
    #[error(transparent)]
    Db(#[from] DbError),
    #[error("could not store EXIF: {0}")]
    Json(#[from] serde_json::Error),
    #[error("{0} is larger than Shelf can store")]
    FileTooLarge(String),
    #[error("choose a folder or some files")]
    Empty,
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

enum IndexOutcome {
    Indexed { note: Option<String>, path: String },
}

/// Index folders and individual media files.
///
/// A directory is scanned recursively. A file is stored only when Shelf
/// recognizes its extension. Other paths are reported and skipped.
#[cfg(test)]
pub fn index_paths(library: &Library, paths: &[String]) -> Result<ScanReport, ServiceError> {
    index_paths_with(library, paths, |_, _| {})
}

pub fn index_paths_with<F>(
    library: &Library,
    paths: &[String],
    progress: F,
) -> Result<ScanReport, ServiceError>
where
    F: FnMut(usize, usize),
{
    index_paths_notified(library, paths, progress, |_| {})
}

pub fn index_paths_notified<F, N>(
    library: &Library,
    paths: &[String],
    mut progress: F,
    mut notify: N,
) -> Result<ScanReport, ServiceError>
where
    F: FnMut(usize, usize),
    N: FnMut(&MediaRecord),
{
    let started = Instant::now();
    let mut files = Vec::new();
    let mut failed = 0;
    let mut errors = Vec::new();
    let mut roots = Vec::new();
    let mut saw_path = false;

    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        saw_path = true;
        let path = Path::new(trimmed);
        roots.push(path.display().to_string());
        if path.is_dir() {
            match scan_directory(path) {
                Ok(batch) => {
                    for note in batch.errors {
                        push_note(&mut errors, note);
                    }
                    files.extend(batch.files);
                }
                Err(err) => {
                    failed += 1;
                    push_note(&mut errors, err.to_string());
                }
            }
            continue;
        }
        match describe_file(path) {
            Ok(file) => files.push(file),
            Err(err) => {
                failed += 1;
                push_note(&mut errors, err.to_string());
            }
        }
    }

    if !saw_path {
        return Err(ServiceError::Empty);
    }

    for raw in &roots {
        remember_root(library, Path::new(raw));
    }

    let discovered = files.len();
    eprintln!("shelf index: scanning {}", roots.join(", "));
    let (indexed, unchanged, loop_failed, loop_errors) =
        index_files(library, &files, &mut progress, &mut notify);
    failed += loop_failed;
    eprintln!(
        "shelf index: scan finished, indexed {indexed}, unchanged {unchanged}, failed {failed}"
    );
    for note in loop_errors {
        push_note(&mut errors, note);
    }

    Ok(ScanReport {
        root: if roots.is_empty() {
            String::new()
        } else {
            roots.join(", ")
        },
        discovered,
        indexed,
        unchanged,
        failed,
        errors,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
    })
}

/// Index every media file under `root`.
///
/// A file is left untouched when its size and modification time still match
/// the catalog and a hash is already stored. That path keeps the rating.
#[cfg(test)]
pub fn index_directory(library: &Library, root: &Path) -> Result<ScanReport, ServiceError> {
    index_directory_with(library, root, |_, _| {})
}

#[cfg(test)]
pub fn index_directory_with<F>(
    library: &Library,
    root: &Path,
    progress: F,
) -> Result<ScanReport, ServiceError>
where
    F: FnMut(usize, usize),
{
    index_directory_notified(library, root, progress, |_| {})
}

pub fn index_directory_notified<F, N>(
    library: &Library,
    root: &Path,
    mut progress: F,
    mut notify: N,
) -> Result<ScanReport, ServiceError>
where
    F: FnMut(usize, usize),
    N: FnMut(&MediaRecord),
{
    let started = Instant::now();
    remember_root(library, root);
    eprintln!("shelf index: scanning {}", root.display());
    let batch = scan_directory(root)?;
    let discovered = batch.files.len();
    let mut errors = batch.errors;
    let (indexed, unchanged, failed, loop_errors) =
        index_files(library, &batch.files, &mut progress, &mut notify);
    for note in loop_errors {
        push_note(&mut errors, note);
    }
    eprintln!(
        "shelf index: scan finished, indexed {indexed}, unchanged {unchanged}, failed {failed}"
    );

    Ok(ScanReport {
        root: root.display().to_string(),
        discovered,
        indexed,
        unchanged,
        failed,
        errors,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
    })
}

fn index_files<F, N>(
    library: &Library,
    files: &[crate::models::ScannedFile],
    progress: &mut F,
    notify: &mut N,
) -> (usize, usize, usize, Vec<String>)
where
    F: FnMut(usize, usize),
    N: FnMut(&MediaRecord),
{
    let total = files.len();
    progress(0, total);
    let mut indexed = 0;
    let mut unchanged = 0;
    let mut failed = 0;
    let mut errors = Vec::new();
    let mut done = 0;
    let mut to_hash = Vec::new();
    let mut volume_ids: HashMap<String, i64> = HashMap::new();

    for file in files {
        match plan_index(library, file, &mut volume_ids) {
            Ok(IndexPlan::Unchanged) => {
                unchanged += 1;
                done += 1;
                progress(done, total);
            }
            Ok(IndexPlan::Hash(job)) => to_hash.push(job),
            Err(err) => {
                failed += 1;
                push_note(&mut errors, err.to_string());
                done += 1;
                progress(done, total);
            }
        }
    }

    if !to_hash.is_empty() {
        let workers = pool::io_threads();
        eprintln!(
            "shelf index: hashing {} files on {workers} workers ({} logical cores reported)",
            to_hash.len(),
            pool::hardware_threads()
        );
        let mut batch = Vec::new();
        for result in pool::map_unordered(to_hash, workers, hash_index_job) {
            batch.push(result);
            if batch.len() >= 64 {
                let count = batch.len();
                apply_hash_batch(library, &mut batch, &mut indexed, &mut failed, &mut errors, notify);
                done += count;
                progress(done, total);
            }
        }
        if !batch.is_empty() {
            let count = batch.len();
            apply_hash_batch(library, &mut batch, &mut indexed, &mut failed, &mut errors, notify);
            done += count;
            progress(done, total);
        }
    }
    (indexed, unchanged, failed, errors)
}

enum IndexPlan {
    Unchanged,
    Hash(HashJob),
}

struct HashJob {
    path: String,
    file_size: u64,
    created_at: Option<i64>,
    modified_at: i64,
    media_kind: crate::models::MediaKind,
    volume_id: i64,
    relative: String,
}

struct HashResult {
    job: HashJob,
    payload: Result<(String, Option<i64>, Option<String>, Option<String>), String>,
}

fn plan_index(
    library: &Library,
    file: &crate::models::ScannedFile,
    volume_ids: &mut HashMap<String, i64>,
) -> Result<IndexPlan, ServiceError> {
    let path = file.path_string();
    let volume = volumes::detect(&file.path);
    let volume_id = match volume_ids.get(&volume.fingerprint).copied() {
        Some(id) => id,
        None => {
            let id = library.upsert_volume(&volume.fingerprint, &volume.label, &volume.mount)?;
            volume_ids.insert(volume.fingerprint.clone(), id);
            id
        }
    };
    let relative = volumes::relative_to(&file.path, &volume.mount);

    let mut existing = library.find_by_path(&path)?;
    if existing.is_none() {
        existing = library.find_by_volume_path(volume_id, &relative)?;
        if let Some(row) = existing.as_ref()
            && row.file_path != path
        {
            library.set_file_path(row.id, &path)?;
        }
    }
    if let Some(existing) = existing.as_ref()
        && let Some(other) = existing.volume_id
        && other != volume_id
    {
        let other_fp = library.volume_fingerprint(other)?;
        if other_fp.as_deref() != Some(volume.fingerprint.as_str()) {
            // Same absolute path, different physical drive. Never overwrite the
            // other drive's row — this is what merged two same-named SD cards.
            return Err(ServiceError::Conflict(format!(
                "{path} is already catalogued on another drive at the same path — give the two drives different names"
            )));
        }
    }
    if let Some(existing) = existing {
        if existing.volume_id != Some(volume_id) || existing.relative_path.as_deref() != Some(relative.as_str()) {
            library.set_volume(existing.id, volume_id, &relative)?;
        }
        let same_size = i64::try_from(file.file_size)
            .ok()
            .is_some_and(|size| size == existing.file_size);
        if same_size && existing.modified_at == file.modified_at && existing.content_hash.is_some()
        {
            return Ok(IndexPlan::Unchanged);
        }
    }

    Ok(IndexPlan::Hash(HashJob {
        path,
        file_size: file.file_size,
        created_at: file.created_at,
        modified_at: file.modified_at,
        media_kind: file.media_kind,
        volume_id,
        relative,
    }))
}

fn hash_index_job(job: HashJob) -> HashResult {
    let path = Path::new(&job.path);
    let payload = (|| {
        let hash = hash_file(path)?;
        let (exif_result, note) = match read_exif(path) {
            Ok(snapshot) => (snapshot.filter(|item| !item.is_empty()), None),
            Err(err) => (None, Some(format!("{}: {err}", job.path))),
        };
        let captured_at = capture_unix_with_exif(path, exif_result.as_ref());
        let mut snapshot = exif_result;
        if let Some(unix) = captured_at {
            let entry = snapshot.get_or_insert_with(ExifSnapshot::default);
            entry.captured_at = Some(unix_to_iso(unix));
        }
        let exif_json = match snapshot {
            Some(snapshot) => Some(serde_json::to_string(&snapshot)?),
            None => None,
        };
        Ok::<_, ServiceError>((hash, captured_at, exif_json, note))
    })()
    .map_err(|err| err.to_string());
    HashResult { job, payload }
}

fn apply_hash_batch<N>(
    library: &Library,
    batch: &mut Vec<HashResult>,
    indexed: &mut usize,
    failed: &mut usize,
    errors: &mut Vec<String>,
    notify: &mut N,
)
where
    N: FnMut(&MediaRecord),
{
    let rows = std::mem::take(batch);
    let outcome = library.with_transaction(|conn| {
        let mut notes: Vec<Result<IndexOutcome, String>> = Vec::with_capacity(rows.len());
        for result in rows {
            notes.push(store_hashed_sql(conn, result).map_err(|err| err.to_string()));
        }
        Ok(notes)
    });
    match outcome {
        Ok(notes) => {
            library.mark_concepts_dirty();
            let by_id = live_volume_map(library);
            for note in notes {
                match note {
                    Ok(IndexOutcome::Indexed { note, path }) => {
                        *indexed += 1;
                        if let Some(note) = note {
                            push_note(errors, note);
                        }
                        if let Ok(Some(mut record)) = library.find_by_path(&path) {
                            hydrate_origins_with_volumes(library, &by_id, std::slice::from_mut(&mut record));
                            thumbs::attach_sidecars(&mut record);
                            notify(&record);
                        }
                    }
                    Err(err) => {
                        *failed += 1;
                        push_note(errors, err);
                    }
                }
            }
        }
        Err(err) => {
            *failed += 1;
            push_note(errors, err.to_string());
        }
    }
}

fn store_hashed_sql(
    conn: &rusqlite::Connection,
    result: HashResult,
) -> Result<IndexOutcome, ServiceError> {
    let HashResult { job, payload } = result;
    let (hash, captured_at, exif_json, note) = payload.map_err(|err| {
        ServiceError::Scan(ScanError::Io {
            path: job.path.clone(),
            source: std::io::Error::other(err),
        })
    })?;
    let Ok(file_size) = i64::try_from(job.file_size) else {
        return Err(ServiceError::FileTooLarge(job.path));
    };

    crate::db::Library::upsert_media_on(
        conn,
        NewMedia {
            file_path: &job.path,
            content_hash: &hash,
            file_size,
            created_at: job.created_at,
            modified_at: job.modified_at,
            media_kind: job.media_kind,
            exif_json: exif_json.as_deref(),
            captured_at,
            volume_id: Some(job.volume_id),
            relative_path: Some(&job.relative),
        },
    )?;

    Ok(IndexOutcome::Indexed { note, path: job.path })
}

fn remember_root(library: &Library, root: &Path) {
    if !root.exists() {
        return;
    }
    let volume = volumes::detect(root);
    let Ok(volume_id) = library.upsert_volume(&volume.fingerprint, &volume.label, &volume.mount) else {
        return;
    };
    let relative = volumes::relative_to(root, &volume.mount);
    let _ = library.add_watch(&root.display().to_string(), Some(volume_id), &relative);
}

pub fn hydrate_origins(library: &Library, records: &mut [MediaRecord]) {
    let by_id = live_volume_map(library);
    hydrate_origins_with_volumes(library, &by_id, records);
}

/// Point each stored volume at the live mount that currently carries its
/// fingerprint, and set `online` accordingly.
///
/// A drive is online only when its own fingerprint is mounted — not merely when
/// a directory sits at its last path. Two cards that share a name mount as
/// `/Volumes/SD_Card` and `/Volumes/SD_Card 1`, so the stored path can go stale
/// while a *different* card occupies it. Matching by fingerprint (and adopting
/// the live path and label) keeps both cards findable at once.
fn resolve_online(volumes: Vec<VolumeRecord>, live: &[volumes::DetectedVolume]) -> Vec<VolumeRecord> {
    volumes
        .into_iter()
        .map(|mut volume| {
            match live
                .iter()
                .find(|mount| mount.fingerprint == volume.fingerprint)
            {
                Some(found) => {
                    volume.online = true;
                    volume.label = found.label.clone();
                    volume.last_mount = found.mount.clone();
                }
                None => volume.online = false,
            }
            volume
        })
        .collect()
}

/// Volumes with `online` resolved against the currently mounted fingerprints.
pub fn list_volumes_online(library: &Library) -> Vec<VolumeRecord> {
    let live = volumes::live_mounts();
    resolve_online(library.list_volumes().unwrap_or_default(), &live)
}

fn live_volume_map(library: &Library) -> HashMap<i64, VolumeRecord> {
    let live = volumes::live_mounts();
    resolve_online(library.list_volumes().unwrap_or_default(), &live)
        .into_iter()
        .map(|volume| (volume.id, volume))
        .collect()
}

fn hydrate_origins_with_volumes(
    library: &Library,
    by_id: &HashMap<i64, VolumeRecord>,
    records: &mut [MediaRecord],
) {
    let mut remount_updates: Vec<(i64, String)> = Vec::new();
    let mut record_updates: Vec<(usize, String)> = Vec::new();
    for (index, record) in records.iter_mut().enumerate() {
        let Some(volume_id) = record.volume_id else {
            record.original_online = Path::new(crate::models::catalog_path(&record.file_path)).is_file();
            continue;
        };
        let Some(volume) = by_id.get(&volume_id) else {
            record.original_online = Path::new(crate::models::catalog_path(&record.file_path)).is_file();
            continue;
        };
        record.volume_label = Some(volume.label.clone());
        record.volume_mount = Some(volume.last_mount.clone());
        if !volume.online {
            // The drive is unplugged — stat-ing every file would be wasted work.
            record.original_online = false;
            record.plug_hint = Some(volumes::plug_hint(&volume.label, &volume.last_mount, false));
            continue;
        }
        let relative = record.relative_path.clone().unwrap_or_default();
        let remounted = volumes::join_mount(&volume.last_mount, &relative);
        let suffix = crate::models::virtual_suffix(&record.file_path);
        let disk_path = crate::models::catalog_path(&record.file_path);
        let remounted_same = remounted.to_string_lossy() == disk_path;
        let live_ok = if remounted_same {
            remounted.is_file()
        } else if remounted.is_file() {
            let next = format!("{}{suffix}", remounted.display());
            remount_updates.push((record.id, next.clone()));
            record_updates.push((index, next));
            true
        } else {
            let live = Path::new(disk_path);
            live.starts_with(&volume.last_mount) && live.is_file()
        };
        record.original_online = live_ok;
        record.plug_hint = Some(volumes::plug_hint(
            &volume.label,
            &volume.last_mount,
            record.original_online,
        ));
    }
    if !remount_updates.is_empty() {
        // Persist first; only mirror the new paths into the returned records
        // once the write has actually committed.
        match library.with_transaction(|conn| {
            let mut stmt = conn.prepare("UPDATE media_files SET file_path = ?1 WHERE id = ?2")?;
            for (id, path) in &remount_updates {
                stmt.execute(rusqlite::params![path, id])?;
            }
            Ok(())
        }) {
            Ok(()) => {
                for (index, next) in record_updates {
                    if let Some(record) = records.get_mut(index) {
                        record.file_path = next;
                    }
                }
            }
            Err(error) => {
                eprintln!("shelf index: could not persist remounted paths: {error}");
            }
        }
    }
}

/// Re-walking every mount point on each listing call is expensive, so at most
/// one scan runs per interval; the plug-in poll (2.5 s) still sees changes.
const VOLUME_SYNC_INTERVAL: Duration = Duration::from_secs(2);
static LAST_VOLUME_SYNC: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);

pub fn sync_volumes(library: &Library) {
    {
        let mut guard = LAST_VOLUME_SYNC.lock().unwrap_or_else(|err| err.into_inner());
        let now = Instant::now();
        if let Some(last) = *guard
            && now.duration_since(last) < VOLUME_SYNC_INTERVAL
        {
            return;
        }
        *guard = Some(now);
    }
    volumes::clear_cache();
    let Ok(known) = library.list_volumes() else {
        return;
    };
    let live = volumes::live_mounts();
    for volume in known {
        // Look the drive up by fingerprint first, so it is found even when it
        // came back under a different mount point (a second card that shares the
        // name mounts as "/Volumes/SD_Card 1").
        if let Some(found) = live.iter().find(|item| item.fingerprint == volume.fingerprint) {
            // Track the current path, but keep the stored label so backup
            // folders stay stable when the mount name changes.
            let _ = library.upsert_volume(&found.fingerprint, &volume.label, &found.mount);
            continue;
        }
        // Not mounted under its fingerprint. Upgrade a legacy path-only
        // fingerprint to the real volume UUID when the drive is still where we
        // last saw it.
        if volume.fingerprint.starts_with("mnt:") && Path::new(&volume.last_mount).is_dir() {
            let detected = volumes::detect(Path::new(&volume.last_mount));
            if !detected.fingerprint.starts_with("mnt:")
                && !live.iter().any(|item| item.fingerprint == detected.fingerprint)
            {
                let _ = library.relabel_volume(
                    volume.id,
                    &detected.fingerprint,
                    &detected.label,
                    &detected.mount,
                );
            }
        }
    }
}

#[cfg(test)]
pub fn newly_plugged<'a>(previous: &[VolumeRecord], current: &'a [VolumeRecord]) -> Vec<&'a VolumeRecord> {
    current
        .iter()
        .filter(|now| {
            now.online
                && previous
                    .iter()
                    .any(|was| was.fingerprint == now.fingerprint && !was.online)
        })
        .collect()
}

pub fn rescan_watched_with<F>(
    library: &Library,
    volume_fingerprint: Option<&str>,
    mut progress: F,
) -> Result<ScanReport, ServiceError>
where
    F: FnMut(usize, usize),
{
    sync_volumes(library);
    let mut watches = library.list_watches()?;
    let volumes = library.list_volumes().unwrap_or_default();
    if let Some(fingerprint) = volume_fingerprint {
        let Some(volume) = volumes.iter().find(|item| item.fingerprint == fingerprint) else {
            progress(0, 0);
            return Ok(ScanReport {
                root: String::new(),
                discovered: 0,
                indexed: 0,
                unchanged: 0,
                failed: 0,
                errors: vec!["That drive is not in the library.".into()],
                duration_ms: 0,
            });
        };
        watches.retain(|watch| watch.volume_id == Some(volume.id));
    }
    if watches.is_empty() {
        progress(0, 0);
        return Ok(ScanReport {
            root: String::new(),
            discovered: 0,
            indexed: 0,
            unchanged: 0,
            failed: 0,
            errors: vec!["No remembered folders yet.".into()],
            duration_ms: 0,
        });
    }
    let mut combined = ScanReport {
        root: String::new(),
        discovered: 0,
        indexed: 0,
        unchanged: 0,
        failed: 0,
        errors: Vec::new(),
        duration_ms: 0,
    };
    let live = volumes::live_mounts();
    let online: Vec<PathBuf> = watches
        .iter()
        .filter_map(|watch| resolve_watch(watch, &volumes, &live))
        .collect();
    if online.is_empty() {
        combined.errors.push("Remembered folders are offline. Plug the drive back in.".into());
        return Ok(combined);
    }
    combined.root = online
        .iter()
        .map(|root| root.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let paths: Vec<String> = online.iter().map(|root| root.display().to_string()).collect();
    let report = index_paths_with(library, &paths, &mut progress)?;
    Ok(report)
}

fn resolve_watch(
    watch: &crate::models::WatchedRoot,
    volumes: &[VolumeRecord],
    live: &[volumes::DetectedVolume],
) -> Option<PathBuf> {
    let current = PathBuf::from(&watch.path);
    let Some(volume_id) = watch.volume_id else {
        return current.is_dir().then_some(current);
    };
    let Some(volume) = volumes.iter().find(|item| item.id == volume_id) else {
        return current.is_dir().then_some(current);
    };
    let Some(relative) = watch.relative_path.as_deref() else {
        return current.is_dir().then_some(current);
    };
    // Follow the folder onto the drive we can positively identify. Never fall
    // back to the remembered path here: a same-named card mounted there would
    // otherwise be scanned (and its files re-homed) in this drive's place.
    let mount = live.iter().find(|item| item.fingerprint == volume.fingerprint)?;
    let resolved = volumes::join_mount(&mount.mount, relative);
    resolved.is_dir().then_some(resolved)
}

pub fn export_media(library: &Library, paths: &[String], destination: &str) -> Result<ExportReport, DbError> {
    let dest = Path::new(destination);
    std::fs::create_dir_all(dest)?;
    let mut report = ExportReport::default();
    for path in paths {
        let mut record = match library.find_by_path(path)? {
            Some(record) => record,
            None => {
                report.missing.push(format!("{path}: not in the library"));
                continue;
            }
        };
        hydrate_origins(library, std::slice::from_mut(&mut record));
        thumbs::attach_sidecars(&mut record);
        let source = Path::new(crate::models::catalog_path(&record.file_path));
        if source.is_file() {
            copy_named(source, dest, source.file_name().unwrap_or_default(), &mut report.originals)?;
            continue;
        }
        if let Some(proxy) = record.proxy_path.as_deref().or(record.thumbnail_path.as_deref()) {
            let proxy_path = Path::new(proxy);
            if proxy_path.is_file() {
                let stem = source.file_stem().and_then(|name| name.to_str()).unwrap_or("frame");
                let name = format!("{stem}-720.jpg");
                copy_named(proxy_path, dest, std::ffi::OsStr::new(&name), &mut report.proxies)?;
                if let Some(hint) = record.plug_hint {
                    report.missing.push(hint);
                }
                continue;
            }
        }
        report.missing.push(
            record
                .plug_hint
                .unwrap_or_else(|| format!("Plug the drive back in to export {path}")),
        );
    }
    Ok(report)
}

fn copy_named(
    source: &Path,
    dest: &Path,
    name: &std::ffi::OsStr,
    count: &mut usize,
) -> Result<(), DbError> {
    let mut target = dest.join(name);
    if target.exists() {
        let stem = Path::new(name)
            .file_stem()
            .and_then(|part| part.to_str())
            .unwrap_or("frame");
        let ext = Path::new(name)
            .extension()
            .and_then(|part| part.to_str())
            .unwrap_or("");
        let mut suffix = 1u64;
        loop {
            target = if ext.is_empty() {
                dest.join(format!("{stem}-{suffix}"))
            } else {
                dest.join(format!("{stem}-{suffix}.{ext}"))
            };
            if !target.exists() {
                break;
            }
            suffix += 1;
        }
    }
    std::fs::copy(source, target)?;
    *count += 1;
    Ok(())
}

fn push_note(errors: &mut Vec<String>, message: String) {
    if errors.len() < 50 {
        errors.push(message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Library;

    #[test]
    fn index_stores_hash_and_keeps_rating_across_rescans() {
        let root = tempfile::tempdir().unwrap();
        let photo = root.path().join("a.jpg");
        std::fs::write(&photo, b"jpeg-bytes").unwrap();

        let database = tempfile::tempdir().unwrap();
        let library = Library::open(database.path().join("library.sqlite")).unwrap();

        let first = index_directory(&library, root.path()).unwrap();
        assert_eq!(first.discovered, 1);
        assert_eq!(first.indexed, 1);
        assert_eq!(first.failed, 0);

        let media = library.list_media().unwrap();
        assert_eq!(media.len(), 1);
        assert_eq!(media[0].file_size, 10);
        assert_eq!(media[0].content_hash.as_ref().unwrap().len(), 64);
        assert!(media[0].exif.is_none());
        assert!(media[0].volume_id.is_some());
        assert!(media[0].relative_path.as_ref().is_some_and(|path| path.ends_with("a.jpg")));
        assert_eq!(library.list_watches().unwrap().len(), 1);
        assert_eq!(library.list_volumes().unwrap().len(), 1);

        let rated = library.set_rating(&media[0].file_path, Some(5)).unwrap();
        assert_eq!(rated.rating, Some(5));

        let second = index_directory(&library, root.path()).unwrap();
        assert_eq!(second.unchanged, 1);
        assert_eq!(second.indexed, 0);
        assert_eq!(library.list_media().unwrap()[0].rating, Some(5));

        std::fs::write(&photo, b"jpeg-bytes-changed").unwrap();
        let third = index_directory(&library, root.path()).unwrap();
        assert_eq!(third.indexed, 1);
        let updated = &library.list_media().unwrap()[0];
        assert_eq!(updated.rating, Some(5));
        assert_ne!(updated.file_size, 10);
        assert_ne!(
            updated.content_hash.as_deref(),
            media[0].content_hash.as_deref()
        );
    }

    #[test]
    fn index_paths_accepts_a_folder_and_a_file() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("still.jpg"), b"jpeg-bytes").unwrap();
        let loose = tempfile::tempdir().unwrap();
        let clip = loose.path().join("clip.mp4");
        std::fs::write(&clip, b"video-bytes").unwrap();
        std::fs::write(loose.path().join("notes.txt"), b"skip").unwrap();

        let database = tempfile::tempdir().unwrap();
        let library = Library::open(database.path().join("library.sqlite")).unwrap();
        let report = index_paths(
            &library,
            &[
                root.path().display().to_string(),
                clip.display().to_string(),
                loose.path().join("notes.txt").display().to_string(),
            ],
        )
        .unwrap();

        assert_eq!(report.discovered, 2);
        assert_eq!(report.indexed, 2);
        assert_eq!(report.failed, 1);
        let mut names: Vec<_> = library
            .list_media()
            .unwrap()
            .into_iter()
            .map(|record| record.file_path)
            .collect();
        names.sort();
        assert!(names.iter().any(|path| path.ends_with("still.jpg")));
        assert!(names.iter().any(|path| path.ends_with("clip.mp4")));
    }

    #[test]
    fn newly_plugged_only_when_a_known_drive_comes_back() {
        let offline = VolumeRecord {
            id: 1,
            fingerprint: "uuid:cam".into(),
            label: "Camera".into(),
            last_mount: "/Volumes/missing".into(),
            last_seen_at: 1,
            online: false,
            media_count: 12,
            media_bytes: 0,
        };
        let still_online = VolumeRecord {
            id: 2,
            fingerprint: "uuid:home".into(),
            label: "Home".into(),
            last_mount: "/".into(),
            last_seen_at: 1,
            online: true,
            media_count: 3,
            media_bytes: 0,
        };
        let previous = vec![offline.clone(), still_online.clone()];
        let mut plugged = offline.clone();
        plugged.online = true;
        plugged.last_mount = "/Volumes/Camera".into();
        let current = vec![plugged, still_online];
        let found = newly_plugged(&previous, &current);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].fingerprint, "uuid:cam");
        assert!(newly_plugged(&current, &current).is_empty());
    }

    #[test]
    fn rescan_a_remembered_drive_picks_up_new_files() {
        let disk = tempfile::tempdir().unwrap();
        std::fs::write(disk.path().join("one.jpg"), b"jpeg-bytes").unwrap();
        let database = tempfile::tempdir().unwrap();
        let library = Library::open(database.path().join("library.sqlite")).unwrap();
        index_directory(&library, disk.path()).unwrap();
        std::fs::write(disk.path().join("two.jpg"), b"jpeg-bytes").unwrap();

        let fingerprint = library.list_volumes().unwrap()[0].fingerprint.clone();
        let unknown = rescan_watched_with(&library, Some("uuid:missing"), |_, _| {}).unwrap();
        assert!(unknown.errors.iter().any(|error| error.contains("not in the library")));
        assert_eq!(library.list_media().unwrap().len(), 1);

        let report = rescan_watched_with(&library, Some(&fingerprint), |_, _| {}).unwrap();
        assert_eq!(report.indexed, 1);
        assert_eq!(library.list_media().unwrap().len(), 2);
    }

    #[test]
    fn remembered_drive_can_go_offline_without_losing_the_row() {
        let disk = tempfile::tempdir().unwrap();
        let photo = disk.path().join("cam").join("a.jpg");
        std::fs::create_dir_all(photo.parent().unwrap()).unwrap();
        std::fs::write(&photo, b"jpeg-bytes").unwrap();
        let database = tempfile::tempdir().unwrap();
        let library = Library::open(database.path().join("library.sqlite")).unwrap();
        index_directory(&library, disk.path()).unwrap();

        let mut media = library.list_media().unwrap();
        hydrate_origins(&library, &mut media);
        assert!(media[0].original_online);
        let id = media[0].id;
        let volume_id = media[0].volume_id.expect("indexed file belongs to a volume");
        // Simulate an unplugged drive: its fingerprint is no longer mounted
        // anywhere, and its remembered path is gone.
        library
            .relabel_volume(volume_id, "uuid:unplugged-drive", "Drive E", "/Volumes/missing-disk")
            .unwrap();

        let mut media = library.list_media().unwrap();
        hydrate_origins(&library, &mut media);
        assert_eq!(media[0].id, id);
        assert!(!media[0].original_online);
        assert!(
            media[0]
                .plug_hint
                .as_ref()
                .is_some_and(|hint| hint.contains("Drive E"))
        );
    }

    fn volume(id: i64, fingerprint: &str, label: &str, mount: &str, online: bool) -> VolumeRecord {
        VolumeRecord {
            id,
            fingerprint: fingerprint.into(),
            label: label.into(),
            last_mount: mount.into(),
            last_seen_at: 1,
            online,
            media_count: 0,
            media_bytes: 0,
        }
    }

    #[test]
    fn two_same_named_cards_resolve_online_at_their_own_mounts() {
        // Card B was last seen at "/Volumes/SD_Card", but card A owns that path
        // now and card B came back as "/Volumes/SD_Card 1".
        let card_b = volume(1, "uuid:card-b", "SD_Card", "/Volumes/SD_Card", false);
        let live = [
            volumes::DetectedVolume {
                fingerprint: "uuid:card-a".into(),
                label: "SD_Card".into(),
                mount: "/Volumes/SD_Card".into(),
            },
            volumes::DetectedVolume {
                fingerprint: "uuid:card-b".into(),
                label: "SD_Card 1".into(),
                mount: "/Volumes/SD_Card 1".into(),
            },
        ];
        let resolved = resolve_online(vec![card_b], &live);
        assert!(resolved[0].online);
        assert_eq!(resolved[0].last_mount, "/Volumes/SD_Card 1");
        assert_eq!(resolved[0].label, "SD_Card 1");
    }

    #[test]
    fn a_drive_stays_offline_when_another_drive_sits_at_its_old_path() {
        let card_b = volume(1, "uuid:card-b", "SD_Card", "/Volumes/SD_Card", true);
        let live = [volumes::DetectedVolume {
            fingerprint: "uuid:card-a".into(),
            label: "SD_Card".into(),
            mount: "/Volumes/SD_Card".into(),
        }];
        let resolved = resolve_online(vec![card_b], &live);
        assert!(!resolved[0].online);
    }

    #[test]
    fn a_watch_follows_only_its_own_drive() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("DCIM/DJI_001");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("a.jpg"), b"jpeg-bytes").unwrap();
        let mount = root.path().to_string_lossy().into_owned();
        let watch = crate::models::WatchedRoot {
            id: 1,
            path: format!("{mount}/DCIM/DJI_001"),
            volume_id: Some(1),
            relative_path: Some("DCIM/DJI_001".into()),
        };
        let card = volume(1, "uuid:card-b", "SD_Card", "/Volumes/stale-not-this-drive", false);
        let card = &[card];

        let own = [volumes::DetectedVolume {
            fingerprint: "uuid:card-b".into(),
            label: "SD_Card 1".into(),
            mount: mount.clone(),
        }];
        assert_eq!(resolve_watch(&watch, card, &own), Some(folder));

        // A different card mounted at the same path must not satisfy this watch.
        let other = [volumes::DetectedVolume {
            fingerprint: "uuid:card-a".into(),
            label: "SD_Card".into(),
            mount,
        }];
        assert_eq!(resolve_watch(&watch, card, &other), None);
    }

    #[test]
    fn index_sorts_by_xmp_capture_time() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("later-import.jpg"),
            b"plain-bytes-without-a-date",
        )
        .unwrap();
        std::fs::write(
            root.path().join("earlier-shot.jpg"),
            b"junk exif:DateTimeOriginal=\"2018-01-02T03:04:05\" tail",
        )
        .unwrap();

        let database = tempfile::tempdir().unwrap();
        let library = Library::open(database.path().join("library.sqlite")).unwrap();
        index_directory(&library, root.path()).unwrap();

        let media = library.list_media().unwrap();
        assert!(media[0].file_path.ends_with("earlier-shot.jpg"));
        assert_eq!(
            media[0].exif.as_ref().and_then(|exif| exif.captured_at.as_deref()),
            Some("2018-01-02T03:04:05")
        );
        assert!(media[1].captured_at.is_none());
    }
}
