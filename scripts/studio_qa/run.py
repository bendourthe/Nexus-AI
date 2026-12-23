"""Nexus installed acceptance. Preview and review commands cannot launch the product."""

import argparse
import html
import json
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import time

from plan import RUBRIC, cases, compare, estimate, save, summarize, validate

REPO = Path(__file__).resolve().parents[2]


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def confirm(cfg, ask=input):
    low, high = estimate(cfg)
    print(f"Estimated {low}-{high} minutes, excluding large downloads, corrections and reruns.")
    print("This computer will be unavailable. The installer may change files and download models.")
    print("The run records installer and app windows, responses, input copies and model outputs locally.")
    print("Use a disposable Windows test account and non-private fixtures. Tool approvals remain manual.")
    print("Installer:", cfg["installer"], "Target:", cfg["app"])
    phrase = "START " + secrets.token_hex(3).upper()
    return ask(f"Type {phrase} to confirm this run or press Enter to cancel: ").strip() == phrase


def verify_files(root, record):
    from PIL import Image
    from desktop import digest
    hashes = {}
    video = record.get("video")
    screens = record["screens"]
    if not isinstance(video, str) or not video.endswith(".mp4") or video in screens:
        raise ValueError("Missing separate MP4 recording")
    if not any(name.endswith(".png") for name in screens):
        raise ValueError("Missing PNG screenshot")
    for filename in [*screens, video]:
        if not filename or Path(filename).name != filename:
            raise ValueError("Missing recording or invalid evidence name")
        path = root / filename
        if path.is_symlink() or not path.is_file():
            raise ValueError("Missing evidence: " + filename)
        if filename.endswith(".png"):
            with Image.open(path) as image:
                image.verify()
        elif filename.endswith(".mp4"):
            probe = subprocess.run(
                ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                 "stream=width,height,nb_frames,duration", "-of", "json", str(path)],
                check=True, timeout=20, capture_output=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            streams = json.loads(probe.stdout)["streams"]
            if not streams or int(streams[0].get("nb_frames", 0)) < 2 or float(streams[0].get("duration", 0)) <= 0:
                raise ValueError("No playable video frames")
        else:
            raise ValueError("Unknown evidence type")
        hashes[filename] = digest(path)
    return hashes


def assess(root, *, final=True):
    plan, records, reviews = (read(root / f"{key}.json") for key in ("plan", "records", "reviews"))
    for key, record in records.items():
        if final:
            try:
                if verify_files(root, record) != record.get("hashes"):
                    record["issues"].append("Evidence changed since capture")
            except Exception as error:
                record["issues"].append("Invalid evidence: " + str(error)[:250])
    report = summarize(plan, records, reviews)
    coverage = read(root / "coverage.json")
    report["coverage_pending"] = []
    evidence = {path for rec in records.values() for path in rec.get("hashes", {})}
    inventory = read(root / "inventory.json")
    if not inventory or (root / "interruption.json").exists():
        report["passed"] = False
    for name in inventory:
        item = coverage.get(name, {})
        refs = item.get("evidence", [])
        observed = item.get("observed")
        if not (isinstance(observed, str) and observed.strip() and refs and all(
                ref in evidence and Path(ref).name == ref and (root / ref).is_file()
                and Path(ref).suffix.lower() in (".png", ".mp4") for ref in refs)
                and type(item.get("score")) is int and 90 <= item["score"] <= 100):
            report["coverage_pending"].append(name)
    if report["coverage_pending"]:
        report["passed"] = False
    save(root / "findings.json", report)
    rows = []
    esc = html.escape
    for case in plan:
        key = case["id"]
        rec = records.get(key, {})
        review = reviews[key]
        files = "".join(f'<a href="{esc(p)}"><img loading="lazy" src="{esc(p)}"></a>' for p in rec.get("screens", []))
        clip = f'<video controls preload="none" src="{esc(rec["video"])}"></video>' if rec.get("video") else ""
        attachment = case.get("attachment")
        if attachment in ("portrait", "desk", "lake"):
            files = f'<img alt="Reference" src="{attachment}.png">' + files
        if case.get("compare"):
            first = key.rsplit("-", 1)[0] + "-" + case["compare"] + "-asset.png"
            files = f'<img alt="Previous output" src="{esc(first)}">' + files
        issues = next((f["issues"] for f in report["findings"] if f["id"] == key), [])
        rows.append(f'<section><h2>{esc(key)} / {esc(case.get("model",""))}</h2>'
                    f'<p>{esc(case.get("prompt",""))}</p><b>{esc(case["expect"])}</b>'
                    f'<pre>{esc(rec.get("answer",""))}</pre>{clip}<div>{files}</div>'
                    f'<p>{esc(review["notes"])}</p><strong>{esc(", ".join(issues))}</strong></section>')
    page = ('<!doctype html><meta charset="utf-8"><title>Nexus acceptance</title>'
            '<style>body{max-width:1100px;margin:3em auto;font:16px system-ui;color:#183145}'
            'section{padding:16px;border-top:1px solid #BBCBD8}img{width:31%;margin:1%;vertical-align:top}'
            'video{width:70%}strong{color:#9b2818}pre{white-space:pre-wrap}p{overflow-wrap:anywhere}</style>'
            f'<h1>Nexus acceptance / {"PASS" if report["passed"] else "OPEN"}</h1>'
            f'<p>{report["accepted"]} of {len(plan)} accepted. Inventory still open: '
            f'{esc(", ".join(report["coverage_pending"]))}</p>' + "".join(rows))
    (root / "report.html").write_text(page, encoding="utf-8")
    return report


def check_target(cfg, version_info=None) -> str | None:
    app = Path(cfg["app"])
    if app.is_symlink() or app.name.lower() not in ("nexus-shell.exe", "nexus.exe", "nexus ai studio.exe"):
        raise ValueError("Expected a Nexus executable at the installation destination")
    if version_info is None:
        if app.exists():
            raise ValueError("Use a clean test account and an empty application destination")
        return None
    if not app.is_file():
        raise ValueError("Missing installed application")
    info = version_info(str(app), "\\")
    major_minor, patch_build = info["ProductVersionMS"], info["ProductVersionLS"]
    actual = f"{major_minor >> 16}.{major_minor & 65535}.{patch_build >> 16}"
    if actual != cfg["version"]:
        raise ValueError(f"Installed version {actual} does not match {cfg['version']}")
    return actual


def walkthrough(studio, feature, recorder):
    import msvcrt
    studio.rec = recorder
    print("Supervised feature:", feature, flush=True)
    print("Exercise it in Studio. Return to this terminal and press D when done or S to skip.", flush=True)
    started = time.monotonic()
    last = -10
    while time.monotonic() - started < 300:
        seconds = time.monotonic() - started
        label = "inspect" if seconds - last >= 10 else None
        if label:
            last = seconds
        studio.shot(label, feature=feature)
        if msvcrt.kbhit():
            key = msvcrt.getwch().lower()
            if key == "s":
                raise ValueError("Walkthrough skipped")
            if key == "d" and seconds >= 1:
                studio.shot("completed")
                recorder.record["issues"].extend(studio.errors)
                studio.errors.clear()
                return
        studio.page.wait_for_timeout(300)
    raise TimeoutError("Walkthrough did not finish within five minutes")


def live(cfg, dest):
    import importlib.util
    from capture import Recorder, Stopped, installer, stop_check
    from desktop import Studio, digest, installed, region_check
    from PIL import Image

    if sys.platform != "win32" or not sys.stdin.isatty():
        raise RuntimeError("Live runs require an interactive Windows terminal")
    for module in ("pywinauto", "psutil", "playwright.sync_api", "win32gui"):
        if not importlib.util.find_spec(module):
            raise RuntimeError("Missing prerequisite: " + module)
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        raise RuntimeError("FFmpeg and ffprobe required")
    for field in ("installer", "portrait", "desk", "lake", "portrait_mask", "desk_mask"):
        if not Path(cfg[field]).is_file():
            raise FileNotFoundError(field)
    if digest(cfg["installer"]) != cfg["installer_sha256"].lower():
        raise ValueError("Installer digest mismatch")
    for kind in ("chat", "coding", "video", "image"):
        if any(model.startswith(kind + "-model-") for model in cfg[kind]):
            raise ValueError("Replace example model IDs before running")
    for item in ("portrait", "desk"):
        region_check(cfg[item], cfg[item], cfg[item + "_mask"])
    with Image.open(cfg["lake"]) as lake:
        lake.verify()
    inventory = [f["name"] for f in read(REPO / "feature_list.json")["features"] if f["region"] != "readme:cli-tools"]
    if set(cfg.get("walkthroughs", [])) - set(inventory):
        raise ValueError("Use feature names from the installed product inventory")
    check_target(cfg)
    if not confirm(cfg):
        print("Cancelled before capture or launch.")
        return 2
    if digest(cfg["installer"]) != cfg["installer_sha256"].lower():
        raise ValueError("Installer changed")
    token = secrets.token_hex(4).upper()
    root = dest.resolve() / (time.strftime("%Y%m%d-%H%M%S-") + token)
    if root.is_relative_to(REPO):
        raise ValueError("Evidence must be outside the source tree")
    root.mkdir(parents=True)
    print(f"Evidence: {root}\nStop new actions with: New-Item -ItemType File -Path '{root / 'STOP'}'", flush=True)
    for field in ("portrait", "desk", "lake", "portrait_mask", "desk_mask"):
        with Image.open(cfg[field]) as image:
            image.convert("RGB").save(root / (field + ".png"))
        cfg[field] = str(root / (field + ".png"))
    plan = list(cases(cfg))
    for case in plan:
        if case.get("attachment") == "note":
            (root / (case["id"] + ".txt")).write_text("Shipment code: " + case["expect"], encoding="utf-8")
    records = {}
    save(root / "plan.json", plan)
    save(root / "records.json", records)
    save(root / "rubric.json", RUBRIC)
    save(root / "reviews.json", {c["id"]: dict(reviewed=False, scores=dict.fromkeys(RUBRIC), notes="", defects=[]) for c in plan})
    save(root / "inventory.json", inventory)
    save(root / "coverage.json", {name: dict(observed="", score=None, evidence=[]) for name in inventory})
    save(root / "run.json", {"installer_sha256": cfg["installer_sha256"], "started": time.time(),
                             "checkpoint": cfg["checkpoint"], "version": cfg["version"]})

    def exercise(case, drive):
        key = case["id"]
        print(key, case.get("model", ""), flush=True)
        rec = records[key] = {"status": "running", "screens": [], "issues": []}
        save(root / "records.json", records)
        try:
            with Recorder(root, key, rec) as recorder:
                try:
                    drive(recorder)
                except Stopped:
                    raise
                except Exception:
                    if case["kind"] != "installer":
                        try:
                            recorder.frame(studio.page.screenshot(timeout=2000), "failure")
                        except Exception as error:
                            rec["issues"].append("Failure frame unavailable: " + str(error)[:120])
                    raise
            rec["hashes"] = verify_files(root, rec)
            rec["status"] = "observed"
        except Stopped:
            rec["status"] = "stopped"
            raise
        except Exception as error:
            rec["status"] = "failed"
            rec["issues"].append(str(error)[:800])
            print("Finding:", rec["issues"][-1], flush=True)
        finally:
            save(root / "records.json", records)
            assess(root, final=False)
        return rec["status"] == "observed"

    try:
        if not exercise(plan[0], lambda rec: installer(cfg, rec)):
            return 1
        stop_check(root)
        if not Path(cfg["node"]).is_file():
            raise FileNotFoundError("Installed node runtime not found")
        import win32api
        meta = read(root / "run.json")
        meta["installed_version"] = check_target(cfg, win32api.GetFileVersionInfo)
        meta.update(app_sha256=digest(cfg["app"]), node_sha256=digest(cfg["node"]))
        save(root / "run.json", meta)
        with installed(cfg, root) as page:
            studio = Studio(page, root, cfg)
            failed = set()
            for case in plan[1:]:
                stop_check(root)
                if case["kind"] == "walkthrough":
                    exercise(case, lambda rec: walkthrough(studio, case["model"], rec))
                    continue
                group = (case["kind"], case["model"])
                if group in failed:
                    continue
                if not exercise(case, lambda rec: studio.run(case, rec)):
                    failed.add(group)
                    if case["kind"] == "coding" or page.locator('[data-testid$="-stop"]:visible').count():
                        break
    except Exception as error:
        save(root / "interruption.json", {"error": str(error)[:800]})
        print("Interrupted:", error)
    finally:
        report = assess(root)
        print(root / "report.html", flush=True)
    return 0 if report["passed"] else 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("preview", "run", "review"))
    parser.add_argument("path", type=Path, help="Config JSON for preview/run or evidence directory for review")
    parser.add_argument("--output", type=Path, default=Path.home() / "Nexus-QA")
    parser.add_argument("--previous", type=Path, help="Compare reviewed findings with a prior evidence directory")
    args = parser.parse_args()
    if args.action == "review":
        report = assess(args.path)
        if args.previous:
            change = compare(read(args.previous / "findings.json"), report)
            save(args.path / "changes.json", change)
            print(json.dumps(change))
        print(f"{report['accepted']}/{report['cases']} accepted, {len(report['coverage_pending'])} coverage items pending")
        return 0 if report["passed"] else 1
    cfg = read(args.path)
    validate(cfg)
    if args.action == "preview":
        low, high = estimate(cfg)
        print(f"{len(list(cases(cfg)))} cases. Estimated {low}-{high} minutes plus downloads and review.")
        print("Computer unavailable during live testing. Preview only. No launch, installation or capture.")
        return 0
    return live(cfg, args.output)


if __name__ == "__main__":
    raise SystemExit(main())
