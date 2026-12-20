"""Statically enforce the Windows launch policy without invoking a child process."""

import ast
import os
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SKIP = {".git", ".tox", ".nox", ".cache", "dist", "out", "coverage", "docs", "guides", "venv", "node_modules", "site-packages", "__pycache__", "build", "target", ".tmp"}
LAUNCH = re.compile(
    r"subprocess\.(?:run|Popen|call|check_call|check_output|getoutput|getstatusoutput)"
    r"|asyncio\.create_subprocess_(?:exec|shell)|os\.(?:system|popen|spawn\w*)"
)
FLAGS = {"CREATE_NO_WINDOW": 0x08000000, "CREATE_NEW_CONSOLE": 0x10, "DETACHED_PROCESS": 8}


def findings(source):
    nodes = list(ast.walk(ast.parse(source)))
    lines = source.splitlines()
    aliases = {}
    assignments = {}
    for node in nodes:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            prefix = node.module + "." if isinstance(node, ast.ImportFrom) and node.module else ""
            for item in node.names:
                aliases[item.asname or item.name] = prefix + item.name
        if isinstance(node, (ast.Assign, ast.AnnAssign)):
            for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                if isinstance(target, ast.Name):
                    assignments.setdefault(target.id, []).append(node.value)

    def name(node):
        if isinstance(node, ast.Name):
            return aliases.get(node.id, node.id)
        if isinstance(node, ast.Attribute):
            return name(node.value) + "." + node.attr
        return ""

    def flags(node, seen=frozenset()):
        if isinstance(node, ast.Name) and node.id not in seen:
            values = assignments.get(node.id, [])
            if len(values) == 1:
                return flags(values[0], seen | {node.id})
        if isinstance(node, ast.Constant) and isinstance(node.value, int):
            return node.value
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            return flags(node.left, seen) | flags(node.right, seen)
        if isinstance(node, ast.IfExp):
            return flags(node.body, seen) | flags(node.orelse, seen)
        if isinstance(node, ast.Dict):
            for key, value in zip(node.keys, node.values):
                if isinstance(key, ast.Constant) and key.value == "creationflags":
                    return flags(value, seen)
        if isinstance(node, ast.Call) and name(node.func) == "getattr" and len(node.args) >= 2:
            if name(node.args[0]) == "subprocess" and isinstance(node.args[1], ast.Constant):
                return FLAGS.get(node.args[1].value, 0)
        label = name(node)
        return FLAGS.get(label.removeprefix("subprocess."), 0) if label.startswith("subprocess.") else 0

    for node in nodes:
        if not isinstance(node, ast.Call) or not LAUNCH.fullmatch(name(node.func)):
            continue
        if re.search(r"#\s*nexus: console-window-ok\s+\S", lines[node.lineno - 1]):
            continue
        bits = 0
        for kw in node.keywords:
            if kw.arg in (None, "creationflags"):
                bits |= flags(kw.value)
        if name(node.func).startswith("os.") or bits & 0x18 or not (bits & FLAGS["CREATE_NO_WINDOW"]):
            yield node.lineno


def test_repository_launches():
    violations = []
    for path, dirs, files in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in SKIP and not d.startswith(".venv")]
        for filename in files:
            if filename.endswith(".py"):
                file = Path(path) / filename
                source = file.read_text(encoding="utf-8-sig")
                violations.extend(f"{file.relative_to(ROOT).as_posix()}:{n}" for n in findings(source))
    known = {
        "runtimes/diffusion/repair.py:114",
        "scripts/check_commit_attribution.py:58",
        "scripts/check_release_preconditions.py:20",
        "scripts/installer/src/nexus_installer/engine/cpu_only_provisioner.py:54",
        "scripts/installer/src/nexus_installer/engine/diffusion_venv_provisioner.py:235",
        "scripts/installer/src/nexus_installer/engine/diffusion_venv_provisioner.py:548",
        "scripts/installer/src/nexus_installer/engine/diffusion_venv_provisioner.py:584",
        "scripts/installer/src/nexus_installer/engine/diffusion_venv_provisioner.py:619",
        "scripts/installer/src/nexus_installer/engine/diffusion_venv_provisioner.py:640",
        "scripts/installer/src/nexus_installer/engine/diffusion_venv_provisioner.py:731",
        "scripts/installer/src/nexus_installer/engine/host_detect.py:67",
        "scripts/installer/src/nexus_installer/engine/hub_catalog_provisioner.py:142",
        "scripts/installer/src/nexus_installer/engine/metal_provisioner.py:71",
        "scripts/installer/src/nexus_installer/engine/model_puller.py:201",
        "scripts/installer/src/nexus_installer/engine/ollama_digest.py:91",
        "scripts/installer/src/nexus_installer/engine/ollama_installer.py:135",
        "scripts/installer/src/nexus_installer/engine/ollama_installer.py:379",
        "scripts/installer/src/nexus_installer/engine/ollama_installer.py:462",
        "scripts/installer/src/nexus_installer/engine/ollama_linux_provisioner.py:121",
        "scripts/installer/src/nexus_installer/engine/ollama_macos_provisioner.py:57",
        "scripts/installer/src/nexus_installer/engine/platform_utils.py:54",
        "scripts/installer/src/nexus_installer/engine/platform_utils.py:79",
        "scripts/installer/src/nexus_installer/engine/rocm_provisioner.py:64",
        "scripts/installer/src/nexus_installer/engine/unsloth_venv_provisioner.py:128",
        "scripts/installer/src/nexus_installer/pages/complete.py:406",
        "scripts/installer/src/nexus_installer/pages/gpu_detection.py:50",
        "scripts/installer/src/nexus_installer/pages/prerequisites.py:144",
        "scripts/installer/src/nexus_installer/pages/prerequisites.py:172",
        "scripts/installer/tests/test_hub_catalog_provisioner.py:373",
        "scripts/installer/tests/test_packaging.py:363",
        "scripts/validate_unicode_safety.py:30",
        "tests/golden/framework/baseline.py:17",
        "tests/golden/framework/evaluator.py:37",
        "tests/golden/framework/evaluator.py:60",
        "tests/golden/framework/snapshot.py:63",
        "tests/golden/framework/snapshot.py:65",
        "tests/golden/framework/snapshot.py:70",
        "tests/golden/framework/snapshot.py:75",
        "tests/golden/framework/snapshot.py:76",
        "tests/golden/snapshots/_scaffold.py:25",
        "tests/golden/snapshots/_scaffold.py:36",
        "tests/golden/snapshots/_scaffold.py:38",
        "tests/golden/snapshots/_scaffold.py:42",
        "tests/golden/snapshots/_scaffold.py:47",
        "tests/golden/snapshots/_scaffold.py:48",
        "tests/python/audio/test_audio_stdin_windows.py:43",
        "tests/smoke/cleanup.py:19",
        "tests/smoke/verify-components.py:42",
        "tests/smoke/verify-components.py:118",
    }
    assert set(violations) == known


@pytest.mark.parametrize("call", [
    "import subprocess as sp\nsp.run([])",
    "from asyncio import create_subprocess_exec as launch\nlaunch('app')",
    "os.system('app')", "os.popen('app')", "os.spawnv(0, 'app', [])",
    "subprocess.run([], creationflags=0x08000008)",
    "subprocess.Popen([], creationflags=subprocess.CREATE_NEW_CONSOLE)",
    "subprocess.run([]) # nexus: console-window-ok",
])
def test_rejected(call):
    assert list(findings(call)) == [call.count("\n") + 1]


@pytest.mark.parametrize("call", [
    "subprocess.run([], creationflags=subprocess.CREATE_NO_WINDOW)",
    "subprocess.Popen([], creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))",
    "opts = {'creationflags': 0x08000000}\nsubprocess.call([], **opts)",
    "asyncio.create_subprocess_exec('app', creationflags=0x08000000 if win else 0)",
    "subprocess.run([]) # nexus: console-window-ok visible app",
])
def test_accepted(call):
    assert not list(findings(call))
