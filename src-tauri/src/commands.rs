//! Tauri commands the React UI calls through `invoke`.

use crate::db::Library;
use crate::models::{ExportReport, JobProgress, LibrarySummary, MediaKind, MediaRecord, ScanReport, VolumeRecord, WatchedRoot};
use crate::services;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, State, async_runtime};

static CATALOG_JOB: Mutex<()> = Mutex::new(());

#[tauri::command]
pub async fn ai_search(
    query: String,
    state: State<'_, Library>,
) -> Result<Vec<crate::models::AiSearchHit>, String> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let library = Library::clone(&*state);
    async_runtime::spawn_blocking(move || {
        eprintln!("shelf search: embedding search {query:?} — scoring indexed embeddings");
        services::search_embeddings(&library, &query).map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn log_search(ai: bool, query: String, summary: String) {
    let mode = if ai {
        "on, visual tags"
    } else {
        "off, file names and paths"
    };
    eprintln!(
        "shelf search: Smart Search {mode} | query {:?} | {}",
        query.trim(),
        if summary.trim().is_empty() { "no filter" } else { summary.trim() }
    );
}

#[tauri::command]
pub fn library_summary(state: State<'_, Library>) -> Result<LibrarySummary, String> {
    state.summary().map_err(|err| err.to_string())
}

#[tauri::command]
pub fn list_media(state: State<'_, Library>) -> Result<Vec<MediaRecord>, String> {
    let mut media = state.list_media().map_err(|err| err.to_string())?;
    services::sync_volumes(&state);
    services::hydrate_origins(&state, &mut media);
    services::attach_sidecars_batch(&mut media);
    Ok(media)
}

#[tauri::command]
pub fn list_volumes(state: State<'_, Library>) -> Result<Vec<VolumeRecord>, String> {
    services::sync_volumes(&state);
    state.list_volumes().map_err(|err| err.to_string())
}

#[tauri::command]
pub fn list_watches(state: State<'_, Library>) -> Result<Vec<WatchedRoot>, String> {
    services::sync_volumes(&state);
    state.list_watches().map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn rescan_watched(
    volume_fingerprint: Option<String>,
    state: State<'_, Library>,
    app: AppHandle,
) -> Result<ScanReport, String> {
    services::import_allowed(&state)?;
    let library = Library::clone(&*state);
    let progress_app = app.clone();
    let report = async_runtime::spawn_blocking({
        let library = library.clone();
        move || {
            services::rescan_watched_with(&library, volume_fingerprint.as_deref(), |done, total| {
                emit_progress(&progress_app, "index", done, total, "Rescanning");
            })
            .map_err(|err| err.to_string())
        }
    })
    .await
    .map_err(|err| err.to_string())??;
    spawn_catalog_jobs(library, app);
    Ok(report)
}

#[tauri::command]
pub async fn scan_directory(
    root: String,
    state: State<'_, Library>,
    app: AppHandle,
) -> Result<ScanReport, String> {
    services::import_allowed(&state)?;
    let root = root.trim().to_string();
    if root.is_empty() {
        return Err("Enter a folder path.".to_string());
    }

    let library = Library::clone(&*state);
    let progress_app = app.clone();
    let report = async_runtime::spawn_blocking({
        let library = library.clone();
        move || {
            services::index_directory_notified(
                &library,
                Path::new(&root),
                |done, total| {
                    emit_progress(&progress_app, "index", done, total, "Indexing");
                },
                |record| {
                    let _ = progress_app.emit("media-ready", record);
                },
            )
            .map_err(|err| err.to_string())
        }
    })
    .await
    .map_err(|err| err.to_string())??;
    spawn_catalog_jobs(library, app);
    Ok(report)
}

#[tauri::command]
pub async fn index_paths(
    paths: Vec<String>,
    state: State<'_, Library>,
    app: AppHandle,
) -> Result<ScanReport, String> {
    services::import_allowed(&state)?;
    let library = Library::clone(&*state);
    let progress_app = app.clone();
    let report = async_runtime::spawn_blocking({
        let library = library.clone();
        move || {
            services::index_paths_notified(
                &library,
                &paths,
                |done, total| {
                    emit_progress(&progress_app, "index", done, total, "Indexing");
                },
                |record| {
                    let _ = progress_app.emit("media-ready", record);
                },
            )
            .map_err(|err| err.to_string())
        }
    })
    .await
    .map_err(|err| err.to_string())??;
    spawn_catalog_jobs(library, app);
    Ok(report)
}

static CATALOG_PENDING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static CATALOG_SCHEDULED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn spawn_catalog_jobs(library: Library, app: AppHandle) {
    spawn_catalog_jobs_with(library, app, false);
}

pub fn spawn_catalog_jobs_with(library: Library, app: AppHandle, force_previews: bool) {
    use std::sync::atomic::Ordering;
    // Coalesce rapid requests: a job already scheduled or running will re-read
    // the catalog and pick up new files anyway, so a queued duplicate is skipped.
    // An explicit preview rebuild always runs.
    if !force_previews && CATALOG_SCHEDULED.swap(true, Ordering::SeqCst) {
        return;
    }
    CATALOG_PENDING.fetch_add(1, Ordering::SeqCst);
    std::thread::spawn(move || {
        let _guard = CATALOG_JOB.lock().unwrap_or_else(|err| err.into_inner());
        services::begin_job();
        let settings = services::load_settings(&library);
        services::apply_settings(&settings);
        eprintln!("shelf index: catalog job started");
        if !services::ffmpeg_available() {
            emit_progress(&app, "warning", 0, 1, "Install ffmpeg to play video proxies");
        }
        if settings.generate_previews || force_previews {
            let ready = services::generate_previews(
                &library,
                |done, total| {
                    emit_progress(&app, "thumbnails", done, total, "Writing previews");
                },
                |item| {
                    let _ = app.emit("thumbnail-ready", item);
                },
                force_previews,
            );
            eprintln!("shelf index: wrote {} previews", ready.len());
        }
        if !services::canceled() {
            if settings.run_vision {
                emit_progress(&app, "vision", 0, 1, "Tagging photos");
                if let Err(error) = services::recognize_library(&library, |done, total, label| {
                    emit_progress(&app, "vision", done, total, label);
                }) {
                    eprintln!("shelf index: visual tagging failed: {error}");
                }
            }
            if !services::canceled() {
                let hinted = services::score_cull(&library);
                eprintln!("shelf index: cull hints on {hinted} frames");
                probe_pending_videos(&library);
            }
        }
        emit_progress(&app, "done", 1, 1, if services::canceled() { "Catalog stopped" } else { "Catalog ready" });
        eprintln!("shelf index: catalog job finished");
        CATALOG_SCHEDULED.store(false, Ordering::SeqCst);
        CATALOG_PENDING.fetch_sub(1, Ordering::SeqCst);
    });
}

fn probe_pending_videos(library: &Library) {
    let Ok(media) = library.list_media() else {
        return;
    };
    for record in media {
        if services::canceled() {
            break;
        }
        services::wait_if_paused();
        if services::canceled() {
            break;
        }
        if record.media_kind != MediaKind::Video || record.video.is_some() {
            continue;
        }
        let _ = services::fill_video_meta(library, &record.file_path);
    }
}

fn wait_for_catalog() {
    use std::sync::atomic::Ordering;
    // Wait for the running job to release the lock, then for any scheduled job
    // that has not locked yet, so `reopen` never swaps the DB underneath a job
    // that is about to start.
    loop {
        {
            let _guard = CATALOG_JOB.lock().unwrap_or_else(|err| err.into_inner());
        }
        if CATALOG_PENDING.load(Ordering::SeqCst) == 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

fn emit_progress(app: &AppHandle, phase: &str, done: usize, total: usize, label: &str) {
    let _ = app.emit(
        "library-progress",
        JobProgress {
            phase: phase.to_string(),
            done,
            total,
            label: label.to_string(),
        },
    );
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteReport {
    pub removed: usize,
    pub failed: Vec<String>,
}

#[tauri::command]
pub fn remove_media(paths: Vec<String>, state: State<'_, Library>) -> Result<usize, String> {
    state.remove_paths(&paths).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn delete_media(paths: Vec<String>, state: State<'_, Library>) -> Result<DeleteReport, String> {
    let (removed, failed) = state.delete_paths(&paths).map_err(|err| err.to_string())?;
    Ok(DeleteReport { removed, failed })
}

#[tauri::command]
pub fn set_flags(
    paths: Vec<String>,
    flag: Option<String>,
    state: State<'_, Library>,
) -> Result<usize, String> {
    state
        .set_flag(&paths, flag.as_deref())
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub fn list_insights(state: State<'_, Library>) -> Result<crate::models::InsightSnapshot, String> {
    state.insights().map_err(|err| err.to_string())
}

#[tauri::command]
pub fn list_concepts(state: State<'_, Library>) -> Result<crate::models::ConceptIndex, String> {
    state.concept_index().map_err(|err| err.to_string())
}

#[tauri::command]
pub fn set_rating(
    path: String,
    rating: Option<u8>,
    state: State<'_, Library>,
) -> Result<MediaRecord, String> {
    state
        .set_rating(&path, rating)
        .map_err(|err| err.to_string())
}

/// Raw bytes for the webview. Linux WebKit will not play MP4 from a custom protocol.
#[tauri::command]
pub fn read_media(path: String, state: State<'_, Library>) -> Result<Response, String> {
    let file = Path::new(&path);
    if !file.is_file() {
        return Err(format!("missing file {path}"));
    }
    if !state.is_allowed_media_path(file) {
        return Err(format!("path is not part of the active library: {path}"));
    }
    // Cap the size: this returns the whole file over IPC, so an enormous video
    // would otherwise allocate it all in one buffer.
    const MAX_READ_BYTES: u64 = 512 * 1024 * 1024;
    let len = file.metadata().map_err(|err| err.to_string())?.len();
    if len > MAX_READ_BYTES {
        return Err(format!(
            "{path} is too large to load directly ({len} bytes); stream it over the shelf protocol"
        ));
    }
    let bytes = std::fs::read(file).map_err(|err| err.to_string())?;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub fn set_color(
    paths: Vec<String>,
    color: Option<String>,
    state: State<'_, Library>,
) -> Result<usize, String> {
    state
        .set_color(&paths, color.as_deref())
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub fn set_rotation(
    path: String,
    rotation: i64,
    state: State<'_, Library>,
) -> Result<MediaRecord, String> {
    state.set_rotation(&path, rotation).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn set_notes(path: String, notes: Option<String>, state: State<'_, Library>) -> Result<(), String> {
    let trimmed = notes.as_deref().map(str::trim).filter(|value| !value.is_empty());
    state.set_notes(&path, trimmed).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn set_keywords(
    path: String,
    keywords: Vec<String>,
    state: State<'_, Library>,
) -> Result<(), String> {
    let cleaned: Vec<String> = keywords
        .into_iter()
        .map(|word| word.trim().to_string())
        .filter(|word| !word.is_empty())
        .collect();
    state.set_keywords(&path, &cleaned).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn list_albums(state: State<'_, Library>) -> Result<Vec<crate::models::AlbumRecord>, String> {
    state.list_albums().map_err(|err| err.to_string())
}

#[tauri::command]
pub fn create_album(name: String, state: State<'_, Library>) -> Result<crate::models::AlbumRecord, String> {
    state.create_album(&name).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn add_to_album(album_id: i64, media_ids: Vec<i64>, state: State<'_, Library>) -> Result<usize, String> {
    state.add_to_album(album_id, &media_ids).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn album_media_ids(album_id: i64, state: State<'_, Library>) -> Result<Vec<i64>, String> {
    state.album_media_ids(album_id).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn rename_album(
    album_id: i64,
    name: String,
    state: State<'_, Library>,
) -> Result<crate::models::AlbumRecord, String> {
    state.rename_album(album_id, &name).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn delete_album(album_id: i64, state: State<'_, Library>) -> Result<usize, String> {
    state.delete_album(album_id).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn remove_from_album(
    album_id: i64,
    media_ids: Vec<i64>,
    state: State<'_, Library>,
) -> Result<usize, String> {
    state.remove_from_album(album_id, &media_ids).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn reveal_path(path: String) -> Result<(), String> {
    tauri_plugin_opener::reveal_item_in_dir(Path::new(&path)).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn download_originals(
    paths: Vec<String>,
    destination: String,
    state: State<'_, Library>,
) -> Result<services::DownloadReport, String> {
    services::download_originals(&state, &paths, Path::new(&destination)).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn copy_originals(
    paths: Vec<String>,
    destination: String,
    state: State<'_, Library>,
) -> Result<usize, String> {
    state
        .copy_originals(&paths, &destination)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn copy_new_from_root(
    root: String,
    destination: String,
    state: State<'_, Library>,
) -> Result<usize, String> {
    let library = Library::clone(&*state);
    async_runtime::spawn_blocking(move || {
        services::copy_new_from_root(&library, Path::new(&root), Path::new(&destination))
            .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn export_media(
    paths: Vec<String>,
    destination: String,
    state: State<'_, Library>,
) -> Result<ExportReport, String> {
    services::export_media(&state, &paths, &destination).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn set_develop(path: String, develop: Option<String>, state: State<'_, Library>) -> Result<(), String> {
    state.set_develop(&path, develop.as_deref()).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn preview_import(root: String, state: State<'_, Library>) -> Result<services::ImportPreview, String> {
    services::preview_import(&state, Path::new(&root)).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn relink_folder(root: String, state: State<'_, Library>) -> Result<services::RelinkReport, String> {
    services::relink_folder(&state, Path::new(&root)).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn library_health(state: State<'_, Library>) -> Result<services::LibraryHealth, String> {
    services::library_health(&state).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn similar_to(path: String, state: State<'_, Library>) -> Result<Vec<crate::models::AiSearchHit>, String> {
    services::similar_to(&state, &path).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn clone_virtual(path: String, state: State<'_, Library>) -> Result<MediaRecord, String> {
    let mut record = services::clone_virtual(&state, &path).map_err(|err| err.to_string())?;
    services::hydrate_origins(&state, std::slice::from_mut(&mut record));
    services::attach_sidecars(&mut record);
    Ok(record)
}

#[tauri::command]
pub fn working_preview(path: String, state: State<'_, Library>) -> Result<String, String> {
    services::working_preview(&state, &path).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn pause_catalog(paused: bool) {
    services::set_paused(paused);
}

#[tauri::command]
pub fn stop_catalog() {
    // Backups poll the cancel flag themselves, so this stays responsive.
    services::request_cancel();
}

#[tauri::command]
pub fn eject_volume(mount: String) -> Result<(), String> {
    services::eject_volume(&mount).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn remove_volume(volume_id: i64, state: State<'_, Library>) -> Result<usize, String> {
    state.remove_volume(volume_id).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn export_travel_library(
    destination: String,
    ids: Vec<i64>,
    state: State<'_, Library>,
) -> Result<services::TravelReport, String> {
    services::export_travel_library(&state, Path::new(&destination), &ids).map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn open_library(path: String, state: State<'_, Library>, app: AppHandle) -> Result<LibrarySummary, String> {
    let library = Library::clone(&*state);
    async_runtime::spawn_blocking(move || {
        let file = PathBuf::from(path.trim());
        if !file.is_file() {
            return Err(format!("No Shelf library file found at {}", file.display()));
        }
        services::request_cancel();
        wait_for_catalog();
        services::wait_for_backup();
        library.reopen(&file).map_err(|err| err.to_string())?;
        persist_active_library(&app, &file);
        spawn_catalog_jobs(library.clone(), app);
        library.summary().map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn new_library(destination: String, state: State<'_, Library>, app: AppHandle) -> Result<LibrarySummary, String> {
    let library = Library::clone(&*state);
    async_runtime::spawn_blocking(move || {
        let dest = PathBuf::from(destination.trim());
        services::request_cancel();
        wait_for_catalog();
        services::wait_for_backup();
        if dest.is_dir() {
            let sqlite = dest.join("library.sqlite");
            library.reopen(&sqlite).map_err(|err| err.to_string())?;
            persist_active_library(&app, &sqlite);
        } else {
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
            }
            library.reopen(&dest).map_err(|err| err.to_string())?;
            persist_active_library(&app, &dest);
        }
        spawn_catalog_jobs(library.clone(), app);
        library.summary().map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

fn persist_active_library(app: &AppHandle, path: &Path) {
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = std::fs::write(dir.join("active-library.txt"), path.to_string_lossy().as_bytes());
    }
}

#[tauri::command]
pub fn write_xmp(path: String, state: State<'_, Library>) -> Result<services::XmpReport, String> {
    services::write_xmp(&state, &path).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn set_marks(
    path: String,
    mark_in_ms: Option<i64>,
    mark_out_ms: Option<i64>,
    state: State<'_, Library>,
) -> Result<MediaRecord, String> {
    let mut record = state
        .set_marks(&path, mark_in_ms, mark_out_ms)
        .map_err(|err| err.to_string())?;
    services::hydrate_origins(&state, std::slice::from_mut(&mut record));
    services::attach_sidecars(&mut record);
    Ok(record)
}

#[tauri::command]
pub fn export_subclip(path: String, destination: String, state: State<'_, Library>) -> Result<String, String> {
    services::export_subclip(&state, &path, Path::new(&destination)).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn rebuild_previews(state: State<'_, Library>, app: AppHandle) -> Result<(), String> {
    let _ = state.clear_all_thumbnails();
    spawn_catalog_jobs_with(Library::clone(&*state), app, true);
    Ok(())
}

#[tauri::command]
pub fn ffmpeg_status() -> bool {
    services::ffmpeg_available()
}

#[tauri::command]
pub fn write_bytes(path: String, bytes: Vec<u8>) -> Result<(), String> {
    let file = Path::new(&path);
    if !file.is_absolute()
        || file
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err("Export path must be an absolute path without '..'.".into());
    }
    let ext = file
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "tif" | "tiff") {
        return Err(format!("Unsupported export file type: .{ext}"));
    }
    if let Some(parent) = file.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    std::fs::write(file, bytes).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn entitlement(state: State<'_, Library>) -> Result<services::Entitlement, String> {
    Ok(services::entitlement(&state))
}

#[tauri::command]
pub async fn license_activate(
    key: String,
    state: State<'_, Library>,
) -> Result<services::Entitlement, String> {
    let library = Library::clone(&*state);
    async_runtime::spawn_blocking(move || services::license_activate(&library, &key))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn license_validate(state: State<'_, Library>) -> Result<services::Entitlement, String> {
    let library = Library::clone(&*state);
    async_runtime::spawn_blocking(move || services::license_validate(&library))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn license_deactivate(state: State<'_, Library>) -> Result<services::Entitlement, String> {
    let library = Library::clone(&*state);
    async_runtime::spawn_blocking(move || services::license_deactivate(&library))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn check_for_update() -> Result<services::UpdateCheck, String> {
    async_runtime::spawn_blocking(services::check_for_update)
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn get_settings(state: State<'_, Library>) -> Result<services::Settings, String> {
    Ok(services::load_settings(&state))
}

#[tauri::command]
pub fn set_settings(
    settings: services::Settings,
    state: State<'_, Library>,
) -> Result<services::Settings, String> {
    let previous = services::load_settings(&state);
    let model_changed = previous.vision_model != settings.vision_model;
    let reload_engine = previous.use_gpu != settings.use_gpu || model_changed;
    let saved = services::save_settings(&state, settings)?;
    if model_changed {
        // Vectors from a different model are not comparable: drop them so the
        // catalog job re-embeds with the new model (as set_vision_model does).
        let _ = services::sync_model_signature(&state);
    }
    if reload_engine {
        // Rebuild the session so the GPU status reflects the new choice without
        // waiting for the next search or a restart.
        async_runtime::spawn_blocking(|| {
            let _ = services::warm_vision();
        });
    }
    Ok(saved)
}

/// One selectable on-device vision model, for the Preferences picker.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionModelInfo {
    pub id: String,
    pub label: String,
    pub dim: usize,
    pub download_mb: u32,
    pub active: bool,
}

#[tauri::command]
pub fn list_vision_models(state: State<'_, Library>) -> Vec<VisionModelInfo> {
    let active = services::load_settings(&state).vision_model;
    [services::FAST_MODEL, services::BEST_MODEL]
        .into_iter()
        .map(|spec| VisionModelInfo {
            id: spec.id.to_string(),
            label: spec.label.to_string(),
            dim: spec.dim,
            download_mb: spec.download_mb,
            active: spec.id == active,
        })
        .collect()
}

#[tauri::command]
pub fn set_vision_model(
    model: String,
    state: State<'_, Library>,
    app: AppHandle,
) -> Result<services::Settings, String> {
    let mut settings = services::load_settings(&state);
    settings.vision_model = model;
    let saved = services::save_settings(&state, settings)?;
    // A different model means the old vectors are not comparable: clear them and
    // re-embed in the background.
    let _ = services::sync_model_signature(&state);
    spawn_catalog_jobs(Library::clone(&*state), app);
    Ok(saved)
}

/// Snapshot of the vision pipeline, for the Preferences status line.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionStatus {
    pub model: String,
    pub dim: usize,
    pub gpu_supported: bool,
    pub gpu_requested: bool,
    /// `None` until the model has loaded; then true (CoreML) or false (CPU).
    pub gpu_active: Option<bool>,
    pub pending: usize,
}

#[tauri::command]
pub fn vision_status(state: State<'_, Library>) -> VisionStatus {
    let settings = services::load_settings(&state);
    let spec = services::spec_for(&settings.vision_model);
    let pending = state
        .pending_vision(spec.dim)
        .map(|rows| rows.len())
        .unwrap_or(0);
    VisionStatus {
        model: spec.id.to_string(),
        dim: spec.dim,
        gpu_supported: cfg!(target_vendor = "apple"),
        gpu_requested: settings.use_gpu,
        gpu_active: services::gpu_state(),
        pending,
    }
}

#[tauri::command]
pub fn backup_status(state: State<'_, Library>) -> Result<services::BackupStatus, String> {
    Ok(services::backup_status(&state))
}

#[tauri::command]
pub fn set_backup_destination(destination: String, state: State<'_, Library>) -> Result<(), String> {
    services::set_backup_destination(&state, &destination)
}

#[tauri::command]
pub fn save_backup_rule(
    fingerprint: String,
    label: String,
    enabled: bool,
    state: State<'_, Library>,
) -> Result<(), String> {
    state
        .upsert_backup_rule(&fingerprint, &label, enabled)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub fn remove_backup_rule(fingerprint: String, state: State<'_, Library>) -> Result<(), String> {
    state
        .delete_backup_rule(&fingerprint)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn run_backup(
    fingerprint: String,
    state: State<'_, Library>,
    app: AppHandle,
) -> Result<services::BackupReport, String> {
    let library = Library::clone(&*state);
    let progress_app = app.clone();
    async_runtime::spawn_blocking(move || {
        services::run_backup(&library, &fingerprint, |done, total, label| {
            emit_progress(&progress_app, "backup", done, total, label);
        })
    })
    .await
    .map_err(|err| err.to_string())?
}
