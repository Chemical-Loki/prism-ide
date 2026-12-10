import ctypes
import json
import os
import platform
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from typing import Any
import httpx

OLLAMA_BASE_URL = os.getenv("OLLAMA_HOST", "http://127.0.0.1:11434").rstrip("/")
OLLAMA_MAC_URL = "https://ollama.com/download/Ollama-darwin.zip"
OLLAMA_WIN_URL = "https://ollama.com/download/OllamaSetup.exe"
OLLAMA_RECEIPT_PATH = os.path.join(os.path.expanduser("~"), ".prismide", "ollama_install.json")

PULL_JOBS: dict[str, dict[str, Any]] = {}
SETUP_JOBS: dict[str, dict[str, Any]] = {}

QUANT_MULTIPLIERS: dict[str, dict[str, Any]] = {
    "q4_K_M": {"label": "Q4_K_M (Fast / Low RAM)", "disk_mult": 1.0, "ram_mult": 1.0},
    "q5_K_M": {"label": "Q5_K_M (Balanced)", "disk_mult": 1.25, "ram_mult": 1.25},
    "q8_0": {"label": "Q8_0 (High Quality)", "disk_mult": 1.75, "ram_mult": 1.75},
}

CURATED_CODING_MODELS: list[dict[str, Any]] = [
    {
        "id": "qwen2.5-coder:1.5b",
        "family": "qwen2.5-coder",
        "size": "1.5b",
        "title": "Qwen 2.5 Coder 1.5B",
        "summary": "Ultra-fast local completions & quick fixes",
        "base_disk_gb": 1.1,
        "base_ram_gb": 3.0,
        "quant_tags": {
            "q4_K_M": "qwen2.5-coder:1.5b-instruct-q4_K_M",
            "q5_K_M": "qwen2.5-coder:1.5b-instruct-q5_K_M",
            "q8_0": "qwen2.5-coder:1.5b-instruct-q8_0",
        },
    },
    {
        "id": "qwen2.5-coder:3b",
        "family": "qwen2.5-coder",
        "size": "3b",
        "title": "Qwen 2.5 Coder 3B",
        "summary": "Best lightweight coder for 8 GB laptops",
        "base_disk_gb": 2.0,
        "base_ram_gb": 5.0,
        "quant_tags": {
            "q4_K_M": "qwen2.5-coder:3b-instruct-q4_K_M",
            "q5_K_M": "qwen2.5-coder:3b-instruct-q5_K_M",
            "q8_0": "qwen2.5-coder:3b-instruct-q8_0",
        },
    },
    {
        "id": "qwen2.5-coder:7b",
        "family": "qwen2.5-coder",
        "size": "7b",
        "title": "Qwen 2.5 Coder 7B",
        "summary": "Sweet-spot local coder for 16 GB laptops",
        "base_disk_gb": 4.7,
        "base_ram_gb": 8.0,
        "quant_tags": {
            "q4_K_M": "qwen2.5-coder:7b-instruct-q4_K_M",
            "q5_K_M": "qwen2.5-coder:7b-instruct-q5_K_M",
            "q8_0": "qwen2.5-coder:7b-instruct-q8_0",
        },
    },
    {
        "id": "deepseek-coder:6.7b",
        "family": "deepseek-coder",
        "size": "6.7b",
        "title": "DeepSeek Coder 6.7B",
        "summary": "Strong Python & TypeScript debugging",
        "base_disk_gb": 3.8,
        "base_ram_gb": 7.5,
        "quant_tags": {
            "q4_K_M": "deepseek-coder:6.7b-instruct-q4_K_M",
            "q5_K_M": "deepseek-coder:6.7b-instruct-q5_K_M",
            "q8_0": "deepseek-coder:6.7b-instruct-q8_0",
        },
    },
    {
        "id": "qwen2.5-coder:14b",
        "family": "qwen2.5-coder",
        "size": "14b",
        "title": "Qwen 2.5 Coder 14B",
        "summary": "High-accuracy refactoring & multi-file logic",
        "base_disk_gb": 9.0,
        "base_ram_gb": 16.0,
        "quant_tags": {
            "q4_K_M": "qwen2.5-coder:14b-instruct-q4_K_M",
            "q5_K_M": "qwen2.5-coder:14b-instruct-q5_K_M",
            "q8_0": "qwen2.5-coder:14b-instruct-q8_0",
        },
    },
    {
        "id": "qwen2.5-coder:32b",
        "family": "qwen2.5-coder",
        "size": "32b",
        "title": "Qwen 2.5 Coder 32B",
        "summary": "Workstation-grade local coding (32 GB+ RAM)",
        "base_disk_gb": 19.8,
        "base_ram_gb": 28.0,
        "quant_tags": {
            "q4_K_M": "qwen2.5-coder:32b-instruct-q4_K_M",
            "q5_K_M": "qwen2.5-coder:32b-instruct-q5_K_M",
            "q8_0": "qwen2.5-coder:32b-instruct-q8_0",
        },
    },
]


def _read_total_ram_gb() -> float:
    system = platform.system()
    try:
        if system == "Darwin":
            out = subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True, timeout=2.0)
            return round(int(out.strip()) / (1024**3), 1)
        if system == "Windows":
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):  # type: ignore[attr-defined]
                return round(stat.ullTotalPhys / (1024**3), 1)
        if system == "Linux" and os.path.isfile("/proc/meminfo"):
            with open("/proc/meminfo", "r", encoding="utf-8") as f:
                for line in f:
                    if line.startswith("MemTotal:"):
                        kb = int(line.split()[1])
                        return round(kb / (1024**2), 1)
        if hasattr(os, "sysconf") and "SC_PHYS_PAGES" in os.sysconf_names:
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            return round((pages * page_size) / (1024**3), 1)
    except Exception:
        pass
    return 8.0


def get_system_specs() -> dict[str, Any]:
    os_name = platform.system()
    arch = platform.machine()
    ram_gb = _read_total_ram_gb()
    disk_free_gb = round(shutil.disk_usage(os.path.expanduser("~")).free / (1024**3), 1)
    cpu_cores = os.cpu_count() or 4
    is_apple_silicon = os_name == "Darwin" and arch.lower() in ("arm64", "aarch64")
    return {
        "os": os_name,
        "arch": arch,
        "is_apple_silicon": is_apple_silicon,
        "cpu_cores": cpu_cores,
        "ram_gb": ram_gb,
        "disk_free_gb": disk_free_gb,
    }


def build_recommended_catalog(
    specs: dict[str, Any], quant: str = "q4_K_M"
) -> list[dict[str, Any]]:
    q_key = quant if quant in QUANT_MULTIPLIERS else "q4_K_M"
    mult = QUANT_MULTIPLIERS[q_key]
    ram_gb = float(specs.get("ram_gb", 8.0))
    disk_free_gb = float(specs.get("disk_free_gb", 20.0))

    items: list[dict[str, Any]] = []
    for entry in CURATED_CODING_MODELS:
        est_disk = round(entry["base_disk_gb"] * mult["disk_mult"], 1)
        est_ram = round(entry["base_ram_gb"] * mult["ram_mult"], 1)

        if disk_free_gb < est_disk + 1.0 or ram_gb < est_ram * 0.9:
            fit = "heavy"
        elif ram_gb >= est_ram * 1.25:
            fit = "recommended"
        else:
            fit = "tight"

        items.append(
            {
                "id": entry["id"],
                "tag": entry["quant_tags"][q_key],
                "title": entry["title"],
                "summary": entry["summary"],
                "size": entry["size"],
                "quant": q_key,
                "est_disk_gb": est_disk,
                "est_ram_gb": est_ram,
                "fit": fit,
            }
        )

    order = {"recommended": 0, "tight": 1, "heavy": 2}
    items.sort(key=lambda x: (order.get(x["fit"], 2), -x["est_ram_gb"] if x["fit"] == "recommended" else x["est_ram_gb"]))
    return items


def find_ollama_executable() -> str | None:
    which_hit = shutil.which("ollama")
    if which_hit and os.path.isfile(which_hit):
        return which_hit

    system = platform.system()
    candidates: list[str] = []
    if system == "Darwin":
        candidates = [
            "/opt/homebrew/bin/ollama",
            "/usr/local/bin/ollama",
            "/Applications/Ollama.app/Contents/Resources/ollama",
            os.path.expanduser("~/Applications/Ollama.app/Contents/Resources/ollama"),
        ]
    elif system == "Windows":
        local_app = os.environ.get("LOCALAPPDATA", "")
        prog_files = os.environ.get("ProgramFiles", r"C:\Program Files")
        candidates = [
            os.path.join(local_app, "Programs", "Ollama", "ollama.exe"),
            os.path.join(prog_files, "Ollama", "ollama.exe"),
            os.path.expanduser(r"~\AppData\Local\Programs\Ollama\ollama.exe"),
        ]
    else:
        candidates = ["/usr/local/bin/ollama", "/usr/bin/ollama"]

    for cand in candidates:
        if cand and os.path.isfile(cand):
            return cand
    return None


def _is_ollama_responding() -> bool:
    try:
        resp = httpx.get(f"{OLLAMA_BASE_URL}/api/tags", timeout=1.5)
        return resp.status_code == 200
    except Exception:
        return False


def _launch_ollama_serve(exe_path: str) -> None:
    kwargs: dict[str, Any] = {
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "stdin": subprocess.DEVNULL,
    }
    if platform.system() == "Windows":
        creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) | getattr(
            subprocess, "DETACHED_PROCESS", 0x00000008
        )
        kwargs["creationflags"] = creation_flags
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen([exe_path, "serve"], **kwargs)


def ensure_ollama_running_sync(timeout_s: float = 12.0) -> bool:
    if _is_ollama_responding():
        return True
    exe = find_ollama_executable()
    if not exe:
        return False
    try:
        _launch_ollama_serve(exe)
    except Exception:
        return False
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if _is_ollama_responding():
            return True
        time.sleep(0.4)
    return _is_ollama_responding()


def _download_with_progress(url: str, dest_path: str, job_id: str, label: str) -> None:
    with httpx.stream("GET", url, follow_redirects=True, timeout=None) as resp:
        resp.raise_for_status()
        total = int(resp.headers.get("content-length") or 0)
        downloaded = 0
        total_mb = round(total / (1024 * 1024), 1) if total > 0 else 0.0
        with open(dest_path, "wb") as f:
            for chunk in resp.iter_bytes(chunk_size=1024 * 256):
                if not chunk:
                    continue
                f.write(chunk)
                downloaded += len(chunk)
                dl_mb = round(downloaded / (1024 * 1024), 1)
                pct = int((downloaded / total) * 75) if total > 0 else 25
                size_str = f"{dl_mb} / {total_mb} MB" if total_mb > 0 else f"{dl_mb} MB"
                SETUP_JOBS[job_id].update(
                    {
                        "progress_status": f"{label} ({size_str})",
                        "downloaded_mb": dl_mb,
                        "total_mb": total_mb,
                        "pct": min(75, max(1, pct)),
                    }
                )


def _read_install_receipt() -> dict[str, Any] | None:
    if not os.path.isfile(OLLAMA_RECEIPT_PATH):
        return None
    try:
        with open(OLLAMA_RECEIPT_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _write_install_receipt(data: dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(OLLAMA_RECEIPT_PATH), exist_ok=True)
    with open(OLLAMA_RECEIPT_PATH, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)


def _clear_install_receipt() -> None:
    try:
        if os.path.isfile(OLLAMA_RECEIPT_PATH):
            os.remove(OLLAMA_RECEIPT_PATH)
    except OSError:
        pass


def _stop_ollama_processes() -> None:
    system = platform.system()
    if system == "Windows":
        for img in ("ollama.exe", "ollama app.exe"):
            subprocess.run(
                ["taskkill", "/F", "/IM", img, "/T"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
    else:
        subprocess.run(
            ["pkill", "-f", "ollama serve"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        subprocess.run(
            ["pkill", "-x", "Ollama"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    time.sleep(0.6)


def uninstall_ollama(remove_models: bool = False) -> dict[str, Any]:
    receipt = _read_install_receipt()
    if not receipt or not receipt.get("installed_by_prismide"):
        raise ValueError("Ollama was not installed by PrismIDE (no managed install receipt found).")

    _stop_ollama_processes()
    system = platform.system()
    method = str(receipt.get("method") or "")
    exe_path = str(receipt.get("exe_path") or find_ollama_executable() or "")
    app_path = str(receipt.get("app_path") or "")

    if system == "Darwin":
        if method == "homebrew":
            brew = shutil.which("brew") or (
                "/opt/homebrew/bin/brew"
                if os.path.isfile("/opt/homebrew/bin/brew")
                else "/usr/local/bin/brew"
            )
            if brew and os.path.isfile(brew):
                subprocess.run([brew, "uninstall", "--force", "ollama"], check=True)
        elif method == "app_bundle":
            if app_path and app_path.endswith("Ollama.app") and os.path.exists(app_path):
                shutil.rmtree(app_path)
            usr_bin = "/usr/local/bin/ollama"
            if os.path.islink(usr_bin) and "Ollama.app" in os.readlink(usr_bin):
                try:
                    os.remove(usr_bin)
                except OSError:
                    pass
    elif system == "Windows":
        install_dir = app_path or (os.path.dirname(exe_path) if exe_path else "")
        uninstaller = os.path.join(install_dir, "unins000.exe") if install_dir else ""
        if method == "winget":
            winget = shutil.which("winget")
            if winget:
                subprocess.run(
                    [winget, "uninstall", "--id", "Ollama.Ollama", "--exact", "--silent"],
                    check=True,
                )
        elif uninstaller and os.path.isfile(uninstaller):
            subprocess.run(
                [uninstaller, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"],
                check=True,
            )
        elif install_dir and os.path.basename(install_dir).lower() == "ollama" and os.path.isdir(install_dir):
            shutil.rmtree(install_dir)

    removed_models = False
    if remove_models:
        ollama_home = os.path.join(os.path.expanduser("~"), ".ollama")
        if os.path.isdir(ollama_home):
            shutil.rmtree(ollama_home, ignore_errors=True)
            removed_models = True

    _clear_install_receipt()
    return {"status": "uninstalled", "removed_models": removed_models}


def start_ollama_setup() -> dict[str, Any]:
    job_id = str(uuid.uuid4())
    SETUP_JOBS[job_id] = {
        "job_id": job_id,
        "status": "running",
        "progress_status": "Checking Ollama...",
        "pct": 5,
        "error": None,
        "started_at": time.time(),
    }

    def _worker() -> None:
        try:
            if _is_ollama_responding():
                SETUP_JOBS[job_id].update(
                    {"status": "completed", "progress_status": "Ollama is running", "pct": 100}
                )
                return

            exe = find_ollama_executable()
            system = platform.system()
            install_method = ""
            install_app_path = ""

            if not exe:
                if system == "Darwin":
                    install_method = "app_bundle"
                    dl_dir = os.path.join(os.path.expanduser("~"), ".prismide", "downloads")
                    os.makedirs(dl_dir, exist_ok=True)
                    zip_path = os.path.join(dl_dir, "Ollama-darwin.zip")
                    _download_with_progress(
                        OLLAMA_MAC_URL, zip_path, job_id, "Downloading Ollama for macOS"
                    )
                    SETUP_JOBS[job_id].update(
                        {"progress_status": "Extracting Ollama.app...", "pct": 82}
                    )
                    target_apps = (
                        "/Applications"
                        if os.access("/Applications", os.W_OK)
                        else os.path.expanduser("~/Applications")
                    )
                    os.makedirs(target_apps, exist_ok=True)
                    subprocess.run(["ditto", "-xk", zip_path, target_apps], check=True)
                    install_app_path = os.path.join(target_apps, "Ollama.app")
                    try:
                        os.remove(zip_path)
                    except OSError:
                        pass
                elif system == "Windows":
                    setup_path = os.path.join(tempfile.gettempdir(), "OllamaSetup.exe")
                    try:
                        install_method = "inno_setup"
                        _download_with_progress(
                            OLLAMA_WIN_URL, setup_path, job_id, "Downloading Ollama for Windows"
                        )
                        SETUP_JOBS[job_id].update(
                            {"progress_status": "Installing Ollama silently...", "pct": 78}
                        )
                        subprocess.run(
                            [
                                setup_path,
                                "/VERYSILENT",
                                "/SUPPRESSMSGBOXES",
                                "/NORESTART",
                                "/SP-",
                            ],
                            check=True,
                        )
                    except Exception:
                        winget = shutil.which("winget")
                        if not winget:
                            raise
                        install_method = "winget"
                        SETUP_JOBS[job_id].update(
                            {"progress_status": "Installing Ollama via winget...", "pct": 60}
                        )
                        subprocess.run(
                            [
                                winget,
                                "install",
                                "--id",
                                "Ollama.Ollama",
                                "--exact",
                                "--silent",
                                "--accept-package-agreements",
                                "--accept-source-agreements",
                            ],
                            check=True,
                        )
                    finally:
                        try:
                            if os.path.isfile(setup_path):
                                os.remove(setup_path)
                        except OSError:
                            pass
                else:
                    raise RuntimeError(
                        f"Automatic Ollama installation is supported on macOS and Windows (detected {system})."
                    )

                exe = find_ollama_executable()
                if not exe:
                    raise RuntimeError("Ollama finished installing, but executable was not found.")
                if system == "Windows" and not install_app_path:
                    install_app_path = os.path.dirname(exe)

                _write_install_receipt(
                    {
                        "installed_by_prismide": True,
                        "os": system,
                        "method": install_method,
                        "app_path": install_app_path,
                        "exe_path": exe,
                        "installed_at": time.time(),
                    }
                )

            if not _is_ollama_responding():
                SETUP_JOBS[job_id].update(
                    {"progress_status": "Starting local Ollama server...", "pct": 88}
                )
                _launch_ollama_serve(exe)
                for _ in range(30):
                    time.sleep(0.5)
                    if _is_ollama_responding():
                        break

            if not _is_ollama_responding():
                raise RuntimeError("Ollama was installed, but server did not respond on port 11434.")

            SETUP_JOBS[job_id].update(
                {"status": "completed", "progress_status": "Ollama is ready", "pct": 100}
            )
        except Exception as exc:
            SETUP_JOBS[job_id].update({"status": "failed", "error": str(exc)})

    threading.Thread(target=_worker, daemon=True).start()
    return SETUP_JOBS[job_id]


def list_ollama_models() -> dict[str, Any]:
    exe = find_ollama_executable()
    receipt = _read_install_receipt()
    managed = bool(receipt and receipt.get("installed_by_prismide") and exe is not None)
    try:
        resp = httpx.get(f"{OLLAMA_BASE_URL}/api/tags", timeout=2.5)
        resp.raise_for_status()
        raw_models = resp.json().get("models") or []
        models = []
        for m in raw_models:
            details = m.get("details") or {}
            size_bytes = int(m.get("size") or 0)
            models.append(
                {
                    "name": m.get("name") or m.get("model"),
                    "size_gb": round(size_bytes / (1024**3), 2),
                    "parameter_size": details.get("parameter_size") or "",
                    "quantization": details.get("quantization_level") or "",
                    "modified_at": m.get("modified_at") or "",
                }
            )
        return {
            "ollama_installed": True,
            "ollama_managed_by_prismide": bool(receipt and receipt.get("installed_by_prismide")),
            "ollama_path": exe,
            "ollama_running": True,
            "models": models,
        }
    except Exception:
        return {
            "ollama_installed": exe is not None,
            "ollama_managed_by_prismide": managed,
            "ollama_path": exe,
            "ollama_running": False,
            "models": [],
        }


def start_ollama_pull(model_name: str) -> dict[str, Any]:
    clean_name = model_name.strip()
    if not clean_name:
        raise ValueError("Model name cannot be empty.")

    job_id = str(uuid.uuid4())
    PULL_JOBS[job_id] = {
        "job_id": job_id,
        "model": clean_name,
        "status": "pulling",
        "progress_status": "Starting download...",
        "completed": 0,
        "total": 0,
        "pct": 0,
        "error": None,
        "started_at": time.time(),
    }

    def _worker() -> None:
        layers: dict[str, tuple[int, int]] = {}
        try:
            with httpx.stream(
                "POST",
                f"{OLLAMA_BASE_URL}/api/pull",
                json={"name": clean_name, "stream": True},
                timeout=None,
            ) as resp:
                resp.raise_for_status()
                for line in resp.iter_lines():
                    if not line:
                        continue
                    try:
                        chunk = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if chunk.get("error"):
                        PULL_JOBS[job_id]["status"] = "failed"
                        PULL_JOBS[job_id]["error"] = str(chunk["error"])
                        return

                    digest = str(chunk.get("digest") or "")
                    completed = int(chunk.get("completed") or 0)
                    total = int(chunk.get("total") or 0)

                    if digest and total > 0:
                        prev_c, prev_t = layers.get(digest, (0, total))
                        layers[digest] = (max(prev_c, completed), max(prev_t, total))

                    agg_completed = sum(c for c, _ in layers.values()) if layers else completed
                    agg_total = sum(t for _, t in layers.values()) if layers else total

                    if agg_total > 0:
                        pct = int((agg_completed / agg_total) * 100)
                        pct = max(PULL_JOBS[job_id]["pct"], min(99, pct))
                    else:
                        pct = PULL_JOBS[job_id]["pct"]

                    status_text = str(chunk.get("status") or "pulling")
                    if agg_total > 0:
                        if agg_total >= 1024**3:
                            size_note = f"{agg_completed / (1024**3):.2f} / {agg_total / (1024**3):.2f} GB"
                        else:
                            size_note = f"{agg_completed / (1024**2):.1f} / {agg_total / (1024**2):.1f} MB"
                        status_label = f"{status_text} ({size_note})"
                    else:
                        status_label = status_text

                    PULL_JOBS[job_id].update(
                        {
                            "progress_status": status_label,
                            "completed": agg_completed,
                            "total": agg_total,
                            "pct": pct,
                        }
                    )
                    if chunk.get("status") == "success":
                        PULL_JOBS[job_id]["pct"] = 100
                        PULL_JOBS[job_id]["status"] = "completed"
                        return
            PULL_JOBS[job_id]["pct"] = 100
            PULL_JOBS[job_id]["status"] = "completed"
        except Exception as exc:
            PULL_JOBS[job_id]["status"] = "failed"
            PULL_JOBS[job_id]["error"] = str(exc)

    threading.Thread(target=_worker, daemon=True).start()
    return PULL_JOBS[job_id]


def delete_ollama_model(model_name: str) -> dict[str, Any]:
    clean_name = model_name.strip()
    if not clean_name:
        raise ValueError("Model name cannot be empty.")
    resp = httpx.request(
        "DELETE",
        f"{OLLAMA_BASE_URL}/api/delete",
        json={"name": clean_name},
        timeout=15.0,
    )
    resp.raise_for_status()
    return {"status": "deleted", "model": clean_name}


def _normalize_api_key(raw_key: str) -> str:
    key = (raw_key or "").strip()
    if "=" in key:
        lhs = key.split("=", 1)[0].strip()
        if lhs.isidentifier() and lhs.isupper():
            key = key.split("=", 1)[1].strip()
    if len(key) >= 2 and ((key[0] == '"' and key[-1] == '"') or (key[0] == "'" and key[-1] == "'")):
        key = key[1:-1].strip()
    return key


def detect_api_provider(api_key: str) -> dict[str, Any]:
    key = _normalize_api_key(api_key)
    if not key:
        return {"valid": False, "provider": None, "label": "No key provided"}
    if (key.startswith("AIza") or key.startswith("AQ.")) and len(key) >= 20:
        return {"valid": True, "provider": "gemini", "label": "Google Gemini API"}
    if key.startswith("sk-ant-") and len(key) >= 20:
        return {"valid": True, "provider": "anthropic", "label": "Anthropic Claude API"}
    if key.startswith("gsk_") and len(key) >= 20:
        return {"valid": True, "provider": "groq", "label": "Groq API"}
    if key.startswith("sk-") and len(key) >= 20:
        return {"valid": True, "provider": "openai", "label": "OpenAI API"}
    return {"valid": False, "provider": None, "label": "Unrecognized key format"}


def select_api_model(provider: str, complexity_tier: str) -> str:
    is_deep = complexity_tier == "deep"
    if provider == "gemini":
        return "gemini-2.5-pro" if is_deep else "gemini-2.5-flash"
    if provider == "anthropic":
        return "claude-sonnet-4-20250514" if is_deep else "claude-haiku-4-5-20251001"
    if provider == "groq":
        return "llama-3.3-70b-versatile" if is_deep else "llama-3.1-8b-instant"
    if provider == "openai":
        return "gpt-4.1" if is_deep else "gpt-4.1-mini"
    raise ValueError(f"Unsupported API provider: {provider}")


def _post_with_retry(url: str, **kwargs) -> httpx.Response:
    last_exc: Exception | None = None
    for attempt in range(2):
        try:
            resp = httpx.post(url, **kwargs)
            if resp.status_code in (429, 503) and attempt == 0:
                time.sleep(1.0)
                continue
            resp.raise_for_status()
            return resp
        except (httpx.TimeoutException, httpx.HTTPStatusError) as exc:
            last_exc = exc
            if attempt == 0 and isinstance(exc, httpx.TimeoutException):
                time.sleep(0.5)
                continue
            raise
    if last_exc:
        raise last_exc
    raise RuntimeError("API request failed")


def call_direct_api(api_key: str, assembled_prompt: str, complexity_tier: str) -> tuple[str, str, str]:
    clean_key = _normalize_api_key(api_key)
    info = detect_api_provider(clean_key)
    if not info["valid"] or not info["provider"]:
        raise ValueError("Invalid or unrecognized API key format.")

    provider = str(info["provider"])
    model = select_api_model(provider, complexity_tier)

    if provider == "gemini":
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        resp = _post_with_retry(
            url,
            headers={"x-goog-api-key": clean_key, "Content-Type": "application/json"},
            json={"contents": [{"parts": [{"text": assembled_prompt}]}]},
            timeout=90.0,
        )
        data = resp.json()
        candidates = data.get("candidates") or []
        parts = ((candidates[0].get("content") or {}).get("parts") or []) if candidates else []
        text = "".join(str(p.get("text") or "") for p in parts)
        if not text:
            finish_reason = candidates[0].get("finishReason") if candidates else "NO_CANDIDATES"
            raise ValueError(f"Gemini API returned an empty response (reason: {finish_reason}).")
        return text, "api_gemini", model

    if provider == "anthropic":
        resp = _post_with_retry(
            "https://api.anthropic.com/v1/messages",
            headers={
                "x-api-key": clean_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            json={
                "model": model,
                "max_tokens": 8192,
                "messages": [{"role": "user", "content": assembled_prompt}],
            },
            timeout=90.0,
        )
        data = resp.json()
        blocks = data.get("content") or []
        text = "".join(str(b.get("text") or "") for b in blocks if b.get("type") == "text")
        if not text:
            raise ValueError("Anthropic API returned an empty response.")
        return text, "api_anthropic", model

    base_url = (
        "https://api.groq.com/openai/v1/chat/completions"
        if provider == "groq"
        else "https://api.openai.com/v1/chat/completions"
    )
    resp = _post_with_retry(
        base_url,
        headers={
            "Authorization": f"Bearer {clean_key}",
            "Content-Type": "application/json",
        },
        json={
            "model": model,
            "messages": [{"role": "user", "content": assembled_prompt}],
        },
        timeout=90.0,
    )
    data = resp.json()
    text = str(((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "")
    if not text:
        raise ValueError(f"{provider} API returned an empty response.")
    return text, f"api_{provider}", model
