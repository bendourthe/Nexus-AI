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
            test = node.test
            if isinstance(test, ast.Compare) and len(test.ops) == 1 and isinstance(test.comparators[0], ast.Constant):
                platform = {"os.name": "nt", "sys.platform": "win32"}.get(name(test.left))
                if platform and isinstance(test.ops[0], (ast.Eq, ast.NotEq)):
                    equal = test.comparators[0].value == platform
                    return flags(node.body if equal == isinstance(test.ops[0], ast.Eq) else node.orelse, seen)
            # Unknown conditions must hide the console on both paths.
            left, right = flags(node.body, seen), flags(node.orelse, seen)
            return (left & right) | ((left | right) & 0x18)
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
                violations.extend(f"{file.relative_to(ROOT)}:{n}" for n in findings(source))
    assert not violations, "\n".join(violations)


@pytest.mark.parametrize("call", [
    "import subprocess as sp\nsp.run([])",
    "from asyncio import create_subprocess_exec as launch\nlaunch('app')",
    "os.system('app')", "os.popen('app')", "os.spawnv(0, 'app', [])",
    "subprocess.run([], creationflags=0x08000008)",
    "subprocess.run([], creationflags=0 if os.name == 'nt' else subprocess.CREATE_NO_WINDOW)",
    "subprocess.run([], creationflags=subprocess.CREATE_NO_WINDOW if unknown else 0)",
    "subprocess.Popen([], creationflags=subprocess.CREATE_NEW_CONSOLE)",
    "subprocess.run([]) # nexus: console-window-ok",
])
def test_rejected(call):
    assert list(findings(call)) == [call.count("\n") + 1]


@pytest.mark.parametrize("call", [
    "subprocess.run([], creationflags=subprocess.CREATE_NO_WINDOW)",
    "subprocess.Popen([], creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))",
    "opts = {'creationflags': 0x08000000}\nsubprocess.call([], **opts)",
    "asyncio.create_subprocess_exec('app', creationflags=0x08000000 if sys.platform == 'win32' else 0)",
    "subprocess.run([], creationflags=0 if os.name != 'nt' else subprocess.CREATE_NO_WINDOW)",
    "subprocess.run([]) # nexus: console-window-ok visible app",
])
def test_accepted(call):
    assert not list(findings(call))
