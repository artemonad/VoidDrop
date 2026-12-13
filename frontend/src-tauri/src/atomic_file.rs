use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct PendingWrites {
    records: PathBuf,
    active: Mutex<HashMap<PathBuf, File>>,
}

impl PendingWrites {
    pub fn new(records: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(&records)?;
        Ok(Self {
            records,
            active: Mutex::new(HashMap::new()),
        })
    }

    fn record_path(&self, stage: &Path) -> PathBuf {
        self.records
            .join(stage.file_name().expect("sidecar has a file name"))
    }

    pub fn begin(&self, path: &Path, transfer_id: &str) -> io::Result<()> {
        let stage = sidecar(path, transfer_id)?;
        let record = self.record_path(&stage);
        let parent = fs::canonicalize(stage.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
        let absolute = parent.join(stage.file_name().ok_or(io::ErrorKind::InvalidInput)?);
        let text = absolute.to_str().ok_or(io::ErrorKind::InvalidData)?;
        let mut active = self.active.lock().map_err(|_| io::ErrorKind::Other)?;
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&record)?;
        let written = (|| {
            file.lock()?;
            file.write_all(text.as_bytes())?;
            file.sync_all()
        })();
        if let Err(error) = written {
            drop(file);
            let _ = fs::remove_file(record);
            return Err(error);
        }
        active.insert(record, file);
        Ok(())
    }

    pub fn forget(&self, path: &Path, transfer_id: &str) -> io::Result<()> {
        let record = self.record_path(&sidecar(path, transfer_id)?);
        let file = self
            .active
            .lock()
            .map_err(|_| io::ErrorKind::Other)?
            .remove(&record);
        if file.is_some() {
            drop(file);
            match fs::remove_file(record) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                result => result?,
            }
        }
        Ok(())
    }

    pub fn recover(&self) -> io::Result<()> {
        for entry in fs::read_dir(&self.records)?.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let Ok(mut record) = OpenOptions::new().read(true).write(true).open(entry.path())
            else {
                continue;
            };
            if record.try_lock().is_err() {
                continue;
            }
            let mut encoded = String::new();
            if (&mut record)
                .take(131_073)
                .read_to_string(&mut encoded)
                .is_err()
                || encoded.len() > 131_072
            {
                continue;
            }
            let stage = PathBuf::from(encoded);
            let name = entry.file_name();
            let Some(name_text) = name.to_str() else {
                continue;
            };
            let Some((prefix, id)) = name_text
                .strip_prefix(".voiddrop-")
                .and_then(|name| name.strip_suffix(".part"))
                .and_then(|name| name.split_once('-'))
            else {
                continue;
            };
            if prefix.len() != 16
                || id.len() != 32
                || !prefix
                    .bytes()
                    .chain(id.bytes())
                    .all(|b| b.is_ascii_hexdigit())
                || stage.file_name() != Some(name.as_os_str())
                || !stage.is_absolute()
                || !stage.parent().is_some_and(|parent| {
                    fs::canonicalize(parent).is_ok_and(|actual| actual == parent)
                })
            {
                continue;
            }
            match check_regular(&stage).and_then(|()| fs::remove_file(&stage)) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(_) => continue,
            }
            drop(record);
            let _ = fs::remove_file(entry.path());
        }
        Ok(())
    }
}

fn sidecar(path: &Path, transfer_id: &str) -> io::Result<PathBuf> {
    if transfer_id.len() != 32 || !transfer_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid transfer ID",
        ));
    }
    let mut hasher = DefaultHasher::new();
    path.hash(&mut hasher);
    Ok(path.with_file_name(format!(
        ".voiddrop-{:016x}-{transfer_id}.part",
        hasher.finish()
    )))
}

fn check_regular(path: &Path) -> io::Result<()> {
    if fs::symlink_metadata(path)?.is_file() {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Expected a regular file",
        ))
    }
}

fn create_stage(path: &Path, stage: &Path, offset: u64) -> io::Result<File> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(stage)?;
    if offset != 0 {
        let copied = (|| {
            check_regular(path)?;
            io::copy(&mut File::open(path)?.take(offset), &mut file)
        })();
        if !matches!(copied, Ok(count) if count == offset) {
            drop(file);
            let _ = fs::remove_file(stage);
            return match copied {
                Err(error) => Err(error),
                Ok(_) => Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Existing file is too short",
                )),
            };
        }
    }
    Ok(file)
}

pub fn write(
    path: &Path,
    transfer_id: &str,
    offset: u64,
    first: bool,
    data: &[u8],
) -> io::Result<()> {
    let stage = sidecar(path, transfer_id)?;
    let mut file = if first {
        create_stage(path, &stage, offset)?
    } else {
        check_regular(&stage)?;
        OpenOptions::new().append(true).open(stage)?
    };
    if file.metadata()?.len() != offset {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Unexpected file offset",
        ));
    }
    file.write_all(data)
}

pub fn finish(
    path: &Path,
    transfer_id: &str,
    length: u64,
    started: bool,
    exclusive: bool,
) -> io::Result<()> {
    let stage = sidecar(path, transfer_id)?;
    let file = if started {
        check_regular(&stage)?;
        OpenOptions::new().write(true).open(&stage)?
    } else {
        create_stage(path, &stage, length)?
    };
    if file.metadata()?.len() != length {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Unexpected final file length",
        ));
    }
    file.sync_all()?;
    drop(file);
    if !exclusive {
        return fs::rename(stage, path);
    }
    publish_exclusive(&stage, path)
}

#[cfg(windows)]
fn publish_exclusive(stage: &Path, path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let from = wide(stage);
    let to = wide(path);
    // SAFETY: both NUL-terminated paths remain alive for the call. MoveFileW
    // never replaces an existing name, including case aliases on Windows.
    if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn publish_exclusive(stage: &Path, path: &Path) -> io::Result<()> {
    fs::hard_link(stage, path)?;
    fs::remove_file(stage)
}

pub fn abort(path: &Path, transfer_id: &str) -> io::Result<()> {
    let stage = sidecar(path, transfer_id)?;
    match check_regular(&stage).and_then(|()| fs::remove_file(stage)) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_preserves_active_writes_and_removes_abandoned_stages() {
        let directory =
            std::env::temp_dir().join(format!("voiddrop-recovery-test-{}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("destination.bin");
        let id = "0123456789abcdef0123456789abcdef";
        let records = directory.join("records");
        let first = PendingWrites::new(records.clone()).unwrap();
        fs::write(&path, b"existing").unwrap();
        first.begin(&path, id).unwrap();
        write(&path, id, 0, true, b"partial").unwrap();

        let second = PendingWrites::new(records.clone()).unwrap();
        second.recover().unwrap();
        let stage = sidecar(&path, id).unwrap();
        assert!(stage.exists());
        drop(first);

        second.recover().unwrap();
        assert!(!stage.exists());
        assert_eq!(fs::read(&path).unwrap(), b"existing");
        assert!(fs::read_dir(&records).unwrap().next().is_none());
        fs::remove_file(path).unwrap();
        fs::remove_dir(records).unwrap();
        fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn cancellation_and_failed_finalize_preserve_the_destination() {
        let directory =
            std::env::temp_dir().join(format!("voiddrop-write-test-{}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("file.bin");
        let id = "0123456789abcdef0123456789abcdef";
        fs::write(&path, b"original").unwrap();

        write(&path, id, 0, true, b"partial").unwrap();
        assert!(finish(&path, id, 8, true, false).is_err());
        abort(&path, id).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"original");

        write(&path, id, 3, true, b"-new").unwrap();
        assert_eq!(
            finish(&path, id, 7, true, true).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(&path).unwrap(), b"original");
        finish(&path, id, 7, true, false).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"ori-new");

        finish(&path, id, 0, false, false).unwrap();
        assert!(fs::read(&path).unwrap().is_empty());
        fs::remove_file(&path).unwrap();
        write(&path, id, 0, true, b"new").unwrap();
        finish(&path, id, 3, true, true).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert!(!sidecar(&path, id).unwrap().exists());
        fs::remove_file(path).unwrap();
        fs::remove_dir(directory).unwrap();
    }
}
