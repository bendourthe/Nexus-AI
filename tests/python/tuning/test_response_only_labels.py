"""Response boundaries without a model, CUDA or transformers."""

import pytest

from runtimes.tuning.train import AssistantSpanError, build_labels, prepare_rows


class Template:
    def apply_chat_template(self, messages, *, tokenize, add_generation_prompt):
        assert tokenize
        roles = {"user": 1, "system": 2, "tool": 3, "assistant": 4}
        ids = [0]
        for message in messages:
            ids.extend([roles[message["role"]], int(message["content"]), 5])
        if add_generation_prompt:
            ids.append(4)
        return ids


def turns(*roles):
    return [{"role": role, "content": str(i + 10)} for i, role in enumerate(roles)]


def test_only_response_spans_including_their_end_tokens():
    messages = turns("system", "user", "assistant", "tool", "user", "assistant")
    ids, labels = build_labels(Template(), messages, 40)
    assert len(labels) == len(ids) == 19
    assert labels == [-100] * 8 + [12, 5] + [-100] * 7 + [15, 5]
    assert build_labels(Template(), messages, 9)[1] == [-100] * 8 + [12]
    assert build_labels(Template(), messages, 8) is None
    assert build_labels(Template(), turns("user"), 40) is None


def test_ambiguous_prefix_fails_closed():
    class Incompatible(Template):
        def apply_chat_template(self, messages, **kwargs):
            ids = super().apply_chat_template(messages, **kwargs)
            if kwargs["add_generation_prompt"]:
                ids[-1] = 77
            return ids

    with pytest.raises(AssistantSpanError, match="prefix-mismatch"):
        build_labels(Incompatible(), turns("user", "assistant"), 100)


def test_counts_and_deadlines_are_per_job():
    valid = {"messages": turns("user", "assistant")}
    rows = [valid, {"messages": turns("user")}, {"messages": turns("assistant")}, valid]
    data, counts = prepare_rows(Template(), rows, 20, lambda: None)
    assert len(data) == 2
    assert counts == {"skippedRows": 1, "failedRows": 1}
    assert prepare_rows(Template(), [valid, valid], 20, lambda: None)[1] == {
        "skippedRows": 0, "failedRows": 0
    }
    with pytest.raises(ValueError, match="insufficient-assistant-rows"):
        prepare_rows(Template(), rows[1:3], 20, lambda: None)

    def expired():
        raise TimeoutError("training-timeout")

    with pytest.raises(TimeoutError):
        prepare_rows(Template(), rows, 20, expired)


def test_unexpected_tokenizer_errors_propagate():
    class Broken:
        def apply_chat_template(self, *_args, **_kwargs):
            raise RuntimeError("tokenizer unavailable")

    with pytest.raises(RuntimeError, match="tokenizer unavailable"):
        build_labels(Broken(), turns("user", "assistant"), 30)
