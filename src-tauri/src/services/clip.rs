//! SigLIP-base (patch16-224) for tags and search. Runs on-device via ONNX.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Mutex, OnceLock};

use image::imageops::FilterType;
use image::RgbImage;
use ndarray::{Array2, Array4};
use ort::session::Session;
use ort::value::Tensor;
use tokenizers::tokenizer::TruncationParams;
use tokenizers::{PaddingDirection, PaddingParams, PaddingStrategy, Tokenizer, TruncationDirection};

use super::vocab::{concept_for_term, correct_term};
use crate::services::vision::VisionError;

/// A selectable on-device vision model. Both tiers share the SigLIP pipeline
/// (same ONNX I/O, 64-token text, and 0.5 mean/std), so only the weight files,
/// image size and embedding width differ.
pub struct VisionSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub signature: &'static str,
    pub dim: usize,
    pub context: usize,
    pub pad_id: u32,
    pub image_size: u32,
    pub mean: [f32; 3],
    pub std: [f32; 3],
    pub vision_file: &'static str,
    pub vision_url: &'static str,
    pub vision_sha256: &'static str,
    pub text_file: &'static str,
    pub text_url: &'static str,
    pub text_sha256: &'static str,
    pub tokenizer_file: &'static str,
    pub tokenizer_url: &'static str,
    pub tokenizer_sha256: &'static str,
    pub download_mb: u32,
}

pub const FAST_MODEL: VisionSpec = VisionSpec {
    id: "fast",
    label: "Fast",
    signature: "siglip-base-patch16-224",
    dim: 768,
    context: 64,
    pad_id: 1,
    image_size: 224,
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    vision_file: "siglip-base-vision.onnx",
    vision_url: "https://huggingface.co/Xenova/siglip-base-patch16-224/resolve/main/onnx/vision_model_quantized.onnx",
    vision_sha256: "ef14a954f3d57e1806666432bd9785004c1dc27100aa260eee0cb0f10a5de058",
    text_file: "siglip-base-text.onnx",
    text_url: "https://huggingface.co/Xenova/siglip-base-patch16-224/resolve/main/onnx/text_model_quantized.onnx",
    text_sha256: "ad0329b1f35acc66d8953ff2559ce358da8eb0a7011794cf951523d63a4dbce2",
    tokenizer_file: "siglip-base-tokenizer.json",
    tokenizer_url: "https://huggingface.co/Xenova/siglip-base-patch16-224/resolve/main/tokenizer.json",
    tokenizer_sha256: "4a17c975210be5ab4c36b47d8dae4eefb866dbfb1e676e394aad85dc30a3ae08",
    download_mb: 210,
};

pub const BEST_MODEL: VisionSpec = VisionSpec {
    id: "best",
    label: "Best",
    signature: "siglip-large-patch16-256",
    dim: 1024,
    context: 64,
    pad_id: 1,
    image_size: 256,
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    vision_file: "siglip-large-vision.onnx",
    vision_url: "https://huggingface.co/Xenova/siglip-large-patch16-256/resolve/main/onnx/vision_model_quantized.onnx",
    vision_sha256: "ee8476f5e7565ab8ee31b6ff7c2f6311582cf08157e91c178b3feb58657d874f",
    text_file: "siglip-large-text.onnx",
    text_url: "https://huggingface.co/Xenova/siglip-large-patch16-256/resolve/main/onnx/text_model_quantized.onnx",
    text_sha256: "4e3a2cea7ef54a9a45505cd2e6528362d033befac4eee726d6385687f78beb4c",
    tokenizer_file: "siglip-large-tokenizer.json",
    tokenizer_url: "https://huggingface.co/Xenova/siglip-large-patch16-256/resolve/main/tokenizer.json",
    tokenizer_sha256: "798a8118466a62b99c98fc111134d76b0905f92debc0536d2602aa5bd97c0ab9",
    download_mb: 640,
};

/// Resolve a stored model id ("fast" | "best") to its spec.
pub fn spec_for(id: &str) -> &'static VisionSpec {
    if id.eq_ignore_ascii_case("best") {
        &BEST_MODEL
    } else {
        &FAST_MODEL
    }
}

static ACTIVE: Mutex<&'static VisionSpec> = Mutex::new(&FAST_MODEL);

pub fn set_active_model(spec: &'static VisionSpec) {
    if let Ok(mut guard) = ACTIVE.lock() {
        *guard = spec;
    }
}

pub fn active_model() -> &'static VisionSpec {
    ACTIVE.lock().map(|guard| *guard).unwrap_or(&FAST_MODEL)
}

const TAG_TEMPERATURE: f32 = 100.0;

pub struct Clip {
    vision: Session,
    text: Session,
    vision_in: String,
    vision_out: String,
    text_in: String,
    text_out: String,
    tokenizer: Tokenizer,
    bank: Vec<TagVec>,
}

struct TagVec {
    kind: &'static str,
    label: &'static str,
    vector: Vec<f32>,
}

pub struct ClipTag {
    pub kind: &'static str,
    pub label: String,
    pub score: f32,
}

static SHARED: Mutex<Option<(usize, &'static str, bool, Clip)>> = Mutex::new(None);
static MODELS_DIR: OnceLock<PathBuf> = OnceLock::new();
static GPU: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 0 = not measured yet, 1 = loaded with CoreML, 2 = fell back to CPU.
static GPU_STATE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

pub fn set_models_dir(dir: PathBuf) {
    let _ = MODELS_DIR.set(dir);
}

/// Whether the active session loaded with GPU acceleration. `None` = not
/// measured yet (the model has not finished loading), so the UI can say
/// "checking" instead of wrongly claiming GPU is unavailable.
pub fn gpu_state() -> Option<bool> {
    match GPU_STATE.load(Ordering::Relaxed) {
        1 => Some(true),
        2 => Some(false),
        _ => None,
    }
}

/// Toggle GPU offload (CoreML on Apple Silicon). The engine reloads when it
/// changes; an unsupported provider falls back to CPU per-session.
pub fn apply_gpu(enabled: bool) {
    // GPU offload is macOS-only (CoreML); elsewhere report it unavailable so
    // the UI stays honest.
    #[cfg(target_vendor = "apple")]
    {
        GPU.store(enabled, Ordering::Relaxed);
        // Re-measure on the next load so the status reflects the new choice.
        GPU_STATE.store(0, Ordering::Relaxed);
    }
    #[cfg(not(target_vendor = "apple"))]
    {
        let _ = enabled;
        GPU.store(false, Ordering::Relaxed);
        GPU_STATE.store(2, Ordering::Relaxed);
    }
}

fn gpu_enabled() -> bool {
    GPU.load(Ordering::Relaxed)
}

pub fn with_engine<T>(
    threads: usize,
    op: impl FnOnce(&mut Clip) -> Result<T, VisionError>,
) -> Result<T, VisionError> {
    let model = active_model();
    let gpu = gpu_enabled();
    let mut guard = SHARED.lock().unwrap_or_else(|err| err.into_inner());
    if guard
        .as_ref()
        .is_none_or(|(current_threads, current_id, current_gpu, _)| {
            *current_threads != threads || *current_id != model.id || *current_gpu != gpu
        })
    {
        *guard = Some((threads, model.id, gpu, load(threads)?));
    }
    op(&mut guard.as_mut().expect("clip engine").3)
}

pub fn load(threads: usize) -> Result<Clip, VisionError> {
    let spec = active_model();
    ensure_file(spec.vision_file, spec.vision_url, spec.vision_sha256)?;
    ensure_file(spec.text_file, spec.text_url, spec.text_sha256)?;
    ensure_file(spec.tokenizer_file, spec.tokenizer_url, spec.tokenizer_sha256)?;
    let environment = environment()?;
    let vision = session(environment, spec.vision_file, threads)?;
    let text = session(environment, spec.text_file, threads)?;
    let tokenizer = load_tokenizer()?;
    let mut clip = Clip {
        vision_in: tensor_name(&vision, true, &["pixel_values"]),
        vision_out: tensor_name(&vision, false, &["pooler_output"]),
        text_in: tensor_name(&text, true, &["input_ids"]),
        text_out: tensor_name(&text, false, &["pooler_output"]),
        vision,
        text,
        tokenizer,
        bank: Vec::new(),
    };
    clip.bank = clip.build_bank()?;
    Ok(clip)
}

impl Clip {
    pub fn encode_image(&mut self, image: &RgbImage) -> Result<Vec<f32>, VisionError> {
        let sized = clip_resize(image);
        let tensor = Tensor::from_array(nchw(&sized))?;
        let outputs = self
            .vision
            .run(ort::inputs![self.vision_in.as_str() => tensor])?;
        let (_shape, data) = outputs[self.vision_out.as_str()].try_extract_tensor::<f32>()?;
        Ok(normalized(data))
    }

    pub fn encode_text(&mut self, text: &str) -> Result<Vec<f32>, VisionError> {
        let ids = self.tokenize(text)?;
        let context = active_model().context;
        let array = Array2::from_shape_vec((1, context), ids).map_err(|err| {
            VisionError::Decode(format!("clip text tensor: {err}"))
        })?;
        let tensor = Tensor::from_array(array)?;
        let outputs = self.text.run(ort::inputs![self.text_in.as_str() => tensor])?;
        let (_shape, data) = outputs[self.text_out.as_str()].try_extract_tensor::<f32>()?;
        Ok(normalized(data))
    }

    pub fn query_vector(&mut self, query: &str) -> Result<Vec<f32>, VisionError> {
        let rewritten = rewrite_query(query);
        let mut vectors = vec![self.encode_text(query)?];
        if rewritten != query {
            vectors.push(self.encode_text(&rewritten)?);
        }
        vectors.push(self.encode_text(&format!("a photo of {rewritten}"))?);
        if let Some(concept) = concept_for_term(&rewritten)
            && concept != rewritten
        {
            vectors.push(self.encode_text(&format!("a photo of {concept}"))?);
        }
        average_normalized(&vectors)
    }

    pub fn tags_for(&self, image: &[f32]) -> Vec<ClipTag> {
        if self.bank.is_empty() {
            return Vec::new();
        }
        let mut scored: Vec<(usize, f32)> = self
            .bank
            .iter()
            .enumerate()
            .map(|(index, tag)| (index, cosine(image, &tag.vector)))
            .collect();
        let logits: Vec<f32> = scored
            .iter()
            .map(|(_, score)| score * TAG_TEMPERATURE)
            .collect();
        let probs = softmax(&logits);
        scored.sort_by(|left, right| right.1.partial_cmp(&left.1).unwrap_or(std::cmp::Ordering::Equal));
        let mut tags = Vec::new();
        for (index, score) in scored {
            let prob = probs[index];
            if tags.len() >= 8 && score < 0.24 && prob < 0.035 {
                continue;
            }
            if score < 0.21 && prob < 0.02 {
                continue;
            }
            let item = &self.bank[index];
            tags.push(ClipTag {
                kind: item.kind,
                label: item.label.to_string(),
                score: score.clamp(0.0, 1.0),
            });
            if tags.len() == 24 {
                break;
            }
        }
        tags
    }

    fn tokenize(&self, text: &str) -> Result<Vec<i64>, VisionError> {
        let encoding = self
            .tokenizer
            .encode(text, true)
            .map_err(|err| VisionError::Decode(format!("clip tokenizer: {err}")))?;
        let (context, pad_id) = {
            let spec = active_model();
            (spec.context, spec.pad_id)
        };
        let mut ids: Vec<i64> = encoding.get_ids().iter().map(|id| i64::from(*id)).collect();
        ids.truncate(context);
        while ids.len() < context {
            ids.push(i64::from(pad_id));
        }
        Ok(ids)
    }

    fn build_bank(&mut self) -> Result<Vec<TagVec>, VisionError> {
        let mut bank = Vec::with_capacity(PHOTO_TAGS.len());
        for (kind, label) in PHOTO_TAGS {
            // SigLIP scores raw label text best (trained with a sigmoid
            // per-label head, not contrastive caption templates).
            let vector = self.encode_text(label)?;
            bank.push(TagVec {
                kind,
                label,
                vector,
            });
        }
        Ok(bank)
    }
}

pub fn rewrite_query(query: &str) -> String {
    query
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(correct_term)
        .collect::<Vec<_>>()
        .join(" ")
}

fn load_tokenizer() -> Result<Tokenizer, VisionError> {
    let spec = active_model();
    let path = model_path(spec.tokenizer_file);
    let mut tokenizer = Tokenizer::from_file(&path).map_err(|err| {
        VisionError::Decode(format!("clip tokenizer {}: {err}", path.display()))
    })?;
    let _ = tokenizer.with_padding(Some(PaddingParams {
        strategy: PaddingStrategy::Fixed(spec.context),
        direction: PaddingDirection::Right,
        pad_to_multiple_of: None,
        pad_id: spec.pad_id,
        pad_type_id: 0,
        pad_token: "</s>".into(),
    }));
    let _ = tokenizer.with_truncation(Some(TruncationParams {
        max_length: spec.context,
        stride: 0,
        strategy: tokenizers::TruncationStrategy::LongestFirst,
        direction: TruncationDirection::Right,
    }));
    Ok(tokenizer)
}

fn clip_resize(image: &RgbImage) -> RgbImage {
    // SigLIP resizes straight to a square (no centre crop).
    let size = active_model().image_size;
    image::imageops::resize(image, size, size, FilterType::CatmullRom)
}

fn nchw(image: &RgbImage) -> Array4<f32> {
    let spec = active_model();
    let size = spec.image_size as usize;
    let mut tensor = Array4::<f32>::zeros((1, 3, size, size));
    for y in 0..size {
        for x in 0..size {
            let pixel = image.get_pixel(x as u32, y as u32);
            for channel in 0..3 {
                tensor[[0, channel, y, x]] =
                    (pixel[channel] as f32 / 255.0 - spec.mean[channel]) / spec.std[channel];
            }
        }
    }
    tensor
}

fn normalized(values: &[f32]) -> Vec<f32> {
    let mut out = values.to_vec();
    let norm = out.iter().map(|value| value * value).sum::<f32>().sqrt();
    if norm > 0.0 {
        for value in &mut out {
            *value /= norm;
        }
    }
    out
}

fn average_normalized(vectors: &[Vec<f32>]) -> Result<Vec<f32>, VisionError> {
    let dim = vectors.first().map(Vec::len).unwrap_or(0);
    if dim == 0 {
        return Err(VisionError::Decode("empty clip query".into()));
    }
    let mut acc = vec![0.0; dim];
    for vector in vectors {
        for (slot, value) in acc.iter_mut().zip(vector) {
            *slot += *value;
        }
    }
    Ok(normalized(&acc))
}

pub fn cosine(left: &[f32], right: &[f32]) -> f32 {
    let mut dot = 0.0;
    for (a, b) in left.iter().zip(right) {
        dot += a * b;
    }
    dot
}

fn softmax(logits: &[f32]) -> Vec<f32> {
    let max = logits.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let mut out: Vec<f32> = logits.iter().map(|value| (value - max).exp()).collect();
    let sum: f32 = out.iter().sum();
    if sum > 0.0 {
        for value in &mut out {
            *value /= sum;
        }
    }
    out
}

fn tensor_name(session: &Session, input: bool, preferred: &[&str]) -> String {
    let names: Vec<String> = if input {
        session.inputs().iter().map(|item| item.name().to_string()).collect()
    } else {
        session.outputs().iter().map(|item| item.name().to_string()).collect()
    };
    for want in preferred {
        if names.iter().any(|name| name == want) {
            return (*want).to_string();
        }
    }
    names
        .into_iter()
        .next()
        .unwrap_or_else(|| if input { "input".into() } else { "output".into() })
}

fn environment() -> Result<&'static ort::environment::Environment, VisionError> {
    static ENV: OnceLock<ort::environment::Environment> = OnceLock::new();
    static LOCK: Mutex<()> = Mutex::new(());
    if let Some(existing) = ENV.get() {
        return Ok(existing);
    }
    let _guard = LOCK.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(existing) = ENV.get() {
        return Ok(existing);
    }
    let built = ort::init().with_name("shelf-clip").build()?;
    let _ = ENV.set(built);
    Ok(ENV.get().expect("clip environment"))
}

fn session(
    environment: &ort::environment::Environment,
    file_name: &str,
    threads: usize,
) -> Result<Session, VisionError> {
    let path = model_path(file_name);
    if !path.is_file() {
        return Err(VisionError::MissingModel(path.display().to_string()));
    }
    let want_gpu = gpu_enabled();
    match build_session(environment, &path, threads, want_gpu) {
        Ok(session) => {
            if want_gpu {
                GPU_STATE.store(1, Ordering::Relaxed);
            }
            Ok(session)
        }
        Err(error) => {
            if want_gpu {
                eprintln!("shelf index: GPU offload unavailable ({error}); falling back to CPU");
                GPU_STATE.store(2, Ordering::Relaxed);
                build_session(environment, &path, threads, false).map_err(VisionError::from)
            } else {
                Err(error.into())
            }
        }
    }
}

fn build_session(
    environment: &ort::environment::Environment,
    path: &Path,
    threads: usize,
    use_gpu: bool,
) -> Result<Session, ort::Error> {
    let builder = Session::builder(environment)?.with_intra_threads(threads)?;
    #[cfg(target_vendor = "apple")]
    let builder = if use_gpu {
        // NeuralNetwork (not MLProgram): MLProgram fails to compile the
        // quantized vision graph on macOS (MLModel error -14), NeuralNetwork
        // loads it fine and still runs on the Neural Engine / GPU.
        builder.with_execution_providers([ort::ep::CoreML::default()
            .with_model_format(ort::ep::coreml::ModelFormat::NeuralNetwork)
            .build()])?
    } else {
        builder
    };
    #[cfg(not(target_vendor = "apple"))]
    let _ = use_gpu;
    let mut builder = builder;
    builder.commit_from_file(path)
}

fn model_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(dir) = MODELS_DIR.get() {
        dirs.push(dir.clone());
    }
    if let Ok(dir) = std::env::var("SHELF_MODELS") {
        dirs.push(PathBuf::from(dir));
    }
    dirs.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("models"));
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        for relative in ["models", "resources/models", "../Resources/models", "../resources/models"] {
            dirs.push(dir.join(relative));
        }
    }
    dirs
}

fn model_path(file_name: &str) -> PathBuf {
    model_dirs()
        .into_iter()
        .map(|dir| dir.join(file_name))
        .find(|path| path.is_file())
        .unwrap_or_else(|| writable_models_dir().join(file_name))
}

fn writable_models_dir() -> PathBuf {
    if let Some(dir) = MODELS_DIR.get() {
        let _ = std::fs::create_dir_all(dir);
        return dir.clone();
    }
    if let Ok(dir) = std::env::var("SHELF_MODELS") {
        let path = PathBuf::from(dir);
        let _ = std::fs::create_dir_all(&path);
        return path;
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("models")
}

fn ensure_file(file_name: &str, url: &str, expected_sha256: &str) -> Result<PathBuf, VisionError> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};

    let dest = model_path(file_name);
    if dest.is_file() && dest.metadata().map(|meta| meta.len() > 1_000).unwrap_or(false) {
        return Ok(dest);
    }
    let dest = writable_models_dir().join(file_name);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|err| VisionError::Decode(err.to_string()))?;
    }
    eprintln!("shelf index: downloading {file_name}");
    let tmp = dest.with_file_name(format!("{file_name}.{}.part", std::process::id()));
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(20))
        .timeout_read(std::time::Duration::from_secs(120))
        .build();
    let response = agent
        .get(url)
        .call()
        .map_err(|err| VisionError::Decode(format!("download {file_name}: {err}")))?;
    let expected_len = response
        .header("Content-Length")
        .and_then(|value| value.parse::<u64>().ok());
    let mut reader = response.into_reader();
    let downloaded = (|| -> std::io::Result<(u64, String)> {
        let mut file = std::fs::File::create(&tmp)?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0_u8; 64 * 1024];
        let mut total = 0u64;
        loop {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n])?;
            hasher.update(&buf[..n]);
            total += n as u64;
        }
        let digest: String = hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Ok((total, digest))
    })();
    let (bytes_written, digest) = match downloaded {
        Ok(res) => res,
        Err(err) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(VisionError::Decode(err.to_string()));
        }
    };
    if bytes_written <= 1_000 || expected_len.is_some_and(|want| bytes_written != want) {
        let _ = std::fs::remove_file(&tmp);
        return Err(VisionError::Decode(format!(
            "download {file_name}: incomplete transfer ({bytes_written} bytes)"
        )));
    }
    if !digest.eq_ignore_ascii_case(expected_sha256) {
        let _ = std::fs::remove_file(&tmp);
        return Err(VisionError::Decode(format!(
            "download {file_name}: SHA-256 mismatch (got {digest})"
        )));
    }
    if let Err(err) = super::replace_file(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(VisionError::Decode(err.to_string()));
    }
    Ok(dest)
}

const PHOTO_TAGS: &[(&str, &str)] = &[
    ("pet", "dog"),
    ("pet", "puppy"),
    ("pet", "cat"),
    ("pet", "kitten"),
    ("wildlife", "bird"),
    ("wildlife", "eagle"),
    ("wildlife", "horse"),
    ("wildlife", "wildlife"),
    ("wildlife", "deer"),
    ("wildlife", "fox"),
    ("wildlife", "lion"),
    ("wildlife", "tiger"),
    ("wildlife", "bear"),
    ("wildlife", "elephant"),
    ("wildlife", "whale"),
    ("wildlife", "fish"),
    ("object", "person"),
    ("object", "portrait"),
    ("object", "people"),
    ("object", "child"),
    ("object", "crowd"),
    ("scene", "beach"),
    ("scene", "ocean"),
    ("scene", "sea"),
    ("scene", "coast"),
    ("scene", "lake"),
    ("scene", "river"),
    ("scene", "waterfall"),
    ("scene", "water"),
    ("scene", "mountain"),
    ("scene", "forest"),
    ("scene", "jungle"),
    ("scene", "desert"),
    ("scene", "snow"),
    ("scene", "ice"),
    ("scene", "glacier"),
    ("scene", "sky"),
    ("scene", "clouds"),
    ("scene", "sunset"),
    ("scene", "sunrise"),
    ("scene", "night"),
    ("scene", "stars"),
    ("scene", "moon"),
    ("scene", "flower"),
    ("scene", "field"),
    ("scene", "canyon"),
    ("scene", "island"),
    ("scene", "city"),
    ("scene", "street"),
    ("object", "architecture"),
    ("object", "building"),
    ("object", "church"),
    ("object", "bridge"),
    ("object", "house"),
    ("object", "interior"),
    ("object", "car"),
    ("object", "vehicle"),
    ("object", "motorcycle"),
    ("object", "bicycle"),
    ("object", "train"),
    ("object", "airplane"),
    ("object", "boat"),
    ("object", "ship"),
    ("scene", "drone"),
    ("scene", "aerial"),
    ("object", "food"),
    ("object", "coffee"),
    ("object", "wine"),
    ("object", "guitar"),
    ("object", "piano"),
    ("object", "camera"),
    ("object", "wedding"),
    ("object", "concert"),
    ("object", "soccer"),
    ("object", "basketball"),
    ("scene", "surfing"),
    ("scene", "skiing"),
    ("scene", "underwater"),
    ("scene", "macro"),
    ("scene", "landscape"),
    ("object", "lighthouse"),
    ("object", "golden retriever"),
    ("object", "labrador"),
    ("object", "german shepherd"),
    ("object", "border collie"),
    ("pet", "husky"),
    ("wildlife", "owl"),
    ("wildlife", "penguin"),
    ("wildlife", "dolphin"),
    ("wildlife", "kangaroo"),
    ("wildlife", "koala"),
    ("wildlife", "giraffe"),
    ("wildlife", "zebra"),
    ("wildlife", "wolf"),
    ("wildlife", "squirrel"),
    ("wildlife", "rabbit"),
    ("scene", "fog"),
    ("scene", "rain"),
    ("scene", "storm"),
    ("scene", "rainbow"),
    ("scene", "lightning"),
    ("scene", "fireworks"),
    ("scene", "aurora"),
    ("scene", "milky way"),
    ("scene", "golden hour"),
    ("scene", "blue hour"),
    ("scene", "cliff"),
    ("scene", "valley"),
    ("scene", "vineyard"),
    ("scene", "farm"),
    ("scene", "meadow"),
    ("scene", "park"),
    ("scene", "garden"),
    ("scene", "cave"),
    ("scene", "volcano"),
    ("scene", "harbor"),
    ("scene", "pier"),
    ("object", "skyscraper"),
    ("object", "castle"),
    ("object", "temple"),
    ("object", "stadium"),
    ("object", "airport"),
    ("object", "kitchen"),
    ("object", "bedroom"),
    ("object", "office"),
    ("object", "studio"),
    ("object", "product"),
    ("object", "still life"),
    ("object", "jewelry"),
    ("object", "watch"),
    ("object", "phone"),
    ("object", "computer"),
    ("object", "book"),
    ("object", "cake"),
    ("object", "pizza"),
    ("object", "sushi"),
    ("object", "bread"),
    ("object", "fruit"),
    ("object", "wine glass"),
    ("object", "cocktail"),
    ("scene", "birthday"),
    ("scene", "festival"),
    ("scene", "market"),
    ("scene", "cafe"),
    ("scene", "restaurant"),
    ("object", "baby"),
    ("object", "family"),
    ("object", "couple"),
    ("scene", "hiking"),
    ("scene", "camping"),
    ("scene", "fishing"),
    ("scene", "running"),
    ("scene", "swimming"),
    ("scene", "yoga"),
    ("scene", "tennis"),
    ("scene", "golf"),
    ("object", "helicopter"),
    ("object", "truck"),
    ("object", "bus"),
    ("object", "scooter"),
    ("scene", "bokeh"),
    ("scene", "black and white"),
    ("scene", "silhouette"),
    ("scene", "reflection"),
    ("scene", "long exposure"),
    ("wildlife", "crocodile"),
    ("wildlife", "alligator"),
    ("wildlife", "snake"),
    ("wildlife", "lizard"),
    ("wildlife", "turtle"),
    ("wildlife", "seal"),
    ("wildlife", "otter"),
    ("wildlife", "monkey"),
    ("wildlife", "panda"),
    ("wildlife", "leopard"),
    ("wildlife", "cheetah"),
    ("wildlife", "rhinoceros"),
    ("wildlife", "hippopotamus"),
    ("wildlife", "camel"),
    ("wildlife", "shark"),
    ("wildlife", "octopus"),
    ("wildlife", "jellyfish"),
    ("wildlife", "crab"),
    ("wildlife", "starfish"),
    ("wildlife", "butterfly"),
    ("wildlife", "bee"),
    ("wildlife", "spider"),
    ("wildlife", "flamingo"),
    ("wildlife", "pelican"),
    ("wildlife", "swan"),
    ("wildlife", "duck"),
    ("wildlife", "parrot"),
    ("wildlife", "peacock"),
    ("wildlife", "goat"),
    ("wildlife", "cow"),
    ("wildlife", "sheep"),
    ("wildlife", "horse riding"),
    ("object", "surfboard"),
    ("object", "skateboard"),
    ("object", "snowboard"),
    ("object", "tent"),
    ("object", "backpack"),
    ("object", "telescope"),
    ("object", "tram"),
    ("object", "ferry"),
    ("object", "tractor"),
    ("object", "van"),
    ("object", "windmill"),
    ("object", "barn"),
    ("object", "statue"),
    ("object", "fountain"),
    ("object", "mural"),
    ("object", "graffiti"),
    ("scene", "campfire"),
    ("scene", "picnic"),
    ("scene", "party"),
    ("scene", "graduation"),
    ("scene", "swimming pool"),
    ("scene", "reef"),
    ("scene", "lagoon"),
    ("scene", "rainforest"),
    ("scene", "creek"),
    ("scene", "outback"),
    ("scene", "marina"),
    ("scene", "jetty"),
    ("scene", "boardwalk"),
    ("scene", "orchard"),
    ("scene", "trail"),
    ("scene", "road"),
    ("scene", "highway"),
    ("scene", "autumn"),
    ("scene", "wildflowers"),
    ("scene", "smoke"),
    ("scene", "haze"),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenizer_encodes_within_the_siglip_context() {
        let spec = active_model();
        ensure_file(spec.tokenizer_file, spec.tokenizer_url, spec.tokenizer_sha256).unwrap();
        let tok = load_tokenizer().unwrap();
        let ids = tok.encode("a photo of a dog", true).unwrap();
        assert!(!ids.get_ids().is_empty());
        assert!(ids.get_ids().len() <= spec.context);
        assert!(ids.get_ids().iter().all(|id| *id < 32_000));
    }

    #[test]
    #[ignore = "CoreML capability probe; run manually with --ignored"]
    fn probe_coreml_variants() {
        use ort::ep::coreml::ModelFormat;
        let spec = &FAST_MODEL;
        ensure_file(spec.vision_file, spec.vision_url, spec.vision_sha256).unwrap();
        ensure_file(spec.text_file, spec.text_url, spec.text_sha256).unwrap();
        let environment = environment().unwrap();
        for file in [spec.vision_file, spec.text_file] {
            let path = model_path(file);
            for (label, format, static_shapes) in [
                ("mlprogram", ModelFormat::MLProgram, false),
                ("neuralnetwork", ModelFormat::NeuralNetwork, false),
                ("mlprogram+static", ModelFormat::MLProgram, true),
                ("neuralnetwork+static", ModelFormat::NeuralNetwork, true),
            ] {
                let run = || -> Result<Session, ort::Error> {
                    let provider = ort::ep::CoreML::default()
                        .with_model_format(format)
                        .with_static_input_shapes(static_shapes)
                        .build();
                    let builder = Session::builder(environment)?.with_intra_threads(2)?;
                    builder.with_execution_providers([provider])?.commit_from_file(&path)
                };
                match run() {
                    Ok(_) => eprintln!("CORE-PROBE {file} {label}: OK"),
                    Err(err) => eprintln!("CORE-PROBE {file} {label}: FAIL {err}"),
                }
            }
        }
    }
}
