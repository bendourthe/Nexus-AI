"""Served evaluation protocol controls with a fake model; not trained-model proof."""

from __future__ import annotations

import io
import json
from pathlib import Path

import pytest

from runtimes.tuning import evaluate


def test_serve_answers_each_line_and_survives_a_bad_request(
    tmp_path: Path, monkeypatch, capsys
) -> None:
    good = tmp_path / "good.json"
    good.write_text(
        json.dumps({"messages": [{"role": "user", "content": "hi"}]}), encoding="utf-8"
    )
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"messages": []}), encoding="utf-8")
    lines = [
        {"request": str(good), "response": str(tmp_path / "r1.json")},
        {"request": str(bad), "response": str(tmp_path / "r2.json")},
        {"request": str(good), "response": str(tmp_path / "r3.json")},
    ]
    monkeypatch.setattr(
        "sys.stdin", io.StringIO("\n".join(json.dumps(line) for line in lines) + "\n")
    )
    calls: list[dict] = []

    def fake_answer(_model, _tokenizer, request: dict, context: int) -> dict:
        assert context == 16384
        calls.append(request)
        return {
            "content": "ok",
            "doneReason": "stop",
            "promptTokens": 3,
            "replyTokens": 1,
        }

    monkeypatch.setattr(evaluate, "answer", fake_answer)
    evaluate.serve("model", "tokenizer", 16384)
    statuses = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert statuses[0] == {"ready": True, "contextTokens": 16384}
    assert [s["ok"] for s in statuses[1:]] == [True, False, True]
    assert statuses[2]["error"] == "tuning-eval-messages-invalid"
    assert len(calls) == 2
    assert (
        json.loads((tmp_path / "r3.json").read_text(encoding="utf-8"))["promptTokens"]
        == 3
    )
    assert not (tmp_path / "r2.json").exists()


@pytest.mark.parametrize(
    ("config", "expected"),
    [
        ({"max_position_embeddings": 131072}, 32768),
        ({"max_position_embeddings": 4096}, 4096),
        ({}, 8192),
    ],
)
def test_window_follows_the_model_within_the_cap(
    tmp_path: Path, config: dict, expected: int
) -> None:
    (tmp_path / "config.json").write_text(json.dumps(config), encoding="utf-8")
    assert evaluate.context_tokens(tmp_path) == expected


def test_single_shot_requires_both_files(tmp_path: Path, capsys) -> None:
    assert evaluate.main(["--base-model", str(tmp_path)]) == 2
    assert json.loads(capsys.readouterr().err)["error"] == "tuning-eval-request-missing"
