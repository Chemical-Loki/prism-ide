import statistics
from benchmark_vs_api import build_realistic_codebase, WORKLOAD, run_live_prism_ide

# Exact live metrics recorded from your gemini-3.5-flash-lite API Wrapper run
API_BASELINE = {
    "total_in": 63_554,
    "total_out": 26_073,
    "latencies_ms": [5436.2, 22798.8, 6271.7, 6842.3, 22831.2],
    "cost": (63_554 / 1_000_000) * 0.30 + (26_073 / 1_000_000) * 2.50,
}


def main():
    code = build_realistic_codebase(num_functions=80)
    print("Running Live PrismIDE Pipeline (Uvicorn + Chrome Gemini Tab + SQLite Cache)...\n")
    prism_stats = run_live_prism_ide(code, WORKLOAD)

    token_reduction = (1 - (prism_stats["total_in"] / API_BASELINE["total_in"])) * 100
    print("\n==================== REAL HEAD-TO-HEAD RESULTS ====================")
    print(f"Total Input Tokens Sent   : {API_BASELINE['total_in']:,} (API Wrapper) vs. {prism_stats['total_in']:,} (PrismIDE) -> {token_reduction:.2f}% reduction")
    print(f"Total Output Tokens Gen   : {API_BASELINE['total_out']:,} (API Wrapper) vs. {prism_stats['total_out']:,} (PrismIDE)")
    print(f"Mean End-to-End Latency   : {statistics.mean(API_BASELINE['latencies_ms']):.1f} ms (API Wrapper) vs. {statistics.mean(prism_stats['latencies_ms']):.1f} ms (PrismIDE)")
    print(f"Median (p50) Latency      : {statistics.median(API_BASELINE['latencies_ms']):.1f} ms (API Wrapper) vs. {statistics.median(prism_stats['latencies_ms']):.1f} ms (PrismIDE)")
    print(f"PrismIDE Local Cache Hits : {prism_stats['cache_hits']}/{len(WORKLOAD)} queries")
    print(f"Actual Cost (5 queries)   : ${API_BASELINE['cost']:.5f} (API Wrapper) vs. $0.00000 (PrismIDE)")
    print(f"Projected Cost (1,000 q)  : ${API_BASELINE['cost'] * 200:.2f} (API Wrapper) vs. $0.00 (PrismIDE)")


if __name__ == "__main__":
    main()