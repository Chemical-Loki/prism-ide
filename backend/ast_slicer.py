import os
import tiktoken
from tree_sitter_language_pack import get_parser

ENCODING = tiktoken.get_encoding("cl100k_base")

EXT_TO_LANG = {
    ".py": "python",
    ".js": "javascript",
    ".jsx": "javascript",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".html": "html",
    ".htm": "html",
    ".css": "css",
    ".java": "java",
    ".cpp": "cpp",
    ".cc": "cpp",
    ".c": "c",
    ".go": "go",
    ".rs": "rust",
    ".cs": "c_sharp",
}

TARGET_NODE_TYPES = {
    "function_definition",
    "function_declaration",
    "decorated_definition",
    "method_definition",
    "method_declaration",
    "class_definition",
    "class_declaration",
    "lexical_declaration",
    "export_statement",
    "element",
    "rule_set",
    "media_statement",
}

IMPORT_NODE_TYPES = {
    "import_statement",
    "import_from_statement",
    "import_declaration",
    "using_directive",
    "preproc_include",
    "use_declaration",
    "at_rule",
}


def count_tokens(text: str) -> int:
    return len(ENCODING.encode(text))


def _calc_reduction(raw_tokens: int, sliced_tokens: int) -> float:
    if raw_tokens <= 0:
        return 0.0
    return max(0.0, round(((raw_tokens - sliced_tokens) / raw_tokens) * 100, 2))


def _extract_symbol_name(node, code_bytes: bytes) -> str:
    # Unwrap decorated definitions (e.g., @app.post(...) in Python)
    if node.type == "decorated_definition":
        for child in node.children:
            if child.type in ("function_definition", "class_definition"):
                node = child
                break

    for child in node.children:
        if child.type in ("identifier", "type_identifier", "property_identifier", "tag_name", "selectors"):
            return code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore")
    return node.type


def _line_window_fallback(lines: list[str], line: int, raw_tokens: int, window: int = 20) -> dict:
    start = max(0, line - 1 - window)
    end = min(len(lines), line + window)
    sliced_code = "\n".join(lines[start:end])
    sliced_tokens = count_tokens(sliced_code)
    return {
        "mode": "line_window",
        "target_symbol": None,
        "effective_line": line,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "reduction_pct": _calc_reduction(raw_tokens, sliced_tokens),
        "sliced_code": sliced_code,
    }


def _slice_file_skeleton(code: str, lines: list[str], lang: str, raw_tokens: int) -> dict:
    """Unified Tree-sitter skeleton extractor: keeps imports + top-level signatures across any language."""
    skeleton_lines: list[str] = []
    try:
        parser = get_parser(lang)
        code_bytes = code.encode("utf-8")
        tree = parser.parse(code_bytes)

        for child in tree.root_node.children:
            if child.type in IMPORT_NODE_TYPES:
                skeleton_lines.append(code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore"))
            elif child.type in TARGET_NODE_TYPES:
                header_line = lines[child.start_point[0]]
                indent = " " * (len(header_line) - len(header_line.lstrip()) + 4)
                placeholder = "..." if lang == "python" else "// ..."
                skeleton_lines.append(f"{header_line}\n{indent}{placeholder}")
    except Exception:
        pass

    if not skeleton_lines:
        for idx, text in enumerate(lines):
            if idx < 20:
                skeleton_lines.append(text)

    sliced_code = "\n".join(skeleton_lines)
    sliced_tokens = count_tokens(sliced_code)
    return {
        "mode": f"skeleton_{lang}",
        "target_symbol": "FILE_OUTLINE",
        "effective_line": None,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "reduction_pct": _calc_reduction(raw_tokens, sliced_tokens),
        "sliced_code": sliced_code,
    }


def _slice_treesitter(code: str, line: int, lang: str, raw_tokens: int) -> dict | None:
    try:
        parser = get_parser(lang)
    except Exception:
        return None

    code_bytes = code.encode("utf-8")
    tree = parser.parse(code_bytes)
    root = tree.root_node

    imports: list[str] = []
    target_snippet: str | None = None
    target_name: str | None = None
    target_row = line - 1

    for child in root.children:
        if child.type in IMPORT_NODE_TYPES:
            imports.append(code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore"))
        elif child.type in TARGET_NODE_TYPES:
            if child.start_point[0] <= target_row <= child.end_point[0]:
                target_snippet = code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore")
                target_name = _extract_symbol_name(child, code_bytes)

    if not target_snippet:
        return None

    parts = ["\n".join(imports), target_snippet] if imports else [target_snippet]
    sliced_code = "\n\n".join(parts)
    sliced_tokens = count_tokens(sliced_code)
    return {
        "mode": f"treesitter_{lang}",
        "target_symbol": target_name,
        "effective_line": line,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "reduction_pct": _calc_reduction(raw_tokens, sliced_tokens),
        "sliced_code": sliced_code,
    }


def slice_code_context(
    code: str,
    line: int | None = None,
    filename: str = "file.py",
    error_line: int | None = None,
) -> dict:
    effective_line = error_line if (error_line and error_line > 0) else line
    lines = code.splitlines()
    raw_tokens = count_tokens(code)
    ext = os.path.splitext(filename)[1].lower() or ".py"
    lang = EXT_TO_LANG.get(ext, "python")

    if effective_line is None or effective_line <= 0:
        return _slice_file_skeleton(code, lines, lang, raw_tokens)

    ts_res = _slice_treesitter(code, effective_line, lang, raw_tokens)
    if ts_res:
        return ts_res

    return _line_window_fallback(lines, effective_line, raw_tokens)