//! User settings stored in the local `app_state` table.
//!
//! These are read by the preview and vision workers, so anything the Rust side
//! needs must live here (frontend-only preferences stay in localStorage).

use crate::db::Library;
use serde::{Deserialize, Serialize};

const K_SETTINGS: &str = "settings.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Run the CLIP/face pass after an import.
    pub run_vision: bool,
    /// Write thumbnail/proxy previews after an import.
    pub generate_previews: bool,
    /// Longest edge of the saved still preview, in pixels (was 1280).
    pub preview_max_edge: u32,
    /// JPEG quality for previews, 60–95 (was 82).
    pub preview_jpeg_quality: u8,
    /// ONNX worker threads. `None` = auto (cores - 1, clamped 2–6).
    pub vision_threads: Option<usize>,
    /// Vision model tier: "fast" (SigLIP-base) or "best" (SigLIP-large).
    pub vision_model: String,
    /// Offload the vision model to the GPU (CoreML on Apple Silicon).
    pub use_gpu: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            run_vision: true,
            generate_previews: true,
            preview_max_edge: 1600,
            preview_jpeg_quality: 80,
            vision_threads: None,
            vision_model: "fast".into(),
            use_gpu: false,
        }
    }
}

impl Settings {
    fn sanitized(mut self) -> Self {
        self.preview_max_edge = self.preview_max_edge.clamp(720, 2560);
        self.preview_jpeg_quality = self.preview_jpeg_quality.clamp(60, 95);
        self.vision_threads = self.vision_threads.map(|threads| threads.clamp(1, 32));
        self.vision_model = if self.vision_model.eq_ignore_ascii_case("best") {
            "best".into()
        } else {
            "fast".into()
        };
        self
    }
}

/// Load the stored settings, falling back to defaults.
pub fn load(library: &Library) -> Settings {
    library
        .state_get(K_SETTINGS)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Settings>(&raw).ok())
        .unwrap_or_default()
        .sanitized()
}

/// Persist settings and return the sanitized result.
pub fn save(library: &Library, settings: Settings) -> Result<Settings, String> {
    let settings = settings.sanitized();
    let json = serde_json::to_string(&settings).map_err(|err| err.to_string())?;
    library
        .state_set(K_SETTINGS, &json)
        .map_err(|err| err.to_string())?;
    apply(&settings);
    Ok(settings)
}

/// Push the preview/vision knobs into the worker modules.
pub fn apply(settings: &Settings) {
    super::thumbs::apply_quality(settings.preview_max_edge, settings.preview_jpeg_quality);
    super::vision::apply_threads(settings.vision_threads);
    super::clip::set_active_model(super::clip::spec_for(&settings.vision_model));
    super::clip::apply_gpu(settings.use_gpu);
}
