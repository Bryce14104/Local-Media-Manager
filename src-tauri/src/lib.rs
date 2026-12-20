//! Shelf desktop shell.
//!
//! Startup opens `library.sqlite` in the OS app-data directory and applies
//! `db/schema.sql`. The window then talks to the catalog through commands.

mod commands;
mod db;
mod media_protocol;
mod models;
mod services;

use db::Library;
use std::path::PathBuf;
use tauri::Manager;

/// True only for genuine SQLite corruption, so a transient open failure (locked
/// database, permissions, a full disk) does not quarantine the user's library.
fn is_corruption(error: &db::DbError) -> bool {
    match error {
        db::DbError::Sqlite(rusqlite::Error::SqliteFailure(ffi, _)) => matches!(
            ffi.code,
            rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
        ),
        _ => false,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .register_asynchronous_uri_scheme_protocol("shelf", |ctx, request, responder| {
            let library = ctx
                .app_handle()
                .try_state::<Library>()
                .map(|state| state.inner().clone());
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(media_protocol::handle(request, library.as_ref()));
            });
        })
        .setup(|app| {
            let directory = app.path().app_data_dir()?;
            services::set_entitlement_dir(directory.clone());
            let marker = directory.join("active-library.txt");
            let sqlite = std::fs::read_to_string(&marker)
                .ok()
                .map(|raw| PathBuf::from(raw.trim()))
                .filter(|path| path.is_file())
                .unwrap_or_else(|| directory.join("library.sqlite"));
            let library = {
                let fallback = directory.join("library.sqlite");
                match Library::open(&sqlite) {
                    Ok(library) => library,
                    Err(error) if is_corruption(&error) => {
                        eprintln!("shelf: library at {} is corrupt: {error}", sqlite.display());
                        let target = if sqlite == fallback { fallback.clone() } else { sqlite.clone() };
                        // Move the corrupt file and its WAL sidecars aside so a fresh one can open.
                        let stamp = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        let aside = directory.join(format!("library.corrupt-{stamp}.sqlite"));
                        let _ = std::fs::rename(&target, &aside);
                        for suffix in ["-wal", "-shm"] {
                            let sidecar = PathBuf::from(format!("{}{suffix}", target.display()));
                            if sidecar.exists() {
                                let _ = std::fs::rename(
                                    &sidecar,
                                    directory.join(format!("library.corrupt-{stamp}.sqlite{suffix}")),
                                );
                            }
                        }
                        eprintln!("shelf: moved the corrupt library to {}", aside.display());
                        Library::open(&fallback).map_err(|err| {
                            let boxed: Box<dyn std::error::Error> = Box::new(err);
                            boxed
                        })?
                    }
                    Err(error) => {
                        // A transient failure (locked, permissions, full disk) must
                        // not quarantine the user's data. Leave it in place.
                        eprintln!("shelf: could not open library at {}: {error}", sqlite.display());
                        if sqlite != fallback {
                            eprintln!("shelf: leaving it in place and opening the default library");
                            Library::open(&fallback).map_err(|err| {
                                let boxed: Box<dyn std::error::Error> = Box::new(err);
                                boxed
                            })?
                        } else {
                            let boxed: Box<dyn std::error::Error> = Box::new(error);
                            return Err(boxed);
                        }
                    }
                }
            };
            let cache = directory.join("models");
            std::fs::create_dir_all(&cache)?;
            if let Ok(resources) = app.path().resource_dir() {
                let bundled = resources.join("models");
                for name in ["tokenizer.json", "clip-vision.onnx", "clip-text.onnx"] {
                    let source = bundled.join(name);
                    let dest = cache.join(name);
                    if source.is_file() && !dest.is_file() {
                        let _ = std::fs::copy(&source, &dest);
                    }
                }
            }
            // Vision weights download here on first launch if they were not bundled.
            // Load them in the background so the window opens immediately.
            services::set_models_dir(cache);
            services::apply_settings(&services::load_settings(&library));
            // Different model since the stored vectors => drop them so the
            // catalog job re-embeds with the active model.
            let _ = services::sync_model_signature(&library);
            std::thread::spawn(move || {
                if let Err(error) = services::warm_vision() {
                    eprintln!("shelf index: vision unavailable: {error}");
                }
            });
            services::sync_volumes(&library);
            app.manage(library.clone());
            commands::spawn_catalog_jobs(library, app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::ai_search,
            commands::log_search,
            commands::library_summary,
            commands::list_media,
            commands::list_volumes,
            commands::list_watches,
            commands::rescan_watched,
            commands::scan_directory,
            commands::index_paths,
            commands::set_rating,
            commands::set_flags,
            commands::remove_media,
            commands::delete_media,
            commands::list_insights,
            commands::list_concepts,
            commands::read_media,
            commands::set_color,
            commands::set_rotation,
            commands::set_notes,
            commands::set_keywords,
            commands::list_albums,
            commands::create_album,
            commands::add_to_album,
            commands::album_media_ids,
            commands::rename_album,
            commands::delete_album,
            commands::remove_from_album,
            commands::reveal_path,
            commands::copy_originals,
            commands::copy_new_from_root,
            commands::download_originals,
            commands::export_media,
            commands::set_develop,
            commands::preview_import,
            commands::relink_folder,
            commands::library_health,
            commands::similar_to,
            commands::clone_virtual,
            commands::working_preview,
            commands::write_bytes,
            commands::pause_catalog,
            commands::stop_catalog,
            commands::eject_volume,
            commands::remove_volume,
            commands::export_travel_library,
            commands::open_library,
            commands::new_library,
            commands::write_xmp,
            commands::set_marks,
            commands::export_subclip,
            commands::rebuild_previews,
            commands::ffmpeg_status,
            commands::entitlement,
            commands::license_activate,
            commands::license_validate,
            commands::license_deactivate,
            commands::check_for_update,
            commands::get_settings,
            commands::set_settings,
            commands::list_vision_models,
            commands::set_vision_model,
            commands::vision_status,
            commands::backup_status,
            commands::set_backup_destination,
            commands::save_backup_rule,
            commands::remove_backup_rule,
            commands::run_backup,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shelf");
}
