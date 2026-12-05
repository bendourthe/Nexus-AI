"""Preparation refusal and ownership controls. None of these prove trained weights."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
import types

import pytest

from runtimes.tuning import prepare

DIGEST = "0" * 64


def test_invalid_digest_refuses_before_any_write(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="preparation-digest-invalid"):
        prepare.prepare(
            tmp_path / "blob", "not-a-digest", tmp_path / "w", tmp_path / "c.py"
        )
    assert list(tmp_path.iterdir()) == []


def test_source_digest_mismatch_refuses_without_a_target(tmp_path: Path) -> None:
    blob, converter = tmp_path / "blob", tmp_path / "c.py"
    blob.write_bytes(b"not the admitted model")
    converter.write_text("", encoding="utf-8")
    with pytest.raises(ValueError, match="preparation-source-digest-mismatch"):
        prepare.prepare(blob, DIGEST, tmp_path / "w", converter)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["blob", "c.py"]


def test_finished_target_for_the_same_parent_is_reused(tmp_path: Path) -> None:
    target = tmp_path / "w"
    target.mkdir()
    (target / "config.json").write_text("{}", encoding="utf-8")
    (target / prepare.RECEIPT).write_text(
        json.dumps({"sourceSha256": DIGEST}), encoding="utf-8"
    )
    # The source is absent: a reused folder must not need, or touch, the parent.
    result = prepare.prepare(tmp_path / "missing", DIGEST, target, tmp_path / "c.py")
    assert result == {"sourceSha256": DIGEST, "reused": True}


@pytest.mark.parametrize("receipt", [None, {"sourceSha256": "1" * 64}])
def test_foreign_target_is_never_overwritten(tmp_path: Path, receipt) -> None:
    target = tmp_path / "w"
    target.mkdir()
    (target / "config.json").write_text("user", encoding="utf-8")
    if receipt is not None:
        (target / prepare.RECEIPT).write_text(json.dumps(receipt), encoding="utf-8")
    with pytest.raises(ValueError, match="preparation-target-exists"):
        prepare.prepare(tmp_path / "blob", DIGEST, target, tmp_path / "c.py")
    assert (target / "config.json").read_text(encoding="utf-8") == "user"


def test_failure_after_start_removes_only_its_partial_folder(
    tmp_path: Path, monkeypatch
) -> None:
    blob, converter = tmp_path / "blob", tmp_path / "c.py"
    blob.write_bytes(b"admitted")
    converter.write_text("", encoding="utf-8")
    digest = hashlib.sha256(b"admitted").hexdigest()
    field = types.SimpleNamespace(contents=lambda: "lfm2")
    reader = types.SimpleNamespace(fields={"general.architecture": field})
    monkeypatch.setitem(
        sys.modules, "gguf", types.SimpleNamespace(GGUFReader=lambda _: reader)
    )
    monkeypatch.setitem(sys.modules, "torch", types.ModuleType("torch"))
    fake = types.ModuleType("transformers")
    fake.AutoConfig = fake.AutoModelForCausalLM = None
    monkeypatch.setitem(sys.modules, "transformers", fake)
    monkeypatch.setattr(prepare, "tokenizer_metadata", lambda _: {})

    def refuse(_fields):
        raise ValueError("preparation-tokenizer-unsupported")

    monkeypatch.setattr(prepare, "build_tokenizer", refuse)
    with pytest.raises(ValueError, match="preparation-tokenizer-unsupported"):
        prepare.prepare(blob, digest, tmp_path / "w", converter)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["blob", "c.py"]


def test_cli_failure_is_typed_and_releases_keep_awake(
    tmp_path: Path, monkeypatch, capsys
) -> None:
    calls: list[bool] = []
    monkeypatch.setattr(prepare, "hold_system_awake", calls.append)
    code = prepare.main(
        [
            "--source",
            str(tmp_path / "b"),
            "--sha256",
            "x",
            "--out",
            str(tmp_path / "w"),
            "--converter",
            str(tmp_path / "c"),
        ]
    )
    assert code == 2
    assert json.loads(capsys.readouterr().err)["error"] == "preparation-digest-invalid"
    assert calls == [True, False]


def gguf_fields(pre: str = "lfm2") -> dict:
    tokens = ["a", "b", "ab", "<|pad|>", "<|start|>", "<|end|>", "<think>", "[PAD7]"]
    return {
        "tokenizer.ggml.model": "gpt2",
        "tokenizer.ggml.pre": pre,
        "tokenizer.ggml.tokens": tokens,
        "tokenizer.ggml.token_type": [1, 1, 1, 3, 3, 3, 4, 5],
        "tokenizer.ggml.merges": ["a b"],
        "tokenizer.ggml.bos_token_id": 4,
        "tokenizer.ggml.eos_token_id": 5,
        "tokenizer.ggml.padding_token_id": 3,
        "tokenizer.chat_template": "{{ bos_token }}{% for m in messages %}{{ m['content'] }}{% endfor %}",
    }


def test_tokenizer_is_rebuilt_from_gguf_fields() -> None:
    pytest.importorskip("tokenizers")
    pytest.importorskip("transformers")
    tokenizer = prepare.build_tokenizer(gguf_fields())
    assert tokenizer.encode("ab<think>", add_special_tokens=False) == [2, 6]
    assert tokenizer.convert_tokens_to_ids("<|end|>") == 5
    assert tokenizer.eos_token == "<|end|>" and tokenizer.pad_token == "<|pad|>"
    assert "[PAD7]" not in tokenizer.get_vocab()
    assert (
        tokenizer.apply_chat_template(
            [{"role": "user", "content": "ab"}], tokenize=False
        )
        == "<|start|>ab"
    )


def test_unknown_pre_tokenizer_refuses() -> None:
    with pytest.raises(ValueError, match="preparation-tokenizer-unsupported"):
        prepare.build_tokenizer(gguf_fields("unknown"))
