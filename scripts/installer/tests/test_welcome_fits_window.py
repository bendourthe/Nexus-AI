"""v2.17.0 T091 (MT-26, MT-38): the Welcome page fits the window's content area.

A long Python interpreter path on the Prerequisites card used to set the card's
minimum width (word wrap breaks only at spaces). The two-column grid then
needed about 755 px inside a 658 px viewport at the default window size, and
the right column, the intro text and the fourth pillar card were clipped with
no horizontal scrollbar.
"""

from __future__ import annotations

import pytest

from nexus_installer.constants import (
    WINDOW_DEFAULT_HEIGHT,
    WINDOW_DEFAULT_WIDTH,
    WINDOW_MIN_WIDTH,
)
from nexus_installer.installer_state import InstallerState

pytestmark = pytest.mark.usefixtures("qt_app")

ZWSP = chr(0x200B)
LONG_PATH = r"C:\Users\someone-with-a-long-name\AppData\Local\Programs\Python\Python312\python.EXE"  # noqa: E501


def test_long_paths_can_wrap_at_every_separator() -> None:
    """Deterministic on any platform: the offscreen test platform has no fonts,
    so the window-fit test below only measures real widths where fonts exist."""
    from nexus_installer.pages.prerequisites import _PrereqRow

    # One card, no page: a page would start its probe threads.
    row = _PrereqRow("Python 3.11+", glyph="Py", accent="#f59e0b")
    row.set_found(f"Python 3.12.3 at {LONG_PATH}")
    shown = row._detail.text()
    assert shown.replace(ZWSP, "") == f"Python 3.12.3 at {LONG_PATH}"
    assert shown.count("\\" + ZWSP) == LONG_PATH.count("\\")
    assert row._detail.toolTip() == f"Python 3.12.3 at {LONG_PATH}"
    assert row.detail_text == f"Python 3.12.3 at {LONG_PATH}"
    row.set_warning("see /usr/local/bin/python3")
    assert row._detail.text().count("/" + ZWSP) == 4


def _scroll_area(widget):
    from PyQt5.QtWidgets import QScrollArea

    while widget is not None and not isinstance(widget, QScrollArea):
        widget = widget.parentWidget()
    return widget


@pytest.mark.parametrize("width", [WINDOW_MIN_WIDTH, WINDOW_DEFAULT_WIDTH])
def test_welcome_minimum_width_fits_the_viewport(width: int) -> None:
    from PyQt5.QtWidgets import QApplication

    from nexus_installer.main import _register_gui_pages
    from nexus_installer.window import InstallerWindow

    state = InstallerState()
    window = InstallerWindow(state=state)
    _register_gui_pages(window, state)
    window.resize(width, WINDOW_DEFAULT_HEIGHT)
    window.switch_page(0)
    welcome = window._pages[0]
    window.show()
    QApplication.processEvents()
    try:
        # Injected after showing: the page's own probes may report this host first.
        welcome._prereq._python_row.set_found(f"Python 3.12.3 at {LONG_PATH}")
        welcome._prereq._ollama_row.set_found("ollama version is 0.32.15")
        assert (
            welcome._prereq._python_row.detail_text == f"Python 3.12.3 at {LONG_PATH}"
        )
        QApplication.processEvents()
        viewport = _scroll_area(welcome).viewport().width()
        assert welcome.minimumSizeHint().width() <= viewport
    finally:
        window.close()
