use std::path::{Component, Path};

/// Normalize only a dialog's selected local path. This command never writes.
#[tauri::command]
pub fn canonicalize_dialog_selection(kind: String, paths: Vec<String>) -> Result<Vec<String>, String> {
    if !matches!(kind.as_str(), "open-file" | "save-file") || paths.len() != 1 {
        return Err("select one file through a supported open or save dialog".to_string());
    }
    let raw = &paths[0];
    if raw.chars().any(|ch| ch.is_control()) {
        return Err("the selected path contains control characters".to_string());
    }
    let candidate = Path::new(raw);
    if !candidate.is_absolute() || candidate.components().any(|part| matches!(part, Component::ParentDir)) {
        return Err("the selected file path must be absolute without parent traversal".to_string());
    }
    let resolved = if kind == "open-file" {
        let file = std::fs::canonicalize(candidate).map_err(|error| format!("selected file is unavailable: {error}"))?;
        if !file.is_file() { return Err("the selected path is not a file".to_string()); }
        file
    } else {
        let leaf = candidate.file_name().ok_or_else(|| "choose a local file name".to_string())?;
        if cfg!(windows) && leaf.to_string_lossy().contains(':') {
            return Err("the selected destination cannot be a file stream".to_string());
        }
        let parent = candidate.parent().ok_or_else(|| "choose an existing destination folder".to_string())?;
        let parent = std::fs::canonicalize(parent).map_err(|error| format!("destination folder is unavailable: {error}"))?;
        if !parent.is_dir() { return Err("the destination parent is not a folder".to_string()); }
        let file = parent.join(leaf);
        if let Ok(info) = std::fs::symlink_metadata(&file) {
            if info.file_type().is_symlink() || !info.is_file() {
                return Err("choose a regular file destination, not a link or folder".to_string());
            }
        }
        file
    };
    Ok(vec![super::native_display_path(&resolved)])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn cleanup(root: &Path) {
        assert_eq!(root.parent(), Some(std::env::temp_dir().as_path()));
        assert!(root.file_name().unwrap().to_string_lossy().starts_with("nexus-dialog-paths-"));
        std::fs::remove_dir_all(root).unwrap();
    }

    fn scratch() -> PathBuf {
        static NEXT_SCRATCH_ID: AtomicU64 = AtomicU64::new(0);
        let id = NEXT_SCRATCH_ID.fetch_add(1, Ordering::Relaxed);
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "nexus-dialog-paths-{}-{timestamp}-{id}",
            std::process::id()
        ));
        std::fs::create_dir(&root).unwrap();
        root
    }

    #[test]
    fn accepts_real_open_and_save_paths_without_writing() {
        let root = scratch();
        let input = root.join("input.json"); std::fs::write(&input, b"retained").unwrap();
        let output = root.join("output.json");
        let opened = canonicalize_dialog_selection("open-file".into(), vec![input.display().to_string()]).unwrap();
        let saved = canonicalize_dialog_selection("save-file".into(), vec![output.display().to_string()]).unwrap();
        assert_eq!(opened.len(), 1); assert_eq!(saved.len(), 1);
        assert_eq!(std::fs::read(&input).unwrap(), b"retained"); assert!(!output.exists());
        cleanup(&root);
    }

    #[test]
    fn refuses_invalid_capability_cardinality_traversal_and_missing_paths() {
        let root = scratch();
        for (kind, paths) in [
            ("unsupported", vec![]),
            ("open-file", vec!["relative.json".to_string()]),
            ("open-file", vec![root.display().to_string()]),
            ("open-file", vec![root.join("missing").display().to_string()]),
            ("save-file", vec![root.join("../escape.json").display().to_string()]),
            ("save-file", vec![root.join("missing/output.json").display().to_string()]),
            ("save-file", vec![format!("{}\0bad", root.display())]),
        ] {
            assert!(canonicalize_dialog_selection(kind.into(), paths).is_err());
        }
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
        cleanup(&root);
    }
}
