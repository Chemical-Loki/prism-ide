import os
import re
import subprocess
import sys
import tempfile
import httpx

API_URL = "http://127.0.0.1:8000/slice"

TAX_UTILS_CODE = """def get_base_rate(region: str) -> float:
    rates = {"IN": 0.18, "US": 0.08}
    return rates.get(region, 0.0)

def compute_tax(amount: float, region: str, split_count: int) -> float:
    rate = get_base_rate(region)
    # Intentional bug on line 7: ZeroDivisionError when split_count == 0
    per_share_tax = (amount * rate) / split_count
    return round(per_share_tax, 2)
"""

ORDER_APP_CODE = """from tax_utils import compute_tax

def format_banner(title: str) -> str:
    return f"=== {title} ==="

def process_checkout(cart_total: float, region: str) -> dict:
    # Calls imported user-defined module tax_utils.py
    tax = compute_tax(cart_total, region, split_count=0)
    return {"subtotal": cart_total, "tax": tax, "grand_total": cart_total + tax}

if __name__ == "__main__":
    print(process_checkout(500.0, "IN"))
"""


def parse_project_frames(traceback_text: str, project_dir: str) -> list[tuple[str, int]]:
    """Extracts (filepath, line_no) for files inside the user's project directory."""
    matches = re.findall(r'File "([^"]+)", line (\d+)', traceback_text)
    project_frames = []
    norm_root = os.path.normcase(os.path.abspath(project_dir))
    for filepath, line_str in matches:
        abs_path = os.path.normcase(os.path.abspath(filepath))
        if abs_path.startswith(norm_root) and os.path.exists(filepath):
            project_frames.append((filepath, int(line_str)))
    return project_frames


def run_cross_file_test() -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
        tax_path = os.path.join(tmpdir, "tax_utils.py")
        app_path = os.path.join(tmpdir, "order_app.py")

        with open(tax_path, "w", encoding="utf-8") as f:
            f.write(TAX_UTILS_CODE)
        with open(app_path, "w", encoding="utf-8") as f:
            f.write(ORDER_APP_CODE)

        # 1. Execute order_app.py to capture the real cross-file traceback
        proc = subprocess.run(
            [sys.executable, app_path],
            cwd=tmpdir,
            capture_output=True,
            text=True,
        )

        print("=== REAL TERMINAL TRACEBACK ===")
        print(proc.stderr.strip())

        # 2. Extract project frames: frame[0] is caller (order_app.py), frame[-1] is root cause (tax_utils.py)
        frames = parse_project_frames(proc.stderr, tmpdir)
        if not frames:
            print("No project frames detected.")
            return

        root_file, root_line = frames[-1]
        caller_file, caller_line = frames[0]

        print(f"\nDetected Caller Frame    : {os.path.basename(caller_file)} (line {caller_line})")
        print(f"Detected Root Cause File : {os.path.basename(root_file)} (line {root_line})")

        # 3. Slice both files via PrismIDE /slice (min_slice_tokens=0 to demonstrate symbol isolation)
        with httpx.Client(timeout=10.0) as client:
            root_code = open(root_file, "r", encoding="utf-8").read()
            root_slice = client.post(
                API_URL,
                json={
                    "filename": os.path.basename(root_file),
                    "line": 1,  # Even if cursor was at line 1
                    "error_line": root_line,
                    "min_slice_tokens": 0,
                    "code": root_code,
                },
            ).json()

            caller_code = open(caller_file, "r", encoding="utf-8").read()
            caller_slice = client.post(
                API_URL,
                json={
                    "filename": os.path.basename(caller_file),
                    "line": caller_line,
                    "min_slice_tokens": 0,
                    "code": caller_code,
                },
            ).json()

        print(f"\n=== ROOT CAUSE SLICE ({os.path.basename(root_file)} -> {root_slice['target_symbol']}) ===")
        print(root_slice["sliced_code"])

        print(f"\n=== CALLER CONTEXT SLICE ({os.path.basename(caller_file)} -> {caller_slice['target_symbol']}) ===")
        print(caller_slice["sliced_code"])


if __name__ == "__main__":
    run_cross_file_test()