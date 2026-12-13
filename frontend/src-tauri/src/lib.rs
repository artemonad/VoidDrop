use std::path::{Component, PathBuf};
use std::sync::Arc;
use tauri::Manager;
use tauri_plugin_fs::FsExt;

mod atomic_file;
mod discovery;
mod source_file;

fn percent_decode(s: &str) -> Result<String, String> {
    let mut bytes = Vec::new();
    let mut chars = s.as_bytes().iter();
    while let Some(&b) = chars.next() {
        if b == b'%' {
            let h1 = chars.next().ok_or("Invalid percent encoding")?;
            let h2 = chars.next().ok_or("Invalid percent encoding")?;
            let hex_bytes = [*h1, *h2];
            let hex =
                std::str::from_utf8(&hex_bytes).map_err(|_| "Invalid UTF-8 in percent encoding")?;
            let val = u8::from_str_radix(hex, 16).map_err(|_| "Invalid hex in percent encoding")?;
            bytes.push(val);
        } else {
            bytes.push(b);
        }
    }
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

fn validate_file_path(window: &tauri::WebviewWindow, raw_path: &str) -> Result<PathBuf, String> {
    if raw_path.is_empty() || raw_path.len() > 32_768 || raw_path.contains('\0') {
        return Err("Invalid file path".into());
    }

    let path = PathBuf::from(raw_path);
    if !path.is_absolute()
        || path.file_name().is_none()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("file path must be an absolute path without parent traversal".into());
    }

    // File and directory dialogs dynamically add only the paths approved by the user
    // to this scope. Do not let the custom high-throughput writer bypass that grant.
    let scope = window.fs_scope();
    if !scope.is_allowed(&path) {
        return Err("file path was not approved by the user".into());
    }

    // Refuse existing symlink components. Otherwise an allowed directory could contain
    // a link that redirects a relative manifest path outside the selected destination.
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component.as_os_str());
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err("Symlinks are not allowed in file paths".into())
            }
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("Failed to inspect file path: {err}")),
        }
    }

    Ok(path)
}

#[tauri::command]
async fn tauri_write_chunk(
    request: tauri::ipc::Request<'_>,
    window: tauri::WebviewWindow,
    pending: tauri::State<'_, Arc<atomic_file::PendingWrites>>,
) -> Result<(), String> {
    let upload_data = match request.body() {
        tauri::ipc::InvokeBody::Raw(data) => data.clone(),
        body => match body {
            tauri::ipc::InvokeBody::Json(serde_json::Value::Array(arr)) => {
                let mut data = Vec::with_capacity(arr.len());
                for val in arr {
                    if let Some(num) = val.as_u64() {
                        data.push(num as u8);
                    } else {
                        return Err("Expected array of numbers in JSON body".into());
                    }
                }
                data
            }
            tauri::ipc::InvokeBody::Json(val) => {
                return Err(format!(
                    "Expected raw binary data or JSON array, got JSON: {:?}",
                    val
                ));
            }
            _ => return Err("Expected raw binary data".into()),
        },
    };

    let path_val = request
        .headers()
        .get("x-file-path")
        .ok_or_else(|| "Missing x-file-path header".to_string())?;

    let path_str = path_val
        .to_str()
        .map_err(|e| format!("Invalid path encoding: {}", e))?;

    let decoded_path = percent_decode(path_str)?;
    let path = validate_file_path(&window, &decoded_path)?;

    let offset_val = request
        .headers()
        .get("x-write-offset")
        .ok_or_else(|| "Missing x-write-offset header".to_string())?;

    let offset_str = offset_val
        .to_str()
        .map_err(|e| format!("Invalid offset encoding: {}", e))?;

    let offset: u64 = offset_str
        .parse()
        .map_err(|e| format!("Failed to parse offset: {}", e))?;

    let first = match request
        .headers()
        .get("x-start")
        .and_then(|value| value.to_str().ok())
    {
        Some("true") => true,
        Some("false") => false,
        _ => return Err("Invalid x-start header".into()),
    };
    let transfer_id = request
        .headers()
        .get("x-transfer-id")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing or invalid transfer ID")?
        .to_owned();
    let pending = Arc::clone(pending.inner());
    tauri::async_runtime::spawn_blocking(move || {
        if first {
            pending
                .begin(&path, &transfer_id)
                .map_err(|error| error.to_string())?;
        }
        atomic_file::write(&path, &transfer_id, offset, first, &upload_data)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn tauri_finalize_file(
    window: tauri::WebviewWindow,
    pending: tauri::State<'_, Arc<atomic_file::PendingWrites>>,
    path: String,
    transfer_id: String,
    length: u64,
    started: bool,
    exclusive: bool,
) -> Result<(), String> {
    let path = validate_file_path(&window, &path)?;
    let pending = Arc::clone(pending.inner());
    tauri::async_runtime::spawn_blocking(move || {
        if !started {
            pending
                .begin(&path, &transfer_id)
                .map_err(|error| error.to_string())?;
        }
        atomic_file::finish(&path, &transfer_id, length, started, exclusive)
            .map_err(|e| e.to_string())?;
        if let Err(error) = pending.forget(&path, &transfer_id) {
            log::warn!("Could not remove completed download record: {error}");
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn tauri_abort_file(
    window: tauri::WebviewWindow,
    pending: tauri::State<'_, Arc<atomic_file::PendingWrites>>,
    path: String,
    transfer_id: String,
) -> Result<(), String> {
    let path = validate_file_path(&window, &path)?;
    let pending = Arc::clone(pending.inner());
    tauri::async_runtime::spawn_blocking(move || {
        atomic_file::abort(&path, &transfer_id).map_err(|e| e.to_string())?;
        pending
            .forget(&path, &transfer_id)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(discovery::DiscoveryState::new())
        .setup(|app| {
            let pending = Arc::new(atomic_file::PendingWrites::new(
                app.path().app_local_data_dir()?.join("pending-transfers"),
            )?);
            app.manage(pending.clone());
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(error) = pending.recover() {
                    log::warn!("Could not recover interrupted downloads: {error}");
                }
            });
            #[cfg(debug_assertions)]
            {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
                if let Some(window) = app.get_webview_window("main") {
                    window.open_devtools();
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            discovery::tauri_start_discovery,
            discovery::tauri_stop_discovery,
            discovery::tauri_broadcast_room_share,
            discovery::tauri_stop_room_share,
            discovery::tauri_send_connection_request,
            discovery::tauri_approve_connection,
            discovery::tauri_send_local_signal,
            discovery::tauri_get_my_uuid,
            discovery::tauri_get_local_ip,
            source_file::open_source,
            source_file::read_source,
            tauri_write_chunk,
            tauri_finalize_file,
            tauri_abort_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
