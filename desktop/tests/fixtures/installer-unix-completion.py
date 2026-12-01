"""v2.17.0 T088 (DF-108): complete the installer's real runtime step as a Linux host.

Usage: installer-unix-completion.py <home> <json list of selected model ids>

The platform is reported as Linux and the host-specific Node, media-tool and
runtime-source steps are stubbed; the selection snapshot writer, the
runtime.json writer and the real model catalog are the installer's own. Prints
one JSON object: the step result, the platform the installer saw, and the
recommendations the installer computed.
"""

from __future__ import annotations

import json
import platform
import sys
from pathlib import Path

home = Path(sys.argv[1])
selected = json.loads(sys.argv[2])

sys.platform = "linux"
platform.system = lambda: "Linux"

from nexus_installer.engine import platform_utils  # noqa: E402

for name, value in (("is_windows", False), ("is_macos", False), ("is_linux", True)):
    setattr(platform_utils, name, lambda value=value: value)

from nexus_installer.engine import runtime_provisioner as rp  # noqa: E402
from nexus_installer.installer_state import InstallerState  # noqa: E402

for name, value in (("is_windows", False), ("is_macos", False), ("is_linux", True)):
    if hasattr(rp, name):
        setattr(rp, name, lambda value=value: value)
rp.provision_node = lambda _payload, _log: home / "node" / "bin" / "node"
rp.provision_media_tools = lambda _payload, _log: True
rp.provision_runtimes_sources = lambda _log: home / "runtimes"

state = InstallerState()
state.selected_model_ids = list(selected)
logs: list[list[str]] = []
ok = rp.RuntimeProvisioner(None).install(
    state, lambda message, level="info": logs.append([level, message])
)
print(
    json.dumps(
        {
            "ok": ok,
            "platformLinux": platform_utils.is_linux(),
            "expectedRecommended": rp._recommended_by_task(list(selected)),
            "logs": logs,
        }
    )
)
