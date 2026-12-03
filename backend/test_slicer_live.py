import os
import sys
import time
import httpx

API_URL = "http://127.0.0.1:8000/slice"

SAMPLES = [
    {
        "label": "Python (Unified Tree-Sitter)",
        "filename": "service.py",
        "line": 14,
        "error_line": None,
        "code": (
            "import os\nimport json\nfrom typing import List\n\n"
            "def unused_cleanup(paths: List[str]) -> None:\n"
            "    for p in paths:\n"
            "        if os.path.exists(p):\n"
            "            os.remove(p)\n\n"
            "def calculate_invoice_total(items: List[dict], tax_rate: float) -> float:\n"
            "    subtotal = sum(item['price'] * item['qty'] for item in items)\n"
            "    discount = subtotal * 0.10 if subtotal > 100 else 0.0\n"
            "    taxed = (subtotal - discount) * (1 + tax_rate)\n"
            "    return round(taxed, 2)\n\n"
            "def format_receipt(total: float) -> str:\n"
            "    return f'Total Due: ${total:.2f}'\n"
        ),
    },
    {
        "label": "JavaScript (Unified Tree-Sitter)",
        "filename": "app.js",
        "line": 11,
        "error_line": None,
        "code": (
            "import express from 'express';\nimport cors from 'cors';\n\n"
            "function logMiddleware(req, res, next) {\n"
            "  console.log(req.method, req.url);\n"
            "  next();\n"
            "}\n\n"
            "function calculateDiscount(price, pct) {\n"
            "  const clamped = Math.min(Math.max(pct, 0), 100);\n"
            "  const discount = price * (clamped / 100);\n"
            "  return Number((price - discount).toFixed(2));\n"
            "}\n"
        ),
    },
    {
        "label": "HTML (Unified Tree-Sitter)",
        "filename": "index.html",
        "line": 9,
        "error_line": None,
        "code": (
            "<header class=\"navbar\">\n"
            "  <a href=\"/\">PrismIDE</a>\n"
            "</header>\n\n"
            "<section id=\"checkout-form\">\n"
            "  <h2>Complete Order</h2>\n"
            "  <form action=\"/pay\" method=\"POST\">\n"
            "    <input type=\"email\" name=\"email\" required />\n"
            "    <button type=\"submit\">Pay Now</button>\n"
            "  </form>\n"
            "</section>\n\n"
            "<footer>Copyright 2026</footer>\n"
        ),
    },
    {
        "label": "CSS (Unified Tree-Sitter)",
        "filename": "styles.css",
        "line": 8,
        "error_line": None,
        "code": (
            "body {\n  margin: 0;\n  font-family: sans-serif;\n}\n\n"
            ".btn-primary {\n"
            "  background-color: #2563eb;\n"
            "  color: #ffffff;\n"
            "  padding: 10px 18px;\n"
            "  border-radius: 6px;\n"
            "}\n\n"
            ".footer-note {\n  font-size: 12px;\n  color: #6b7280;\n}\n"
        ),
    },
    {
        "label": "No-Cursor Skeleton Mode (Unified Tree-Sitter)",
        "filename": "ast_slicer.py",
        "line": None,
        "error_line": None,
        "code": open("ast_slicer.py", "r", encoding="utf-8").read() if os.path.exists("ast_slicer.py") else "def demo():\n    pass\n",
    },
]


def test_payload(
    client: httpx.Client,
    label: str,
    filename: str,
    line: int | None,
    code: str,
    error_line: int | None = None,
) -> None:
    t0 = time.perf_counter()
    res = client.post(
        API_URL,
        json={"filename": filename, "line": line, "error_line": error_line, "code": code},
    )
    elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
    res.raise_for_status()
    data = res.json()

    print(f"\n{'=' * 65}")
    print(f"TEST   : {label} ({filename} | line={line}, error_line={error_line})")
    print(f"MODE   : {data['mode']} | SYMBOL: {data['target_symbol']} | LATENCY: {elapsed_ms} ms")
    print(f"TOKENS : {data['raw_tokens']} -> {data['sliced_tokens']} (-{data['reduction_pct']}%)")
    print(f"{'-' * 65}")
    print(data["sliced_code"])


def main() -> None:
    try:
        with httpx.Client(timeout=10.0) as client:
            if len(sys.argv) >= 2:
                filepath = sys.argv[1]
                line = int(sys.argv[2]) if len(sys.argv) >= 3 and sys.argv[2].lower() != "none" else None
                error_line = int(sys.argv[3]) if len(sys.argv) >= 4 else None
                with open(filepath, "r", encoding="utf-8") as f:
                    code = f.read()
                test_payload(
                    client,
                    f"Real File: {os.path.basename(filepath)}",
                    filepath,
                    line,
                    code,
                    error_line=error_line,
                )
            else:
                for sample in SAMPLES:
                    test_payload(
                        client,
                        sample["label"],
                        sample["filename"],
                        sample["line"],
                        sample["code"],
                        error_line=sample["error_line"],
                    )
    except httpx.ConnectError:
        print("ERROR: Could not connect to http://127.0.0.1:8000. Make sure Uvicorn is running first.")


if __name__ == "__main__":
    main()