//! Serves cataloged local files to the webview over the `shelf://` protocol.
//!
//! `convertFileSrc(path, "shelf")` becomes `shelf://localhost/<urlencoded path>`
//! on Linux/macOS and `http://shelf.localhost/<urlencoded path>` on Windows.

use crate::db::Library;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tauri::http::{header, Request, Response, StatusCode, response::Builder};

/// Maximum bytes returned per HTTP Range chunk so large 4K videos stream without OOM.
const MAX_RANGE_CHUNK: u64 = 4 * 1024 * 1024;

pub fn handle(request: Request<Vec<u8>>, library: Option<&Library>) -> Response<Vec<u8>> {
    let origin = allowed_origin(&request);
    if request.method() == "OPTIONS" {
        return cors(Response::builder().status(StatusCode::NO_CONTENT), origin)
            .body(Vec::new())
            .unwrap_or_else(|_| empty(StatusCode::NO_CONTENT, origin));
    }
    let Some(path) = path_from_request(&request) else {
        return empty(StatusCode::BAD_REQUEST, origin);
    };
    if !path.is_file() {
        eprintln!("shelf media: missing {}", path.display());
        return empty(StatusCode::NOT_FOUND, origin);
    }
    if let Some(lib) = library
        && !lib.is_allowed_media_path(&path)
    {
        eprintln!("shelf media: blocked unindexed path {}", path.display());
        return empty(StatusCode::FORBIDDEN, origin);
    }
    match serve(&path, &request, origin) {
        Ok(response) => response,
        Err(error) => {
            eprintln!("shelf media: {} ({error})", path.display());
            empty(StatusCode::INTERNAL_SERVER_ERROR, origin)
        }
    }
}

fn path_from_request(request: &Request<Vec<u8>>) -> Option<PathBuf> {
    let raw = request.uri().path();
    let trimmed = raw.strip_prefix('/').unwrap_or(raw);
    let bytes = percent_decode(trimmed);
    if bytes.is_empty() {
        return None;
    }
    Some(bytes_to_path(bytes))
}

/// Decode percent-escapes to raw bytes so non-UTF-8 filenames survive the trip.
#[cfg(unix)]
fn bytes_to_path(bytes: Vec<u8>) -> PathBuf {
    use std::os::unix::ffi::OsStringExt;
    PathBuf::from(std::ffi::OsString::from_vec(bytes))
}

#[cfg(not(unix))]
fn bytes_to_path(bytes: Vec<u8>) -> PathBuf {
    PathBuf::from(String::from_utf8_lossy(&bytes).into_owned())
}

fn serve(path: &Path, request: &Request<Vec<u8>>, origin: Option<&str>) -> std::io::Result<Response<Vec<u8>>> {
    let is_head = request.method() == "HEAD";
    if let Some(jpeg) = camera_preview_jpeg(path) {
        let len = jpeg.len().to_string();
        return Ok(cors(Response::builder().status(StatusCode::OK), origin)
            .header(header::CONTENT_TYPE, "image/jpeg")
            .header(header::ACCEPT_RANGES, "none")
            .header(header::CONTENT_LENGTH, len)
            .body(if is_head { Vec::new() } else { jpeg })
            .unwrap_or_else(|_| empty(StatusCode::OK, origin)));
    }
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let mime = mime_of(path);
    // Only video is streamed in bounded chunks. Images must be served whole:
    // a truncated response makes the webview paint the decoded top and leave a
    // grey band over the rest of the frame.
    let is_video = mime.starts_with("video/");
    if is_head {
        return Ok(cors(Response::builder().status(StatusCode::OK), origin)
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, len.to_string())
            .body(Vec::new())
            .unwrap_or_else(|_| empty(StatusCode::OK, origin)));
    }
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_range);
    if let Some((start, requested_end)) = range {
        if len == 0 || start >= len {
            return Ok(cors(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE), origin)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .body(Vec::new())
                .unwrap_or_else(|_| empty(StatusCode::RANGE_NOT_SATISFIABLE, origin)));
        }
        let chunk = if is_video { MAX_RANGE_CHUNK } else { len.max(1) };
        let max_end = start.saturating_add(chunk - 1).min(len - 1);
        let end = requested_end.unwrap_or(max_end).min(max_end);
        if start > end {
            return Ok(cors(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE), origin)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .body(Vec::new())
                .unwrap_or_else(|_| empty(StatusCode::RANGE_NOT_SATISFIABLE, origin)));
        }
        let take = (end - start + 1) as usize;
        file.seek(SeekFrom::Start(start))?;
        let mut body = vec![0_u8; take];
        file.read_exact(&mut body)?;
        return Ok(cors(Response::builder().status(StatusCode::PARTIAL_CONTENT), origin)
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            .header(header::CONTENT_LENGTH, take.to_string())
            .body(body)
            .unwrap_or_else(|_| empty(StatusCode::PARTIAL_CONTENT, origin)));
    }
    // No Range header: the client wants the whole resource, so return it whole.
    // Guard only against absurd sizes rather than truncating a normal file.
    const MAX_WHOLE: u64 = 256 * 1024 * 1024;
    if len > MAX_WHOLE {
        return Ok(empty(StatusCode::PAYLOAD_TOO_LARGE, origin));
    }
    let mut body = Vec::new();
    file.read_to_end(&mut body)?;
    Ok(cors(Response::builder().status(StatusCode::OK), origin)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, body.len().to_string())
        .body(body)
        .unwrap_or_else(|_| empty(StatusCode::OK, origin)))
}

fn parse_range(header: &str) -> Option<(u64, Option<u64>)> {
    let spec = header.strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start, end) = first.split_once('-')?;
    let start = start.parse().ok()?;
    let end = if end.is_empty() { None } else { Some(end.parse().ok()?) };
    Some((start, end))
}

fn camera_preview_jpeg(path: &Path) -> Option<Vec<u8>> {
    let kind = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(
        kind.as_str(),
        "raw" | "cr2" | "cr3" | "nef" | "arw" | "dng" | "orf" | "rw2" | "raf" | "pef" | "srw"
    ) {
        return None;
    }
    crate::services::extract_largest_jpeg(path)
}

fn mime_of(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}

fn allowed_origin(request: &Request<Vec<u8>>) -> Option<&str> {
    let origin = request.headers().get(header::ORIGIN)?.to_str().ok()?;
    match origin {
        "tauri://localhost"
        | "http://tauri.localhost"
        | "https://tauri.localhost"
        | "http://localhost:1420"
        | "http://127.0.0.1:1420" => Some(origin),
        _ => None,
    }
}

fn cors(builder: Builder, origin: Option<&str>) -> Builder {
    let builder = if let Some(origin) = origin {
        builder
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(header::VARY, "Origin")
    } else {
        builder
    };
    builder
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range, Content-Type")
}

fn empty(status: StatusCode, origin: Option<&str>) -> Response<Vec<u8>> {
    cors(Response::builder().status(status), origin)
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn percent_decode(input: &str) -> Vec<u8> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (from_hex(bytes[index + 1]), from_hex(bytes[index + 2])) {
                out.push((hi << 4) | lo);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    out
}

fn from_hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_a_linux_path() {
        let decoded = percent_decode("%2Fhome%2Fbryce%2Fclip.mp4");
        assert_eq!(decoded, b"/home/bryce/clip.mp4");
    }

    #[test]
    fn camera_raw_serves_the_embedded_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let jpeg_path = dir.path().join("inner.jpg");
        let picture = image::RgbImage::from_pixel(320, 240, image::Rgb([40, 80, 120]));
        picture.save_with_format(&jpeg_path, image::ImageFormat::Jpeg).unwrap();
        let jpeg = std::fs::read(&jpeg_path).unwrap();
        let mut raw = b"DNG\0".to_vec();
        raw.extend(std::iter::repeat(0).take(2048));
        raw.extend_from_slice(&jpeg);
        let source = dir.path().join("frame.dng");
        std::fs::write(&source, raw).unwrap();
        let preview = camera_preview_jpeg(&source).expect("embedded jpeg");
        assert!(preview.starts_with(&[0xff, 0xd8]));
        assert!(camera_preview_jpeg(&jpeg_path).is_none());
    }

    #[test]
    fn empty_file_range_returns_416_and_blocks_unindexed_paths() {
        let dir = tempfile::tempdir().unwrap();
        let library = Library::open(dir.path().join("library.sqlite")).unwrap();
        let zero = dir.path().join("empty.mp4");
        std::fs::write(&zero, b"").unwrap();
        let req = Request::builder()
            .uri(format!("shelf://localhost/{}", zero.to_string_lossy()))
            .header(header::RANGE, "bytes=0-")
            .body(Vec::new())
            .unwrap();
        let blocked = handle(req, Some(&library));
        assert_eq!(blocked.status(), StatusCode::FORBIDDEN);

        let req2 = Request::builder()
            .uri(format!("shelf://localhost/{}", zero.to_string_lossy()))
            .header(header::RANGE, "bytes=0-")
            .body(Vec::new())
            .unwrap();
        let res = handle(req2, None);
        assert_eq!(res.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    }

    #[test]
    fn a_large_image_is_served_whole_even_with_a_range_header() {
        let dir = tempfile::tempdir().unwrap();
        // Larger than the video chunk cap, so a naive cap would truncate it.
        let bytes = vec![0x11_u8; (MAX_RANGE_CHUNK + 4096) as usize];
        let image = dir.path().join("big.jpg");
        std::fs::write(&image, &bytes).unwrap();
        let req = Request::builder()
            .uri("shelf://localhost/big.jpg")
            .header(header::RANGE, "bytes=0-")
            .body(Vec::new())
            .unwrap();
        let res = serve(&image, &req, None).unwrap();
        assert_eq!(res.body().len(), bytes.len(), "image was truncated");
    }

    #[test]
    fn a_large_video_is_chunked() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = vec![0x22_u8; (MAX_RANGE_CHUNK + 4096) as usize];
        let video = dir.path().join("clip.mp4");
        std::fs::write(&video, &bytes).unwrap();
        let req = Request::builder()
            .uri("shelf://localhost/clip.mp4")
            .header(header::RANGE, "bytes=0-")
            .body(Vec::new())
            .unwrap();
        let res = serve(&video, &req, None).unwrap();
        assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(res.body().len() as u64, MAX_RANGE_CHUNK);
    }
}
