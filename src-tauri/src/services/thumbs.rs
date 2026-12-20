//! Grid posters, 720p stills, and a 3 fps web-playable video proxy.
//!
//! Stills and RAW embedded JPEGs are scaled in-process. Video posters come
//! from one ffmpeg frame. The lightbox paints the 720p JPEG immediately; a
//! H.264 MP4 next to it is what the webview can actually play while the
//! original disk is unplugged. Work stays off the UI thread; see
//! `generate_missing_thumbnails`.

use crate::db::Library;
use crate::models::{MediaKind, MediaRecord, ThumbnailReady};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ExtendedColorType, RgbImage};
use jpeg_decoder::{Decoder, PixelFormat};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use super::pool::{catalog_threads, map_unordered, video_proxy_threads};

const MAX_EDGE: u32 = 480;
const PROXY_EDGE: u32 = 1280;

use std::sync::atomic::{AtomicU32, AtomicU8};

/// Runtime-overridable preview quality, set from user settings.
static PROXY_EDGE_SETTING: AtomicU32 = AtomicU32::new(PROXY_EDGE);
static JPEG_QUALITY_SETTING: AtomicU8 = AtomicU8::new(82);

fn proxy_edge() -> u32 {
    PROXY_EDGE_SETTING.load(Ordering::Relaxed)
}

fn jpeg_quality() -> u8 {
    JPEG_QUALITY_SETTING.load(Ordering::Relaxed)
}

/// Apply user preview-quality settings (edge px, JPEG quality).
pub fn apply_quality(proxy_edge_value: u32, jpeg_quality_value: u8) {
    PROXY_EDGE_SETTING.store(proxy_edge_value.clamp(720, 2560), Ordering::Relaxed);
    JPEG_QUALITY_SETTING.store(jpeg_quality_value.clamp(60, 95), Ordering::Relaxed);
}
const MAX_SOURCE: u64 = 80 * 1024 * 1024;
const MIN_EMBEDDED: usize = 2 * 1024;
static FRAME_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
pub enum ThumbError {
    Io(String),
    Decode(String),
    Empty,
}

impl std::fmt::Display for ThumbError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(message) | Self::Decode(message) => formatter.write_str(message),
            Self::Empty => formatter.write_str("no preview in this file"),
        }
    }
}

pub fn thumbnail_dir(library: &Library) -> PathBuf {
    library
        .database_path()
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("thumbnails")
}

#[cfg(test)]
/// Write a JPEG preview for each file that does not have one yet.
pub fn generate_missing_thumbnails_with<F, E>(library: &Library, progress: F, emit: E) -> Vec<ThumbnailReady>
where
    F: FnMut(usize, usize),
    E: FnMut(&ThumbnailReady),
{
    generate_previews(library, progress, emit, false)
}

pub fn generate_previews<F, E>(
    library: &Library,
    mut progress: F,
    mut emit: E,
    force: bool,
) -> Vec<ThumbnailReady>
where
    F: FnMut(usize, usize),
    E: FnMut(&ThumbnailReady),
{
    let Ok(media) = library.list_media() else {
        progress(0, 0);
        return Vec::new();
    };
    let directory = thumbnail_dir(library);
    if std::fs::create_dir_all(&directory).is_err() {
        progress(0, 0);
        return Vec::new();
    }

    let ffmpeg = ffmpeg_available();
    let pending: Vec<_> = media
        .into_iter()
        .filter(|record| {
            if record.content_hash.is_none() {
                return false;
            }
            if !Path::new(crate::models::catalog_path(&record.file_path)).is_file() {
                return false;
            }
            if record.media_kind == MediaKind::Video && !ffmpeg {
                return false;
            }
            force || preview_incomplete(record.thumbnail_path.as_deref(), record.media_kind)
        })
        .collect();
    let jobs: Vec<PreviewJob> = pending
        .into_iter()
        .filter_map(|record| {
            let hash = record.content_hash.clone()?;
            Some(PreviewJob {
                record,
                destination: directory.join(format!("{hash}.jpg")),
            })
        })
        .collect();
    let video_jobs = jobs
        .iter()
        .filter(|job| job.record.media_kind == MediaKind::Video)
        .count();
    let total = jobs.len() + video_jobs;
    let workers = catalog_threads();
    eprintln!(
        "shelf index: writing {total} previews on {workers} workers ({} logical cores)",
        std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1)
    );
    progress(0, total);

    let mut ready = Vec::new();
    let mut done = 0;
    for item in map_unordered(jobs, workers, move |job| {
        if super::catalog_control::canceled() {
            return None;
        }
        super::catalog_control::wait_if_paused();
        if super::catalog_control::canceled() {
            return None;
        }
        build_still_preview(job, force)
    }) {
        if super::catalog_control::canceled() {
            break;
        }
        done += 1;
        progress(done, total);
        let Some(item) = item else {
            continue;
        };
        if library
            .set_thumbnail(&item.file_path, &item.thumbnail_path)
            .is_err()
        {
            continue;
        }
        emit(&item);
        ready.push(item);
    }

    let videos: Vec<ThumbnailReady> = ready
        .iter()
        .filter(|item| item.media_kind == MediaKind::Video && (force || item.play_path.is_none()))
        .cloned()
        .collect();
    if !videos.is_empty() && !super::catalog_control::canceled() {
        let proxy_workers = video_proxy_threads();
        eprintln!(
            "shelf index: writing {} video proxies on {proxy_workers} workers",
            videos.len()
        );
        for item in map_unordered(videos, proxy_workers, |item| {
            if super::catalog_control::canceled() {
                return item;
            }
            super::catalog_control::wait_if_paused();
            if super::catalog_control::canceled() {
                return item;
            }
            finish_video_proxy(item)
        }) {
            if super::catalog_control::canceled() {
                break;
            }
            done += 1;
            progress(done, total);
            if item.play_path.is_some() {
                emit(&item);
            }
            if let Some(existing) = ready.iter_mut().find(|row| row.id == item.id) {
                *existing = item;
            }
        }
    }
    ready
}

struct PreviewJob {
    record: MediaRecord,
    destination: PathBuf,
}

fn build_still_preview(job: PreviewJob, force: bool) -> Option<ThumbnailReady> {
    let PreviewJob { record, destination } = job;
    if let Err(error) = write_thumbnail_with_force(
        Path::new(crate::models::catalog_path(&record.file_path)),
        &destination,
        force,
    ) {
        eprintln!("shelf index: preview failed for {}: {error}", record.file_path);
        return None;
    }
    if !valid_jpeg(&destination) {
        return None;
    }
    let (proxy, play) = sidecar_ready(&destination);
    Some(ThumbnailReady {
        id: record.id,
        file_path: record.file_path,
        thumbnail_path: destination.to_string_lossy().into_owned(),
        proxy_path: proxy,
        play_path: play,
        media_kind: record.media_kind,
    })
}

fn finish_video_proxy(mut item: ThumbnailReady) -> ThumbnailReady {
    let dest = play_path(Path::new(&item.thumbnail_path));
    if let Err(error) = write_playable(Path::new(crate::models::catalog_path(&item.file_path)), &dest) {
        eprintln!("shelf index: playback proxy failed for {}: {error}", item.file_path);
    }
    item.play_path = existing_file(&dest);
    item
}

pub fn attach_sidecars(record: &mut MediaRecord) {
    let Some(thumb) = record.thumbnail_path.as_deref() else {
        return;
    };
    let (proxy, play) = sidecar_ready(Path::new(thumb));
    record.proxy_path = proxy;
    record.play_path = play;
}

/// Attach `.720.jpg` / `.1080.jpg` / `.play.mp4` sidecars for a full catalog listing
/// using one `read_dir` per preview directory instead of 3 `stat()` syscalls per row.
pub fn attach_sidecars_batch(records: &mut [MediaRecord]) {
    use std::collections::{HashMap, HashSet};
    use std::ffi::OsString;
    let mut dirs: HashMap<PathBuf, HashSet<OsString>> = HashMap::new();
    for record in records.iter() {
        let Some(thumb) = record.thumbnail_path.as_deref() else {
            continue;
        };
        let parent = Path::new(thumb).parent().unwrap_or_else(|| Path::new("."));
        if dirs.contains_key(parent) {
            continue;
        }
        let entries = std::fs::read_dir(parent)
            .ok()
            .map(|iter| iter.flatten().map(|entry| entry.file_name()).collect())
            .unwrap_or_default();
        dirs.insert(parent.to_path_buf(), entries);
    }
    for record in records {
        let Some(thumb) = record.thumbnail_path.as_deref() else {
            continue;
        };
        let thumb_path = Path::new(thumb);
        let parent = thumb_path.parent().unwrap_or_else(|| Path::new("."));
        let Some(entries) = dirs.get(parent) else {
            continue;
        };
        let stem = thumb_path.file_stem().unwrap_or_default().to_string_lossy();
        let p720 = OsString::from(format!("{stem}.720.jpg"));
        let p1080 = OsString::from(format!("{stem}.1080.jpg"));
        let play = OsString::from(format!("{stem}.play.mp4"));
        record.proxy_path = if entries.contains(&p720) {
            Some(parent.join(p720).to_string_lossy().into_owned())
        } else if entries.contains(&p1080) {
            Some(parent.join(p1080).to_string_lossy().into_owned())
        } else {
            None
        };
        record.play_path = if entries.contains(&play) {
            Some(parent.join(play).to_string_lossy().into_owned())
        } else {
            None
        };
    }
}

fn sidecar_ready(thumb: &Path) -> (Option<String>, Option<String>) {
    let proxy = existing_file(&proxy_path(thumb)).or_else(|| existing_file(&legacy_proxy_path(thumb)));
    (proxy, existing_file(&play_path(thumb)))
}

fn existing_file(path: &Path) -> Option<String> {
    path.is_file().then(|| path.to_string_lossy().into_owned())
}

pub fn proxy_path(thumbnail: &Path) -> PathBuf {
    let stem = thumbnail.file_stem().unwrap_or_default().to_string_lossy();
    thumbnail.with_file_name(format!("{stem}.720.jpg"))
}

fn legacy_proxy_path(thumbnail: &Path) -> PathBuf {
    let stem = thumbnail.file_stem().unwrap_or_default().to_string_lossy();
    thumbnail.with_file_name(format!("{stem}.1080.jpg"))
}

pub fn play_path(thumbnail: &Path) -> PathBuf {
    let stem = thumbnail.file_stem().unwrap_or_default().to_string_lossy();
    thumbnail.with_file_name(format!("{stem}.play.mp4"))
}

#[cfg(test)]
pub fn write_thumbnail(source: &Path, destination: &Path) -> Result<(), ThumbError> {
    write_thumbnail_with_force(source, destination, false)
}

pub fn write_thumbnail_with_force(source: &Path, destination: &Path, force: bool) -> Result<(), ThumbError> {
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent).map_err(|err| ThumbError::Io(err.to_string()))?;
    }
    let need_thumb = force || !valid_jpeg(destination);
    let need_proxy = force || !valid_jpeg(&proxy_path(destination));
    if need_thumb || need_proxy {
        let image = trim_preview(decode_preview(source)?);
        if need_proxy {
            save_fitted(&image, proxy_edge(), &proxy_path(destination))?;
        }
        if need_thumb {
            save_fitted(&image, MAX_EDGE, destination)?;
        }
    }
    if !valid_jpeg(destination) {
        return Err(ThumbError::Empty);
    }
    Ok(())
}

fn preview_incomplete(thumbnail: Option<&str>, kind: MediaKind) -> bool {
    let Some(path) = thumbnail else {
        return true;
    };
    let thumb = Path::new(path);
    if !thumb.is_file() || (!proxy_path(thumb).is_file() && !legacy_proxy_path(thumb).is_file()) {
        return true;
    }
    kind == MediaKind::Video && !play_path(thumb).is_file()
}

fn save_fitted(image: &DynamicImage, edge: u32, destination: &Path) -> Result<(), ThumbError> {
    if image.width() <= edge && image.height() <= edge {
        return save_jpeg(image, destination);
    }
    let long = image.width().max(image.height());
    let fitted = if long > edge.saturating_mul(3) {
        image
            .resize(edge.saturating_mul(2), edge.saturating_mul(2), FilterType::Nearest)
            .resize(edge, edge, FilterType::Triangle)
    } else {
        image.resize(edge, edge, FilterType::Triangle)
    };
    save_jpeg(&fitted, destination)
}

fn save_jpeg(image: &DynamicImage, destination: &Path) -> Result<(), ThumbError> {
    // Unique temp per write so two rows sharing a content hash cannot
    // interleave bytes into the same temp file.
    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);
    let unique = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = destination.with_extension(format!("part{unique}.jpg"));
    let write_res = (|| {
        let mut file = File::create(&tmp).map_err(|err| ThumbError::Io(err.to_string()))?;
        let rgb = image.to_rgb8();
        let mut encoder = JpegEncoder::new_with_quality(&mut file, jpeg_quality());
        encoder
            .encode(rgb.as_raw(), rgb.width(), rgb.height(), ExtendedColorType::Rgb8)
            .map_err(|err| ThumbError::Decode(err.to_string()))
    })();
    if let Err(error) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    if let Err(error) = super::replace_file(&tmp, destination) {
        let _ = std::fs::remove_file(&tmp);
        return Err(ThumbError::Io(error.to_string()));
    }
    Ok(())
}

fn valid_jpeg(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if meta.len() <= 100 {
        return false;
    }
    let mut header = [0_u8; 2];
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    file.read_exact(&mut header).is_ok() && header == [0xff, 0xd8]
}

pub fn decode_preview(source: &Path) -> Result<DynamicImage, ThumbError> {
    let kind = source
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if is_video(&kind) {
        return grab_video_frame(source);
    }
    if matches!(kind.as_str(), "jpg" | "jpeg" | "png" | "gif" | "bmp") {
        return decode_still(source);
    }
    if let Some(embedded) = extract_largest_jpeg(source)
        && let Ok(image) = image::load_from_memory(&embedded)
    {
        return Ok(image);
    }
    grab_video_frame(source)
}

fn decode_still(source: &Path) -> Result<DynamicImage, ThumbError> {
    if let Ok(image) = decode_jpeg_preview(source) {
        return Ok(image);
    }
    if let Ok(image) = image::open(source) {
        return Ok(image);
    }
    let embedded = extract_largest_jpeg(source).ok_or_else(|| {
        ThumbError::Decode(format!("could not decode {}", source.display()))
    })?;
    image::load_from_memory(&embedded).map_err(|err| ThumbError::Decode(err.to_string()))
}

fn decode_jpeg_preview(source: &Path) -> Result<DynamicImage, ThumbError> {
    let file = File::open(source).map_err(|err| ThumbError::Io(err.to_string()))?;
    let mut decoder = Decoder::new(BufReader::with_capacity(256 * 1024, file));
    decoder
        .read_info()
        .map_err(|err| ThumbError::Decode(err.to_string()))?;
    if let Some(info) = decoder.info() {
        let long = info.width.max(info.height);
        let scale = if long >= 8000 {
            8
        } else if long >= 4000 {
            4
        } else if long >= 2400 {
            2
        } else {
            1
        };
        if scale > 1 {
            decoder
                .scale(1, scale)
                .map_err(|err| ThumbError::Decode(err.to_string()))?;
        }
    }
    let pixels = decoder
        .decode()
        .map_err(|err| ThumbError::Decode(err.to_string()))?;
    let info = decoder
        .info()
        .ok_or_else(|| ThumbError::Decode("jpeg had no size".into()))?;
    let image = match info.pixel_format {
        PixelFormat::RGB24 => RgbImage::from_raw(info.width as u32, info.height as u32, pixels)
            .map(DynamicImage::ImageRgb8),
        PixelFormat::L8 => image::GrayImage::from_raw(info.width as u32, info.height as u32, pixels)
            .map(DynamicImage::ImageLuma8),
        PixelFormat::CMYK32 | PixelFormat::L16 => None,
    };
    let image = image.ok_or_else(|| ThumbError::Decode("could not pack jpeg pixels".into()))?;
    Ok(image)
}

fn trim_preview(image: DynamicImage) -> DynamicImage {
    let rgb = image.to_rgb8();
    let pad = right_padding_columns(&rgb);
    if pad == 0 {
        return DynamicImage::ImageRgb8(rgb);
    }
    let width = rgb.width().saturating_sub(pad).max(1);
    DynamicImage::ImageRgb8(image::imageops::crop_imm(&rgb, 0, 0, width, rgb.height()).to_image())
}

fn right_padding_columns(image: &RgbImage) -> u32 {
    let width = image.width();
    let height = image.height();
    if width < 24 || height < 8 {
        return 0;
    }
    let max_pad = 16.min(width.saturating_sub(8));
    let mut pad = 0;
    for delta in 1..=max_pad {
        let x = width - delta;
        if !column_looks_like_jpeg_padding(image, x) {
            break;
        }
        pad = delta;
    }
    if pad < 2 {
        0
    } else {
        pad
    }
}

fn column_looks_like_jpeg_padding(image: &RgbImage, x: u32) -> bool {
    let height = image.height();
    let step = (height / 32).max(1);
    let mut samples = 0.0;
    let mut chroma = 0.0;
    let mut spread_min: f32 = 255.0;
    let mut spread_max: f32 = 0.0;
    let mut green_push = 0.0;
    for y in (0..height).step_by(step as usize) {
        let pixel = image.get_pixel(x, y);
        let red = pixel[0] as f32;
        let green = pixel[1] as f32;
        let blue = pixel[2] as f32;
        let luma = (red + green + blue) / 3.0;
        chroma += (red - green).abs() + (green - blue).abs() + (blue - red).abs();
        green_push += green - red.max(blue);
        spread_min = spread_min.min(luma);
        spread_max = spread_max.max(luma);
        samples += 1.0;
    }
    if samples < 1.0 {
        return false;
    }
    chroma /= samples;
    green_push /= samples;
    let spread = spread_max - spread_min;
    (chroma > 170.0 && spread < 18.0) || (green_push > 100.0 && spread < 20.0)
}

fn is_video(kind: &str) -> bool {
    matches!(kind, "mp4" | "mov" | "m4v" | "mkv" | "avi" | "webm")
}

pub fn ffmpeg_available() -> bool {
    ffmpeg_bin().is_some()
}

pub fn ffmpeg_bin() -> Option<PathBuf> {
    static BIN: OnceLock<Option<PathBuf>> = OnceLock::new();
    BIN.get_or_init(|| {
        let candidates = [
            "ffmpeg",
            "ffmpeg.exe",
            "/usr/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/opt/homebrew/bin/ffmpeg",
            "/snap/bin/ffmpeg",
            "/opt/ffmpeg/bin/ffmpeg",
        ];
        for candidate in candidates {
            let path = PathBuf::from(candidate);
            if ffmpeg_runs(&path) {
                return Some(path);
            }
        }
        eprintln!("shelf index: install ffmpeg to build video posters and playback proxies");
        None
    })
    .clone()
}

fn ffmpeg_cpu_threads() -> usize {
    catalog_threads().div_ceil(video_proxy_threads()).max(1)
}

fn ffmpeg_runs(bin: &Path) -> bool {
    Command::new(bin)
        .arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn grab_video_frame(source: &Path) -> Result<DynamicImage, ThumbError> {
    let bin = ffmpeg_bin().ok_or_else(|| ThumbError::Decode("ffmpeg is not installed".into()))?;
    let out = std::env::temp_dir().join(format!(
        "shelf-frame-{}-{}.jpg",
        std::process::id(),
        FRAME_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    for seek in ["0.4", "0"] {
        if grab_at(&bin, source, seek, &out) {
            let image = image::open(&out).map_err(|err| ThumbError::Decode(err.to_string()));
            let _ = std::fs::remove_file(&out);
            return image;
        }
    }
    let _ = std::fs::remove_file(&out);
    Err(ThumbError::Empty)
}

fn grab_at(bin: &Path, source: &Path, seek: &str, out: &Path) -> bool {
    // GoPro HEVC files carry a non-zero edit list. Seeking before `-i` then
    // writes zero frames, so the poster never appears. Output seeking, with
    // the edit list ignored, still gets a frame. `-hwaccel none` keeps older
    // Intel Macs on the software HEVC decoder (they have no HEVC hardware).
    let attempts: [&[&str]; 2] = [
        &["-ss", seek, "-i"],
        &["-i"],
    ];
    for (index, prefix) in attempts.iter().enumerate() {
        let mut command = Command::new(bin);
        command.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-y",
            "-hwaccel",
            "none",
            "-ignore_editlist",
            "1",
        ]);
        command.args(*prefix).arg(source);
        if index == 1 {
            command.args(["-ss", seek]);
        }
        command.args(["-frames:v", "1", "-q:v", "3"]).arg(out);
        if ffmpeg_ok(&mut command) && jpeg_file(out) {
            return true;
        }
        let _ = std::fs::remove_file(out);
    }
    false
}

pub fn write_playable(source: &Path, destination: &Path) -> Result<(), ThumbError> {
    static PLAY_TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);
    let bin = ffmpeg_bin().ok_or_else(|| ThumbError::Decode("ffmpeg is not installed".into()))?;
    let unique = PLAY_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = destination.with_extension(format!("part{unique}.mp4"));
    // Prefer hardware decode + encode (VideoToolbox on macOS) so 4K HEVC clips
    // transcode quickly; fall back to software if the GPU path is unavailable.
    let mut plans: Vec<(VideoEncoder, bool)> = Vec::new();
    #[cfg(target_os = "macos")]
    {
        plans.push((VideoEncoder::VideoToolbox, true));
        plans.push((VideoEncoder::VideoToolbox, false));
    }
    plans.push((VideoEncoder::X264, false));
    for (encoder, hardware) in plans {
        if transcode(&bin, source, &tmp, encoder, hardware) && mp4_file(&tmp) {
            if let Err(err) = super::replace_file(&tmp, destination) {
                let _ = std::fs::remove_file(&tmp);
                return Err(ThumbError::Io(err.to_string()));
            }
            return Ok(());
        }
        let _ = std::fs::remove_file(&tmp);
    }
    Err(ThumbError::Decode("could not write a playable mp4".into()))
}

#[derive(Clone, Copy)]
enum VideoEncoder {
    VideoToolbox,
    X264,
}

fn transcode(bin: &Path, source: &Path, destination: &Path, encoder: VideoEncoder, hardware: bool) -> bool {
    let threads = ffmpeg_cpu_threads().to_string();
    let mut command = Command::new(bin);
    command.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-y",
    ]);
    // Hardware decode where available (macOS VideoToolbox) so 4K clips do not
    // pin the CPU; software decode is the fallback.
    if hardware {
        command.args(["-hwaccel", "videotoolbox"]);
    } else {
        command.args(["-hwaccel", "none"]);
    }
    command.args(["-ignore_editlist", "1", "-i"]);
    command.arg(source).args([
        "-map",
        "0:v:0",
        "-vf",
        "fps=3,scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p",
        "-an",
        "-threads",
        &threads,
        "-pix_fmt",
        "yuv420p",
    ]);
    match encoder {
        VideoEncoder::VideoToolbox => {
            command.args([
                "-c:v",
                "h264_videotoolbox",
                "-b:v",
                "2500k",
                "-allow_sw",
                "1",
                "-profile:v",
                "main",
            ]);
        }
        VideoEncoder::X264 => {
            command.args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-profile:v", "main"]);
        }
    }
    command.args(["-movflags", "+faststart", "-tag:v", "avc1"]).arg(destination);
    ffmpeg_ok(&mut command)
}

fn ffmpeg_ok(command: &mut Command) -> bool {
    let output = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output();
    match output {
        Ok(output) if output.status.success() => true,
        Ok(output) => {
            let err = String::from_utf8_lossy(&output.stderr);
            let tail: String = err.chars().rev().take(400).collect::<String>().chars().rev().collect();
            if !tail.trim().is_empty() {
                eprintln!("shelf index: ffmpeg: {}", tail.trim());
            }
            false
        }
        Err(error) => {
            eprintln!("shelf index: ffmpeg: {error}");
            false
        }
    }
}

fn jpeg_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.len() > 100)
}

fn mp4_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.len() > 500)
}

pub fn extract_largest_jpeg(path: &Path) -> Option<Vec<u8>> {
    let bytes = read_capped(path).ok()?;
    largest_jpeg(&bytes)
}

pub(crate) fn find_jpeg_end(bytes: &[u8], start: usize) -> Option<usize> {
    if start + 3 >= bytes.len() || bytes[start] != 0xff || bytes[start + 1] != 0xd8 {
        return None;
    }
    // If real JPEG markers follow SOI, walk segment lengths to skip embedded EXIF
    // thumbnails inside APP1/APP2 before scanning for EOI after SOS.
    if bytes[start + 2] == 0xff && bytes[start + 3] != 0x00 && bytes[start + 3] != 0xd8 {
        let mut pos = start + 2;
        while pos + 1 < bytes.len() {
            if bytes[pos] != 0xff {
                break;
            }
            while pos < bytes.len() && bytes[pos] == 0xff {
                pos += 1;
            }
            if pos >= bytes.len() {
                return None;
            }
            let marker = bytes[pos];
            pos += 1;
            if marker == 0xd9 {
                return Some(pos);
            }
            if marker == 0x01 || (0xd0..=0xd8).contains(&marker) {
                continue;
            }
            if pos + 1 >= bytes.len() {
                return None;
            }
            let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
            if seg_len < 2 || pos + seg_len > bytes.len() {
                break;
            }
            pos += seg_len;
            if marker == 0xda {
                // Entropy-coded scan data: find unstuffed 0xFF 0xD9 EOI.
                while pos + 1 < bytes.len() {
                    if bytes[pos] == 0xff {
                        let next = bytes[pos + 1];
                        if next == 0xd9 {
                            return Some(pos + 2);
                        }
                        if next == 0x00 || (0xd0..=0xd7).contains(&next) {
                            pos += 2;
                            continue;
                        }
                    }
                    pos += 1;
                }
                return None;
            }
        }
    }
    let mut end = start + 2;
    while end + 1 < bytes.len() {
        if bytes[end] == 0xff && bytes[end + 1] == 0xd9 {
            return Some(end + 2);
        }
        end += 1;
    }
    None
}

fn largest_jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut best: Option<Vec<u8>> = None;
    let mut index = 0;
    while index + 1 < bytes.len() {
        if bytes[index] != 0xff || bytes[index + 1] != 0xd8 {
            index += 1;
            continue;
        }
        let Some(end) = find_jpeg_end(bytes, index) else {
            index += 2;
            continue;
        };
        let slice = &bytes[index..end];
        if slice.len() >= MIN_EMBEDDED && best.as_ref().is_none_or(|current| slice.len() > current.len()) {
            best = Some(slice.to_vec());
        }
        index = end;
    }
    best
}

fn read_capped(path: &Path) -> std::io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    if len <= MAX_SOURCE {
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        return Ok(bytes);
    }
    let mut head = Vec::with_capacity(24 * 1024 * 1024);
    file.by_ref().take(24 * 1024 * 1024).read_to_end(&mut head)?;
    file.seek(SeekFrom::End(-8 * 1024 * 1024))?;
    let mut tail = Vec::new();
    file.read_to_end(&mut tail)?;
    head.extend(tail);
    Ok(head)
}

pub fn probe_video(source: &Path) -> Option<crate::models::VideoProbe> {
    let bin = ffprobe_bin()?;
    let output = Command::new(bin)
        .args([
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
        ])
        .arg(source)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let duration_ms = json
        .pointer("/format/duration")
        .and_then(|value| value.as_str())
        .and_then(|raw| raw.parse::<f64>().ok())
        .map(|seconds| (seconds * 1000.0) as i64);
    let stream = json
        .get("streams")
        .and_then(|value| value.as_array())
        .and_then(|streams| {
            streams
                .iter()
                .find(|stream| stream.get("codec_type").and_then(|kind| kind.as_str()) == Some("video"))
        });
    let codec = stream
        .and_then(|stream| stream.get("codec_name"))
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let fps_milli = stream
        .and_then(|stream| stream.get("avg_frame_rate"))
        .and_then(|value| value.as_str())
        .and_then(parse_rate_milli);
    Some(crate::models::VideoProbe {
        duration_ms,
        fps_milli,
        codec,
    })
}

fn parse_rate_milli(value: &str) -> Option<i64> {
    let (num, den) = value.split_once('/').unwrap_or((value, "1"));
    let num: f64 = num.parse().ok()?;
    let den: f64 = den.parse().ok()?;
    if den == 0.0 {
        return None;
    }
    Some(((num / den) * 1000.0) as i64)
}

fn ffprobe_bin() -> Option<PathBuf> {
    let ffmpeg = ffmpeg_bin()?;
    let name = if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" };
    let sibling = ffmpeg.with_file_name(name);
    if sibling.is_file() || ffmpeg_runs(&sibling) {
        return Some(sibling);
    }
    let candidates = ["ffprobe", "ffprobe.exe", "/usr/bin/ffprobe", "/usr/local/bin/ffprobe", "/opt/homebrew/bin/ffprobe"];
    candidates
        .into_iter()
        .map(PathBuf::from)
        .find(|path| ffmpeg_runs(path))
}

pub fn write_subclip(source: &Path, dest: &Path, start_ms: i64, end_ms: Option<i64>) -> Result<(), ThumbError> {
    let bin = ffmpeg_bin().ok_or_else(|| ThumbError::Decode("ffmpeg is not installed".into()))?;
    let clamped_start = start_ms.max(0);
    if let Some(end) = end_ms
        && end <= clamped_start
    {
        return Err(ThumbError::Decode("mark-out must be after mark-in".into()));
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|err| ThumbError::Io(err.to_string()))?;
    }
    let start = format!("{}", clamped_start as f64 / 1000.0);
    let mut command = Command::new(bin);
    command
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", &start, "-i"])
        .arg(source);
    if let Some(end) = end_ms {
        let duration = (end - clamped_start) as f64 / 1000.0;
        command.args(["-t", &format!("{duration}")]);
    }
    let status = command
        .args(["-c", "copy"])
        .arg(dest)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|err| ThumbError::Io(err.to_string()))?;
    if !status.success() || !dest.is_file() {
        return Err(ThumbError::Decode("could not write the subclip".into()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageFormat;

    #[test]
    fn largest_embedded_jpeg_is_chosen() {
        let mut jpeg = vec![0xff, 0xd8];
        jpeg.extend(std::iter::repeat(0x11).take(MIN_EMBEDDED));
        jpeg.extend_from_slice(&[0xff, 0xd9]);
        let mut bytes = b"header".to_vec();
        bytes.extend_from_slice(&jpeg);
        bytes.extend_from_slice(b"tail");
        let found = largest_jpeg(&bytes).expect("jpeg");
        assert!(found.starts_with(&[0xff, 0xd8]));
        assert!(found.ends_with(&[0xff, 0xd9]));
        assert!(found.len() > MIN_EMBEDDED);
    }

    #[test]
    fn jpeg_file_becomes_a_jpeg_thumbnail() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("frame.jpg");
        let picture = image::RgbImage::from_pixel(16, 12, image::Rgb([32, 96, 140]));
        picture.save_with_format(&source, ImageFormat::Jpeg).unwrap();
        let destination = dir.path().join("thumbs").join("frame.jpg");
        write_thumbnail(&source, &destination).unwrap();
        let written = std::fs::read(&destination).unwrap();
        assert!(written.starts_with(&[0xff, 0xd8]));
        assert!(written.len() > 100);
        let proxy = std::fs::read(proxy_path(&destination)).unwrap();
        assert!(proxy.starts_with(&[0xff, 0xd8]));
        assert!(proxy.len() > 100);
        assert!(!play_path(&destination).is_file());
    }

    #[test]
    fn ffmpeg_writes_a_poster_and_a_proxy_for_mp4() {
        if !ffmpeg_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("clip.mp4");
        let status = Command::new("ffmpeg")
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=0x206080:s=640x360:d=1",
                "-frames:v",
                "12",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&source)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "ffmpeg could not write a sample clip");
        let destination = dir.path().join("thumbs").join("clip.jpg");
        write_thumbnail(&source, &destination).unwrap();
        assert!(std::fs::read(&destination).unwrap().starts_with(&[0xff, 0xd8]));
        assert!(std::fs::read(proxy_path(&destination)).unwrap().starts_with(&[0xff, 0xd8]));
        write_playable(&source, &play_path(&destination)).unwrap();
        let play = std::fs::read(play_path(&destination)).unwrap();
        assert!(play.len() > 500);
    }

    #[test]
    fn a_video_without_a_decodable_frame_does_not_panic() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("clip.mov");
        std::fs::write(&source, b"not a movie").unwrap();
        let destination = dir.path().join("thumbs").join("clip.jpg");
        assert!(write_thumbnail(&source, &destination).is_err());
    }

    #[test]
    fn raw_thumbnail_comes_from_the_embedded_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let inner = dir.path().join("inner.jpg");
        let mut picture = image::RgbImage::new(640, 480);
        for (x, y, pixel) in picture.enumerate_pixels_mut() {
            *pixel = image::Rgb([(x % 255) as u8, (y % 255) as u8, 80]);
        }
        picture.save_with_format(&inner, ImageFormat::Jpeg).unwrap();
        let jpeg = std::fs::read(&inner).unwrap();
        assert!(jpeg.len() >= MIN_EMBEDDED, "embedded preview {} bytes", jpeg.len());
        let mut raw = b"ARW\0".to_vec();
        raw.extend(std::iter::repeat(0).take(4096));
        raw.extend_from_slice(&jpeg);
        let source = dir.path().join("frame.arw");
        std::fs::write(&source, &raw).unwrap();
        let destination = dir.path().join("thumbs").join("frame.jpg");
        write_thumbnail(&source, &destination).unwrap();
        assert!(std::fs::read(&destination).unwrap().starts_with(&[0xff, 0xd8]));
    }

    #[test]
    fn missing_previews_are_written_in_parallel() {
        let photos = tempfile::tempdir().unwrap();
        let database = tempfile::tempdir().unwrap();
        let library = crate::db::Library::open(database.path().join("library.sqlite")).unwrap();
        for index in 0..8 {
            let path = photos.path().join(format!("frame-{index}.jpg"));
            let picture = image::RgbImage::from_pixel(
                48,
                32,
                image::Rgb([20 + index as u8 * 10, 80, 140]),
            );
            picture.save_with_format(&path, ImageFormat::Jpeg).unwrap();
            library
                .upsert_media(crate::db::NewMedia {
                    file_path: path.to_str().unwrap(),
                    content_hash: &format!("hash-{index}"),
                    file_size: 12,
                    created_at: None,
                    modified_at: 10,
                    media_kind: MediaKind::Image,
                    exif_json: None,
                    captured_at: None,
                    volume_id: None,
                    relative_path: None,
                })
                .unwrap();
        }
        let ready = generate_missing_thumbnails_with(&library, |_, _| {}, |_| {});
        assert_eq!(ready.len(), 8);
        assert!(ready.iter().all(|item| Path::new(&item.thumbnail_path).is_file()));
        assert!(ready.iter().all(|item| item.proxy_path.is_some()));
    }

    #[test]
    fn neon_strip_on_the_right_is_cropped() {
        let mut frame = RgbImage::from_pixel(40, 24, image::Rgb([120, 122, 118]));
        for y in 0..24 {
            for x in 32..40 {
                frame.put_pixel(x, y, image::Rgb([0, 255, 40]));
            }
        }
        let trimmed = trim_preview(DynamicImage::ImageRgb8(frame)).to_rgb8();
        assert_eq!(trimmed.width(), 32, "width after crop {}", trimmed.width());
        assert_eq!(trimmed.get_pixel(31, 10), &image::Rgb([120, 122, 118]));
    }
}
