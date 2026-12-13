use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, Resource, ResourceId, WebviewWindow};

struct Source {
    file: Mutex<File>,
    size: u64,
    modified: SystemTime,
}

impl Resource for Source {}

impl Source {
    fn open(path: &Path, size: u64, modified_ms: Option<u64>) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1); // FILE_SHARE_READ only, until the last range is read.
        }
        let file = options.open(path)?;
        let meta = file.metadata()?;
        let modified = meta.modified()?;
        let millis = modified
            .duration_since(UNIX_EPOCH)
            .unwrap_or_else(|e| e.duration())
            .as_millis();
        if !meta.is_file()
            || meta.len() != size
            || modified_ms.is_some_and(|t| millis != u128::from(t))
        {
            return Err(io::Error::other("Source file changed since selection"));
        }
        Ok(Self {
            file: Mutex::new(file),
            size,
            modified,
        })
    }

    fn read(&self, offset: u64, length: usize) -> io::Result<Vec<u8>> {
        if length > 512 * 1024 || offset > self.size || length as u64 > self.size - offset {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut file = self.file.lock().map_err(|_| io::ErrorKind::Other)?;
        file.seek(SeekFrom::Start(offset))?;
        let mut bytes = vec![0; length];
        file.read_exact(&mut bytes)?;
        let meta = file.metadata()?;
        if meta.len() != self.size || meta.modified()? != self.modified {
            return Err(io::Error::other("Source file changed during transfer"));
        }
        Ok(bytes)
    }
}

#[tauri::command]
pub async fn open_source(
    window: WebviewWindow,
    path: String,
    size: u64,
    modified_ms: Option<u64>,
) -> Result<ResourceId, String> {
    let path = super::validate_file_path(&window, &path)?;
    let source =
        tauri::async_runtime::spawn_blocking(move || Source::open(&path, size, modified_ms))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    Ok(window.resources_table().add(source))
}

#[tauri::command]
pub async fn read_source(
    window: WebviewWindow,
    rid: ResourceId,
    offset: u64,
    length: usize,
) -> Result<tauri::ipc::Response, String> {
    let source = window
        .resources_table()
        .get::<Source>(rid)
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || source.read(offset, length))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_size_edits_cannot_mix_ranges() {
        let path = std::env::temp_dir().join(format!(
            "vd-source-{}-{}.bin",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::write(&path, b"aaaabbbb").unwrap();
        assert!(Source::open(&path, 8, Some(0)).is_err());
        let source = Source::open(&path, 8, None).unwrap();
        assert_eq!(source.read(0, 4).unwrap(), b"aaaa");
        #[cfg(windows)]
        {
            assert!(std::fs::write(&path, b"ccccdddd").is_err());
            assert_eq!(source.read(4, 4).unwrap(), b"bbbb");
        }
        #[cfg(not(windows))]
        {
            std::fs::write(&path, b"ccccdddd").unwrap();
            File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(UNIX_EPOCH)
                .unwrap();
            assert!(source.read(4, 4).is_err());
        }
        drop(source);
        std::fs::remove_file(path).unwrap();
    }
}
