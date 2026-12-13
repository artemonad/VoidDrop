use axum::{
    body::{Body, Bytes},
    extract::{Extension, Path},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use std::{
    fs::Metadata,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::PathBuf,
    sync::Arc,
};
use tokio::{
    fs::{self, File},
    io::{AsyncReadExt, AsyncSeekExt, SeekFrom},
    sync::Semaphore,
};

#[derive(Clone, Default)]
pub struct OfflineFiles(Option<Arc<OfflineDirectory>>);

struct OfflineDirectory {
    path: PathBuf,
    streams: Arc<Semaphore>,
}

impl OfflineFiles {
    pub async fn load() -> io::Result<Self> {
        let Some(path) = std::env::var_os("OFFLINE_DOWNLOAD_DIR").filter(|path| !path.is_empty())
        else {
            return Ok(Self::default());
        };
        Self::from_directory(path.into()).await
    }

    async fn from_directory(path: PathBuf) -> io::Result<Self> {
        let path = fs::canonicalize(path).await?;
        if !fs::metadata(&path).await?.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "OFFLINE_DOWNLOAD_DIR must be a directory",
            ));
        }
        Ok(Self(Some(Arc::new(OfflineDirectory {
            path,
            streams: Arc::new(Semaphore::new(8)),
        }))))
    }
}

fn parse_range(value: &str, length: u64) -> Option<(u64, u64)> {
    let (unit, range) = value.split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (start, end) = range.split_once('-')?;
    let last = length.checked_sub(1)?;
    let offset = |value: &str| {
        value
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| value.parse::<u64>().ok())
            .flatten()
    };
    if start.is_empty() {
        let suffix = offset(end)?;
        return (suffix > 0).then_some((length.saturating_sub(suffix), last));
    }
    let start = offset(start)?;
    let end = if end.is_empty() {
        last
    } else {
        offset(end)?.min(last)
    };
    (start <= end).then_some((start, end))
}

fn container_etag(metadata: &Metadata) -> String {
    let mut revision = DefaultHasher::new();
    metadata.len().hash(&mut revision);
    metadata.modified().ok().hash(&mut revision);
    metadata.created().ok().hash(&mut revision);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (
            metadata.dev(),
            metadata.ino(),
            metadata.ctime(),
            metadata.ctime_nsec(),
        )
            .hash(&mut revision);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        (metadata.creation_time(), metadata.last_write_time()).hash(&mut revision);
    }
    format!("\"{:016x}\"", revision.finish())
}

pub async fn download(
    Extension(files): Extension<OfflineFiles>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(directory) = files.0 else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return StatusCode::NOT_FOUND.into_response();
    }

    let Ok(permit) = directory.streams.clone().try_acquire_owned() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "1")],
        )
            .into_response();
    };
    let path = directory.path.join(format!("{id}.vdd"));
    // The publisher owns this directory. Only regular, pre-published containers are served.
    if !fs::symlink_metadata(&path)
        .await
        .is_ok_and(|metadata| metadata.is_file())
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(mut file) = File::open(path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(metadata) = file.metadata().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let length = metadata.len();
    let etag = container_etag(&metadata);
    if headers.get(header::IF_MATCH).is_some_and(|expected| {
        !expected.to_str().is_ok_and(|values| {
            values.trim() == "*" || values.split(',').any(|value| value.trim() == etag)
        })
    }) {
        return StatusCode::PRECONDITION_FAILED.into_response();
    }
    let (status, start, count, content_range) = if let Some(range) = headers.get(header::RANGE) {
        let Some((start, end)) = range
            .to_str()
            .ok()
            .and_then(|value| parse_range(value, length))
        else {
            return (
                StatusCode::RANGE_NOT_SATISFIABLE,
                [
                    (header::CONTENT_RANGE, format!("bytes */{length}")),
                    (header::CACHE_CONTROL, "private, no-store".into()),
                ],
            )
                .into_response();
        };
        (
            StatusCode::PARTIAL_CONTENT,
            start,
            end - start + 1,
            Some(format!("bytes {start}-{end}/{length}")),
        )
    } else {
        (StatusCode::OK, 0, length, None)
    };
    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    let stream = futures_util::stream::try_unfold(
        (file.take(count), count, permit),
        |(mut file, remaining, permit)| async move {
            if remaining == 0 {
                return Ok::<_, io::Error>(None);
            }
            let mut data = vec![0; remaining.min(64 * 1024) as usize];
            let read = file.read(&mut data).await?;
            if read == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Container ended early",
                ));
            }
            data.truncate(read);
            Ok(Some((
                Bytes::from(data),
                (file, remaining - read as u64, permit),
            )))
        },
    );
    let mut response = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(header::CONTENT_LENGTH, count)
        .header(header::ETAG, etag)
        .header(header::ACCEPT_RANGES, "bytes")
        .header("x-content-type-options", "nosniff");
    if let Some(content_range) = content_range {
        response = response.header(header::CONTENT_RANGE, content_range);
    }
    response
        .body(Body::from_stream(stream))
        .expect("fixed response headers")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn range_unit_is_case_insensitive() {
        assert_eq!(parse_range("Bytes=0-4", 10), Some((0, 4)));
        assert_eq!(parse_range("BYTES=-3", 10), Some((7, 9)));
        assert_eq!(parse_range("Bytes=10-", 10), None);
        assert_eq!(parse_range("items=0-4", 10), None);
    }

    #[tokio::test]
    async fn serves_declared_ranges_from_an_opt_in_directory() {
        let directory =
            std::env::temp_dir().join(format!("voiddrop-download-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&directory).await.unwrap();
        fs::write(directory.join("example.vdd"), b"abcdef")
            .await
            .unwrap();
        let files = OfflineFiles::from_directory(directory.clone())
            .await
            .unwrap();
        let headers = [(header::RANGE, "bytes=2-20".parse().unwrap())]
            .into_iter()
            .collect();
        let response = download(Extension(files.clone()), Path("example".into()), headers).await;
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 2-5/6");
        let etag = response.headers()[header::ETAG].clone();
        assert_eq!(
            axum::body::to_bytes(response.into_body(), 6).await.unwrap(),
            &b"cdef"[..]
        );

        let condition = [(header::IF_MATCH, etag)].into_iter().collect();
        let unchanged = download(Extension(files.clone()), Path("example".into()), condition).await;
        assert_eq!(unchanged.status(), StatusCode::OK);
        drop(unchanged);
        let stale = [(header::IF_MATCH, "\"old-container\"".parse().unwrap())]
            .into_iter()
            .collect();
        let changed = download(Extension(files.clone()), Path("example".into()), stale).await;
        assert_eq!(changed.status(), StatusCode::PRECONDITION_FAILED);

        let headers = [(header::RANGE, "bytes=6-".parse().unwrap())]
            .into_iter()
            .collect();
        let response = download(Extension(files), Path("example".into()), headers).await;
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes */6");
        let response = download(
            Extension(OfflineFiles::default()),
            Path("example".into()),
            HeaderMap::new(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        fs::remove_file(directory.join("example.vdd"))
            .await
            .unwrap();
        fs::remove_dir(directory).await.unwrap();
    }
}
