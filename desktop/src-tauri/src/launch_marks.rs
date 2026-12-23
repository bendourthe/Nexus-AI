//! Opt-in startup diagnostics. No writer, timer or file access on normal launches.
use serde_json::json;
use std::collections::BTreeMap;
use std::io::{self, Write};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

static LAUNCH: OnceLock<Option<Mutex<Launch>>> = OnceLock::new();

struct Launch {
    start: Instant,
    wall_ms: u128,
    marks: BTreeMap<String, Option<u64>>,
    web_ms: BTreeMap<String, f64>,
    node_source: Option<crate::sidecar::NodeSource>,
    flushed: bool,
    warned: bool,
}

impl Launch {
    fn new(start: Instant, wall: SystemTime) -> Self {
        let contract: BTreeMap<String, Vec<String>> = serde_json::from_str(include_str!(
            "../../../core/telemetry/launchMilestones.json"
        ))
        .expect("bundled milestone contract");
        Self {
            start,
            wall_ms: wall
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            marks: contract["desktop"]
                .iter()
                .map(|s| (s.clone(), None))
                .collect(),
            web_ms: BTreeMap::new(),
            node_source: None,
            flushed: false,
            warned: false,
        }
    }

    fn mark(&mut self, name: &str, web_ms: Option<f64>) -> bool {
        if self.flushed {
            return false;
        }
        let Some(slot) = self.marks.get_mut(name) else {
            if !self.warned {
                eprintln!("[nexus-launch] unknown milestone");
                self.warned = true;
            }
            return false;
        };
        if slot.is_none() {
            *slot = Some(if name == "shell.main" {
                0
            } else {
                self.start.elapsed().as_micros() as u64
            });
            if let Some(ms) = web_ms {
                self.web_ms.insert(name.to_owned(), ms);
            }
        }
        self.marks.values().all(Option::is_some)
    }

    fn finish(&mut self) -> Option<String> {
        if self.flushed {
            return None;
        }
        self.flushed = true;
        let reasons: BTreeMap<_, _> = self
            .marks
            .iter()
            .filter(|(_, v)| v.is_none())
            .map(|(name, _)| (name, "not observed within 60 seconds"))
            .collect();
        // Tauri packaging syncs the application version independently of Cargo.
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("bundled app config");
        Some(
            json!({
                "channel": "desktop", "build": config["version"],
                "wallClockStart": self.wall_ms, "milestones": self.marks,
                "reasons": reasons, "webviewMs": self.web_ms,
                "nodeSource": self.node_source,
            })
            .to_string()
                + "\n",
        )
    }
}

pub fn start() {
    let instant = Instant::now();
    let wall = SystemTime::now();
    if LAUNCH
        .get_or_init(|| {
            (std::env::var_os("NEXUS_LAUNCH_MARKS").as_deref() == Some(std::ffi::OsStr::new("1")))
                .then(|| Mutex::new(Launch::new(instant, wall)))
        })
        .is_some()
    {
        record("shell.main");
        if std::thread::Builder::new()
            .spawn(|| {
                std::thread::sleep(Duration::from_secs(60));
                flush();
            })
            .is_err()
        {
            flush();
        }
    }
}

fn append(path: &std::path::Path, line: &str) -> io::Result<()> {
    std::fs::create_dir_all(path)?;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path.join("launch-marks.jsonl"))?;
    file.write_all(line.as_bytes())
}

fn flush() {
    let Some(line) = LAUNCH
        .get()
        .and_then(Option::as_ref)
        .and_then(|m| m.lock().ok()?.finish())
    else {
        return;
    };
    eprint!("[nexus-launch] {line}");
    let result = crate::sidecar::runtime_config_path()
        .and_then(|p| p.parent().map(|dir| dir.join("logs")))
        .ok_or(io::ErrorKind::NotFound)
        .and_then(|dir| append(&dir, &line).map_err(|e| e.kind()));
    if let Err(err) = result {
        eprintln!("[nexus-launch] log unavailable: {err:?}");
    }
}

pub fn record(name: &str) {
    stamp(name, None);
}

pub fn spawned(source: &crate::sidecar::NodeSource) {
    if let Some(Some(lock)) = LAUNCH.get() {
        if let Ok(mut state) = lock.lock() {
            state.node_source.get_or_insert_with(|| source.clone());
        }
        record("sidecar.spawned");
    }
}

fn stamp(name: &str, web_ms: Option<f64>) {
    if let Some(Some(lock)) = LAUNCH.get() {
        let complete = lock
            .lock()
            .is_ok_and(|mut tracker| tracker.mark(name, web_ms));
        if complete {
            flush();
        }
    }
}

#[tauri::command]
pub fn launch_marks_enabled() -> bool {
    matches!(LAUNCH.get(), Some(Some(_)))
}

#[tauri::command]
pub fn launch_mark(name: String, web_ms: f64) {
    if name.starts_with("ui.") || name.starts_with("webview.") {
        stamp(&name, Some(web_ms));
    } else {
        stamp("", None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_stamp_and_one_partial_line() {
        let mut state = Launch::new(Instant::now(), SystemTime::now());
        state.mark("ui.input_ready", Some(1.0));
        let first = state.marks["ui.input_ready"];
        state.mark("ui.input_ready", Some(2.0));
        assert_eq!(first, state.marks["ui.input_ready"]);
        assert_eq!(state.web_ms["ui.input_ready"], 1.0);
        assert!(!state.mark("unknown", None));
        assert!(!state.marks.contains_key("unknown"));
        let row: serde_json::Value = serde_json::from_str(&state.finish().unwrap()).unwrap();
        assert!(row["build"].as_str().is_some_and(|value| !value.is_empty()));
        assert!(row["milestones"]["sidecar.ready"].is_null());
        assert!(row["reasons"]["sidecar.ready"].is_string());
        assert!(state.finish().is_none());
    }

    #[test]
    fn disabled_is_inert_and_unwritable_destination_returns_error() {
        assert!(!launch_marks_enabled());
        record("shell.window");
        assert!(LAUNCH.get().is_none());
        assert!(append(&std::env::current_exe().unwrap(), "test\n").is_err());
    }
}
