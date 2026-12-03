import ast
import tiktoken

ENCODER = tiktoken.get_encoding("cl100k_base")


def count_tokens(text: str) -> int:
    return len(ENCODER.encode(text))


def slice_python_context(source_code: str, cursor_line: int) -> dict:
    raw_tokens = count_tokens(source_code)

    try:
        tree = ast.parse(source_code)
    except SyntaxError as e:
        # Fallback if the file currently has a syntax error: slice a ±25 line window
        lines = source_code.splitlines()
        start = max(0, cursor_line - 25)
        end = min(len(lines), cursor_line + 25)
        sliced_code = "\n".join(lines[start:end])
        sliced_tokens = count_tokens(sliced_code)
        reduction = round(((raw_tokens - sliced_tokens) / max(raw_tokens, 1)) * 100, 2)
        return {
            "mode": "window_fallback",
            "reason": f"SyntaxError on line {e.lineno}: {e.msg}",
            "target_symbol": None,
            "raw_tokens": raw_tokens,
            "sliced_tokens": sliced_tokens,
            "reduction_pct": max(0.0, reduction),
            "sliced_code": sliced_code,
        }

    imports: list[str] = []
    target_block: str | None = None
    target_symbol: str | None = None

    for node in tree.body:
        # Collect all top-level imports so dependencies stay intact
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            segment = ast.get_source_segment(source_code, node)
            if segment:
                imports.append(segment)

        # Find the top-level function or class containing cursor_line
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            end_lineno = getattr(node, "end_lineno", node.lineno)
            if node.lineno <= cursor_line <= end_lineno:
                target_block = ast.get_source_segment(source_code, node)
                target_symbol = node.name

    # If cursor is outside any function/class, fallback to a local line window
    if not target_block:
        lines = source_code.splitlines()
        start = max(0, cursor_line - 20)
        end = min(len(lines), cursor_line + 20)
        target_block = "\n".join(lines[start:end])
        mode = "line_window"
    else:
        mode = "ast_symbol"

    parts = []
    if imports:
        parts.append("\n".join(imports))
    parts.append(target_block)

    sliced_code = "\n\n".join(parts)
    sliced_tokens = count_tokens(sliced_code)
    reduction = round(((raw_tokens - sliced_tokens) / max(raw_tokens, 1)) * 100, 2)

    return {
        "mode": mode,
        "target_symbol": target_symbol,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "reduction_pct": max(0.0, reduction),
        "sliced_code": sliced_code,
    }