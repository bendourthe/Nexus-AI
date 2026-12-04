"""Checked catalog task facts shared by installer cards and snapshots."""

from __future__ import annotations

from collections.abc import Mapping


def _task_tab(value: object) -> str | None:
    if value == "embed":
        return "embeddings"
    if isinstance(value, str) and value in (
        "chat",
        "agentic",
        "image",
        "video",
        "audio",
        "document",
    ):
        return value
    return None


def model_task_tabs(model: Mapping[str, object]) -> tuple[str, ...]:
    primary = _task_tab(model.get("task")) or (
        "chat" if model.get("type") == "llm" else _task_tab(model.get("type"))
    )
    if primary is None:
        return ()
    if primary == "chat" and model.get("agentic") is True:
        return ("chat", "agentic")
    return (primary,)


def agentic_pill_value(*, task: object, type_: object, agentic: object) -> bool | None:
    tabs = model_task_tabs({"task": task, "type": type_, "agentic": agentic})
    text = "chat" in tabs or "agentic" in tabs
    if not text or (agentic is not None and not isinstance(agentic, bool)):
        return None
    return agentic is True
