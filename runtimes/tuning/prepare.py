"""Prepare local training weights from an already admitted Ollama GGUF.

Nothing is downloaded and no model is admitted here. The source must match the
digest the caller read from the admitted manifest, and the rebuilt tokenizer
must reproduce the parent's tokenizer metadata exactly before any weights are
dequantized.
"""

from __future__ import annotations

import argparse
import hashlib
from importlib import metadata
import json
import os
from pathlib import Path
import shutil
import sys
import uuid

from runtimes.tuning.train import hold_system_awake, run_converter

RECEIPT = "nexus-prepared.json"
SUPPORTED_ARCHITECTURES = frozenset({"lfm2"})
# Pinned per `tokenizer.ggml.pre`. The lfm2 pattern is the Split regex of the
# official LiquidAI LFM2.5-2.6B tokenizer.json (sha256 695be780...6f41). A GGUF
# stores only the pre-tokenizer name, so an unknown name refuses.
PRE_TOKENIZER_PATTERNS = {
    "lfm2": (
        r"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}{1,3}"
        r"| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"
    ),
}
TOKENIZER_FIELDS = (
    "tokenizer.ggml.model",
    "tokenizer.ggml.pre",
    "tokenizer.ggml.tokens",
    "tokenizer.ggml.token_type",
    "tokenizer.ggml.merges",
    "tokenizer.ggml.bos_token_id",
    "tokenizer.ggml.eos_token_id",
    "tokenizer.ggml.padding_token_id",
    "tokenizer.chat_template",
)
CONTROL, USER_DEFINED, UNUSED = 3, 4, 5


def sha256_file(file: Path) -> str:
    digest = hashlib.sha256()
    with file.open("rb") as handle:
        for block in iter(lambda: handle.read(16 * 1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def tokenizer_metadata(file: Path) -> dict:
    from gguf import GGUFReader

    reader = GGUFReader(str(file))
    return {
        key: reader.fields[key].contents() if key in reader.fields else None
        for key in TOKENIZER_FIELDS
    }


def build_tokenizer(fields: dict):
    """Rebuild the byte-level BPE tokenizer a GGUF describes."""
    pattern = PRE_TOKENIZER_PATTERNS.get(fields["tokenizer.ggml.pre"])
    if fields["tokenizer.ggml.model"] != "gpt2" or pattern is None:
        raise ValueError("preparation-tokenizer-unsupported")
    from tokenizers import AddedToken, Regex, Tokenizer, decoders, models
    from tokenizers import pre_tokenizers, processors
    from transformers import PreTrainedTokenizerFast

    template = fields["tokenizer.chat_template"]
    if not isinstance(template, str) or not template:
        raise ValueError("preparation-chat-template-missing")
    tokens, types = fields["tokenizer.ggml.tokens"], fields["tokenizer.ggml.token_type"]
    if len(tokens) != len(types):
        raise ValueError("preparation-tokenizer-invalid")
    # The GGUF converter pads the vocabulary to the embedding size with UNUSED
    # placeholders; the source tokenizer never contained them.
    vocab = {
        token: i for i, (token, kind) in enumerate(zip(tokens, types)) if kind != UNUSED
    }
    merges = [tuple(merge.split(" ", 1)) for merge in fields["tokenizer.ggml.merges"]]
    model = models.BPE(
        vocab=vocab,
        merges=merges,
        fuse_unk=False,
        byte_fallback=False,
        ignore_merges=True,
    )
    backend = Tokenizer(model)
    backend.pre_tokenizer = pre_tokenizers.Sequence(
        [
            pre_tokenizers.Split(Regex(pattern), behavior="isolated", invert=False),
            pre_tokenizers.ByteLevel(
                add_prefix_space=False, trim_offsets=True, use_regex=False
            ),
        ]
    )
    backend.post_processor = processors.ByteLevel(
        add_prefix_space=True, trim_offsets=False, use_regex=True
    )
    backend.decoder = decoders.ByteLevel(
        add_prefix_space=True, trim_offsets=True, use_regex=True
    )
    backend.add_tokens(
        [
            AddedToken(token, special=kind == CONTROL, normalized=False)
            for token, kind in zip(tokens, types)
            if kind in (CONTROL, USER_DEFINED)
        ]
    )
    named = {}
    for name, key in (
        ("bos_token", "bos"),
        ("eos_token", "eos"),
        ("pad_token", "padding"),
    ):
        index = fields[f"tokenizer.ggml.{key}_token_id"]
        if (
            not isinstance(index, int)
            or not 0 <= index < len(tokens)
            or types[index] != CONTROL
        ):
            raise ValueError("preparation-special-token-invalid")
        named[name] = tokens[index]
    tokenizer = PreTrainedTokenizerFast(
        tokenizer_object=backend, clean_up_tokenization_spaces=False, **named
    )
    tokenizer.chat_template = template
    return tokenizer


def existing_receipt(target: Path, digest: str) -> dict | None:
    if not target.exists():
        return None
    try:
        receipt = json.loads((target / RECEIPT).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        receipt = None
    # Never overwrite a folder this worker did not finish for this exact parent.
    if not isinstance(receipt, dict) or receipt.get("sourceSha256") != digest:
        raise ValueError("preparation-target-exists")
    if not (target / "config.json").is_file():
        raise ValueError("preparation-target-incomplete")
    return receipt


def prepare(source: Path, digest: str, target: Path, converter: Path) -> dict:
    if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
        raise ValueError("preparation-digest-invalid")
    done = existing_receipt(target, digest)
    if done is not None:
        return {**done, "reused": True}
    if not source.is_file() or not converter.is_file():
        raise ValueError("preparation-input-missing")
    if sha256_file(source) != digest:
        raise ValueError("preparation-source-digest-mismatch")
    fields = tokenizer_metadata(source)
    from gguf import GGUFReader

    architecture = GGUFReader(str(source)).fields["general.architecture"].contents()
    if architecture not in SUPPORTED_ARCHITECTURES:
        raise ValueError("preparation-architecture-unsupported")
    partial = target.parent / f".{target.name}.partial-{uuid.uuid4().hex}"
    partial.mkdir(parents=True)
    try:
        import torch
        from transformers import AutoConfig, AutoModelForCausalLM

        tokenizer = build_tokenizer(fields)
        config = AutoConfig.from_pretrained(
            str(source.parent), gguf_file=source.name, local_files_only=True
        )
        config.dtype = "float16"
        # GGUF metadata has no class name; the export converter dispatches on it.
        from transformers.models.auto.modeling_auto import (
            MODEL_FOR_CAUSAL_LM_MAPPING_NAMES,
        )

        config.architectures = [MODEL_FOR_CAUSAL_LM_MAPPING_NAMES[config.model_type]]
        config.save_pretrained(str(partial))
        tokenizer.save_pretrained(str(partial))
        # Cheap exactness gate before the slow dequantization: the export path
        # must reproduce the parent's token ids, types, merges and template.
        vocab = partial / "vocab-check.gguf"
        run_converter(converter, partial, vocab, "--vocab-only")
        if tokenizer_metadata(vocab) != fields:
            raise ValueError("preparation-tokenizer-mismatch")
        vocab.unlink()
        model = AutoModelForCausalLM.from_pretrained(
            str(source.parent),
            gguf_file=source.name,
            config=config,
            dtype=torch.float16,
            device_map="cpu",
            local_files_only=True,
        )
        model.save_pretrained(str(partial), safe_serialization=True)
        receipt = {
            "sourceSha256": digest,
            "architecture": architecture,
            "parameters": model.num_parameters(),
            "dtype": "float16",
            "tokenizerSource": "admitted GGUF",
            "tokenizerExportMatchesParent": True,
            "chatTemplateSha256": hashlib.sha256(
                fields["tokenizer.chat_template"].encode("utf-8")
            ).hexdigest(),
            "transformers": metadata.version("transformers"),
            "gguf": metadata.version("gguf"),
        }
        (partial / RECEIPT).write_text(json.dumps(receipt, indent=2), encoding="utf-8")
        os.replace(partial, target)
        return {**receipt, "reused": False}
    finally:
        shutil.rmtree(partial, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nexus-tuning-prepare")
    parser.add_argument("--source", required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--converter", required=True)
    args = parser.parse_args(argv)
    hold_system_awake(True)
    try:
        result = prepare(
            Path(args.source), args.sha256, Path(args.out), Path(args.converter)
        )
        print(json.dumps({"ok": True, **result}))
        return 0
    except Exception as error:
        reason = (
            "preparation-dependency-missing"
            if isinstance(error, ImportError)
            else str(error)
        )
        print(
            json.dumps({"ok": False, "error": reason, "type": type(error).__name__}),
            file=sys.stderr,
        )
        return 2
    finally:
        hold_system_awake(False)


if __name__ == "__main__":
    raise SystemExit(main())
