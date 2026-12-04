"""Local evaluation and resume refusal controls, not trained-weight evidence."""
import json
from pathlib import Path
import pytest
from runtimes.tuning import evaluate, train


def test_runtime_pin_mismatch_refuses_before_ml_import(monkeypatch, tmp_path: Path) -> None:
    file = tmp_path / "pins.json"
    file.write_text(json.dumps({"provisioned": [{"name": "unsloth", "version": "approved"}, {"name": "unsloth-zoo", "version": "approved"}, {"name": "gguf", "version": "approved"}]}))
    monkeypatch.setattr(train.metadata, "version", lambda _: "different")
    with pytest.raises(ValueError, match="training-runtime-pin-mismatch"):
        train.verify_runtime_pins(str(file))


def test_evaluation_refuses_missing_local_model(tmp_path: Path, capsys) -> None:
    request = tmp_path / "request.json"
    request.write_text(json.dumps({"messages": [{"role": "user", "content": "control"}]}))
    response = tmp_path / "response.json"
    assert evaluate.main(["--base-model", str(tmp_path), "--request", str(request), "--response", str(response)]) == 2
    assert "local-training-weights-missing" in capsys.readouterr().err
    assert not response.exists()


def test_resume_checks_identity_and_requires_complete_state(tmp_path: Path) -> None:
    identity = {"jobId": "control", "datasetSha256": "original", "maxSteps": 16}
    (tmp_path / "training-state.json").write_text(json.dumps({**identity, "step": 4}))
    with pytest.raises(ValueError, match="checkpoint-incomplete"):
        train.resume_state(tmp_path, identity)
    (tmp_path / "optimizer.safetensors").write_bytes(b"control only, never loaded")
    (tmp_path / "adapter_config.json").write_text("{}")
    assert train.resume_state(tmp_path, identity)["step"] == 4
    with pytest.raises(ValueError, match="checkpoint-inputs-changed"):
        train.resume_state(tmp_path, {**identity, "datasetSha256": "changed"})
