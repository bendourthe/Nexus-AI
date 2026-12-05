"""v2.17.0 T091 (MT-5): the Complete page shows the injected desktop health detail.

A failed sidecar health check must read as a failure with its reason, in the
warning color, and nothing on the services card may claim success for it.
"""

from __future__ import annotations

import pytest

from nexus_installer.constants import SUCCESS, WARNING
from nexus_installer.installer_state import InstallerState

pytestmark = pytest.mark.usefixtures("qt_app")

FAILED_DETAIL = (
    "sidecar exited before ready: better-sqlite3 failed to load (exitCode=7)"
)


def _desktop_row_label(state: InstallerState):
    from PyQt5.QtWidgets import QLabel

    from nexus_installer.pages.complete import CompletePage

    page = CompletePage(state)
    page._refresh()
    labels = page._services_card.findChildren(QLabel)
    names = [label for label in labels if label.text() == "Nexus Desktop"]
    assert len(names) == 1
    row = names[0].parentWidget()
    details = [label for label in row.findChildren(QLabel) if label is not names[0]]
    assert len(details) == 1
    return page, labels, details[0]


def test_failed_health_shows_the_reason_in_warning_color() -> None:
    state = InstallerState(
        desktop_installed=True,
        desktop_health_ok=False,
        desktop_health_detail=FAILED_DETAIL,
    )
    _page, labels, detail = _desktop_row_label(state)
    assert detail.text() == (
        f"Installed (health check FAILED -- {FAILED_DETAIL}) -- the app backend cannot start"  # noqa: E501
    )
    assert WARNING in detail.styleSheet()
    assert SUCCESS not in detail.styleSheet()
    assert not any("passed" in label.text().lower() for label in labels)


def test_passed_health_shows_the_sidecar_verdict() -> None:
    state = InstallerState(
        desktop_installed=True,
        desktop_health_ok=True,
        desktop_health_detail="catalogRows=42",
    )
    _page, _labels, detail = _desktop_row_label(state)
    assert detail.text() == "Installed (health check passed -- catalogRows=42)"
    assert SUCCESS in detail.styleSheet()


def test_failed_health_without_detail_still_says_failed() -> None:
    state = InstallerState(desktop_installed=True, desktop_health_ok=False)
    _page, labels, detail = _desktop_row_label(state)
    assert (
        detail.text()
        == "Installed (health check FAILED) -- the app backend cannot start"
    )
    assert not any("passed" in label.text().lower() for label in labels)
