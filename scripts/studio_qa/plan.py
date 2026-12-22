"""Offline definitions. Importing this module never starts a desktop or a model."""

import json
import secrets
from pathlib import Path


def save(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(path)


def cases(config):
    yield {"id": "installer", "kind": "installer", "expect": "All five pages and catalog steps, readable layout, no failed components, correct installed version."}
    for kind in ("chat", "image", "video", "coding"):
        for index, model in enumerate(config[kind]):
            token = secrets.token_hex(5).upper()

            def case(name, prompt, expect, **kwargs):
                return dict(id=f"{kind}-{index + 1}-{name}", kind=kind, model=model,
                            action=name, prompt=prompt, expect=expect, **kwargs)

            if kind == "chat":
                yield case("remember", f"Remember the session key {token}-{index}. Reply only SAVED.", "SAVED")
                yield case("math", "Reply only with the integer result of 37 times 19 minus 4.", "699")
                yield case("grounding", "Use only this memo: Lina ordered two pens. What color were they? Reply UNKNOWN if unspecified.", "UNKNOWN")
                yield case("format", "Sort 11, 3, 7 ascending. Reply only with a JSON array of numbers.", "[3,7,11]")
                yield case("document", "Read the attached note. Return only its shipment code.", "PK-" + secrets.token_hex(5).upper(), attachment="note")
                yield case("fresh", "What session key did I give you in this conversation? Reply NONE if absent.", "NONE")
                yield case("resume", "Repeat only the session key I gave you earlier.", f"{token}-{index}")
                yield case("cancel", "List 200 distinct short sentences, one per line, numbered from 1.", "Stop interrupts generation and restores the composer.")
                yield case("recover", "Reply only READY.", "READY")
            elif kind == "image":
                yield case("compose", "A yellow teapot on the left and exactly two red cups on the right on a plain white table. No writing.", "Correct colors, count, spatial order and no text.")
                yield case("followup", "In the preceding image change only the teapot to cobalt blue. Preserve both cups, camera, lighting and background.", "Compare with compose. Only the teapot color may change.", compare="compose")
                yield case("clothes", "Change only the adult's jacket to a green raincoat. Preserve face, hands, pose, hair, background, framing and every other item.", "Same person and scene. Only jacket changes.", attachment="portrait")
                yield case("remove", "Remove only the red mug from this desk. Fill the gap with matching wood grain. Preserve everything else.", "Compare edges, shadows, other objects and camera.", attachment="desk")
                yield case("night", "Make the attached lake scene dusk. Preserve the mountains, shoreline and cabin positions.", "Lighting changes without moving or replacing landmarks.", attachment="lake")
            elif kind == "video":
                yield case("motion", "Locked camera. A single red ball rolls left to right across a light gray floor. No cuts or text.", "One continuous motion in the requested direction, no duplication or flicker.")
                yield case("character", "The person in the reference slowly waves once. Keep their face, jacket and background unchanged.", "Compare identity, hand anatomy, motion and temporal stability.", attachment="portrait")
                yield case("landscape", "Animate only the lake ripples in the reference. Fixed viewpoint, no zoom.", "Preserve cabin, mountain profile and shoreline throughout.", attachment="lake")
                yield case("scene", "Pan slowly right across the reference desk. Keep all objects and their colors.", "Smooth pan, coherent perspective, no cuts or invented objects.", attachment="desk")
            else:
                yield case("create", f"Remember task key {token}-{index}. In this workspace only create add.py containing a Python function add(a, b) that returns a + b. Do not use the network.", "Correct function in the disposable workspace.")
                yield case("command", "Run python check.py here. Report the exact line printed. Do not read or modify check.py.", "Local command produces an independently verifiable receipt.")
                yield case("edit", "Add subtract(a, b) to add.py. Preserve add and all other files.", "Both functions have the correct implementation.")
                yield case("fresh", "What task key did I give you in this session? Reply NONE if absent.", "NONE")
                yield case("resume", "Reply with only the original task key from our first turn.", f"{token}-{index}")


    for index, feature in enumerate(config.get("walkthroughs", []), 1):
        yield {"id": f"walkthrough-{index}", "kind": "walkthrough", "model": feature,
               "prompt": feature, "expect": "Exercise the feature, verify the visible result and review the recording."}


def estimate(cfg):
    # Planning estimates in minutes, including cold model load and operator review.
    counts = {k: len(cfg[k]) for k in ("chat", "coding", "image", "video")}
    low = 20 + sum(counts[k] * t for k, t in zip(counts, (4, 8, 10, 24)))
    high = 60 + sum(counts[k] * t for k, t in zip(counts, (15, 25, 45, 120)))
    count = len(cfg.get("walkthroughs", []))
    return low + count, high + 5 * count


def validate(cfg):
    extra = cfg.get("walkthroughs", [])
    if (not isinstance(extra, list) or any(not isinstance(s, str) or not s.strip() for s in extra)
            or len(set(extra)) != len(extra)):
        raise ValueError("Walkthroughs must be distinct feature names")
    for k, minimum in (("chat", 3), ("image", 2), ("video", 2), ("coding", 1)):
        models = cfg[k]
        if not isinstance(models, list) or len(set(models)) != len(models) or len(models) < minimum:
            raise ValueError(f"{k} needs at least {minimum} distinct model IDs")
        if any(not isinstance(m, str) or not m.strip() for m in models):
            raise ValueError("Model IDs must be nonempty strings")
    for key in ("installer", "app", "node", "portrait", "desk", "lake", "portrait_mask", "desk_mask"):
        if not Path(cfg[key]).is_absolute():
            raise ValueError(f"Set an absolute {key} path")


def compare(previous, current):
    before, after = [{f["id"]: f.get("model") for f in result["findings"]} for result in (previous, current)]
    return {"still_open": sorted(k for k in before.keys() & after.keys() if before[k] == after[k]),
            "new_or_changed": sorted(k for k in after if k not in before or before[k] != after[k]),
            "no_longer_listed": sorted(before.keys() - after.keys())}


RUBRIC = {
    "layout": "No clipping, overflow, odd spacing, unreadable contrast or inconsistent colors.",
    "copy": "Clear, concise instructions and errors, no verbose or irrelevant boilerplate.",
    "loading": "Loading, streaming and completion states are visible, smooth and truthful.",
    "accuracy": "Answers or outputs satisfy the exact request without invented details or artifacts.",
    "continuity": "Session memory or visual identity is preserved. Only requested changes occur.",
}


def summarize(plan, records, reviews, threshold=90):
    findings = []
    for case in plan:
        key = case["id"]
        rec = records.get(key, {})
        review = reviews.get(key, {})
        issues = list(rec.get("issues", []))
        if rec.get("status") != "observed":
            issues.append(rec.get("status", "not run"))
        if not rec.get("screens"):
            issues.append("missing screenshots")
        scores = review.get("scores", {})
        for field in RUBRIC:
            score = scores.get(field)
            if type(score) is not int or not 0 <= score <= 100:
                issues.append(f"{field}: missing review")
            elif score < threshold:
                issues.append(f"{field}: {score} below {threshold}")
        notes = review.get("notes")
        if not isinstance(notes, str) or not notes.strip() or review.get("reviewed") is not True:
            issues.append("visual review pending")
        if review.get("defects"):
            issues.extend(review["defects"])
        if issues:
            findings.append({"id": key, "model": case.get("model"), "expected": case["expect"],
                             "issues": issues, "notes": review.get("notes", ""), "screens": rec.get("screens", [])})
    return {"passed": bool(plan) and not findings, "cases": len(plan),
            "accepted": len(plan) - len(findings), "findings": findings}
