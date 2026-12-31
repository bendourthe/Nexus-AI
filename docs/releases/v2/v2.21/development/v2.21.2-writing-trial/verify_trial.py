"""Offline preparation and verification only. Never contact a model or publish a score."""
import argparse
import hashlib
import json
import random
import re
from datetime import datetime, timezone
from pathlib import Path

PROTOCOL = Path(__file__).with_name("protocol.md")
PILOT = "There is an update. The cafe opens at 7 am."
BASE = "Return just the final short post, at most 280 characters. Preserve all facts. Leave an already clean post unchanged."
EXTRA = "Lead with a concrete action, cut filler, use ordinary verbs and check each claim against the source."


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def order(seed):
    first = ["baseline", "candidate"] * 12
    random.Random(seed).shuffle(first)
    return [(arm, "candidate" if arm == "baseline" else "baseline") for arm in first]


def prepare(raw):
    text = raw.decode("utf-8").replace("\r\n", "\n")
    require(all(s in text for s in (BASE, EXTRA, PILOT)), "protocol wording changed")
    rows = re.findall(r"^(\d+)\. (.+)$", text.split("## Inputs\n")[1].split("## Pilot")[0], re.M)
    require([n for n, _ in rows] == [str(i) for i in range(1, 25)], "case IDs")
    briefs = [PILOT] + [s for _, s in rows]
    require(len(set(briefs)) == 25, "overlapping briefs")
    attempts = []
    for i, arms in enumerate([("baseline", "candidate")] + order(221201)):
        for arm in arms:
            system = BASE if arm == "baseline" else BASE + " " + EXTRA
            attempts.append({"id": f"{i}:{arm}", "system_sha256": digest(system),
                             "input_sha256": digest(briefs[i])})
    return briefs, {"protocol_sha256": hashlib.sha256(raw).hexdigest(), "attempts": attempts,
                    "presentation": order(221202), "temperature": 0, "seed": 2212, "max_tokens": 128}


def verify(briefs, plan, records, pilot=False):
    count = 2 if pilot else 50
    require(len(records) == count, "missing or extra attempts")
    outputs = {}
    require(len({row["attempt_id"] for row in records}) == count, "duplicate attempt")
    for key in ("model_digest", "runtime_revision", "endpoint"):
        require(all(row[key] == records[0][key] and isinstance(row[key], str) and row[key].strip()
                    for row in records), "runtime changed")
    require(re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", records[0]["model_digest"]), "model digest")
    require(re.fullmatch(r"http://(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}", records[0]["endpoint"])
            and int(records[0]["endpoint"].rsplit(":", 1)[1]) <= 65535, "loopback endpoint")
    for expected, row in zip(plan["attempts"], records):
        require(all(row.get(k) == v for k, v in expected.items()), "attempt order or input mismatch")
        require(row.get("status") == "complete", "incomplete attempt")
        require(isinstance(row["attempt_id"], str) and row["attempt_id"].strip(), "attempt id")
        for key in ("temperature", "seed", "max_tokens"):
            require(type(row[key]) is int and row[key] == plan[key], "decoding changed")
        post = row["output"]
        require(isinstance(post, str) and digest(post) == row["output_sha256"], "output digest")
        post = post.removesuffix("\n").removesuffix("\r")
        require(post.strip() and len(post) <= 280 and len(post.splitlines()) == 1
                and not re.search(r"\b(?:option|answer|version)\s+[AB12]:", post, re.I), "post format")
        require(type(row["wall_ms"]) in (int, float) and 0 < row["wall_ms"] <= 90000, "timeout")
        for key in ("prompt_tokens", "generated_tokens", "ram_bytes", "peak_gpu_bytes"):
            require(type(row[key]) is int and row[key] >= (0 if key == "peak_gpu_bytes" else 1), key)
        require(row["generated_tokens"] <= plan["max_tokens"], "token limit")
        outputs[expected["id"]] = post
    if pilot:
        return []
    pairs = []
    for i, (a, b) in enumerate(plan["presentation"], 1):
        brief = briefs[i]
        pairs.append({"case": i, "brief": brief, "facts": brief.partition(". ")[2] if i <= 16 else brief,
                      "A": outputs[f"{i}:{a}"], "B": outputs[f"{i}:{b}"]})
    return pairs


def local_file(path):
    path = path.resolve()
    require(not any((parent / ".git").exists() for parent in path.parents), "use a directory outside Git")
    return path


def save(path, data):
    with local_file(path).open("x", encoding="utf-8") as stream:
        json.dump(data, stream, ensure_ascii=False, indent=2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("receipt", type=Path)
    parser.add_argument("--freeze", action="store_true")
    parser.add_argument("--ledger", type=Path)
    parser.add_argument("--pilot", action="store_true", help="verify the first two attempts only")
    parser.add_argument("--blind", type=Path)
    args = parser.parse_args()
    require(not args.pilot or (args.ledger and not args.blind), "pilot cannot export pairs")
    briefs, plan = prepare(PROTOCOL.read_bytes())
    if args.freeze:
        require(not args.ledger and not args.blind, "freeze separately before collection")
        save(args.receipt, {"utc": datetime.now(timezone.utc).isoformat(), "plan": plan})
    receipt = json.loads(local_file(args.receipt).read_text(encoding="utf-8"))
    require(receipt["plan"] == json.loads(json.dumps(plan)), "frozen plan mismatch")
    if args.ledger:
        records = [json.loads(line) for line in local_file(args.ledger).read_text(encoding="utf-8").splitlines()]
        pairs = verify(briefs, plan, records, args.pilot)
        if args.pilot:
            print("Two pilot records verified. HOLD pending human format review and qualification.")
            return
        if args.blind:
            save(args.blind, pairs)
        print("24 pairs checked. HOLD pending independent qualification and blinded review.")
    else:
        require(not args.blind, "missing ledger")
        print("Protocol only. 1 pilot and 24 pairs. HOLD pending qualification and collection.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, UnicodeError, ValueError, TypeError, KeyError, IndexError, AttributeError):
        raise SystemExit("HOLD: invalid or incomplete local evidence")
