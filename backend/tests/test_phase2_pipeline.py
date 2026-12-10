import pytest
from fastapi.testclient import TestClient
import main
from semantic_cache import SemanticPromptCache

SAMPLE_CODE_A = """
def calculate_discount(price: float, tier: str) -> float:
    if tier == "GOLD":
        return price * 0.80
    return price

def unrelated_helper(x: int) -> int:
    return x + 1
"""

SAMPLE_CODE_B = """
def process_refund(amount: float, days_elapsed: int) -> float:
    if days_elapsed > 30:
        return 0.0
    return amount
"""


@pytest.fixture
def isolated_client(tmp_path, monkeypatch):
    test_db = str(tmp_path / "test_prism_cache.db")
    monkeypatch.setattr(main, "cache", SemanticPromptCache(db_path=test_db))
    return TestClient(main.app)


def test_cache_miss_then_exact_hit(isolated_client):
    # 1. Initial query -> cache miss -> returns assembled prompt
    res1 = isolated_client.post(
        "/query",
        json={
            "filename": "billing.py",
            "line": 3,
            "code": SAMPLE_CODE_A,
            "prompt": "Explain how calculate_discount handles tiers",
            "task_type": "explain",
        },
    )
    assert res1.status_code == 200
    body1 = res1.json()
    assert body1["dispatch_to_ai"] is True
    assert body1["cache"]["cache_hit"] is False
    assert "[TASK: EXPLAIN]" in body1["assembly"]["assembled_prompt"]

    # 2. Store AI response in local SQLite cache
    store_res = isolated_client.post(
        "/cache/store",
        json={
            "prompt": "Explain how calculate_discount handles tiers",
            "sliced_code": body1["slice"]["sliced_code"],
            "ai_response": "Applies a 20% discount when tier == 'GOLD'; otherwise returns full price.",
            "provider": "gemini_web",
            "task_type": "explain",
            "language": "python",
            "tokens_saved": 420,
        },
    )
    assert store_res.status_code == 200

    # 3. Repeat identical query -> Tier 1 exact hash hit (no AI dispatch)
    res2 = isolated_client.post(
        "/query",
        json={
            "filename": "billing.py",
            "line": 3,
            "code": SAMPLE_CODE_A,
            "prompt": "  explain how calculate_discount handles tiers  ",
            "task_type": "explain",
        },
    )
    body2 = res2.json()
    assert body2["dispatch_to_ai"] is False
    assert body2["cache"]["match_type"] == "exact_hash"
    assert "20% discount" in body2["response"]


def test_semantic_vector_hit_on_paraphrase(isolated_client):
    q1 = isolated_client.post(
        "/query",
        json={
            "filename": "billing.py",
            "line": 3,
            "code": SAMPLE_CODE_A,
            "prompt": "Explain how calculate_discount works in Python",
            "task_type": "explain",
        },
    ).json()

    isolated_client.post(
        "/cache/store",
        json={
            "prompt": "Explain how calculate_discount works in Python",
            "sliced_code": q1["slice"]["sliced_code"],
            "ai_response": "Cached semantic explanation.",
            "provider": "gemini_web",
            "task_type": "explain",
            "language": "python",
            "tokens_saved": 350,
        },
    )

    # Paraphrased prompt -> Tier 2 all-MiniLM-L6-v2 semantic vector hit
    q2 = isolated_client.post(
        "/query",
        json={
            "filename": "billing.py",
            "line": 3,
            "code": SAMPLE_CODE_A,
            "prompt": "Describe what the calculate_discount function does in Python",
            "task_type": "explain",
            "similarity_threshold": 0.85,
        },
    ).json()
    assert q2["dispatch_to_ai"] is False
    assert q2["cache"]["match_type"] == "semantic_vector"
    assert q2["cache"]["similarity"] >= 0.85


def test_edit_safety_prevents_cross_function_cache_collision(isolated_client):
    # Store a bug fix for SAMPLE_CODE_A
    q_a = isolated_client.post(
        "/query",
        json={
            "filename": "billing.py",
            "line": 3,
            "code": SAMPLE_CODE_A,
            "prompt": "Fix the bug in this function",
            "task_type": "fix_error",
        },
    ).json()

    isolated_client.post(
        "/cache/store",
        json={
            "prompt": "Fix the bug in this function",
            "sliced_code": q_a["slice"]["sliced_code"],
            "ai_response": "Fix for calculate_discount",
            "provider": "claude_web",
            "task_type": "fix_error",
            "language": "python",
        },
    )

    # Ask the exact same prompt on SAMPLE_CODE_B -> MUST NOT return SAMPLE_CODE_A's fix
    q_b = isolated_client.post(
        "/query",
        json={
            "filename": "refunds.py",
            "line": 3,
            "code": SAMPLE_CODE_B,
            "prompt": "Fix the bug in this function",
            "task_type": "fix_error",
        },
    ).json()
    assert q_b["dispatch_to_ai"] is True
    assert q_b["cache"]["cache_hit"] is False
    assert q_b["assembly"]["recommended_provider"] == "claude_web"


def test_cross_file_traceback_and_offline_routing(isolated_client, tmp_path):
    caller_file = tmp_path / "checkout.py"
    caller_file.write_text(
        "def run_checkout():\n    return process_refund(100.0, 45)\n",
        encoding="utf-8",
    )
    fake_tb = (
        f'Traceback (most recent call last):\n'
        f'  File "{caller_file}", line 2, in run_checkout\n'
        f'    return process_refund(100.0, 45)\n'
        f'ValueError: invalid refund window'
    )

    res = isolated_client.post(
        "/query",
        json={
            "filename": "refunds.py",
            "line": 3,
            "code": SAMPLE_CODE_B,
            "prompt": "Why does this crash?",
            "task_type": "fix_error",
            "stderr_traceback": fake_tb,
            "offline_mode": True,
        },
    ).json()

    assert res["dispatch_to_ai"] is True
    assert res["assembly"]["recommended_provider"] == "ollama_local"
    assert "RELATED TRACEBACK FRAME: checkout.py:2" in res["assembly"]["assembled_prompt"]
    assert "run_checkout" in res["assembly"]["assembled_prompt"]


def test_cross_file_imported_syntax_error_targets_imported_file(isolated_client, tmp_path):
    good_main = tmp_path / "main.py"
    bad_utils = tmp_path / "utils.py"
    good_main.write_text("from utils import add\n\nprint(add(2, 3))\n", encoding="utf-8")
    bad_utils.write_text("def add(a, b):\nreturn a + b\n", encoding="utf-8")

    res = isolated_client.post(
        "/query",
        json={
            "filename": str(good_main),
            "line": 3,
            "code": good_main.read_text(encoding="utf-8"),
            "prompt": "fix the error in the imported file",
            "task_type": "fix_error",
            "base_dir": str(tmp_path),
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["target_filename"] == str(bad_utils)
    assert "return a + b" in body["slice"]["sliced_code"]
    assert "IndentationError" in body["assembly"]["assembled_prompt"]


def test_explain_cache_prevents_cross_function_collision(isolated_client):
    q_a = isolated_client.post(
        "/query",
        json={
            "filename": "billing.py",
            "line": 3,
            "code": SAMPLE_CODE_A,
            "prompt": "Explain this function",
            "task_type": "explain",
        },
    ).json()

    isolated_client.post(
        "/cache/store",
        json={
            "prompt": "Explain this function",
            "sliced_code": q_a["slice"]["sliced_code"],
            "ai_response": "Explanation for calculate_discount.",
            "task_type": "explain",
            "language": "python",
            "tokens_saved": 200,
        },
    )

    q_b = isolated_client.post(
        "/query",
        json={
            "filename": "refunds.py",
            "line": 3,
            "code": SAMPLE_CODE_B,
            "prompt": "What does this function do?",
            "task_type": "explain",
            "similarity_threshold": 0.75,
        },
    ).json()
    assert q_b["dispatch_to_ai"] is True
    assert q_b["cache"]["cache_hit"] is False


def test_cache_lru_eviction_and_stats_breakdown(tmp_path):
    c = SemanticPromptCache(db_path=str(tmp_path / "lru.db"), max_entries=2)
    c.store("Prompt one", "def a(): pass", "ans 1", tokens_saved=100)
    c.store("Prompt two", "def b(): pass", "ans 2", tokens_saved=100)
    c.store("Prompt three", "def d(): pass", "ans 3", tokens_saved=100)
    c.record_token_savings("slice", 350)
    c.record_token_savings("scaffold", 500)

    stats = c.stats()
    assert stats["total_entries"] == 2
    assert stats["slice_tokens_saved"] == 350
    assert stats["scaffold_tokens_saved"] == 500
    assert stats["total_tokens_saved"] == 850
    assert len(c.recent(limit=5)) == 2


def test_cache_language_alias_normalization_and_invalidation(isolated_client):
    # Storing with raw file extension "py" normalizes to "python" so empty-code semantic lookups match
    isolated_client.post(
        "/cache/store",
        json={
            "prompt": "Explain how to write a Python health check",
            "sliced_code": "",
            "ai_response": "Use FastAPI GET /health returning status ok.",
            "provider": "ollama_local",
            "task_type": "explain",
            "language": "py",
            "tokens_saved": 0,
        },
    )

    hit = isolated_client.post(
        "/query",
        json={
            "filename": "app.py",
            "code": "",
            "workspace_files": ["app.py"],
            "prompt": "Describe how to create a Python health check endpoint",
            "task_type": "explain",
            "similarity_threshold": 0.72,
        },
    ).json()
    assert hit["dispatch_to_ai"] is False
    assert hit["cache"]["match_type"] == "semantic_vector"
    assert hit["cache"]["effective_tokens_saved"] > 0

    inv = isolated_client.post(
        "/cache/invalidate",
        json={
            "prompt": "Explain how to write a Python health check",
            "sliced_code": "",
            "task_type": "explain",
        },
    )
    assert inv.status_code == 200
    assert inv.json()["removed"] == 1

    after_inv = isolated_client.post(
        "/query",
        json={
            "filename": "app.py",
            "code": "",
            "workspace_files": ["app.py"],
            "prompt": "Explain how to write a Python health check",
            "task_type": "explain",
        },
    ).json()
    assert after_inv["dispatch_to_ai"] is True


def test_traceback_isolates_cache_lookup(isolated_client):
    code = "def main():\n    print(1)\n"
    q1 = isolated_client.post(
        "/query",
        json={
            "filename": "main.py",
            "line": 1,
            "code": code,
            "prompt": "run the code",
            "task_type": "general",
        },
    ).json()
    isolated_client.post(
        "/cache/store",
        json={
            "prompt": "run the code",
            "sliced_code": q1["slice"]["sliced_code"],
            "ai_response": "<<<PRISM_CMD>>>\npython main.py\n<<<END_PRISM_CMD>>>",
            "provider": "ollama_local",
            "task_type": "general",
            "language": "python",
            "tokens_saved": 25,
        },
    )

    # With a terminal error traceback attached, /query MUST NOT return the cached failing command
    q_err = isolated_client.post(
        "/query",
        json={
            "filename": "main.py",
            "line": 1,
            "code": code,
            "prompt": "run the code",
            "task_type": "general",
            "stderr_traceback": "sh: python: command not found",
        },
    ).json()
    assert q_err["dispatch_to_ai"] is True
    assert q_err["cache"]["cache_hit"] is False


def test_bridge_new_chat_signal_pops_once(isolated_client):
    res = isolated_client.post("/bridge/new-chat")
    assert res.status_code == 200
    assert res.json()["pending"] >= 1

    poll1 = isolated_client.get("/dispatch/next").json()
    assert poll1["new_chat"] is True

    poll2 = isolated_client.get("/dispatch/next").json()
    assert poll2["new_chat"] is False


def test_dispatch_cancel_marks_job_cancelled(isolated_client):
    enq = isolated_client.post(
        "/dispatch/enqueue",
        json={
            "prompt": "test cancel",
            "sliced_code": "",
            "assembled_prompt": "test cancel",
            "provider": "gemini_web",
            "task_type": "general",
        },
    ).json()
    job_id = enq["job_id"]
    cancel_res = isolated_client.post(f"/dispatch/cancel/{job_id}").json()
    assert cancel_res["status"] == "cancelled"
    assert cancel_res["was_pending"] is True

    st = isolated_client.get(f"/dispatch/status/{job_id}").json()
    assert st["status"] == "cancelled"


def test_dynamic_model_selection_complexity_and_safety(monkeypatch):
    monkeypatch.setattr(
        main,
        "AVAILABLE_GEMINI_MODELS",
        [
            {"label": "Improve Draft", "enabled": True},
            {"label": "Fast", "enabled": True},
            {"label": "Thinking", "enabled": True},
            {"label": "Pro", "enabled": False},
        ],
    )

    # Trivial general question -> Fast (must NOT match "pro" inside "Improve Draft")
    fast_pick = main.select_dynamic_gemini_model(
        task_type="general",
        sliced_tokens=200,
        has_traceback=False,
        prompt="Summarize what this helper does",
    )
    assert fast_pick == "Fast"

    # Complex general prompt (race condition + deadlock) -> skips disabled "Pro" and picks "Thinking"
    deep_pick = main.select_dynamic_gemini_model(
        task_type="general",
        sliced_tokens=300,
        has_traceback=False,
        prompt="Find any race condition or deadlock across these async workers",
    )
    assert deep_pick == "Thinking"

    # Trivial rename refactor -> stays balanced/fast instead of blindly forcing deep
    comp = main.score_prompt_complexity(
        task_type="refactor",
        sliced_tokens=150,
        has_traceback=False,
        prompt="Rename variable x to count",
    )
    assert comp["tier"] == "fast"

    # Empty capability list -> cleanly returns None
    monkeypatch.setattr(main, "AVAILABLE_GEMINI_MODELS", [])
    assert main.select_dynamic_gemini_model("fix_error", 2000, True, "fix crash") is None


def test_api_key_autodetection_and_hardware_model_catalog(isolated_client):
    from model_manager import build_recommended_catalog, detect_api_provider

    assert detect_api_provider("AIzaSyDummyKey1234567890")["provider"] == "gemini"
    assert detect_api_provider("AQ.Ab8RN6DummyAuthKey1234567890")["provider"] == "gemini"
    assert detect_api_provider('GEMINI_API_KEY="AQ.Ab8RN6DummyAuthKey1234567890"')["provider"] == "gemini"
    assert detect_api_provider("sk-ant-api03-dummykey1234567890")["provider"] == "anthropic"
    assert detect_api_provider("gsk_dummykey1234567890")["provider"] == "groq"
    assert detect_api_provider("sk-proj-dummykey1234567890")["provider"] == "openai"
    assert detect_api_provider("invalid")["valid"] is False

    resp = isolated_client.post("/apikey/detect", json={"api_key": "AIzaSyDummyKey1234567890"})
    assert resp.status_code == 200
    assert resp.json()["provider"] == "gemini"

    # Low-RAM 8GB laptop should recommend 1.5B/3B Q4 and mark 32B heavy
    low_spec_rec = build_recommended_catalog({"ram_gb": 8.0, "disk_free_gb": 50.0}, quant="q4_K_M")
    by_id = {m["id"]: m for m in low_spec_rec}
    assert by_id["qwen2.5-coder:3b"]["fit"] == "recommended"
    assert by_id["qwen2.5-coder:32b"]["fit"] == "heavy"
    assert by_id["qwen2.5-coder:7b"]["tag"] == "qwen2.5-coder:7b-instruct-q4_K_M"

    q8_rec = build_recommended_catalog({"ram_gb": 16.0, "disk_free_gb": 50.0}, quant="q8_0")
    assert {m["id"]: m for m in q8_rec}["qwen2.5-coder:7b"]["tag"] == "qwen2.5-coder:7b-instruct-q8_0"

    overview = isolated_client.get("/models/overview?quant=q5_K_M")
    assert overview.status_code == 200
    assert "specs" in overview.json()
    assert "ollama_installed" in overview.json()
    assert len(overview.json()["recommended_models"]) >= 4


def test_cross_platform_ollama_executable_discovery(tmp_path, monkeypatch):
    import model_manager

    fake_win_exe = tmp_path / "Programs" / "Ollama" / "ollama.exe"
    fake_win_exe.parent.mkdir(parents=True)
    fake_win_exe.write_text("exe", encoding="utf-8")

    monkeypatch.setattr(model_manager.shutil, "which", lambda _cmd: None)
    monkeypatch.setattr(model_manager.platform, "system", lambda: "Windows")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    assert model_manager.find_ollama_executable() == str(fake_win_exe)

    fake_mac_bin = tmp_path / "ollama"
    fake_mac_bin.write_text("bin", encoding="utf-8")
    monkeypatch.setattr(model_manager.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(model_manager.shutil, "which", lambda cmd: str(fake_mac_bin) if cmd == "ollama" else None)
    assert model_manager.find_ollama_executable() == str(fake_mac_bin)


def test_uninstall_ollama_requires_prismide_receipt_and_cleans_bundle(tmp_path, monkeypatch):
    import model_manager

    receipt_file = tmp_path / ".prismide" / "ollama_install.json"
    monkeypatch.setattr(model_manager, "OLLAMA_RECEIPT_PATH", str(receipt_file))
    monkeypatch.setattr(model_manager, "_stop_ollama_processes", lambda: None)

    # Without receipt -> refuses uninstall
    with pytest.raises(ValueError, match="not installed by PrismIDE"):
        model_manager.uninstall_ollama()

    # With PrismIDE app_bundle receipt -> removes bundle and receipt
    fake_app = tmp_path / "Applications" / "Ollama.app"
    (fake_app / "Contents" / "Resources").mkdir(parents=True)
    fake_exe = fake_app / "Contents" / "Resources" / "ollama"
    fake_exe.write_text("bin", encoding="utf-8")

    monkeypatch.setattr(model_manager.platform, "system", lambda: "Darwin")
    model_manager._write_install_receipt(
        {
            "installed_by_prismide": True,
            "os": "Darwin",
            "method": "app_bundle",
            "app_path": str(fake_app),
            "exe_path": str(fake_exe),
        }
    )
    res = model_manager.uninstall_ollama(remove_models=False)
    assert res["status"] == "uninstalled"
    assert not fake_app.exists()
    assert not receipt_file.exists()