"""Drive the installed Tauri WebView through its visible controls, never a mocked API."""

import ast
import base64
import hashlib
import json
import re
import secrets
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

from capture import stop_check


def digest(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def region_check(reference, generated, mask):
    """White pixels may change. A global redraw or unchanged edit area fails."""
    from PIL import Image, ImageChops, ImageOps, ImageStat
    with Image.open(reference) as src, Image.open(generated) as dst, Image.open(mask) as raw:
        if raw.size != src.size or abs((dst.width / dst.height) / (src.width / src.height) - 1) > 0.03:
            raise ValueError("Reference, mask or output framing mismatch")
        region = raw.convert("L").point(lambda p: 255 if p >= 128 else 0)
        if not 0.005 < ImageStat.Stat(region).mean[0] / 255 < 0.75:
            raise ValueError("Mask must identify a bounded editable region")
        delta = ImageChops.difference(src.convert("RGB"), dst.convert("RGB").resize(src.size))
        def change(area):
            return round(sum(ImageStat.Stat(delta, area).mean) / (3 * 255), 4)
        return {"inside": change(region), "outside": change(ImageOps.invert(region))}


@contextmanager
def installed(cfg, root):
    from playwright.sync_api import sync_playwright
    host = Path(__file__).resolve().parents[2] / "desktop/tests/packaged/studio-qa-host.mjs"
    app = Path(cfg["app"])
    with (root / "host.log").open("wb") as log:
        proc = subprocess.Popen([cfg["node"], str(host), str(app), digest(app), str(root / "profile"), cfg["node"]],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
                                creationflags=subprocess.CREATE_NO_WINDOW)
        reader = ThreadPoolExecutor(1)
        try:
            launch = json.loads(reader.submit(proc.stdout.readline).result(timeout=120))
            with sync_playwright() as pw:
                browser = pw.chromium.connect_over_cdp(f"http://127.0.0.1:{launch['port']}", timeout=20000)
                for context in browser.contexts:
                    for page in context.pages:
                        session = context.new_cdp_session(page)
                        target = session.send("Target.getTargetInfo")["targetInfo"]["targetId"]
                        session.detach()
                        if target == launch["target"]:
                            page.set_default_timeout(12000)
                            yield page
                            return
                raise RuntimeError("Owned WebView target missing")
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            reader.shutdown(wait=False)


def clock(text, suffix):
    found = re.search(r"(?<![\d:])((?:\d+:){1,2}\d{2})\s+" + suffix, text)
    if not found:
        return None
    seconds = 0
    for part in found[1].split(":"):
        seconds = seconds * 60 + int(part)
    return seconds


def check_timers(samples, duration, media):
    if duration < 5:
        return []
    problems = []
    elapsed = [(t, e) for t, e, _ in samples if e is not None]
    if len(elapsed) < 2:
        problems.append("Elapsed timer not observed twice")
    for (t, e), (next_t, next_e) in zip(elapsed, elapsed[1:]):
        if next_e < e or abs(next_e - e - (next_t - t)) > 2:
            problems.append("Elapsed timer jumped or went backwards")
            break
    if elapsed and abs(elapsed[-1][1] - elapsed[0][1] - (elapsed[-1][0] - elapsed[0][0])) > 3:
        problems.append("Elapsed timer drift exceeds three seconds")
    predictions = [(t, left) for t, _, left in samples if left is not None]
    if media and duration > 15 and not predictions:
        problems.append("No remaining-time estimate observed")
    if predictions:
        errors = sorted(abs(t + left - duration) for t, left in predictions)
        if errors[len(errors) // 2] > max(10, duration * 0.35):
            problems.append("Median remaining-time error exceeds tolerance")
    return problems


def check_program(path, edit=False):
    # Compare syntax, never execute generated code in the runner.
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 4096:
        raise ValueError("Missing or unexpected generated file")
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for name, op in [("add", ast.Add)] + ([("subtract", ast.Sub)] if edit else []):
        fn = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name]
        if len(fn) != 1 or [a.arg for a in fn[0].args.args] != ["a", "b"]:
            raise ValueError("Missing function or wrong signature: " + name)
        body = fn[0].body[1:] if ast.get_docstring(fn[0]) else fn[0].body
        expr = body[0].value if len(body) == 1 and isinstance(body[0], ast.Return) else None
        if not (isinstance(expr, ast.BinOp) and isinstance(expr.op, op)
                and isinstance(expr.left, ast.Name) and expr.left.id == "a"
                and isinstance(expr.right, ast.Name) and expr.right.id == "b"):
            raise ValueError("Wrong implementation: " + name)


ROUTES = {"chat": "/chatbot", "coding": "/coding", "image": "/images", "video": "/videos"}
ANSWERS = '[data-testid^="message-row-"][data-role="assistant"]'
QUESTIONS = '[data-testid^="message-row-"][data-role="user"]'
PENDING = '[data-testid^="message-pending-"]'
ROWS = '[data-testid^="tree-row-chat-"]'


class Studio:
    def __init__(self, page, root, cfg):
        self.page, self.root, self.cfg = page, root, cfg
        self.current = None
        self.errors = []
        page.on("pageerror", lambda error: self.errors.append(str(error)[:300]))

    def shot(self, label=None, **metrics):
        stop_check(self.root)
        if label:
            layout = self.page.evaluate("""() => ({
              overflow: document.documentElement.scrollWidth - innerWidth,
              clipped: [...document.querySelectorAll('button, [role="button"], label')]
                .filter(e => e.offsetWidth && e.scrollWidth > e.clientWidth + 3 && !e.title &&
                  ['hidden','clip'].includes(getComputedStyle(e).overflowX))
                .map(e => (e.innerText || e.getAttribute('aria-label') || '').slice(0,80)).filter(Boolean)
            })""")
            if layout["overflow"] > 2:
                self.rec.record["issues"].append("Horizontal overflow at " + label)
            metrics["layout"] = layout
        self.rec.frame(self.page.screenshot(type="jpeg", quality=86, timeout=10000), label, **metrics)

    def pick(self, kind, model):
        picker = self.page.get_by_test_id(kind + "-model-select")
        picker.wait_for()
        if picker.evaluate("e => e.tagName") == "SELECT":
            picker.select_option(value=model)
        else:
            picker.click()
            self.page.get_by_role("option", name=model, exact=True).click()
        self.page.wait_for_timeout(400)
        switch = self.page.get_by_test_id(kind + "-model-switch-dialog-switch")
        if switch.is_visible():
            self.shot("switch")
            switch.click()

    def verify_model(self, kind, model):
        picker = self.page.get_by_test_id(kind + "-model-select")
        actual = picker.evaluate("e => e.value || e.getAttribute('data-value') || e.title || e.innerText")
        if actual != model:
            raise ValueError(f"Requested model {model}, observed {actual}")
        self.rec.record["selected"] = actual

    def verify_transcript(self):
        rows = self.page.locator(QUESTIONS)
        rows.nth(len(self.prompts) - 1).wait_for(state="attached")
        texts = [" ".join(text.split()) for text in rows.all_inner_texts()]
        if len(texts) != len(self.prompts) or any(
                " ".join(prompt.split()) not in text for prompt, text in zip(self.prompts, texts)):
            raise ValueError("Restored session has different or reordered prompts")
        self.rec.record["restored_prompts"] = len(texts)

    def workspace(self, case):
        # Do not approve tool calls. Only select the new directory in the owned app.
        from pywinauto import Desktop
        import psutil
        folder = self.root / (case["id"] + "-workspace")
        folder.mkdir()
        self.folder = folder
        self.receipt = secrets.token_hex(8)
        self.check = folder / "check.py"
        self.check.write_text("from pathlib import Path\n"
                              f"Path('receipt.txt').write_text('{self.receipt}', encoding='ascii')\n"
                              f"print('{self.receipt}')\n", encoding="utf-8")
        self.check_hash = digest(self.check)
        primary = self.page.get_by_test_id("coding-workspace-primary")
        if self.page.get_by_test_id("coding-workspace-extra").count():
            raise RuntimeError("Unexpected additional agent workspace")
        if primary.count():
            primary.get_by_role("button", name=re.compile("Change primary folder")).click()
        else:
            self.page.get_by_test_id("coding-workspace-add").click()
        self.page.wait_for_timeout(1200)
        dialogs = [w for w in Desktop(backend="uia").windows(class_name="#32770")
                   if Path(psutil.Process(w.process_id()).exe()).resolve() == Path(self.cfg["app"]).resolve()]
        if len(dialogs) != 1:
            raise RuntimeError("Expected one installed-app folder dialog")
        dialog = Desktop(backend="uia").window(handle=dialogs[0].handle, process=dialogs[0].process_id())
        edit = dialog.child_window(auto_id="1152", control_type="Edit").wrapper_object()
        edit.set_edit_text(str(folder))
        dialog.child_window(auto_id="1", control_type="Button").wrapper_object().invoke()
        primary.wait_for()
        self.page.wait_for_function("""p => {
          const e = document.querySelector('[data-testid="coding-workspace-primary"]');
          return e && [e,...e.querySelectorAll('[title]')].some(x => [x.title,x.innerText].includes(p))
        }""", arg=str(folder))
        self.shot("workspace")

    def wait_for_operator(self):
        dialog = self.page.get_by_test_id("coding-tool-approval")
        if not dialog.is_visible():
            return
        print("Inspect the tool request in Studio. Decide manually. Waiting up to 120 seconds.", flush=True)
        self.shot("permission")
        deadline = time.monotonic() + 120
        while dialog.is_visible():
            if time.monotonic() >= deadline:
                raise TimeoutError("Tool request still awaiting a manual decision")
            self.shot()
            self.page.wait_for_timeout(400)
        self.shot("permission-closed")

    def run(self, case, rec):
        self.rec = rec
        kind, action, model = case["kind"], case["action"], case["model"]
        page, get = self.page, self.page.get_by_test_id
        new_model = self.current != (kind, model)
        if new_model:
            self.current = None
            self.prompts = []
            page.locator(f'a[href="{ROUTES[kind]}"]').first.click()
            get(kind + "-model-select").wait_for(timeout=45000)
            self.shot("route")
            if kind == "coding":
                self.workspace(case)
            if kind in ("coding", "chat") and page.locator(ANSWERS).count():
                get("folder-tree-new-chat").click()
            self.pick(kind, model)
            self.current = (kind, model)
        if action == "fresh":
            self.verify_transcript()
            selected = page.locator(ROWS + '[aria-selected="true"]')
            selected.first.wait_for()
            self.saved = selected.first.get_attribute("data-testid")
            get("folder-tree-new-chat").click()
            page.locator(ANSWERS).first.wait_for(state="hidden")
            page.locator(QUESTIONS).first.wait_for(state="detached")
            self.pick(kind, model)
            self.shot("new-session")
        if action == "resume":
            get(self.saved).click()
            page.locator(ROWS + '[aria-selected="true"]').and_(get(self.saved)).wait_for()
            self.verify_transcript()
            page.locator(ANSWERS).nth(1).wait_for(state="attached")
            self.shot("old-session")
        self.verify_model(kind, model)
        if kind == "coding" and (not self.folder.is_dir() or digest(self.check) != self.check_hash):
            raise RuntimeError("Agent workspace changed unexpectedly")
        prefix = "coding-input" if kind == "coding" else "media-composer"
        if case.get("attachment"):
            key = case["attachment"]
            source = self.root / (case["id"] + ".txt") if key == "note" else Path(self.cfg[key])
            rec.record["input_sha256"] = digest(source)
            get(prefix + "-file").set_input_files(str(source))
            page.locator('[data-testid^="media-composer-thumb-"],[data-testid^="media-composer-doc-"]').first.wait_for()
            self.shot("attached")
        box = get(prefix + "-textarea")
        box.fill(case["prompt"])
        self.shot("prompt")
        baseline = set(page.locator(ANSWERS).evaluate_all("rows => rows.map(r=>r.dataset.testid)"))
        start = time.monotonic()
        stop_check(self.root)
        get(prefix + "-submit").click()
        if kind in ("chat", "coding") and action != "fresh":
            self.prompts.append(case["prompt"])
        if action == "cancel":
            button = get(prefix + "-stop")
            button.wait_for()
            self.shot("before-stop")
            button.click()
            button.wait_for(state="hidden")
            page.locator(PENDING).first.wait_for(state="hidden")
            if not box.is_editable():
                raise RuntimeError("Composer stayed locked after cancellation")
            self.shot("cancelled")
            return
        media = kind in ("image", "video")
        seen_busy, stable, last, samples = False, 0, None, []
        phase, phase_start, phases = None, 0, []
        while True:
            stop_check(self.root)
            seconds = time.monotonic() - start
            if seconds > {"video": 1800, "image": 600}.get(kind, 240):
                raise TimeoutError("No stable completed response")
            if kind == "coding":
                self.wait_for_operator()
            if get("generation-failure-headline").is_visible() or get("coding-error").is_visible():
                self.shot("error")
                raise RuntimeError("Application displayed a generation or tool error")
            rows = page.locator(ANSWERS)
            pending = page.locator(PENDING)
            busy = pending.count() > 0 or get(prefix + "-stop").is_visible()
            timing = page.locator('[data-testid^="generation-clock-"]:visible')
            text = timing.last.inner_text() if timing.count() else (pending.last.inner_text() if pending.count() else "")
            elapsed, left = clock(text, "elapsed"), clock(text, "left")
            loading = page.locator('[data-testid^="model-load-progress-"]:visible').count() > 0
            current = "loading" if loading else ("generating" if busy else "idle")
            label = None
            if current != phase:
                if phase and phase != "idle":
                    phases.append((phase, samples, seconds - phase_start))
                phase, samples, phase_start = current, [], seconds
                label = phase
            samples.append((seconds - phase_start, elapsed, left))
            animations = page.evaluate("document.getAnimations().filter(a=>a.playState==='running').length")
            self.shot(label, busy=busy, phase=phase, animations=animations, elapsed=elapsed, remaining=left, since_send=round(seconds, 2))
            seen_busy |= busy
            if rows.count() and rows.last.get_attribute("data-testid") not in baseline and not busy:
                reply = rows.last
                result = reply.inner_text().strip()
                if media:
                    tag = "img" if kind == "image" else "video"
                    asset = reply.locator(f'{tag}[data-testid^="message-media-"]').first
                    ready = asset.count() and asset.evaluate("e => e.naturalWidth > 0 || (e.videoWidth > 0 && e.duration > 0)")
                else:
                    ready = bool(result)
                stable = stable + 1 if ready and result == last else 0
                last = result
                if stable >= 2:
                    break
            page.wait_for_timeout(300)
        rec.record.update(seconds=round(seconds, 2), answer=result[:5000], busy_seen=seen_busy)
        if seconds > 2 and not seen_busy:
            rec.record["issues"].append("No loading or streaming state observed")
        rec.record["phases"] = [{"state": name, "seconds": round(length, 2)} for name, _, length in phases]
        if kind != "coding":
            for name, readings, length in phases:
                rec.record["issues"].extend(name + ": " + finding for finding in check_timers(readings, length, media))
        self.shot("result")
        if case.get("attachment") and digest(source) != rec.record["input_sha256"]:
            raise ValueError("Input was modified")
        if media:
            asset.scroll_into_view_if_needed()
            output = self.root / (case["id"] + "-asset.png")
            if kind == "image":
                data = asset.evaluate("""img => {
                  const canvas=document.createElement('canvas');
                  canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;
                  canvas.getContext('2d').drawImage(img,0,0);
                  try {return canvas.toDataURL('image/png').split(',')[1]} catch {return null}
                }""")
                if data:
                    output.write_bytes(base64.b64decode(data, validate=True))
                else:
                    asset.screenshot(path=str(output))
                    rec.record["issues"].append("Original image pixels unavailable. Check rendered screenshot.")
            else:
                asset.screenshot(path=str(output))
            rec.record["screens"].append(output.name)
            if action in ("clothes", "remove"):
                changes = region_check(source, output, self.cfg[case["attachment"] + "_mask"])
                rec.record["region_change"] = changes
                if changes["outside"] > 0.08:
                    rec.record["issues"].append("Excessive pixel change outside the requested region")
                if changes["inside"] < 0.04:
                    rec.record["issues"].append("Requested edit region barely changed")
            if action == "followup":
                original = self.root / case["id"].replace("-followup", "-compose-asset.png")
                if digest(original) == digest(output):
                    raise ValueError("Follow-up returned unchanged first image")
            if kind == "video":
                duration = asset.evaluate("e => e.duration")
                rec.record["duration"] = duration
                asset.evaluate("async e => {e.muted=true; e.currentTime=0; await e.play()}")
                for i in range(min(int(duration * 4) + 1, 240)):
                    self.shot("playback" if i % 4 == 0 else None)
                    page.wait_for_timeout(250)
                if asset.evaluate("e => e.currentTime") < min(duration * .7, 2):
                    raise ValueError("Playback stalled")
        elif kind == "coding" and action in ("create", "edit", "command"):
            check_program(self.folder / "add.py", action == "edit")
            if digest(self.check) != self.check_hash:
                raise ValueError("Agent changed the command fixture")
            if action == "command":
                receipt = self.folder / "receipt.txt"
                if receipt.is_symlink() or receipt.read_text() != self.receipt or self.receipt not in result:
                    raise ValueError("Command receipt or answer mismatch")
        else:
            body = reply.locator('[data-testid^="message-bubble-"]').first
            answer = body.evaluate("""e => {
              const text=e.cloneNode(true);
              text.querySelectorAll('button,time,[data-testid^="message-origin-"],[data-testid^="message-meta-"],[data-testid^="message-time-"],[data-testid^="message-turn-status-"]').forEach(el=>el.remove());
              return text.textContent.trim()
            }""") if body.count() else result
            rec.record["answer"] = answer[:5000]
            if action == "format":
                if json.loads(answer) != [3, 7, 11]:
                    raise ValueError("Wrong JSON sequence")
            elif answer != case["expect"]:
                raise ValueError("Incorrect response, instruction following or session memory")
        if self.errors:
            rec.record["issues"].extend(self.errors)
            self.errors.clear()
