"""v2.17.0 T047 (DF-191): the pinned Ollama v0.3.6 Linux asset is a bare
binary (the release has no `ollama-linux-amd64.tgz`); the offline installer
must install it from the payload."""

from __future__ import annotations

from pathlib import Path

from nexus_installer.engine.ollama_linux_provisioner import OllamaLinuxProvisioner


def _provisioner(payload: Path, root: Path) -> OllamaLinuxProvisioner:
    prov = OllamaLinuxProvisioner(payload_dir=payload)
    # The production root is /usr/local; tests install under a temp folder.
    prov._install_root = root
    return prov


def test_installs_the_bare_binary_from_the_payload(tmp_path: Path) -> None:
    payload = tmp_path / "payload"
    (payload / "ollama").mkdir(parents=True)
    (payload / "ollama" / "ollama-linux-amd64").write_bytes(b"\x7fELF fake ollama")
    root = tmp_path / "root"
    logs: list[str] = []
    prov = _provisioner(payload, root)
    assert prov.offline_payload_exists() is True
    result = prov._install_offline(lambda m, level="info": logs.append(m))
    assert result is True
    assert (root / "bin" / "ollama").read_bytes() == b"\x7fELF fake ollama"
    assert any("bundled binary" in m for m in logs)


def test_no_payload_means_no_offline_claim(tmp_path: Path) -> None:
    prov = _provisioner(tmp_path / "empty", tmp_path / "root")
    assert prov.offline_payload_exists() is False
