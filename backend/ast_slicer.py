import ast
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


def _line_window_fallback(lines: list[str], line: int, raw_tokens: int, window: int = 20) -> dict:
    start = max(0, line - 1 - window)
    end = min(len(lines), line + window)
    sliced_code = "\n".join(lines[start:end])
    sliced_tokens = count_tokens(sliced_code)
    reduction_pct = round(((raw_tokens - sliced_tokens) / raw_tokens) * 100, 2) if raw_tokens > 0 else 0.0
    return {
        "mode": "line_window",
        "target_symbol": None,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "reduction_pct": max(0.0, reduction_pct),
        "sliced_code": sliced_code,
    }


def _slice_python_ast(code: str, lines: list[str], line: int, raw_tokens: int) -> dict | None:
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return None

    imports = []
    target_node = None
    target_name = None

    for node in tree.body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            imports.append("\n".join(lines[node.lineno - 1 : node.end_lineno]))
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if node.lineno <= line <= node.end_lineno:
                target_node = "\n".join(lines[node.lineno - 1 : node.end_lineno])
                target_name = node.name

    if not target_node:
        return None

    parts = ["\n".join(imports), target_node] if imports else [target_node]
    sliced_code = "\n\n".join(parts)
    sliced_tokens = count_tokens(sliced_code)
    reduction_pct = round(((raw_tokens - sliced_tokens) / raw_tokens) * 100, 2) if raw_tokens > 0 else 0.0
    return {
        "mode": "ast_symbol",
        "target_symbol": target_name,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "reduction_pct": max(0.0, reduction_pct),
        "sliced_code": sliced_code,
    }


def _extract_symbol_name(node, code_bytes: bytes) -> str:
    for child in node.children:
        if child.type in ("identifier", "type_identifier", "property_identifier", "tag_name", "selectors"):
            return code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore")
    return node.type


def _slice_treesitter(code: str, lines: list[str], line: int, lang: str, raw_tokens: int) -> dict | None:
    try:
        parser = get_parser(lang)
    except Exception:
        return None

    code_bytes = code.encode("utf-8")
    tree = parser.parse(code_bytes)
    root = tree.root_node

    imports = []
    target_snippet = None
    target_name = None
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
    reduction_pct = round(((raw_tokens - sliced_tokens) / raw_tokens) * 100, 2) if raw_tokens > 0 else 0.0
    return {
        "mode": f"treesitter_{lang}",
        "target_symbol": target_name,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "reduction_pct": max(0.0, reduction_pct),
        "sliced_code": sliced_code,
    }


def slice_code_context(code: str, line: int, filename: str = "file.py") -> dict:
    lines = code.splitlines()
    raw_tokens = count_tokens(code)
    ext = os.path.splitext(filename)[1].lower() or ".py"
    lang = EXT_TO_LANG.get(ext, "python")

    if lang == "python":
        py_res = _slice_python_ast(code, lines, line, raw_tokens)
        if py_res:
            return py_res

    ts_res = _slice_treesitter(code, lines, line, lang, raw_tokens)
    if ts_res:
        return ts_res

    return _line_window_fallback(lines, line, raw_tokens)