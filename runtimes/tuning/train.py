"""Bounded offline Unsloth Core worker for an owned tuning job."""

from __future__ import annotations

import argparse
import errno
import hashlib
from importlib import metadata
import importlib.util
import json
import math
import os
from pathlib import Path
import runpy
import shutil
import sys
import time


def verify_runtime_pins(file: str | None = None) -> None:
    pins = (
        Path(file)
        if file
        else Path(__file__).resolve().parents[2]
        / "core"
        / "tuning"
        / "unsloth-pins.json"
    )
    contract = json.loads(pins.read_text(encoding="utf-8"))
    expected = {item["name"]: item["version"] for item in contract["provisioned"]}
    if set(expected) != {"unsloth", "unsloth-zoo", "gguf"}:
        raise ValueError("training-runtime-pin-manifest-invalid")
    if any(metadata.version(name) != version for name, version in expected.items()):
        raise ValueError("training-runtime-pin-mismatch")


def hold_system_awake(active: bool) -> None:
    # A GPU job must not let an idle machine sleep mid-step.
    if sys.platform == "win32":
        import ctypes

        es_continuous, es_system_required = 0x80000000, 0x00000001
        ctypes.windll.kernel32.SetThreadExecutionState(
            es_continuous | (es_system_required if active else 0)
        )


def dataset_rows(file: Path) -> list[dict]:
    if not file.is_file() or file.stat().st_size > 8 * 1024 * 1024:
        raise ValueError("dataset-missing-or-too-large")
    rows = [
        json.loads(line)
        for line in file.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    if not 3 <= len(rows) <= 512:
        raise ValueError("dataset-requires-3-to-512-records")
    for row in rows:
        messages = row.get("messages") if isinstance(row, dict) else None
        if not isinstance(messages, list) or not messages:
            raise ValueError("dataset-messages-invalid")
        for message in messages:
            if (
                not isinstance(message, dict)
                or message.get("role") not in ("system", "user", "assistant", "tool")
                or not isinstance(message.get("content"), str)
                or not message["content"].strip()
            ):
                raise ValueError("dataset-message-invalid")
    if not any(
        message["role"] == "assistant"
        for row in rows
        for message in row["messages"]
    ):
        raise ValueError("dataset-assistant-answer-required")
    if len({json.dumps(row, sort_keys=True) for row in rows}) != len(rows):
        raise ValueError("dataset-duplicate-records")
    return rows


class AssistantSpanError(ValueError):
    """The template did not preserve a provable response boundary."""


def build_labels(tokenizer, messages, max_length):
    """Return right-truncated IDs and labels, or None for an unusable row."""
    turns = [i for i, message in enumerate(messages) if message["role"] == "assistant"]
    if not turns:
        return None

    def render(prefix, generate=False):
        return tokenizer.apply_chat_template(
            prefix, tokenize=True, add_generation_prompt=generate
        )

    full = render(messages)
    ids = full[:max_length]
    labels = [-100] * len(ids)
    for index in turns:
        if index == 0:
            raise AssistantSpanError("assistant-span-missing-prompt")
        prompt = render(messages[:index], True)
        if not prompt or full[: len(prompt)] != prompt:
            raise AssistantSpanError("assistant-span-prefix-mismatch")
        start = len(prompt)
        if start >= len(ids):
            break
        through = full if index == len(messages) - 1 else render(messages[: index + 1])
        if len(through) <= start or full[: len(through)] != through:
            raise AssistantSpanError("assistant-span-end-mismatch")
        end = min(len(through), len(ids))
        labels[start:end] = ids[start:end]
    if all(token == -100 for token in labels):
        return None
    return ids, labels


def prepare_rows(tokenizer, rows, max_length, check_deadline):
    prepared = []
    skipped = failed = 0
    for row in rows:
        check_deadline()
        try:
            item = build_labels(tokenizer, row["messages"], max_length)
        except AssistantSpanError as error:
            failed += 1
            print(json.dumps({"kind": "row-error", "error": str(error)}), file=sys.stderr)
            continue
        if item is None:
            skipped += 1
        else:
            prepared.append(item)
    counts = {"skippedRows": skipped, "failedRows": failed}
    print(json.dumps({"kind": "row-counts", **counts}), file=sys.stderr, flush=True)
    if len(prepared) < 2:
        raise ValueError("training-insufficient-assistant-rows")
    return prepared, counts


def validate_gguf(file: Path) -> None:
    from gguf import GGUFReader

    reader = GGUFReader(str(file))
    if not reader.tensors:
        raise ValueError("export-has-no-tensors")
    size = file.stat().st_size
    for tensor in reader.tensors:
        if tensor.n_bytes <= 0 or tensor.data_offset + tensor.n_bytes > size:
            raise ValueError("export-tensor-truncated")


def resume_state(directory: Path, expected: dict) -> dict:
    state = json.loads((directory / "training-state.json").read_text(encoding="utf-8"))
    if any(state.get(key) != value for key, value in expected.items()):
        raise ValueError("checkpoint-inputs-changed")
    if (
        not isinstance(state.get("step"), int)
        or not 0 < state["step"] <= expected["maxSteps"]
    ):
        raise ValueError("checkpoint-step-invalid")
    if (
        not (directory / "optimizer.safetensors").is_file()
        or not (directory / "adapter_config.json").is_file()
    ):
        raise ValueError("checkpoint-incomplete")
    return state


def save_optimizer_state(optimizer, directory: Path) -> None:
    from safetensors.torch import save_file

    tensors = {
        f"{pid}.{name}": tensor.detach().cpu().contiguous()
        for pid, state in optimizer.state_dict()["state"].items()
        for name, tensor in state.items()
    }
    save_file(tensors, str(directory / "optimizer.safetensors"))


def load_optimizer_state(optimizer, directory: Path, parameter_count: int) -> None:
    from safetensors.torch import load_file

    tensors = load_file(str(directory / "optimizer.safetensors"), device="cpu")
    restored = {}
    for name, tensor in tensors.items():
        pid_text, field = name.split(".", 1)
        pid = int(pid_text)
        if not 0 <= pid < parameter_count or field not in (
            "step",
            "exp_avg",
            "exp_avg_sq",
        ):
            raise ValueError("checkpoint-optimizer-invalid")
        restored.setdefault(pid, {})[field] = tensor
    if not restored or any(
        set(state) != {"step", "exp_avg", "exp_avg_sq"} for state in restored.values()
    ):
        raise ValueError("checkpoint-optimizer-incomplete")
    optimizer.load_state_dict(
        {"state": restored, "param_groups": optimizer.state_dict()["param_groups"]}
    )


def weights_bytes(base: Path) -> int:
    return sum(file.stat().st_size for file in base.glob("*.safetensors"))


def require_disk_space(directory: Path, needed: int) -> None:
    if shutil.disk_usage(directory).free < needed:
        raise ValueError("training-disk-space-insufficient")


def run_converter(converter: Path, merged: Path, export: Path, *extra: str) -> None:
    # Keep conversion in this worker, so cancellation cannot orphan a child.
    # run_path does not add the script folder to sys.path the way `python script`
    # does, and the converter imports its sibling `conversion` package.
    # v2.17.0 T111: the converter needs the gguf-py shipped beside it at the
    # same pinned commit (its module tables name tensors the PyPI release does
    # not have). The caller may already have imported the PyPI gguf, so those
    # modules are set aside while the converter runs and restored afterwards.
    old_argv, old_path = sys.argv, list(sys.path)
    saved = {k: v for k, v in sys.modules.items() if k == "gguf" or k.startswith("gguf.")}
    try:
        for name in saved:
            del sys.modules[name]
        sys.argv = [str(converter), str(merged), "--outfile", str(export)]
        sys.argv += ["--outtype", "f16", *extra]
        sys.path.insert(0, str(converter.parent))
        local_gguf = converter.parent / "gguf-py"
        if local_gguf.is_dir():
            sys.path.insert(0, str(local_gguf))
        try:
            runpy.run_path(str(converter), run_name="__main__")
        except SystemExit as error:
            if error.code not in (None, 0):
                raise ValueError("gguf-conversion-failed") from error
    finally:
        sys.argv = old_argv
        sys.path[:] = old_path
        for name in [k for k in sys.modules if k == "gguf" or k.startswith("gguf.")]:
            del sys.modules[name]
        sys.modules.update(saved)


def train(args: argparse.Namespace) -> dict:
    os.environ.update(
        HF_HUB_OFFLINE="1",
        TRANSFORMERS_OFFLINE="1",
        HF_HUB_DISABLE_TELEMETRY="1",
        WANDB_DISABLED="true",
        UNSLOTH_DISABLE_STATISTICS="1",
    )
    if args.stub:
        raise ValueError("stub-training-disabled")
    base = Path(args.base_model).resolve()
    converter = Path(args.converter).resolve() if args.converter else None
    if not (base / "config.json").is_file() or not any(base.glob("*.safetensors")):
        raise ValueError("local-training-weights-missing")
    if (
        converter is None
        or not converter.is_file()
        or converter.name != "convert_hf_to_gguf.py"
    ):
        raise ValueError("local-gguf-converter-missing")
    if importlib.util.find_spec("gguf") is None:
        vendored = converter.parent / "gguf-py"
        if not (vendored / "gguf" / "__init__.py").is_file():
            raise ValueError("local-gguf-reader-missing")
        sys.path.insert(0, str(vendored))
    dataset = Path(args.dataset)
    dataset_sha = hashlib.sha256(dataset.read_bytes()).hexdigest()
    rows = dataset_rows(dataset)
    identity = {
        "jobId": args.job_id,
        "baseModel": str(base),
        "datasetSha256": dataset_sha,
        "rank": args.rank,
        "seqLen": args.seq_len,
        "accum": args.accum,
        "maxSteps": args.max_steps,
        "optimizer": "AdamW",
        "lossPolicy": "assistant-only-v1",
        "learningRate": 2e-4,
    }
    resume = resume_state(Path(args.resume), identity) if args.resume else None
    verify_runtime_pins(args.pins)
    from unsloth import FastLanguageModel
    import torch
    import gguf  # noqa: F401 - require the local export reader before training

    if not torch.cuda.is_available():
        raise ValueError("training-cuda-unavailable")
    torch.manual_seed(3407)
    torch.cuda.set_per_process_memory_fraction(0.9)
    torch.cuda.reset_peak_memory_stats()
    started = time.monotonic()

    def check_deadline():
        if time.monotonic() - started > args.max_seconds:
            raise TimeoutError("training-timeout")

    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=False)
    model, tokenizer = FastLanguageModel.from_pretrained(
        model_name=str(base),
        max_seq_length=args.seq_len,
        load_in_4bit=True,
        local_files_only=True,
        trust_remote_code=False,
    )
    if not tokenizer.chat_template:
        raise ValueError("training-chat-template-missing")
    model = FastLanguageModel.get_peft_model(
        model,
        r=args.rank,
        lora_alpha=args.rank,
        target_modules=[
            "q_proj",
            "k_proj",
            "v_proj",
            "o_proj",
            "gate_proj",
            "up_proj",
            "down_proj",
        ],
        lora_dropout=0,
        bias="none",
        use_gradient_checkpointing="unsloth",
        random_state=3407,
    )
    parameters = [
        (name, value) for name, value in model.named_parameters() if value.requires_grad
    ]
    if not parameters:
        raise ValueError("adapter-has-no-trainable-weights")

    def weight_hash():
        digest = hashlib.sha256()
        for name, value in parameters:
            digest.update(name.encode())
            digest.update(
                value.detach().cpu().contiguous().view(torch.uint8).numpy().tobytes()
            )
        return digest.hexdigest()

    rows, counts = prepare_rows(tokenizer, rows, args.seq_len, check_deadline)

    def tokens(row):
        ids, labels = row
        inputs = torch.tensor([ids], dtype=torch.long, device=model.device)
        return {
            "input_ids": inputs,
            "attention_mask": torch.ones_like(inputs),
            "labels": torch.tensor([labels], dtype=torch.long, device=model.device),
        }

    held_out = rows[-min(8, max(1, len(rows) // 5)) :]
    training = rows[: -len(held_out)]

    def score():
        model.eval()
        losses = []
        with torch.no_grad():
            for row in held_out:
                batch = tokens(row)
                losses.append(float(model(**batch).loss))
        loss = sum(losses) / len(losses)
        if not math.isfinite(loss):
            raise ValueError("eval-nonfinite")
        return math.exp(-max(0, loss))

    before = weight_hash()
    base_score = score()
    check_deadline()
    model.train()
    optimizer = torch.optim.AdamW([value for _, value in parameters], lr=2e-4)

    start_step = 0
    if resume:
        from peft import load_peft_weights, set_peft_model_state_dict

        if resume.get("initialWeightsSha256") != before:
            raise ValueError("checkpoint-base-weights-changed")
        state = load_peft_weights(args.resume, device="cpu", local_files_only=True)
        loaded = set_peft_model_state_dict(model, state)
        if loaded.unexpected_keys:
            raise ValueError("checkpoint-adapter-invalid")
        load_optimizer_state(optimizer, Path(args.resume), len(parameters))
        start_step = resume["step"]
    for step in range(start_step, args.max_steps):
        check_deadline()
        for micro in range(args.accum):
            batch = tokens(training[(step * args.accum + micro) % len(training)])
            loss = model(**batch).loss / args.accum
            if not torch.isfinite(loss):
                raise ValueError("training-loss-nonfinite")
            loss.backward()
        optimizer.step()
        optimizer.zero_grad(set_to_none=True)
        if (step + 1) % 4 == 0 or step + 1 == args.max_steps:
            checkpoint = out / f"checkpoint-{step + 1}"
            model.save_pretrained(str(checkpoint))
            tokenizer.save_pretrained(str(checkpoint))
            save_optimizer_state(optimizer, checkpoint)
            (checkpoint / "training-state.json").write_text(
                json.dumps(
                    {**identity, "step": step + 1, "initialWeightsSha256": before}
                ),
                encoding="utf-8",
            )
            print(
                json.dumps(
                    {
                        "kind": "checkpoint",
                        "jobId": args.job_id,
                        "path": str(checkpoint),
                    }
                ),
                file=sys.stderr,
                flush=True,
            )
    after = weight_hash()
    if before == after:
        raise ValueError("adapter-weights-unchanged")
    adapter_score = score()
    checkpoint = out / "adapter"
    model.save_pretrained(str(checkpoint))
    tokenizer.save_pretrained(str(checkpoint))
    save_optimizer_state(optimizer, checkpoint)
    (checkpoint / "training-state.json").write_text(
        json.dumps(
            {**identity, "step": args.max_steps, "initialWeightsSha256": before}
        ),
        encoding="utf-8",
    )
    merged = out / "merged"
    # Merge and export each write a 16-bit copy of the base weights.
    require_disk_space(out, 2 * weights_bytes(base) + 2**30)
    model.save_pretrained_merged(str(merged), tokenizer, save_method="merged_16bit")
    export = out / "model.gguf"
    run_converter(converter, merged, export)
    validate_gguf(export)
    # Only the adapter, checkpoints and export are used after this point.
    shutil.rmtree(merged)
    if hashlib.sha256(dataset.read_bytes()).hexdigest() != dataset_sha:
        raise ValueError("dataset-changed-during-training")
    result = {
        "ok": True,
        "checkpointPath": str(checkpoint),
        "exportPath": str(export),
        "evalScores": {"base": base_score, "adapter": adapter_score},
        "provenance": {
            "jobId": args.job_id,
            "baseModel": str(base),
            "datasetSha256": dataset_sha,
            "adapterBeforeSha256": before,
            "adapterAfterSha256": after,
            "steps": args.max_steps,
            "elapsedSeconds": time.monotonic() - started,
            "peakVramBytes": torch.cuda.max_memory_allocated(),
            "eval": "held-out assistant token likelihood, same records before/after training",
            **counts,
            "heldOutRecords": len(held_out),
        },
    }
    (out / "result.json").write_text(
        json.dumps(result, indent=2) + "\n", encoding="utf-8"
    )
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nexus-tuning-train")
    parser.add_argument("--job-id", required=True)
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--base-model", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--converter")
    parser.add_argument("--resume")
    parser.add_argument("--pins")
    parser.add_argument("--stub", action="store_true")
    parser.add_argument("--max-steps", type=int, choices=range(1, 129), default=16)
    parser.add_argument(
        "--seq-len", type=int, choices=(512, 1024, 2048, 4096), default=2048
    )
    parser.add_argument("--rank", type=int, choices=(16, 32), default=16)
    parser.add_argument("--accum", type=int, choices=range(1, 9), default=8)
    parser.add_argument("--max-seconds", type=int, choices=range(1, 3601), default=1800)
    args = parser.parse_args(argv)
    hold_system_awake(True)
    try:
        print(json.dumps(train(args)))
        return 0
    except Exception as error:
        if isinstance(error, ImportError):
            reason = "training-dependency-missing"
        elif isinstance(error, OSError) and error.errno == errno.ENOSPC:
            reason = "training-disk-space-insufficient"
        else:
            reason = str(error)
        print(
            json.dumps({"ok": False, "error": reason, "type": type(error).__name__}),
            file=sys.stderr,
        )
        return 2
    finally:
        hold_system_awake(False)


if __name__ == "__main__":
    raise SystemExit(main())
