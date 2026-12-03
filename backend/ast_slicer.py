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
    if node.type == "decorated_definition":
        for child in node.children:
            if child.type in ("function_definition", "class_definition"):
                node = child
                break

    for child in node.children:
        if child.type in ("identifier", "type_identifier", "property_identifier", "tag_name", "selectors"):
            return code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore")
    return node.type


def _format_node_stub(node, lines: list[str], lang: str) -> str:
    """Formats a 1-line signature stub for a top-level symbol."""
    start_row = node.start_point[0]
    header_line = lines[start_row]

    if node.type == "decorated_definition" and start_row + 1 < len(lines):
        header_line = f"{header_line}\n{lines[start_row + 1]}"

    last_header = header_line.splitlines()[-1]
    indent = " " * (len(last_header) - len(last_header.lstrip()) + 4)
    placeholder = "..." if lang == "python" else "// ..."
    return f"{header_line}\n{indent}{placeholder}"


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
    """Extracts imports + top-level signatures across any language."""
    imports: list[str] = []
    stubs: list[str] = []

    try:
        parser = get_parser(lang)
        code_bytes = code.encode("utf-8")
        tree = parser.parse(code_bytes)

        for child in tree.root_node.children:
            if child.type in IMPORT_NODE_TYPES:
                imports.append(code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore"))
            elif child.type in TARGET_NODE_TYPES:
                stubs.append(_format_node_stub(child, lines, lang))
    except Exception:
        pass

    sections = []
    if imports:
        sections.append("\n".join(imports))
    if stubs:
        sections.append("\n".join(stubs))

    sliced_code = "\n\n".join(sections) if sections else "\n".join(lines[:25])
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


def _slice_selection(
    code: str,
    lines: list[str],
    lang: str,
    sel_start: int,
    sel_end: int,
    raw_tokens: int,
) -> dict:
    """Extracts user-highlighted lines plus top-level imports."""
    start_idx = max(0, sel_start - 1)
    end_idx = min(len(lines), sel_end)
    selected_block = "\n".join(lines[start_idx:end_idx])

    imports: list[str] = []
    try:
        parser = get_parser(lang)
        code_bytes = code.encode("utf-8")
        tree = parser.parse(code_bytes)
        for child in tree.root_node.children:
            if child.type in IMPORT_NODE_TYPES:
                imports.append(code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore"))
    except Exception:
        pass

    parts = ["\n".join(imports), selected_block] if imports else [selected_block]
    sliced_code = "\n\n".join(parts)
    sliced_tokens = count_tokens(sliced_code)
    return {
        "mode": "user_selection",
        "target_symbol": f"lines_{sel_start}_{sel_end}",
        "effective_line": sel_start,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "reduction_pct": _calc_reduction(raw_tokens, sliced_tokens),
        "sliced_code": sliced_code,
    }


def _slice_treesitter(
    code: str,
    lines: list[str],
    line: int,
    lang: str,
    raw_tokens: int,
    include_sibling_stubs: bool = True,
) -> dict | None:
    try:
        parser = get_parser(lang)
    except Exception:
        return None

    code_bytes = code.encode("utf-8")
    tree = parser.parse(code_bytes)
    root = tree.root_node

    imports: list[str] = []
    sibling_stubs: list[str] = []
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
            elif include_sibling_stubs:
                sibling_stubs.append(_format_node_stub(child, lines, lang))

    if not target_snippet:
        return None

    sections: list[str] = []
    if imports:
        sections.append("\n".join(imports))
    if sibling_stubs:
        sections.append("# Module Signatures:\n" + "\n".join(sibling_stubs))
    sections.append(target_snippet)

    sliced_code = "\n\n".join(sections)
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
    selection_start: int | None = None,
    selection_end: int | None = None,
    min_slice_tokens: int = 600,
    include_sibling_stubs: bool = True,
) -> dict:
    lines = code.splitlines()
    raw_tokens = count_tokens(code)
    ext = os.path.splitext(filename)[1].lower() or ".py"
    lang = EXT_TO_LANG.get(ext, "python")

    if raw_tokens <= min_slice_tokens:
        return {
            "mode": "full_file_compact",
            "target_symbol": "FULL_FILE",
            "effective_line": error_line or selection_start or line,
            "raw_tokens": raw_tokens,
            "sliced_tokens": raw_tokens,
            "reduction_pct": 0.0,
            "sliced_code": code,
        }

    if selection_start and selection_end and selection_end >= selection_start:
        return _slice_selection(code, lines, lang, selection_start, selection_end, raw_tokens)

    effective_line = error_line if (error_line and error_line > 0) else line

    if effective_line is None or effective_line <= 0:
        return _slice_file_skeleton(code, lines, lang, raw_tokens)

    ts_res = _slice_treesitter(
        code=code,
        lines=lines,
        line=effective_line,
        lang=lang,
        raw_tokens=raw_tokens,
        include_sibling_stubs=include_sibling_stubs,
    )
    if ts_res:
        return ts_res

    return _line_window_fallback(lines, effective_line, raw_tokens)


def slice_for_error_audit(
    code: str,
    line: int | None = None,
    filename: str = "file.py",
    error_line: int | None = None,
    max_full_file_tokens: int = 1500,
) -> dict:
    """Smart slicer for 'find/fix error' prompts when no explicit error_line is present."""
    result = slice_code_context(
        code=code,
        line=line,
        filename=filename,
        error_line=error_line,
    )

    if (
        error_line
        or result["mode"] in ("full_file_compact", "user_selection")
        or result["mode"].startswith("treesitter_")
    ):
        return result

    raw_tokens = count_tokens(code)
    if raw_tokens <= max_full_file_tokens:
        return {
            "mode": "full_file_audit",
            "target_symbol": "FULL_FILE",
            "effective_line": None,
            "raw_tokens": raw_tokens,
            "sliced_tokens": raw_tokens,
            "reduction_pct": 0.0,
            "sliced_code": code,
        }

    return slice_code_context(code=code, line=None, filename=filename, error_line=None, min_slice_tokens=0)