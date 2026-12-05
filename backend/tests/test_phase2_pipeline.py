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