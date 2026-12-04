"""Local inference for the live golden-task driver, never an admission probe.

Single-request mode answers one --request file. --serve loads the model once
and answers one JSON line per request on stdin, so a multi-turn golden task is
not dominated by reloading the model for every turn.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

from .train import verify_runtime_pins

# The gate window follows the model, capped so the KV cache stays bounded.
CONTEXT_CAP = 32768
CONTEXT_FALLBACK = 8192
REPLY_LIMIT = 2048


def read_request(file: Path) -> dict:
    if file.stat().st_size > 2 * 1024 * 1024:
        raise ValueError("tuning-eval-request-too-large")
    request = json.loads(file.read_text(encoding="utf-8"))
    messages = request.get("messages") if isinstance(request, dict) else None
    if not isinstance(messages, list) or not messages or len(messages) > 256:
        raise ValueError("tuning-eval-messages-invalid")
    for message in messages:
        if (
            not isinstance(message, dict)
            or message.get("role") not in ("system", "user", "assistant", "tool")
            or not isinstance(message.get("content"), str)
        ):
            raise ValueError("tuning-eval-message-invalid")
    return request


def context_tokens(base: Path) -> int:
    config = json.loads((base / "config.json").read_text(encoding="utf-8"))
    limit = config.get("max_position_embeddings")
    if not isinstance(limit, int) or limit <= 0:
        return CONTEXT_FALLBACK
    return min(limit, CONTEXT_CAP)


def load(base: Path, adapter: str | None, pins: str | None):
    if not (base / "config.json").is_file():
        raise ValueError("local-training-weights-missing")
    context = context_tokens(base)
    verify_runtime_pins(pins)
    from unsloth import FastLanguageModel
    import torch

    if not torch.cuda.is_available():
        raise ValueError("training-cuda-unavailable")
    torch.cuda.set_per_process_memory_fraction(0.9)
    model, tokenizer = FastLanguageModel.from_pretrained(
        model_name=str(base),
        max_seq_length=context,
        load_in_4bit=True,
        local_files_only=True,
        trust_remote_code=False,
    )
    if adapter:
        from peft import PeftModel

        model = PeftModel.from_pretrained(
            model, str(Path(adapter).resolve()), local_files_only=True
        )
    FastLanguageModel.for_inference(model)
    if not tokenizer.chat_template:
        raise ValueError("training-chat-template-missing")
    return model, tokenizer, context


def answer(model, tokenizer, request: dict, context: int) -> dict:
    import torch

    # Same seed per request: a served answer equals a single-shot answer.
    torch.manual_seed(3407)
    text = tokenizer.apply_chat_template(
        request["messages"],
        tools=request.get("tools") or None,
        tokenize=False,
        add_generation_prompt=True,
    )
    inputs = tokenizer(text, return_tensors="pt")
    length = int(inputs["input_ids"].shape[-1])
    if length + REPLY_LIMIT > context:
        raise ValueError("tuning-eval-context-exceeded")
    with torch.no_grad():
        output = model.generate(
            **{key: value.to(model.device) for key, value in inputs.items()},
            max_new_tokens=REPLY_LIMIT,
            do_sample=False,
            pad_token_id=tokenizer.eos_token_id,
        )
    reply = output[0, length:]
    return {
        "content": tokenizer.decode(reply, skip_special_tokens=False),
        "doneReason": "length" if len(reply) >= REPLY_LIMIT else "stop",
        "promptTokens": length,
        "replyTokens": len(reply),
    }


def typed(error: Exception) -> str:
    return (
        "training-dependency-missing" if isinstance(error, ImportError) else str(error)
    )


def serve(model, tokenizer, context: int, protocol=None) -> None:
    protocol = protocol or sys.stdout
    print(
        json.dumps({"ready": True, "contextTokens": context}), file=protocol, flush=True
    )
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            job = json.loads(line)
            result = answer(
                model, tokenizer, read_request(Path(job["request"])), context
            )
            with Path(job["response"]).open("x", encoding="utf-8") as handle:
                json.dump(result, handle)
            status = {"ok": True}
        except Exception as error:  # one bad request must not end the session
            status = {"ok": False, "error": typed(error), "type": type(error).__name__}
        print(json.dumps(status), file=protocol, flush=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-model", required=True)
    parser.add_argument("--adapter")
    parser.add_argument("--request")
    parser.add_argument("--response")
    parser.add_argument("--pins")
    parser.add_argument("--serve", action="store_true")
    args = parser.parse_args(argv)
    try:
        os.environ.update(
            HF_HUB_OFFLINE="1",
            TRANSFORMERS_OFFLINE="1",
            HF_HUB_DISABLE_TELEMETRY="1",
            UNSLOTH_DISABLE_STATISTICS="1",
        )
        if args.serve:
            # Library banners and warnings print to stdout; only protocol
            # lines may reach the real stdout the sidecar parses.
            protocol, sys.stdout = sys.stdout, sys.stderr
            try:
                serve(
                    *load(Path(args.base_model).resolve(), args.adapter, args.pins),
                    protocol,
                )
            finally:
                sys.stdout = protocol
            return 0
        if not args.request or not args.response:
            raise ValueError("tuning-eval-request-missing")
        request = read_request(Path(args.request))
        model, tokenizer, context = load(
            Path(args.base_model).resolve(), args.adapter, args.pins
        )
        result = answer(model, tokenizer, request, context)
        with Path(args.response).open("x", encoding="utf-8") as handle:
            json.dump(result, handle)
        return 0
    except Exception as error:
        print(
            json.dumps(
                {"ok": False, "error": typed(error), "type": type(error).__name__}
            ),
            file=sys.stderr,
        )
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
