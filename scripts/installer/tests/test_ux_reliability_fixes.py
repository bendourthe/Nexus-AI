"""Regression tests for installer UX and reliability fixes."""

from __future__ import annotations

from collections import namedtuple
from pathlib import Path
from unittest.mock import MagicMock, patch

from PyQt5.QtCore import Qt
from PyQt5.QtWidgets import QPushButton, QVBoxLayout, QWidget

from nexus_installer.engine.hf_weights_puller import (
    HFWeightsPuller,
    WeightsFile,
    WeightsManifest,
    model_weights_dir,
)
from nexus_installer.installer_state import InstallerState
from nexus_installer.theme import generate_stylesheet
from nexus_installer.widgets.primary_button import PrimaryButton
from nexus_installer.widgets.secondary_button import SecondaryButton
from nexus_installer.widgets.tertiary_button import TertiaryButton
from nexus_installer.window import InstallerWindow

_Usage = namedtuple("Usage", ["total", "used", "free"])


def test_disk_precheck_allows_already_present_model_files(tmp_path: Path) -> None:
    manifest = WeightsManifest(
        model_id="wan2.1-t2v-1.3b",
        repo="Wan-AI/Wan2.1-T2V-1.3B-Diffusers",
        files=(
            WeightsFile(path="vae/model.safetensors", sha256="a" * 64),
            WeightsFile(path="config.json", sha256="b" * 64),
        ),
        size_gb=28.9,
    )
    model_dir = model_weights_dir(tmp_path, manifest.model_id)
    (model_dir / "vae").mkdir(parents=True, exist_ok=True)
    (model_dir / "vae" / "model.safetensors").write_bytes(b"weights")
    (model_dir / "config.json").write_bytes(b"{}")

    state = InstallerState(disk_reserve_gb=10)
    log = MagicMock()
    # Even with only 15 GB free (< 28.9 + 10), all files are already present.
    low_disk = _Usage(total=500 * 2**30, used=485 * 2**30, free=15 * 2**30)
    with patch(
        "nexus_installer.engine.hf_weights_puller.shutil.disk_usage",
        return_value=low_disk,
    ):
        assert HFWeightsPuller()._disk_precheck(tmp_path, manifest, state, log) is True
    log.assert_not_called()


def test_disk_precheck_subtracts_existing_bytes(tmp_path: Path) -> None:
    manifest = WeightsManifest(
        model_id="sana-video-2b-720p",
        repo="Efficient-Large-Model/SANA-Video_2B_720p_diffusers",
        files=(
            WeightsFile(path="part1.bin", sha256="a" * 64),
            WeightsFile(path="part2.bin", sha256="b" * 64),
        ),
        size_gb=18.0,
    )
    model_dir = model_weights_dir(tmp_path, manifest.model_id)
    model_dir.mkdir(parents=True, exist_ok=True)
    # 10 GB already on disk -> 8 GB remaining + 10 GB reserve = 18 GB needed.
    part1 = model_dir / "part1.bin"
    part1.write_bytes(b"x")

    state = InstallerState(disk_reserve_gb=10)
    log = MagicMock()
    free_20gb = _Usage(total=500 * 2**30, used=480 * 2**30, free=20 * 2**30)
    real_stat = Path.stat

    def fake_stat(self: Path, *args, **kwargs):
        st = real_stat(self, *args, **kwargs)
        if self == part1:
            mock_st = MagicMock()
            mock_st.st_mode = st.st_mode
            mock_st.st_size = 10 * 2**30
            return mock_st
        return st

    with (
        patch(
            "nexus_installer.engine.hf_weights_puller.shutil.disk_usage",
            return_value=free_20gb,
        ),
        patch.object(Path, "stat", fake_stat),
    ):
        assert HFWeightsPuller()._disk_precheck(tmp_path, manifest, state, log) is True


def test_retry_failed_button_has_secondary_stylesheet_rule() -> None:
    css = generate_stylesheet()
    assert "QPushButton#retryFailedButton" in css
    assert "QPushButton#retryFailedButton:hover" in css


def test_buttons_use_pointing_hand_cursor(qt_app) -> None:
    for cls in (PrimaryButton, SecondaryButton, TertiaryButton):
        btn = cls("Action")
        assert btn.cursor().shape() == Qt.CursorShape.PointingHandCursor


def test_next_advancing_category_resets_vertical_scroll(qt_app) -> None:
    class _TallTabbedPage(QWidget):
        def __init__(self) -> None:
            super().__init__()
            self.advanced = False
            layout = QVBoxLayout(self)
            btn = QPushButton("Item")
            btn.setFixedHeight(2000)
            layout.addWidget(btn)

        def try_advance_tab(self) -> bool:
            if not self.advanced:
                self.advanced = True
                return True
            return False

    win = InstallerWindow(frameless=False)
    win.resize(800, 400)
    page = _TallTabbedPage()
    win.add_page(page)
    win.add_page(QWidget())
    win.show()
    win.show_first_page()
    qt_app.processEvents()

    bar = win._scroll.verticalScrollBar()
    if bar.maximum() == 0:
        bar.setRange(0, 600)
    bar.setValue(bar.maximum())
    assert bar.value() > 0

    win._go_next()
    qt_app.processEvents()

    assert page.advanced is True
    assert bar.value() == 0
    win.close()


def test_sub_progress_bars_use_distinct_translucent_state_colors(qt_app) -> None:
    from nexus_installer.constants import ACCENT
    from nexus_installer.widgets.phase_group import (
        STATE_ACTIVE,
        STATE_DONE,
        STATE_FAILED,
        _ProgressRow,
    )

    row = _ProgressRow("Ollama runtime")
    row.set_state(STATE_ACTIVE)
    active_css = row.bar.styleSheet()
    assert ACCENT.lstrip("#") not in active_css

    row.set_state(STATE_DONE)
    done_css = row.bar.styleSheet()
    assert done_css != active_css
    assert "#66" in done_css

    row.set_state(STATE_FAILED)
    failed_css = row.bar.styleSheet()
    assert failed_css != done_css
    assert "#88" in failed_css
