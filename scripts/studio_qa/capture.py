"""Window-only recording and the interactive Windows installer journey."""

import io
import json
import re
import subprocess
import time
from pathlib import Path

from PIL import Image, ImageGrab, ImageStat


class Stopped(Exception):
    pass


def stop_check(root):
    if (root / "STOP").exists():
        raise Stopped("Stop requested. No further UI actions will be sent.")


class Recorder:
    """Bounded video stream. Keep action screenshots at their original resolution."""

    def __init__(self, root, name, record):
        self.root, self.name, self.record = root, name, record
        self.start = time.monotonic()
        self.frames = 0
        self.preview_at = 0
        self.video = root / (name + ".mp4")
        self.log = (root / (name + ".ffmpeg.log")).open("wb")
        self.process = subprocess.Popen([
            "ffmpeg", "-nostdin", "-loglevel", "error", "-use_wallclock_as_timestamps", "1",
            "-f", "image2pipe", "-vcodec", "mjpeg", "-i", "pipe:0", "-an", "-vf",
            "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=4",
            "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", str(self.video)
        ], stdin=subprocess.PIPE, stderr=self.log, stdout=subprocess.DEVNULL,
           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))

    def frame(self, image, label=None, **metrics):
        stop_check(self.root)
        if isinstance(image, bytes):
            image = Image.open(io.BytesIO(image))
        image = image.convert("RGB")
        if time.monotonic() >= self.preview_at or label:
            preview = self.root / "latest.partial.jpg"
            image.save(preview, "JPEG", quality=86)
            preview.replace(self.root / "latest.jpg")
            self.preview_at = time.monotonic() + 3
        if label:
            path = f"{self.name}-{len(self.record['screens']):03d}-{label}.png"
            image.save(self.root / path)
            self.record["screens"].append(path)
            if max(ImageStat.Stat(image.resize((64, 64))).stddev) < 2:
                self.record["issues"].append("Blank window capture: " + path)
        event = dict(case=self.name, seconds=round(time.monotonic() - self.start, 3), frame=self.frames,
                     screenshot=path if label else None, **metrics)
        with (self.root / "events.jsonl").open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(event) + "\n")
        image.save(self.process.stdin, "JPEG", quality=83)
        self.frames += 1

    def __enter__(self):
        return self

    def __exit__(self, *error):
        try:
            self.process.stdin.close()
            self.process.wait(timeout=20)
        finally:
            if self.process.poll() is None:
                self.process.kill()
                self.process.wait()
            self.log.close()
        if self.process.returncode or self.frames < 2 or not self.video.is_file() or not self.video.stat().st_size:
            self.record["issues"].append("Recording incomplete")
        else:
            self.record["video"] = self.video.name


def installer(cfg, recorder):
    import psutil
    from pywinauto import Desktop

    # PyInstaller may launch the wizard in a child. Never click a window by title alone.
    proc = subprocess.Popen([cfg["installer"]], creationflags=subprocess.CREATE_NO_WINDOW)
    owner = psutil.Process(proc.pid)
    desktop = Desktop(backend="uia")
    started = time.monotonic()
    last_change = started
    previous = None
    clicked = False
    installed = False
    seen = set()
    while time.monotonic() - started < 5400:
        stop_check(recorder.root)
        if proc.poll() is not None:
            raise RuntimeError(f"Installer exited before verified completion: {proc.returncode}")
        pids = {proc.pid, *(p.pid for p in owner.children(recursive=True))}
        windows = [w for w in desktop.windows() if w.process_id() in pids and w.is_visible()]
        if not windows:
            if time.monotonic() - last_change > 120:
                raise RuntimeError("Installer window unavailable")
            time.sleep(0.5)
            continue
        win = windows[0]
        image = ImageGrab.grab(window=win.handle)
        controls = win.descendants()
        labels = [c.window_text().strip() for c in controls if c.is_visible() and c.window_text().strip()]
        step = next((s for s in labels if re.fullmatch(r"Step \d+ of \d+", s, re.I)), "")
        buttons = [c for c in controls if c.element_info.control_type == "Button" and c.is_visible() and c.is_enabled()]
        names = [c.window_text().strip().replace("&", "") for c in buttons]
        if step:
            seen.add(int(step.split()[1]))
        state = (step, tuple(names), tuple(s[:100] for s in labels[:15] if not re.search(r"\d+%|\d+:\d+", s)))
        changed = previous != state
        if changed:
            previous, last_change, clicked = state, time.monotonic(), False
        recorder.frame(image, "step" if changed else None, step=step, buttons=names)
        if len(windows) > 1:
            raise RuntimeError("Additional installer dialog needs inspection")
        if clicked and time.monotonic() - last_change > 90 and not step.startswith("Step 4 "):
            raise RuntimeError("No wizard transition after click")
        if time.monotonic() - last_change < 1.5 or clicked:
            time.sleep(0.3)
            continue
        if any(s in labels for s in ("Installation Stopped", "Installation Completed with Warnings")):
            raise RuntimeError("Installer reported warnings or stopped")
        if "Installation Complete" in labels and any(n in names for n in ("Launch Nexus AI", "Finish")):
            recorder.record["steps"] = sorted(seen)
            if not installed or seen != {1, 2, 3, 4, 5} or not Path(cfg["app"]).is_file():
                raise RuntimeError("Installer evidence missing a wizard page or installed executable")
            # The owned launcher starts the app separately. Do not activate Launch Nexus AI.
            if "Close" in names:
                buttons[names.index("Close")].invoke()
            elif "Finish" in names:
                buttons[names.index("Finish")].invoke()
            else:
                win.close()
            proc.wait(timeout=30)
            if proc.returncode:
                raise RuntimeError(f"Installer exited {proc.returncode}")
            return
        choices = [i for i, n in enumerate(names) if re.fullmatch(r"(Next|Continue|Install|Install now|Get started)(?:\s*[>→›])?", n, re.I)]
        if len(choices) == 1 and step:
            i = choices[0]
            if names[i].lower().startswith("install"):
                if installed or not step.startswith("Step 3 "):
                    raise RuntimeError("Unexpected installation action")
                installed = True
            recorder.frame(image, "before-click", action=names[i])
            stop_check(recorder.root)
            buttons[i].invoke()
            clicked = True
        if not step.startswith("Step 4 ") and time.monotonic() - last_change > 90:
            raise RuntimeError("No supported wizard action or navigation stalled")
        time.sleep(0.3)
    raise TimeoutError("Installer exceeded 90 minutes. Inspect the wizard before continuing.")
