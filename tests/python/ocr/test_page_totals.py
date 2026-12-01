"""v2.17.0 T093 (DF-147): the true page total is reported beside the parsed count.

The parse cap used to be the only number returned, so a 230-page PDF parsed to
its 200-page cap looked complete. Real PDFs and Office files are built here and
parsed by the stub engine, so the page loader and caps under test are real.
"""

from __future__ import annotations

import base64
import io

import pytest

from runtimes.ocr.documents import MAX_PAGES
from runtimes.ocr.parse import run_parse


def pdf_b64(pages: int) -> str:
    pypdfium2 = pytest.importorskip("pypdfium2")
    pdf = pypdfium2.PdfDocument.new()
    for _ in range(pages):
        pdf.new_page(72, 72)
    buffer = io.BytesIO()
    pdf.save(buffer)
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def parse(request: dict) -> dict:
    result = run_parse({"jobId": "j", "request": request}, emit=lambda _e: None)
    assert result["ok"] is True, result
    return result


def counts(result: dict) -> tuple:
    return (
        result["totalPages"],
        result["parsedPages"],
        result["pageCount"],
        result["truncated"],
    )


def test_a_pdf_longer_than_the_hard_cap_reports_its_true_total():
    result = parse(
        {"documentBase64": pdf_b64(MAX_PAGES + 30), "engine": "stub", "dpi": 72}
    )
    assert counts(result) == (MAX_PAGES + 30, MAX_PAGES, MAX_PAGES, True)


def test_a_requested_cap_is_reported_as_truncation():
    result = parse(
        {"documentBase64": pdf_b64(12), "engine": "stub", "dpi": 72, "maxPages": 5}
    )
    assert counts(result) == (12, 5, 5, True)


def test_an_uncapped_pdf_is_complete():
    result = parse({"documentBase64": pdf_b64(3), "engine": "stub", "dpi": 72})
    assert counts(result) == (3, 3, 3, False)


def test_an_image_is_one_page():
    png = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"payload" * 4).decode("ascii")
    assert counts(parse({"documentBase64": png, "engine": "stub"})) == (1, 1, 1, False)


def test_slides_beyond_the_cap_are_counted():
    pptx = pytest.importorskip("pptx")
    deck = pptx.Presentation()
    for _ in range(4):
        deck.slides.add_slide(deck.slide_layouts[6])
    buffer = io.BytesIO()
    deck.save(buffer)
    data = base64.b64encode(buffer.getvalue()).decode("ascii")
    assert counts(
        parse({"documentBase64": data, "filename": "d.pptx", "maxPages": 2})
    ) == (4, 2, 2, True)


def test_a_docx_has_no_page_boundaries_so_its_total_stays_unknown():
    docx = pytest.importorskip("docx")
    document = docx.Document()
    document.add_paragraph("One paragraph.")
    buffer = io.BytesIO()
    document.save(buffer)
    data = base64.b64encode(buffer.getvalue()).decode("ascii")
    result = parse({"documentBase64": data, "filename": "d.docx"})
    assert result["totalPages"] is None
    assert result["truncated"] is False
