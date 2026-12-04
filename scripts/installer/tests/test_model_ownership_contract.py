"""Installer selection and real-file ownership controls without downloads."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from nexus_installer.background.recorder import (
    StateRecorder,
    apply_resume_to_installer_state,
)
from nexus_installer.background.resume import ResumePlan
from nexus_installer.background.state_store import load_state
from nexus_installer.engine import runtime_provisioner as runtime
from nexus_installer.engine.model_router import ModelStepRouter, resolve_selected_models
from nexus_installer.installer_state import InstallerState
from nexus_installer.pages.review import ReviewPage
from nexus_installer.pages.typed_catalog import TypedCatalogPage, load_catalog_models

pytestmark = pytest.mark.usefixtures("qt_app")


def test_missing_actual_catalog_cannot_publish_invented_recommendations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from nexus_installer.engine import model_router

    monkeypatch.setattr(
        model_router, "default_catalog_path", lambda: tmp_path / "missing-catalog.json"
    )
    target = tmp_path / "selected-models.json"
    monkeypatch.setattr(runtime, "selection_snapshot_path", lambda: target)
    messages: list[str] = []
    result = runtime.write_selection_snapshot(
        InstallerState(selected_model_ids=["gemma4:e4b"]),
        lambda text, _level: messages.append(text),
    )
    assert not result
    assert not target.exists()
    assert any("catalog unavailable" in message for message in messages)


def test_runtime_step_reports_failure_when_actual_ownership_lock_is_held(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Path, "home", staticmethod(lambda: tmp_path))
    monkeypatch.setattr(
        runtime,
        "provision_node",
        lambda _payload, _log: tmp_path / "node-candidate.exe",
    )
    monkeypatch.setattr(
        runtime,
        "provision_runtimes_sources",
        lambda _log: tmp_path / "runtime-candidate",
    )
    target = runtime.selection_snapshot_path()
    target.parent.mkdir(parents=True)
    lock = target.with_name(target.name + ".lock")
    lock.write_text("owned negative control", encoding="utf-8")
    messages: list[tuple[str, str]] = []
    result = runtime.RuntimeProvisioner().install(
        InstallerState(skip_models=True),
        lambda text, level: messages.append((text, level)),
    )
    assert not result
    assert any(
        "ownership was not saved" in text and level == "error"
        for text, level in messages
    )
    assert not target.exists()
    assert lock.read_text(encoding="utf-8") == "owned negative control"


@pytest.mark.parametrize("flag", [None, 1, "true"])
def test_malformed_agentic_input_is_refused_before_cards_or_snapshot_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag: object
) -> None:
    entry = {
        "id": "negative-input-control",
        "type": "llm",
        "task": "chat",
        "agentic": flag,
    }
    catalog = tmp_path / "catalog.json"
    catalog.write_text(json.dumps({"models": [entry]}), encoding="utf-8")
    with pytest.raises(ValueError, match="Invalid Agentic"):
        load_catalog_models(catalog)
    from nexus_installer.engine import model_router

    monkeypatch.setattr(
        model_router,
        "load_catalog_index",
        lambda _path: {"negative-input-control": entry},
    )
    target = tmp_path / "selected-models.json"
    monkeypatch.setattr(runtime, "selection_snapshot_path", lambda: target)
    assert not runtime.write_selection_snapshot(
        InstallerState(selected_model_ids=["negative-input-control"]),
        lambda _text, _level: None,
    )
    assert not target.exists()


def test_explicit_skip_survives_picker_reopen_and_actual_checkbox_choice() -> None:
    state = InstallerState(
        skip_models=True,
        selected_model="legacy-stale",
        gpu_vendor="nvidia",
        vram_mb=16384,
        free_disk_gb=1000,
    )
    page = TypedCatalogPage(state)
    assert state.skip_models
    assert state.selected_model_ids == []
    assert state.selected_model == ""
    assert resolve_selected_models(state) == []
    page.close()
    reopened = TypedCatalogPage(state)
    assert reopened._selection.selected == set()
    card = next(
        card
        for card in reopened._cards
        if card.model.id == "gemma4:e4b" and card.checkbox.isEnabled()
    )
    card.checkbox.click()
    assert not state.skip_models
    assert resolve_selected_models(state) == [card.model.id]
    reopened.close()
    back = TypedCatalogPage(state)
    assert resolve_selected_models(state) == [card.model.id]
    back.close()


def test_skipped_model_step_performs_no_server_or_download_work(tmp_path: Path) -> None:
    messages: list[tuple[str, str]] = []
    state = InstallerState(skip_models=True, selected_model="legacy-stale")
    router = ModelStepRouter(
        catalog_path=tmp_path / "intentionally-missing-catalog.json"
    )
    result = router.install(
        state, lambda text, level: messages.append((text, level)), lambda _value: None
    )
    assert result
    assert any("Skipping model downloads" in text for text, _level in messages)
    assert not (tmp_path / "intentionally-missing-catalog.json").exists()


def test_skip_choice_round_trips_through_actual_resume_store(tmp_path: Path) -> None:
    state = InstallerState(skip_models=True, selected_model="legacy-stale")
    path = tmp_path / "state.json"
    recorder = StateRecorder(str(path), str(tmp_path / "install.log"))
    recorder.begin(state, [])
    saved = load_state(path)
    assert saved is not None
    resumed = InstallerState(selected_model="different-stale-value")
    apply_resume_to_installer_state(saved, ResumePlan(), resumed)
    assert resumed.skip_models
    assert resolve_selected_models(resumed) == []


def test_skip_preserves_settings_ownership_and_excludes_legacy_pick(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "selected-models.json"
    monkeypatch.setattr(runtime, "selection_snapshot_path", lambda: target)
    target.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "orderedIds": ["legacy-ordered"],
                "recommendedByTask": {},
                "downloadedSinceInstall": ["existing-settings-choice"],
            }
        ),
        encoding="utf-8",
    )
    state = InstallerState(skip_models=True, selected_model="legacy-stale")
    assert runtime.write_selection_snapshot(state, lambda _text, _level: None)
    assert json.loads(target.read_text(encoding="utf-8")) == {
        "schemaVersion": 1,
        "orderedIds": [],
        "recommendedByTask": {},
        "downloadedSinceInstall": ["existing-settings-choice"],
    }
    assert list(tmp_path.iterdir()) == [target]


@pytest.mark.parametrize(
    "invalid",
    [
        {"orderedIds": [42]},
        {"recommendedByTask": {"chat": False}},
        {"schemaVersion": True},
    ],
)
def test_invalid_existing_snapshot_is_preserved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, invalid: dict[str, object]
) -> None:
    target = tmp_path / "selected-models.json"
    monkeypatch.setattr(runtime, "selection_snapshot_path", lambda: target)
    before = json.dumps(
        {
            "schemaVersion": 1,
            "orderedIds": [],
            "recommendedByTask": {},
            "downloadedSinceInstall": [],
            **invalid,
        }
    )
    target.write_text(before, encoding="utf-8")
    messages: list[str] = []
    result = runtime.write_selection_snapshot(
        InstallerState(skip_models=True), lambda text, _level: messages.append(text)
    )
    assert not result
    assert target.read_text(encoding="utf-8") == before
    assert any("Invalid" in message for message in messages)
    assert list(tmp_path.iterdir()) == [target]


def test_installer_honors_the_same_exclusive_snapshot_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "selected-models.json"
    monkeypatch.setattr(runtime, "selection_snapshot_path", lambda: target)
    lock = target.with_name(target.name + ".lock")
    lock.write_text("another writer owns this lock", encoding="utf-8")
    messages: list[str] = []
    result = runtime.write_selection_snapshot(
        InstallerState(skip_models=True), lambda text, _level: messages.append(text)
    )
    assert not result
    assert not target.exists()
    assert lock.read_text(encoding="utf-8") == "another writer owns this lock"
    assert any("busy" in message and "retry" in message for message in messages)


@pytest.mark.parametrize("present", [False, True])
def test_review_distinguishes_an_already_present_ollama(present: bool) -> None:
    state = InstallerState(ollama_installed=present, selected_model_ids=["gemma4:e4b"])
    page = ReviewPage(state)
    page._rebuild_summary()
    text = " ".join(label.text() for label in page._component_rows)
    assert "Ollama" in text
    assert ("already present" in text) is present
    page.close()
