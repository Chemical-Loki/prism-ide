import os
import tempfile
from fastapi.testclient import TestClient
from main import app
from test_hard_benchmark import _build_monolith_python

client = TestClient(app)


# Proves Fix 1: Clicking blank separator lines (200, 400, 600...) snaps to adjacent function
def test_blank_line_cursor_snaps_to_function():
    monolith = _build_monolith_python(num_functions=400)
    for idx in range(15):
        target_line = 200 + (idx * 200)
        res = client.post("/slice", json={"filename": "monolith.py", "line": target_line, "code": monolith})
        data = res.json()
        assert data["mode"] == "treesitter_python", f"Failed at line {target_line}: got {data['mode']}"
        assert data["reduction_pct"] >= 95.0


# Proves Fix 2: Large class/namespace descends to isolate inner method instead of dumping whole class
def test_large_class_isolates_inner_method():
    methods = "\n".join(
        f"    def helper_method_{i}(self, x: int) -> int:\n        return x + {i}\n"
        for i in range(60)
    )
    target_method = (
        "    def target_payment_method(self, amount: float) -> float:\n"
        "        return round(amount * 1.18, 2)\n"
    )
    code = f"class PaymentGateway:\n{methods}\n{target_method}"
    target_line = len(code.splitlines())

    res = client.post("/slice", json={"filename": "gateway.py", "line": target_line, "code": code})
    data = res.json()
    assert data["mode"] == "treesitter_python"
    assert data["target_symbol"] == "target_payment_method"
    assert "Enclosing Container: class PaymentGateway:" in data["sliced_code"]
    assert data["reduction_pct"] >= 60.0


# Proves Fix 3: Minified 1-line IIFE bundle never explodes output tokens (even in skeleton mode)
def test_minified_iife_bundle_capped():
    minified = "(function(){var a=1;function b(x){return x+a}" + ("b(1);" * 5000) + "})();"
    res_cursor = client.post("/slice", json={"filename": "app.min.js", "line": 1, "code": minified})
    res_skel = client.post("/slice", json={"filename": "app.min.js", "line": None, "code": minified})
    assert res_cursor.json()["sliced_tokens"] < 1500
    assert res_skel.json()["sliced_tokens"] < 1500


# Proves Fix 4: Multi-line function signatures keep all parameter types in sibling stubs
def test_multiline_signature_stub_preserved():
    filler = "\n".join(f"def pad_{i}(x: int) -> int:\n    return x\n" for i in range(60))
    code = (
        f"{filler}\n"
        "def multiline_helper(\n"
        "    customer_id: str,\n"
        "    tax_rate: float,\n"
        ") -> dict:\n"
        "    return {'id': customer_id, 'tax': tax_rate}\n\n"
        "def active_caller() -> dict:\n"
        "    return multiline_helper('C1', 0.18)\n"
    )
    res = client.post("/slice", json={"filename": "billing.py", "line": len(code.splitlines()), "code": code})
    sliced = res.json()["sliced_code"]
    assert "customer_id: str," in sliced
    assert "tax_rate: float," in sliced
    assert ") -> dict:" in sliced


# Proves Fix 5: Pre-crash relative/multi-line local import pulls imported function signature from disk
def test_precrash_local_import_resolution():
    with tempfile.TemporaryDirectory() as tmpdir:
        with open(os.path.join(tmpdir, "tax_utils.py"), "w", encoding="utf-8") as f:
            f.write("def compute_tax(amount: float, region: str) -> float:\n    return amount * 0.18\n")

        filler = "\n".join(f"def pad_{i}(x: int) -> int:\n    return x\n" for i in range(60))
        app_code = (
            "from .tax_utils import (\n"
            "    compute_tax,\n"
            ")\n\n"
            f"{filler}\n"
            "def checkout(total: float) -> float:\n"
            "    return total + compute_tax(total, 'IN')\n"
        )
        res = client.post(
            "/slice",
            json={
                "filename": "order_app.py",
                "line": len(app_code.splitlines()),
                "base_dir": tmpdir,
                "code": app_code,
            },
        )
        sliced = res.json()["sliced_code"]
        assert "# From tax_utils.py:" in sliced
        assert "def compute_tax(amount: float, region: str) -> float:" in sliced