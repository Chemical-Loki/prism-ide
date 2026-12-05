import os
import time
import statistics
import httpx
import tiktoken
from google import genai
from google.genai import errors

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")
PRISM_BACKEND = os.getenv("PRISM_BACKEND", "http://127.0.0.1:8000")
API_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")

PRICING_PER_1M = {
    "gemini-3.5-flash-lite": {"input": 0.30, "output": 2.50},
    "gemini-4-hydrogen": {"input": 1.50, "output": 7.50},
    "gemini-3.8-flash": {"input": 0.75, "output": 3.75},
    "gemini-4-neon": {"input": 3.00, "output": 15.00},
    "gemini-4-argon": {"input": 4.00, "output": 20.00},
}

enc = tiktoken.get_encoding("cl100k_base")


def build_realistic_codebase(num_functions: int = 80) -> str:
    blocks = ["import hashlib\nfrom typing import Dict\n\n"]
    for i in range(num_functions):
        blocks.append(
            f"def process_transaction_{i}(user_id: str, amount: float, metadata: Dict[str, str]) -> dict:\n"
            f"    \"\"\"Validates and records ledger transaction batch #{i}.\"\"\"\n"
            f"    if amount <= 0:\n"
            f"        raise ValueError(f'Invalid amount {{amount}} for user {{user_id}}')\n"
            f"    digest = hashlib.sha256(f'{{user_id}}:{{amount}}:{i}'.encode()).hexdigest()\n"
            f"    fee = round(amount * 0.015, 4)\n"
            f"    net = amount - fee\n"
            f"    return {{'tx_id': digest[:16], 'net': net, 'fee': fee, 'batch': {i}, 'meta': metadata}}\n\n"
        )
    return "".join(blocks)


WORKLOAD = [
    {"line": 10, "task": "explain", "prompt": "Explain how fees and hashing work in process_transaction_1 in 2 sentences."},
    {"line": 36, "task": "fix_error", "prompt": "Fix floating point rounding precision issues in process_transaction_4 using Decimal."},
    {"line": 10, "task": "explain", "prompt": "Explain how fees and hashing work in process_transaction_1 in 2 sentences."},
    {"line": 10, "task": "explain", "prompt": "Walk me through the fee calculation and sha256 digest in process_transaction_1 briefly."},
    {"line": 36, "task": "fix_error", "prompt": "Fix floating point rounding precision issues in process_transaction_4 using Decimal."},
]


def run_live_api_wrapper(client: genai.Client, code: str, workload: list[dict]) -> dict:
    total_in = 0
    total_out = 0
    latencies_ms = []
    api_failures = 0

    for idx, step in enumerate(workload, 1):
        full_prompt = f"{step['prompt']}\n\n```python\n{code}\n```"
        est_in_tok = len(enc.encode(full_prompt))
        t0 = time.perf_counter()

        try:
            resp = client.models.generate_content(
                model=API_MODEL,
                contents=full_prompt,
            )
            dt = (time.perf_counter() - t0) * 1000.0
            latencies_ms.append(dt)

            usage = getattr(resp, "usage_metadata", None)
            in_tok = getattr(usage, "prompt_token_count", None) or est_in_tok
            out_tok = getattr(usage, "candidates_token_count", None) or len(enc.encode(resp.text or ""))
            total_in += in_tok
            total_out += out_tok
            print(f"  [API Wrapper #{idx}] {dt:7.1f} ms | SUCCESS | in={in_tok:,} tok | out={out_tok:,} tok")
        except (errors.ServerError, errors.ClientError) as e:
            dt = (time.perf_counter() - t0) * 1000.0
            api_failures += 1
            total_in += est_in_tok
            code_num = getattr(e, "code", "ERR")
            print(f"  [API Wrapper #{idx}] {dt:7.1f} ms | HTTP {code_num} | sent={est_in_tok:,} tok | out=0 tok")

        if idx < len(workload):
            time.sleep(13)

    rates = PRICING_PER_1M.get(API_MODEL, {"input": 0.30, "output": 2.50})
    cost = (total_in / 1_000_000) * rates["input"] + (total_out / 1_000_000) * rates["output"]
    return {
        "total_in": total_in,
        "total_out": total_out,
        "latencies_ms": latencies_ms or [0.0],
        "api_failures": api_failures,
        "cost": cost,
    }


def run_live_prism_ide(code: str, workload: list[dict]) -> dict:
    total_in = 0
    total_out = 0
    latencies_ms = []
    cache_hits = 0

    with httpx.Client(timeout=120.0) as http:
        for idx, step in enumerate(workload, 1):
            t0 = time.perf_counter()
            q_res = http.post(
                f"{PRISM_BACKEND}/query",
                json={
                    "code": code,
                    "line": step["line"],
                    "filename": "ledger.py",
                    "prompt": step["prompt"],
                    "task_type": step["task"],
                    "force_refresh": (idx in (1, 2)),
                },
            )
            q_res.raise_for_status()
            q_data = q_res.json()

            if not q_data["dispatch_to_ai"]:
                dt = (time.perf_counter() - t0) * 1000.0
                latencies_ms.append(dt)
                cache_hits += 1
                print(f"  [PrismIDE    #{idx}] {dt:7.1f} ms | CACHE HIT ({q_data['cache']['match_type']}) | in=0 tok")
                continue

            slice_info = q_data["slice"]
            assembly = q_data["assembly"]
            in_tok = len(enc.encode(assembly["assembled_prompt"]))
            total_in += in_tok

            enq = http.post(
                f"{PRISM_BACKEND}/dispatch/enqueue",
                json={
                    "prompt": step["prompt"],
                    "sliced_code": slice_info["sliced_code"],
                    "assembled_prompt": assembly["assembled_prompt"],
                    "task_type": step["task"],
                    "language": "python",
                    "target_symbol": slice_info.get("target_symbol"),
                    "tokens_saved": max(0, slice_info["raw_tokens"] - slice_info["sliced_tokens"]),
                    "sliced_tokens": slice_info["sliced_tokens"],
                },
            ).json()

            job_id = enq["job_id"]
            ai_text = ""
            deadline = time.time() + 60.0
            while True:
                if time.time() > deadline:
                    raise TimeoutError(
                        f"Timed out waiting for Chrome extension to complete job {job_id}. "
                        "Ensure https://gemini.google.com is open, visible in the foreground, and refreshed."
                    )
                time.sleep(0.5)
                st = http.get(f"{PRISM_BACKEND}/dispatch/status/{job_id}").json()
                if st["status"] == "completed":
                    ai_text = st["ai_response"]
                    break

            dt = (time.perf_counter() - t0) * 1000.0
            latencies_ms.append(dt)
            out_tok = len(enc.encode(ai_text))
            total_out += out_tok
            print(f"  [PrismIDE    #{idx}] {dt:7.1f} ms | LIVE WEB ({enq.get('target_model')}) | in={in_tok:,} tok | out={out_tok:,} tok")

    return {
        "total_in": total_in,
        "total_out": total_out,
        "latencies_ms": latencies_ms,
        "cache_hits": cache_hits,
        "cost": 0.0,
    }


def main():
    if not GEMINI_API_KEY:
        raise SystemExit("Set GEMINI_API_KEY first: export GEMINI_API_KEY='AIza...'")

    code = build_realistic_codebase(num_functions=80)
    print(f"Benchmarking {len(WORKLOAD)} real queries on a {len(code.splitlines())}-line Python file ({len(enc.encode(code)):,} tokens)...\n")

    print(f"1) Running Standard Full-File API Wrapper ({API_MODEL})...")
    api_client = genai.Client(api_key=GEMINI_API_KEY)
    api_stats = run_live_api_wrapper(api_client, code, WORKLOAD)
    api_client.close()

    print("\n2) Running Live PrismIDE Pipeline (Uvicorn + Chrome Gemini Tab + SQLite Cache)...")
    prism_stats = run_live_prism_ide(code, WORKLOAD)

    token_reduction = (1 - (prism_stats["total_in"] / api_stats["total_in"])) * 100
    print("\n==================== REAL HEAD-TO-HEAD RESULTS ====================")
    print(f"Total Input Tokens Sent   : {api_stats['total_in']:,} (API Wrapper) vs. {prism_stats['total_in']:,} (PrismIDE) -> {token_reduction:.2f}% reduction")
    print(f"Total Output Tokens Gen   : {api_stats['total_out']:,} (API Wrapper) vs. {prism_stats['total_out']:,} (PrismIDE)")
    print(f"API Wrapper HTTP Errors   : {api_stats['api_failures']}/{len(WORKLOAD)} failed vs. 0/{len(WORKLOAD)} (PrismIDE)")
    print(f"Mean End-to-End Latency   : {statistics.mean(api_stats['latencies_ms']):.1f} ms (API Wrapper) vs. {statistics.mean(prism_stats['latencies_ms']):.1f} ms (PrismIDE)")
    print(f"Median (p50) Latency      : {statistics.median(api_stats['latencies_ms']):.1f} ms (API Wrapper) vs. {statistics.median(prism_stats['latencies_ms']):.1f} ms (PrismIDE)")
    print(f"PrismIDE Local Cache Hits : {prism_stats['cache_hits']}/{len(WORKLOAD)} queries")
    print(f"Actual Cost (5 queries)   : ${api_stats['cost']:.5f} (API Wrapper) vs. $0.00000 (PrismIDE)")
    print(f"Projected Cost (1,000 q)  : ${api_stats['cost'] * 200:.2f} (API Wrapper) vs. $0.00 (PrismIDE)")


if __name__ == "__main__":
    main()