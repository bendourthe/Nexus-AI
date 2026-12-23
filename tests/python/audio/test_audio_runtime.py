"""v2.0.0 Phase 1 -- audio runtime JSON-RPC dispatcher.

health/version never import faster-whisper or Kokoro. transcribe/speak in
stub mode (NEXUS_AUDIO_STUB=1) return canned payloads with no weights.

Named uniquely (`test_audio_runtime.py`) so pytest's default import mode
does not collide with `tests/python/ocr/test_main.py`.
"""

from __future__ import annotations

import json

import pytest

from runtimes.audio import main


def call(payload: dict, handlers: dict, capsys: pytest.CaptureFixture[str]) -> dict:
    main.dispatch(json.dumps(payload), handlers)
    return json.loads(capsys.readouterr().out.strip().splitlines()[-1])


@pytest.fixture()
def handlers() -> dict:
    return main.build_handlers()


class TestDispatcher:
    def test_registers_the_expected_methods(self, handlers):
        assert sorted(handlers) == ["health", "speak", "transcribe", "version"]

    def test_version_is_well_formed(self, handlers, capsys):
        payload = call({"jsonrpc": "2.0", "id": 1, "method": "version"}, handlers, capsys)
        assert payload["result"]["name"] == "nexus-audio-runtime"
        assert payload["result"]["protocol"] == "1"

    def test_health_answers_without_engine_deps(self, handlers, capsys):
        payload = call({"jsonrpc": "2.0", "id": 2, "method": "health"}, handlers, capsys)
        result = payload["result"]
        assert result["ok"] is True
        assert "stt" in result
        assert "tts" in result
        assert "available" in result["stt"]

    # v2.17.0 T092 (WN-10): readiness needs the engine package, not only weights.
    @pytest.mark.parametrize(
        ("weights", "packages", "stt", "tts"),
        [
            (False, True, (False, "STT_UNAVAILABLE"), (False, "TTS_UNAVAILABLE")),
            (True, False, (False, "STT_PACKAGE_MISSING"), (False, "TTS_PACKAGE_MISSING")),
            (True, True, (True, "installed"), (True, "installed")),
        ],
    )
    def test_health_is_honest_about_weights_and_packages(
        self, handlers, capsys, monkeypatch, tmp_path, weights, packages, stt, tts
    ):
        import importlib.util

        from runtimes.audio import engines, version

        monkeypatch.delenv("NEXUS_AUDIO_STUB", raising=False)
        monkeypatch.setenv("NEXUS_MODELS_ROOT", str(tmp_path))
        if weights:
            for model_id in (version.STT_MODEL_ID, version.TTS_MODEL_ID):
                (tmp_path / "weights" / model_id).mkdir(parents=True)
        real_find_spec = importlib.util.find_spec

        def find_spec(name, *args, **kwargs):
            if name in {"faster_whisper", "kokoro"}:
                return object() if packages else None
            return real_find_spec(name, *args, **kwargs)

        monkeypatch.setattr(importlib.util, "find_spec", find_spec)
        result = call({"jsonrpc": "2.0", "id": 7, "method": "health"}, handlers, capsys)["result"]

        def expected(pair):
            available, reason = pair
            return {"available": available, "reason": getattr(engines, reason, reason)}

        assert result["stt"] == expected(stt)
        assert result["tts"] == expected(tts)

    def test_unknown_method_is_method_not_found(self, handlers, capsys):
        payload = call({"jsonrpc": "2.0", "id": 3, "method": "nope"}, handlers, capsys)
        assert payload["error"]["code"] == main.METHOD_NOT_FOUND

    def test_stub_transcribe_and_speak(self, handlers, capsys, monkeypatch):
        monkeypatch.setenv("NEXUS_AUDIO_STUB", "1")
        transcribed = call(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "transcribe",
                "params": {"audioBase64": "AAAA"},
            },
            handlers,
            capsys,
        )
        assert transcribed["result"]["transcript"] == "stub transcript"
        spoken = call(
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "speak",
                "params": {"text": "hello"},
            },
            handlers,
            capsys,
        )
        assert spoken["result"]["mimeType"] == "audio/wav"
        assert len(spoken["result"]["audioBase64"]) > 8


class TestInt16Wav:
    def test_float32_pcm_clips_to_int16_le(self):
        from runtimes.audio.engines import float32_pcm_to_int16_le

        raw = float32_pcm_to_int16_le([1.0, -2.0, 0.0, 0.5])
        import struct

        samples = struct.unpack("<4h", raw)
        assert samples[0] == 32767
        assert samples[1] == -32768
        assert samples[2] == 0
        assert samples[3] == 16383

    def test_transcribe_requires_payload(self, handlers, capsys, monkeypatch):
        monkeypatch.setenv("NEXUS_AUDIO_STUB", "1")
        payload = call(
            {"jsonrpc": "2.0", "id": 6, "method": "transcribe", "params": {}},
            handlers,
            capsys,
        )
        assert payload["error"]["code"] == main.INTERNAL_ERROR


def test_word_timestamps_are_opt_in(monkeypatch):
    from types import SimpleNamespace

    from runtimes.audio import engines

    calls = []

    def transcribe(_path, **options):
        calls.append(options)
        word = SimpleNamespace(start=1.25, end=1.6, word=" here")
        segment = SimpleNamespace(start=1.2, end=1.7, text=" here", words=[word])
        return iter([segment]), None

    monkeypatch.delenv("NEXUS_AUDIO_STUB", raising=False)
    monkeypatch.setattr(engines, "_whisper_model", lambda: SimpleNamespace(transcribe=transcribe))
    assert main._handle_transcribe({"audioBase64": "AAAA"}) == {"transcript": "here"}
    result = main._handle_transcribe({"audioBase64": "AAAA", "wordTimestamps": True})
    assert calls == [{}, {"word_timestamps": True}]
    assert result["segments"] == [
        {
            "startMs": 1200,
            "endMs": 1700,
            "text": "here",
            "words": [{"startMs": 1250, "endMs": 1600, "word": " here"}],
        }
    ]
