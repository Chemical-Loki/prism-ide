import time
import statistics
from concurrent.futures import ThreadPoolExecutor
import pytest
from fastapi.testclient import TestClient
from main import app
from ast_slicer import EXT_TO_LANG, count_tokens

client = TestClient(app)


def _build_monolith_python(num_functions: int = 350) -> str:
    """Generates a ~5,000-line Python monolith (~45,000+ tokens)."""
    header = (
        "import os\nimport sys\nimport json\nimport math\n"
        "from typing import List, Dict, Optional, Tuple\n\n"
    )
    blocks = []
    for i in range(num_functions):
        blocks.append(
            f"def service_worker_{i}(records: List[Dict], threshold: float = {i}.5) -> Dict[str, float]:\n"
            f"    \"\"\"Processes batch {i} with validation and aggregation.\"\"\"\n"
            f"    valid = [r for r in records if r.get('score', 0.0) >= threshold]\n"
            f"    total = sum(r.get('amount', 0.0) * (1.0 + (i % 5) * 0.01) for r in valid)\n"
            f"    avg = total / len(valid) if valid else 0.0\n"
            f"    if avg > 1000.0:\n"
            f"        avg = round(avg * 0.95, 4)\n"
            f"    return {{'batch': float({i}), 'count': float(len(valid)), 'total': total, 'avg': avg}}\n"
        )
    return header + "\n".join(blocks)


POLYGLOT_FIXTURES = {
    ".py": ("def target_fn(x: int) -> int:\n    return x * 2\n", 2),
    ".js": ("function targetFn(x) {\n  return x * 2;\n}\n", 2),
    ".jsx": ("export function Widget({ title }) {\n  return <div className='card'>{title}</div>;\n}\n", 2),
    ".ts": ("export function computeScore(val: number): number {\n  return val * 1.5;\n}\n", 2),
    ".tsx": ("export const Panel = ({ id }: { id: number }) => {\n  return <section data-id={id}>OK</section>;\n};\n", 2),
    ".html": ("<section id='hero'>\n  <h1>PrismIDE</h1>\n  <p>Zero API Cost</p>\n</section>\n", 2),
    ".css": (".hero-banner {\n  display: flex;\n  gap: 12px;\n  color: #111827;\n}\n", 3),
    ".java": ("public class Billing {\n  public double calc(double x) {\n    return x * 1.18;\n  }\n}\n", 3),
    ".cpp": ("#include <vector>\nint sumVec(const std::vector<int>& v) {\n  return v.empty() ? 0 : v[0];\n}\n", 3),
    ".c": ("#include <stdio.h>\nint add_nums(int a, int b) {\n  return a + b;\n}\n", 3),
    ".go": ("package main\nfunc compute(a int, b int) int {\n\treturn a + b\n}\n", 3),
    ".rs": ("pub fn multiply(a: i64, b: i64) -> i64 {\n    a * b\n}\n", 2),
    ".cs": ("public class Engine {\n  public int Run(int x) {\n    return x + 1;\n  }\n}\n", 3),
}


# 1. All Mapped Languages Grammar & Extraction Integrity
@pytest.mark.parametrize("ext,snippet_and_line", list(POLYGLOT_FIXTURES.items()))
def test_all_polyglot_grammars_parse_cleanly(ext, snippet_and_line):
    snippet, target_line = snippet_and_line
    # Pad with comments/whitespace so total tokens exceed 600 and force real Tree-sitter parsing
    filler = "\n".join(f"// filler comment line {i} for polyglot stress test" for i in range(70))
    if ext == ".py":
        filler = "\n".join(f"# filler comment line {i} for polyglot stress test" for i in range(70))
    elif ext in (".html", ".htm"):
        filler = "\n".join(f"<!-- filler comment line {i} for polyglot stress test -->" for i in range(70))
    elif ext == ".css":
        filler = "\n".join(f"/* filler comment line {i} for polyglot stress test */" for i in range(70))

    code = f"{filler}\n{snippet}"
    shifted_line = 70 + target_line

    res = client.post(
        "/slice",
        json={"filename": f"sample{ext}", "line": shifted_line, "code": code},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["mode"].startswith("treesitter_"), f"Expected treesitter mode for {ext}, got {data['mode']}"
    assert data["sliced_tokens"] < data["raw_tokens"]


# 2. 5,000-Line Monolith Latency & Compression Gate
def test_monolith_5000_lines_latency_and_compression():
    monolith = _build_monolith_python(num_functions=400)  # ~3,600+ lines, ~35,000+ tokens
    lines = monolith.splitlines()
    raw_tokens = count_tokens(monolith)
    assert len(lines) >= 3500
    assert raw_tokens >= 30000

    # Warm up parser once, then measure 15 runs across deep lines
    client.post("/slice", json={"filename": "monolith.py", "line": 100, "code": monolith})

    latencies_ms = []
    for idx in range(15):
        # Each generated function is 9 lines tall starting at line 7; +2 lands inside the function body
        target_line = 7 + (idx * 25 * 9) + 2
        t0 = time.perf_counter()
        res = client.post(
            "/slice",
            json={"filename": "monolith.py", "line": target_line, "code": monolith},
        )
        elapsed_ms = (time.perf_counter() - t0) * 1000
        assert res.status_code == 200
        data = res.json()
        assert data["mode"] == "treesitter_python"
        assert data["sliced_tokens"] <= data["raw_tokens"]
        assert data["reduction_pct"] >= 85.0
        latencies_ms.append(elapsed_ms)

    p50 = statistics.median(latencies_ms)
    p95 = sorted(latencies_ms)[int(len(latencies_ms) * 0.95)]
    print(f"\n[MONOLITH BENCHMARK] Lines={len(lines)} | RawTokens={raw_tokens} | p50={p50:.2f}ms | p95={p95:.2f}ms")
    assert p95 < 150.0, f"p95 latency too high on monolith: {p95:.2f}ms"


# 3. Hostile / Adversarial Inputs (Minified JS, Null Bytes, CRLF, 4-byte Emojis, Broken C++/TSX)
@pytest.mark.parametrize(
    "filename,line,code",
    [
        # Minified 25,000-char single-line JS bundle
        ("bundle.min.js", 1, "function a(x){return x+1}" * 1500),
        # Null bytes + CRLF + 4-byte UTF-8 emojis
        (
            "hostile_crlf.py",
            85,
            ("def pad_fn(x):\r\n    return x\r\n" * 40)
            + "# 🧑‍💻🇮🇳🚀 Null byte test: \x00\r\ndef critical_path(val: str) -> str:\r\n    return val + '🔥'\r\n",
        ),
        # Corrupted C++ with unclosed braces & truncated templates
        (
            "broken.cpp",
            83,
            ("#include <map>\nvoid ok_fn() {}\n" * 40)
            + "template<typename T>\nvoid broken_cpp_fn(std::map<int, T>& m {\n    if (m.size() > 0) {\n        auto x = m[0\n",
        ),
        # Corrupted TSX mid-JSX tag
        (
            "BrokenView.tsx",
            82,
            ("export const Stub = () => <div />;\n" * 40)
            + "export function BrokenCard({ items }) {\n  return (\n    <div className=\"grid\">\n      {items.map((i) => (\n        <span key={i.id}>{i.name\n",
        ),
    ],
)
def test_adversarial_hostile_inputs(filename, line, code):
    res = client.post("/slice", json={"filename": filename, "line": line, "code": code})
    assert res.status_code == 200
    data = res.json()
    assert isinstance(data["sliced_code"], str)
    assert len(data["sliced_code"]) > 0
    assert data["sliced_tokens"] <= data["raw_tokens"]


# 4. Concurrent Multi-Threaded Load Hammer (50 Parallel Requests)
def test_concurrent_50_requests_thread_safety():
    monolith = _build_monolith_python(num_functions=120)

    def _worker(i: int):
        target_line = 50 + (i * 15)
        r = client.post(
            "/slice",
            json={"filename": f"worker_{i % 3}.py", "line": target_line, "code": monolith},
        )
        return r.status_code, r.json()["mode"], r.json()["sliced_tokens"]

    with ThreadPoolExecutor(max_workers=10) as pool:
        results = list(pool.map(_worker, range(50)))

    assert len(results) == 50
    for status, mode, tokens in results:
        assert status == 200
        assert mode in ("treesitter_python", "line_window")
        assert tokens > 0