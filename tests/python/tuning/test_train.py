"""Worker refusal controls. None of these fixtures are trained-model proof."""

from __future__ import annotations

from pathlib import Path
import json
import pytest

from runtimes.tuning import train


def test_stub_refuses_without_creating_an_export(tmp_path: Path, capsys) -> None:
    code = train.main(
        [
            "--job-id",
            "j1",
            "--dataset",
            str(tmp_path / "d.jsonl"),
            "--base-model",
            "tiny",
            "--out",
            str(tmp_path / "out"),
            "--stub",
        ]
    )
    assert code == 2
    assert "stub-training-disabled" in capsys.readouterr().err
    assert not (tmp_path / "out").exists()


def test_live_without_unsloth_exits_2(monkeypatch, tmp_path: Path, capsys) -> None:
    import builtins

    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "unsloth":
            raise ImportError("missing")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    monkeypatch.setattr(train, "verify_runtime_pins", lambda *_: None)
    original_find = train.importlib.util.find_spec
    monkeypatch.setattr(train.importlib.util, "find_spec", lambda name: object() if name == "gguf" else original_find(name))
    (tmp_path / "config.json").write_text("{}")
    (tmp_path / "control.safetensors").write_bytes(b"control-only")
    converter = tmp_path / "convert_hf_to_gguf.py"
    converter.write_text("raise AssertionError('must not run')")
    dataset = tmp_path / "d.jsonl"
    dataset.write_text("\n".join(json.dumps({"messages": [{"role": "assistant", "content": str(i)}]}) for i in range(3)))
    code = train.main(
        [
            "--job-id",
            "j2",
            "--dataset",
            str(tmp_path / "d.jsonl"),
            "--base-model",
            str(tmp_path),
            "--converter",
            str(converter),
            "--out",
            str(tmp_path / "out"),
        ]
    )
    assert code == 2
    assert json.loads(capsys.readouterr().err)["type"] == "ImportError"
    assert not (tmp_path / "out").exists()


def test_missing_local_weights_refuses_before_loading(tmp_path: Path, capsys) -> None:
    assert train.main(["--job-id", "missing", "--dataset", "missing.jsonl", "--base-model", str(tmp_path), "--out", str(tmp_path / "out")]) == 2
    assert "local-training-weights-missing" in capsys.readouterr().err
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("rows,reason", [([], "3-to-512"), ([{"messages": [{"role": "user", "content": "no answer"}]}] * 3, "assistant-answer"), ([{"messages": [{"role": "assistant", "content": "duplicate"}]}] * 3, "duplicate")])
def test_invalid_datasets_refuse(tmp_path: Path, rows, reason) -> None:
    file = tmp_path / "data.jsonl"
    file.write_text("\n".join(json.dumps(row) for row in rows))
    with pytest.raises(ValueError, match=reason):
        train.dataset_rows(file)


def test_valid_distinct_chat_records_round_trip(tmp_path: Path) -> None:
    rows = [{"messages": [{"role": "user", "content": f"question {i}"}, {"role": "assistant", "content": f"answer {i}"}]} for i in range(3)]
    file = tmp_path / "data.jsonl"
    file.write_text("\n".join(json.dumps(row) for row in rows))
    assert train.dataset_rows(file) == rows


def test_failed_job_releases_the_keep_awake_request(
    monkeypatch, tmp_path: Path
) -> None:
    calls: list[bool] = []
    monkeypatch.setattr(train, "hold_system_awake", calls.append)
    argv = ["--job-id", "awake", "--dataset", "d.jsonl", "--base-model"]
    argv += [str(tmp_path), "--out", str(tmp_path / "out"), "--stub"]
    assert train.main(argv) == 2
    assert calls == [True, False]

def test_converter_runs_in_process_with_its_sibling_package(tmp_path: Path) -> None:
    (tmp_path / "conversion").mkdir()
    (tmp_path / "conversion" / "__init__.py").write_text("SUFFIX = b'gguf'\n")
    converter = tmp_path / "convert_hf_to_gguf.py"
    converter.write_text(
        "import sys\nfrom pathlib import Path\nfrom conversion import SUFFIX\n"
        "Path(sys.argv[sys.argv.index('--outfile') + 1]).write_bytes(SUFFIX)\n"
    )
    export = tmp_path / "model.gguf"
    path_before = list(train.sys.path)
    train.run_converter(converter, tmp_path, export)
    assert export.read_bytes() == b"gguf"
    assert train.sys.path == path_before


def test_converter_uses_its_own_gguf_and_restores_the_caller_module(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # v2.17.0 T111: prepare imports the PyPI gguf before running the converter,
    # which needs the gguf-py pinned beside it.
    import types

    caller = types.ModuleType("gguf")
    caller.ORIGIN = "pypi"
    monkeypatch.setitem(train.sys.modules, "gguf", caller)
    (tmp_path / "gguf-py" / "gguf").mkdir(parents=True)
    (tmp_path / "gguf-py" / "gguf" / "__init__.py").write_text("ORIGIN = 'local'\n")
    converter = tmp_path / "convert_hf_to_gguf.py"
    converter.write_text(
        "import sys\nfrom pathlib import Path\nimport gguf\n"
        "Path(sys.argv[sys.argv.index('--outfile') + 1]).write_text(gguf.ORIGIN)\n"
    )
    export = tmp_path / "model.gguf"
    path_before = list(train.sys.path)
    train.run_converter(converter, tmp_path, export)
    assert export.read_text() == "local"
    assert train.sys.modules["gguf"] is caller
    assert train.sys.path == path_before


def test_converter_failure_is_typed(tmp_path: Path) -> None:
    converter = tmp_path / "convert_hf_to_gguf.py"
    converter.write_text("raise SystemExit(1)\n")
    with pytest.raises(ValueError, match="gguf-conversion-failed"):
        train.run_converter(converter, tmp_path, tmp_path / "model.gguf")
