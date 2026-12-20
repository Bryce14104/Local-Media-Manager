//! Identify the disk a file lives on so Shelf can keep previews after unplug.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedVolume {
    pub fingerprint: String,
    pub label: String,
    pub mount: String,
}

static CACHE: Mutex<Option<HashMap<String, DetectedVolume>>> = Mutex::new(None);

pub fn clear_cache() {
    if let Ok(mut guard) = CACHE.lock() {
        *guard = None;
    }
}

pub fn detect(path: &Path) -> DetectedVolume {
    let key_path = if path.is_dir() {
        path
    } else {
        path.parent().unwrap_or(path)
    };
    let key = key_path.to_string_lossy().into_owned();
    if let Ok(guard) = CACHE.lock()
        && let Some(cache) = guard.as_ref()
        && let Some(hit) = cache.get(&key)
    {
        return hit.clone();
    }
    let found = detect_uncached(path);
    if let Ok(mut guard) = CACHE.lock() {
        let cache = guard.get_or_insert_with(HashMap::new);
        cache.insert(key, found.clone());
    }
    found
}

pub fn relative_to(path: &Path, mount: &str) -> String {
    let mount_path = Path::new(mount);
    path.strip_prefix(mount_path)
        .map(|rel| rel.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| path.to_string_lossy().replace('\\', "/"))
}

pub fn join_mount(mount: &str, relative: &str) -> PathBuf {
    let rel = relative.replace('/', std::path::MAIN_SEPARATOR_STR);
    Path::new(mount).join(rel)
}

pub fn plug_hint(label: &str, mount: &str, online: bool) -> String {
    if online {
        format!("{label} is connected at {mount}")
    } else {
        format!("Plug in {label} (last seen as {mount}) to open the original")
    }
}

pub fn live_mounts() -> Vec<DetectedVolume> {
    let mut found = Vec::new();
    for root in candidate_roots() {
        if !root.is_dir() {
            continue;
        }
        let volume = detect(&root);
        if found.iter().any(|item: &DetectedVolume| item.fingerprint == volume.fingerprint) {
            continue;
        }
        found.push(volume);
    }
    found
}

fn candidate_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(windows)]
    {
        for letter in b'A'..=b'Z' {
            roots.push(PathBuf::from(format!("{}:\\", letter as char)));
        }
    }
    #[cfg(not(windows))]
    {
        roots.push(PathBuf::from("/"));
        for parent in ["/Volumes", "/media", "/mnt", "/run/media"] {
            let Ok(entries) = std::fs::read_dir(parent) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    roots.push(path.clone());
                    if parent != "/Volumes"
                        && let Ok(nested) = std::fs::read_dir(&path)
                    {
                        for child in nested.flatten() {
                            if child.path().is_dir() {
                                roots.push(child.path());
                            }
                        }
                    }
                }
            }
        }
    }
    roots
}

fn detect_uncached(path: &Path) -> DetectedVolume {
    let absolute = path
        .canonicalize()
        .unwrap_or_else(|_| path.to_path_buf());
    #[cfg(windows)]
    {
        return windows_volume(&absolute);
    }
    #[cfg(not(windows))]
    {
        unix_volume(&absolute)
    }
}

#[cfg(not(windows))]
fn unix_volume(path: &Path) -> DetectedVolume {
    let mount = unix_mount_root(path);
    let mount_str = mount.to_string_lossy().into_owned();
    let label = volume_label(&mount);
    let fingerprint = unix_fingerprint(&mount).unwrap_or_else(|| format!("path:{mount_str}"));
    DetectedVolume {
        fingerprint,
        label,
        mount: mount_str,
    }
}

#[cfg(not(windows))]
fn unix_mount_root(path: &Path) -> PathBuf {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = std::fs::metadata(path) else {
        return path.parent().unwrap_or(path).to_path_buf();
    };
    let device = meta.dev();
    let mut current = if path.is_file() {
        path.parent().unwrap_or(path).to_path_buf()
    } else {
        path.to_path_buf()
    };
    loop {
        let Some(parent) = current.parent() else {
            return current;
        };
        let Ok(parent_meta) = std::fs::metadata(parent) else {
            return current;
        };
        if parent_meta.dev() != device {
            return current;
        }
        current = parent.to_path_buf();
    }
}

#[cfg(not(windows))]
fn unix_fingerprint(mount: &Path) -> Option<String> {
    let mount_str = mount.to_string_lossy();
    if let Some(uuid) = linux_uuid(&mount_str) {
        return Some(format!("uuid:{uuid}"));
    }
    // macOS: use the real volume UUID. This is essential for removable media
    // (ExFAT/FAT SD cards store no birth time), where two cards with the same
    // name would otherwise share the mount-path fallback fingerprint.
    #[cfg(target_os = "macos")]
    if let Some(uuid) = macos_uuid(&mount_str) {
        return Some(format!("uuid:{uuid}"));
    }
    let created = std::fs::metadata(mount)
        .and_then(|meta| meta.created())
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Some(format!("mnt:{mount_str}:{created}"))
}

/// The volume UUID macOS reports for a mount point. Works on ExFAT/FAT, where
/// `std::fs::metadata(..).created()` returns nothing.
#[cfg(target_os = "macos")]
fn macos_uuid(mount: &str) -> Option<String> {
    let output = std::process::Command::new("diskutil")
        .args(["info", mount])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_volume_uuid(&String::from_utf8_lossy(&output.stdout))
}

/// Pull the `Volume UUID:` value out of `diskutil info` output.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_volume_uuid(text: &str) -> Option<String> {
    for line in text.lines() {
        if let Some(rest) = line.trim().strip_prefix("Volume UUID:") {
            let uuid = rest.trim();
            if !uuid.is_empty() && uuid != "Not applicable" {
                return Some(uuid.to_string());
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn linux_uuid(mount: &str) -> Option<String> {
    let mounts = std::fs::read_to_string("/proc/mounts").ok()?;
    let mut device = None;
    for line in mounts.lines() {
        let mut parts = line.split_whitespace();
        let source = parts.next()?;
        let point = parts.next()?;
        if point == mount {
            device = Some(source.to_string());
        }
    }
    let device = device?;
    let entries = std::fs::read_dir("/dev/disk/by-uuid").ok()?;
    for entry in entries.flatten() {
        let Ok(target) = std::fs::read_link(entry.path()) else {
            continue;
        };
        let resolved = entry.path().parent().unwrap_or_else(|| Path::new("/")).join(target);
        if resolved.to_string_lossy() == device
            || resolved.file_name() == Path::new(&device).file_name()
            || device.ends_with(&entry.file_name().to_string_lossy().into_owned())
        {
            return Some(entry.file_name().to_string_lossy().into_owned());
        }
        if let Ok(canon) = resolved.canonicalize()
            && let Ok(dev_canon) = Path::new(&device).canonicalize()
            && canon == dev_canon
        {
            return Some(entry.file_name().to_string_lossy().into_owned());
        }
    }
    None
}

fn volume_label(mount: &Path) -> String {
    let name = mount
        .file_name()
        .and_then(|part| part.to_str())
        .unwrap_or("");
    if name.is_empty() || mount == Path::new("/") {
        return "System disk".into();
    }
    if name.len() == 2 && name.as_bytes()[1] == b':' {
        return format!("Drive {name}");
    }
    name.to_string()
}

#[cfg(windows)]
fn windows_volume(path: &Path) -> DetectedVolume {
    let mount = path
        .components()
        .next()
        .map(|component| {
            let mut root = PathBuf::new();
            root.push(component);
            if !root.to_string_lossy().ends_with('\\') {
                root.push("\\");
            }
            root
        })
        .unwrap_or_else(|| PathBuf::from("C:\\"));
    let mount_str = mount.to_string_lossy().into_owned();
    let (label, serial) = vol_command(&mount_str);
    DetectedVolume {
        fingerprint: format!("win:{serial}"),
        label: if label.is_empty() {
            format!("Drive {}", mount_str.trim_end_matches('\\'))
        } else {
            label
        },
        mount: mount_str,
    }
}

#[cfg(windows)]
fn vol_command(mount: &str) -> (String, String) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetVolumeInformationW(
            lp_root_path_name: *const u16,
            lp_volume_name_buffer: *mut u16,
            n_volume_name_size: u32,
            lp_volume_serial_number: *mut u32,
            lp_maximum_component_length: *mut u32,
            lp_file_system_flags: *mut u32,
            lp_file_system_name_buffer: *mut u16,
            n_file_system_name_size: u32,
        ) -> i32;
    }

    let letter = mount.chars().next().unwrap_or('C');
    let root = if mount.ends_with('\\') {
        mount.to_string()
    } else {
        format!("{mount}\\")
    };
    let wide: Vec<u16> = OsStr::new(&root).encode_wide().chain(std::iter::once(0)).collect();
    let mut name_buf = [0u16; 261];
    let mut serial_num: u32 = 0;
    let ok = unsafe {
        GetVolumeInformationW(
            wide.as_ptr(),
            name_buf.as_mut_ptr(),
            name_buf.len() as u32,
            &mut serial_num,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
        )
    };
    if ok != 0 {
        let len = name_buf.iter().position(|&ch| ch == 0).unwrap_or(name_buf.len());
        let label = String::from_utf16_lossy(&name_buf[..len]).trim().to_string();
        let serial = if serial_num != 0 {
            format!("{:04X}-{:04X}", serial_num >> 16, serial_num & 0xFFFF)
        } else {
            format!("letter-{letter}")
        };
        return (label, serial);
    }
    (String::new(), format!("letter-{letter}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_the_disk_for_a_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.jpg");
        std::fs::write(&file, b"x").unwrap();
        let volume = detect(&file);
        assert!(!volume.fingerprint.is_empty());
        assert!(!volume.mount.is_empty());
        let rel = relative_to(&file, &volume.mount);
        assert!(rel.ends_with("a.jpg"), "{rel}");
        assert!(join_mount(&volume.mount, &rel).ends_with("a.jpg"));
    }

    #[test]
    fn parses_volume_uuid_from_diskutil_output() {
        let sample = "   Device Node:               /dev/disk5s1\n   Volume Name:               SD_Card\n   Volume UUID:               5CED5C43-5F57-37AE-8D2C-8ED6EE4D156A\n   Disk / Partition UUID:     0000\n";
        assert_eq!(
            parse_volume_uuid(sample).as_deref(),
            Some("5CED5C43-5F57-37AE-8D2C-8ED6EE4D156A")
        );
        assert_eq!(parse_volume_uuid("   Volume UUID:               Not applicable\n"), None);
        assert_eq!(parse_volume_uuid("no uuid here"), None);
    }
}
