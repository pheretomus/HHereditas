//! HHereditas desktop shell.
//!
//! The application itself is the web frontend; this crate only provides the window, native
//! dialogs and file access (plugins), and delivers files the operating system asks us to open
//! (command-line arguments, file associations, macOS "Open With", a second launch).

use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

/// Files the OS asked us to open, buffered until the frontend has registered its listener.
#[derive(Default)]
struct OpenFileRequests {
    pending: Vec<String>,
    frontend_ready: bool,
}

struct OpenFiles(Mutex<OpenFileRequests>);

/// Event the frontend listens to; the payload is a list of absolute file paths.
const OPEN_FILES_EVENT: &str = "open-files";

/// Called once by the frontend after it subscribed to `open-files`: returns the files that
/// arrived before it was ready (and from then on files are delivered as events).
#[tauri::command]
fn take_pending_open_files(state: tauri::State<'_, OpenFiles>) -> Vec<String> {
    let mut requests = state.0.lock().unwrap_or_else(|e| e.into_inner());
    requests.frontend_ready = true;
    std::mem::take(&mut requests.pending)
}

/// True when `a` and `b` refer to the exact same existing file (e.g. case-only rename on
/// case-insensitive filesystems like Windows NTFS or macOS APFS).
fn is_same_file(a: &std::path::Path, b: &std::path::Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(ma), Ok(mb)) = (std::fs::metadata(a), std::fs::metadata(b)) {
            return ma.dev() == mb.dev() && ma.ino() == mb.ino();
        }
        false
    }
    #[cfg(not(unix))]
    {
        match (a.file_name().and_then(|n| n.to_str()), b.file_name().and_then(|n| n.to_str())) {
            (Some(na), Some(nb)) => a.parent() == b.parent() && na.eq_ignore_ascii_case(nb),
            _ => false,
        }
    }
}

/// Rename an open sequence file within its current directory without overwriting a different file.
#[tauri::command]
fn rename_document_file(from: String, to: String) -> Result<(), String> {
    if from == to {
        return Ok(());
    }
    let from_path = std::path::Path::new(&from);
    let to_path = std::path::Path::new(&to);
    if !from_path.is_file() {
        return Err(format!("Source file does not exist: {}", from));
    }
    let from_parent = from_path.parent().ok_or_else(|| "Invalid source path".to_string())?;
    let to_parent = to_path.parent().ok_or_else(|| "Invalid target path".to_string())?;
    if from_parent != to_parent {
        return Err("Renaming can only change the file name in the same folder".to_string());
    }
    let to_name = to_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid target file name".to_string())?;
    if to_name.is_empty() || to_name == "." || to_name == ".." {
        return Err("Invalid target file name".to_string());
    }
    if to_path.exists() && !is_same_file(from_path, to_path) {
        return Err(format!("A file named \"{}\" already exists in this folder", to_name));
    }
    std::fs::rename(from_path, to_path).map_err(|e| format!("Could not rename file: {}", e))
}

/// Deliver files to the frontend now, or buffer them until it is ready.
fn request_open(app: &AppHandle, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    let state = app.state::<OpenFiles>();
    let mut requests = state.0.lock().unwrap_or_else(|e| e.into_inner());
    if requests.frontend_ready {
        drop(requests);
        let _ = app.emit(OPEN_FILES_EVENT, files);
    } else {
        requests.pending.extend(files);
    }
}

/// Existing files among command-line arguments (the first argument is the program itself).
fn file_arguments<I: IntoIterator<Item = String>>(args: I) -> Vec<String> {
    args.into_iter()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .filter(|a| std::path::Path::new(a).is_file())
        .collect()
}

pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    #[cfg(desktop)]
    {
        // A second launch (e.g. double-clicking a sequence file while the app runs) focuses the
        // existing window and opens the files there instead of starting another instance.
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
                request_open(app, file_arguments(argv));
            }))
            .plugin(tauri_plugin_window_state::Builder::default().build())
            // Self-update: the frontend checks the release feed at startup (see src/app/updater.ts),
            // downloads a signed installer and relaunches through the process plugin.
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init());
    }

    let app = builder
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(OpenFiles(Mutex::new(OpenFileRequests {
            pending: file_arguments(std::env::args()),
            frontend_ready: false,
        })))
        .invoke_handler(tauri::generate_handler![take_pending_open_files, rename_document_file])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|_app, _event| {
        // macOS delivers "Open With" / double-clicked documents as an event, not as arguments.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = _event {
            let files = urls
                .into_iter()
                .filter_map(|url| url.to_file_path().ok())
                .map(|path| path.to_string_lossy().into_owned())
                .collect();
            request_open(_app, files);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::rename_document_file;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("hhereditas-{label}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn renames_file_in_same_folder_and_rejects_collisions_and_cross_dir() {
        let dir = temp_dir("rename");
        let a = dir.join("pUC19.dna");
        let b = dir.join("pUC19_GFP.dna");
        let taken = dir.join("existing.dna");
        fs::write(&a, b"abc").unwrap();
        fs::write(&taken, b"xyz").unwrap();

        // Collision rejected without overwriting
        let err = rename_document_file(a.to_string_lossy().into(), taken.to_string_lossy().into())
            .unwrap_err();
        assert!(err.contains("already exists"), "unexpected error: {err}");
        assert_eq!(fs::read(&taken).unwrap(), b"xyz");

        // Cross-directory move rejected
        let sub = dir.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let outside = sub.join("pUC19.dna");
        assert!(rename_document_file(a.to_string_lossy().into(), outside.to_string_lossy().into()).is_err());

        // Valid in-place rename succeeds
        rename_document_file(a.to_string_lossy().into(), b.to_string_lossy().into()).unwrap();
        assert!(!a.exists());
        assert_eq!(fs::read(&b).unwrap(), b"abc");

        let _ = fs::remove_dir_all(&dir);
    }
}
