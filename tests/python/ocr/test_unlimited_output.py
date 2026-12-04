"""v2.17.0 T093: Unlimited-OCR output follows the publisher's `infer_multi` contract.

`infer_multi` returns (text, output_tokens) and joins pages as
"<PAGE>\\n" + "\\n<PAGE>\\n".join(pages). The engine used to call it with a
`config` keyword it does not accept and to treat the returned tuple as pages.
"""

from __future__ import annotations

from runtimes.ocr.engines.unlimited_ocr_engine import (
    MULTI_PAGE_IMAGE_SIZE,
    MULTI_PAGE_PROMPT,
    _output_text,
    _split_pages,
)


def joined(pages: list[str]) -> str:
    return "<PAGE>\n" + "\n<PAGE>\n".join(pages)


def test_the_returned_tuple_yields_its_text_not_two_pages():
    assert _output_text((joined(["a", "b"]), 123)) == joined(["a", "b"])
    assert _output_text("plain") == "plain"
    assert _output_text(None) == ""


def test_one_part_per_page_is_split_into_pages():
    pages = _split_pages(joined(["# Title\nbody", "| a | b |\n|---|---|"]), 2)
    assert [(p.index, p.text) for p in pages] == [
        (0, "# Title\nbody"),
        (1, "| a | b |\n|---|---|"),
    ]


def test_a_count_mismatch_is_kept_as_document_level_text():
    pages = _split_pages(joined(["one", "two"]), 3)
    assert [(p.index, p.text) for p in pages] == [(0, "one\n\ntwo")]


def test_grounding_tags_never_reach_the_reader():
    page = (
        "<|det|>title [126, 106, 723, 137]<|/det|>Model bar\n"
        "<|ref|>image<|/ref|><|det|>[[1, 2, 3, 4]]<|/det|>\n"
        "<|ref|>table<|/ref|><|det|>[[5, 6, 7, 8]]<|/det|>| a | b |\n"
        "<|det|>text [1, 2, 3, 4]<|/det|>x " + chr(92) + "coloneqq y"
    )
    (only,) = _split_pages(joined([page]), 1)
    assert only.text == "Model bar\n[image]\n| a | b |\nx := y"
    assert "<|" not in only.text


def test_the_documented_multi_page_settings():
    assert MULTI_PAGE_PROMPT.count("<image>") == 1
    assert MULTI_PAGE_IMAGE_SIZE == 1024
