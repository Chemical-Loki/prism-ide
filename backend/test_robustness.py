import pytest
from fastapi.testclient import TestClient
from main import app
from ast_slicer import count_tokens

client = TestClient(app)


def _pad_to_force_slice(code: str, filler_lines: int = 80) -> str:
    """Adds harmless helper functions so total tokens exceed the 600-token compact threshold."""
    filler = "\n".join(
        f"def filler_helper_{i}(x: int) -> int:\n    return x + {i}\n"
        for i in range(filler_lines)
    )
    return f"{filler}\n\n{code}"


# 1. Broken / Incomplete Syntax Mid-Edit
def test_broken_syntax_mid_edit():
    broken_code = _pad_to_force_slice(
        "def broken_handler(user_id: int, items:\n"
        "    total = sum(x for x in items\n"
        "    if total > 0:\n"
        "        return total\n"
    )
    res = client.post(
        "/slice",
        json={"filename": "handler.py", "line": len(broken_code.splitlines()) - 1, "code": broken_code},
    )
    assert res.status_code == 200
    data = res.json()
    assert "broken_handler" in data["sliced_code"]
    assert data["sliced_tokens"] < data["raw_tokens"]


# 2. Multi-Byte UTF-8 / Emoji Byte-Offset Accuracy
def test_utf8_emoji_byte_offsets():
    emoji_code = _pad_to_force_slice(
        "# 🚀🔥 Multi-byte UTF-8 header comment: café naïve résumé\n"
        "def target_with_unicode(msg: str) -> str:\n"
        "    prefix = '✅ Status: '\n"
        "    return f'{prefix}{msg}'\n"
    )
    target_line = len(emoji_code.splitlines()) - 1
    res = client.post(
        "/slice",
        json={"filename": "unicode_test.py", "line": target_line, "code": emoji_code},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["target_symbol"] == "target_with_unicode"
    assert "def target_with_unicode(msg: str) -> str:" in data["sliced_code"]
    assert "return f'{prefix}{msg}'" in data["sliced_code"]


# 3. Decorated Functions & Multi-Line Signatures
def test_decorated_function_extraction():
    decorated_code = _pad_to_force_slice(
        "@app.post('/webhooks/stripe')\n"
        "async def stripe_webhook(\n"
        "    payload: dict,\n"
        "    signature: str,\n"
        ") -> dict:\n"
        "    return {'received': True}\n"
    )
    target_line = len(decorated_code.splitlines()) - 1
    res = client.post(
        "/slice",
        json={"filename": "routes.py", "line": target_line, "code": decorated_code},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["target_symbol"] == "stripe_webhook"
    assert "@app.post('/webhooks/stripe')" in data["sliced_code"]


# 4. Priority Cascade: Selection > Error Line > Cursor Line
def test_priority_cascade_selection_and_error():
    code = _pad_to_force_slice(
        "def func_alpha():\n"
        "    return 1\n\n"
        "def func_beta():\n"
        "    return 2\n"
    )
    lines = code.splitlines()
    alpha_line = len(lines) - 4
    beta_line = len(lines) - 1

    # error_line must override stale cursor at line 1
    res_err = client.post(
        "/slice",
        json={"filename": "cascade.py", "line": 1, "error_line": beta_line, "code": code},
    )
    assert res_err.json()["target_symbol"] == "func_beta"

    # explicit user selection must override both
    res_sel = client.post(
        "/slice",
        json={
            "filename": "cascade.py",
            "line": beta_line,
            "error_line": beta_line,
            "selection_start": alpha_line,
            "selection_end": alpha_line + 1,
            "code": code,
        },
    )
    assert res_sel.json()["mode"] == "user_selection"
    assert "func_alpha" in res_sel.json()["sliced_code"]


# 5. Extreme Boundary Inputs (Empty File, Out-of-Range Line, Unknown Extension)
@pytest.mark.parametrize(
    "payload",
    [
        {"filename": "empty.py", "line": 1, "code": ""},
        {"filename": "huge_line.py", "line": 999999, "code": _pad_to_force_slice("x = 1\n")},
        {"filename": "negative.py", "line": -10, "code": _pad_to_force_slice("def f():\n    pass\n")},
        {"filename": "unknown.xyz", "line": 5, "code": _pad_to_force_slice("some_var = 42\n")},
        {"filename": "inverted_sel.py", "line": 5, "selection_start": 20, "selection_end": 5, "code": _pad_to_force_slice("x = 1\n")},
    ],
)
def test_boundary_and_malformed_inputs(payload):
    res = client.post("/slice", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert "sliced_code" in body
    assert body["sliced_tokens"] >= 0


# 6. Error Audit Escalation (No error_line + Cursor on Line 1 Import)
def test_error_audit_escalation():
    code = "import os\n\n" + _pad_to_force_slice(
        "def hidden_bug_at_bottom():\n"
        "    return 1 / 0\n",
        filler_lines=45,  # ~650 tokens: forces slice normally, escalates to full_file_audit in audit_mode
    )
    assert 600 < count_tokens(code) <= 1500

    res = client.post(
        "/slice",
        json={"filename": "audit.py", "line": 1, "error_line": None, "audit_mode": True, "code": code},
    )
    assert res.status_code == 200
    assert res.json()["mode"] == "full_file_audit"
    assert "hidden_bug_at_bottom" in res.json()["sliced_code"]