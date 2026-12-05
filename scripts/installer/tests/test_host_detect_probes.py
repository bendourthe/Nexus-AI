"""v2.17.0 T091 (MT-1): host probe parsers against realistic tool output.

The coverage run on 2026-11-26 measured host_detect.py at 40% line coverage;
the untested lines were the per-OS and per-GPU parsers. These tests feed each
parser the output its tool really prints (and the malformed or missing cases)
through the module's command runner, so the parsing is what is tested.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from io import StringIO
from unittest.mock import patch

import pytest

from nexus_installer.engine import host_detect as hd


def _runner(outputs: Mapping[str, str | None]) -> Callable[..., str | None]:
    """A `_run` stand-in keyed by the command's first two words."""

    def run(cmd: list[str], timeout: int = 0) -> str | None:
        key = " ".join(cmd[:2])
        for prefix, output in outputs.items():
            if key.startswith(prefix):
                return output
        return None

    return run


def _files(contents: Mapping[str, str]):
    real_open = open

    def fake_open(path, *args, **kwargs):
        if path in contents:
            return StringIO(contents[path])
        if str(path).startswith("/proc") or str(path).startswith("/etc"):
            raise FileNotFoundError(path)
        return real_open(path, *args, **kwargs)

    return patch("builtins.open", fake_open)


class TestNvidia:
    def test_reads_name_whole_gb_and_driver(self) -> None:
        out = "NVIDIA GeForce RTX 3080 Ti Laptop GPU, 16384, 581.57\n"
        with patch.object(hd, "_run", _runner({"nvidia-smi --query-gpu": out})):
            assert hd._probe_nvidia() == (
                "NVIDIA GeForce RTX 3080 Ti Laptop GPU",
                16,
                "581.57",
            )

    def test_skips_rows_without_a_number_and_reads_the_next(self) -> None:
        out = "Broken GPU, [N/A], 1.0\nNVIDIA RTX A4000, 16376, 550.1\n"
        with patch.object(hd, "_run", _runner({"nvidia-smi --query-gpu": out})):
            assert hd._probe_nvidia() == ("NVIDIA RTX A4000", 15, "550.1")

    def test_falls_back_to_the_system32_copy_on_windows(self) -> None:
        calls: list[list[str]] = []

        def run(cmd: list[str], timeout: int = 0) -> str | None:
            calls.append(cmd)
            return None if cmd[0] == "nvidia-smi" else "NVIDIA T600, 4096, 537.0"

        with (
            patch.object(hd, "_run", run),
            patch.object(hd, "is_windows", return_value=True),
        ):
            assert hd._probe_nvidia() == ("NVIDIA T600", 4, "537.0")
        assert calls[1][0].endswith("nvidia-smi.exe")

    def test_no_driver_means_no_gpu(self) -> None:
        with (
            patch.object(hd, "_run", _runner({})),
            patch.object(hd, "is_windows", return_value=False),
        ):
            assert hd._probe_nvidia() is None


class TestRocm:
    def test_reads_product_vram_and_driver(self) -> None:
        outputs = {
            "rocm-smi --showproductname": "device,Card series,Card model\ncard0,AMD Radeon RX 7900 XTX,0x744c\n",  # noqa: E501
            "rocm-smi --showmeminfo": "device,VRAM Total Memory (B),VRAM Total Used Memory (B)\ncard0,25753026560,123\n",  # noqa: E501
            "rocm-smi --showdriverversion": "Driver version: 6.7.0\n",
        }
        with patch.object(hd, "_run", _runner(outputs)):
            assert hd._probe_rocm() == ("AMD Radeon RX 7900 XTX", 23, "6.7.0")

    def test_vram_alone_still_reports_an_amd_gpu(self) -> None:
        outputs = {
            "rocm-smi --showmeminfo": "device,VRAM Total Memory (B)\ncard0,17163091968\n"  # noqa: E501
        }
        with patch.object(hd, "_run", _runner(outputs)):
            assert hd._probe_rocm() == ("AMD GPU", 15, "")

    def test_nothing_reported(self) -> None:
        with patch.object(hd, "_run", _runner({})):
            assert hd._probe_rocm() is None


class TestAppleGpu:
    def _profile(self, entry: dict) -> str:
        return json.dumps({"SPDisplaysDataType": [entry]})

    def test_unified_memory_is_three_quarters_of_ram(self) -> None:
        outputs = {
            "system_profiler SPDisplaysDataType": self._profile(
                {
                    "sppci_model": "Apple M3 Max",
                    "spdisplays_vram": "System",
                    "spdisplays_metal": "spdisplays_metal3",
                }
            ),
            "sysctl -n": str(64 * 1024**3),
        }
        with (
            patch.object(hd, "_run", _runner(outputs)),
            patch.object(hd, "is_macos", return_value=True),
        ):
            assert hd._probe_apple_gpu() == ("Apple M3 Max", 48, "spdisplays_metal3")

    def test_discrete_vram_is_read_from_its_label(self) -> None:
        outputs = {
            "system_profiler SPDisplaysDataType": self._profile(
                {"_name": "AMD Radeon Pro 5500M", "spdisplays_vram": "8 GB"}
            )
        }
        with (
            patch.object(hd, "_run", _runner(outputs)),
            patch.object(hd, "is_macos", return_value=True),
        ):
            assert hd._probe_apple_gpu() == ("AMD Radeon Pro 5500M", 8, "")

    def test_malformed_json_and_other_platforms(self) -> None:
        with (
            patch.object(
                hd, "_run", _runner({"system_profiler SPDisplaysDataType": "{not json"})
            ),
            patch.object(hd, "is_macos", return_value=True),
        ):
            assert hd._probe_apple_gpu() is None
        with patch.object(hd, "is_macos", return_value=False):
            assert hd._probe_apple_gpu() is None


class TestWindowsAmd:
    def test_reads_the_first_radeon_row(self) -> None:
        out = '"Name","AdapterRAM"\n"Intel(R) UHD Graphics","1073741824"\n"AMD Radeon RX 6600","4293918720"\n'  # noqa: E501
        with patch.object(hd, "_run", _runner({"powershell -NoProfile": out})):
            # AdapterRAM is a 32-bit field, so Windows caps it near 4 GiB (WN-33).
            assert hd._probe_windows_amd() == ("AMD Radeon RX 6600", 3)

    def test_non_numeric_ram_and_no_amd(self) -> None:
        out = '"Name","AdapterRAM"\n"AMD Radeon Vega 8 Graphics",""\n"NVIDIA GeForce GTX 1650","4293918720"\n'  # noqa: E501
        with patch.object(hd, "_run", _runner({"powershell -NoProfile": out})):
            assert hd._probe_windows_amd() is None


class TestLspci:
    AMD = "03:00.0 VGA compatible controller: Advanced Micro Devices, Inc. [AMD/ATI] Navi 31 [Radeon RX 7900 XT/7900 XTX] (rev c8)"  # noqa: E501
    INTEL = "00:02.0 VGA compatible controller: Intel Corporation Alder Lake-P GT2 [Iris Xe Graphics] (rev 0c)"  # noqa: E501

    def test_amd_name_is_the_device_text_not_the_bus_address(self) -> None:
        with patch.object(
            hd, "_run", _runner({"lspci": f"{self.INTEL}\n{self.AMD}\n"})
        ):
            name, vram = hd._probe_linux_pci_amd()  # type: ignore[misc]
        assert (
            name
            == "Advanced Micro Devices, Inc. [AMD/ATI] Navi 31 [Radeon RX 7900 XT/7900 XTX] (rev c8)"  # noqa: E501
        )
        assert vram == 0

    def test_intel_name_on_linux(self) -> None:
        with (
            patch.object(hd, "_run", _runner({"lspci": f"{self.INTEL}\n"})),
            patch.object(hd, "is_windows", return_value=False),
            patch.object(hd, "is_linux", return_value=True),
        ):
            assert hd._probe_intel_gpu() == (
                "Intel Corporation Alder Lake-P GT2 [Iris Xe Graphics] (rev 0c)",
                0,
            )

    @pytest.mark.parametrize(
        "line", ["", "no colon here VGA AMD", "00:01.0 3D controller:"]
    )
    def test_device_name_falls_back_to_the_line(self, line: str) -> None:
        assert hd._lspci_device_name(line) == line.strip()


class TestUnixSystemFacts:
    def test_macos_version_cpu_and_ram(self) -> None:
        outputs = {
            "sw_vers -productName": "macOS",
            "sw_vers -productVersion": "15.2",
            "sysctl -n": "Apple M2 Pro",
        }
        with patch.object(hd, "_run", _runner(outputs)):
            assert hd._detect_macos_os_version() == "macOS 15.2"
            assert hd._detect_macos_cpu_model() == "Apple M2 Pro"
        with patch.object(hd, "_run", _runner({"sysctl -n": "not-a-number"})):
            assert hd._detect_macos_total_ram_gb() == 0

    def test_linux_os_release_cpuinfo_and_meminfo(self) -> None:
        files = {
            "/etc/os-release": 'NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n# comment\n',  # noqa: E501
            "/proc/cpuinfo": "processor\t: 0\nmodel name\t: AMD Ryzen 9 7950X 16-Core Processor\n",  # noqa: E501
            "/proc/meminfo": "MemTotal:       65538464 kB\nMemFree: 1 kB\n",
        }
        with _files(files):
            assert hd._detect_linux_os_version() == "Ubuntu 24.04.1 LTS"
            assert hd._detect_linux_cpu_model() == "AMD Ryzen 9 7950X 16-Core Processor"
            assert hd._detect_linux_total_ram_gb() == 62

    def test_linux_cpu_falls_back_to_lscpu_and_ram_to_zero(self) -> None:
        with (
            _files({}),
            patch.object(
                hd,
                "_run",
                _runner(
                    {
                        "lscpu": "Architecture: x86_64\nModel name:  Intel(R) Xeon(R) Gold 6338\n"  # noqa: E501
                    }
                ),
            ),
        ):
            assert hd._detect_linux_cpu_model() == "Intel(R) Xeon(R) Gold 6338"
            assert hd._detect_linux_total_ram_gb() == 0
