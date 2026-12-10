import hashlib
import os
import re
from functools import lru_cache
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
    ".cs": "csharp",
}

CONTAINER_NODE_TYPES = {
    "class_definition",
    "class_declaration",
    "struct_item",
    "impl_item",
    "trait_item",
    "namespace_declaration",
    "file_scoped_namespace_declaration",
    "namespace_definition",
}

TARGET_NODE_TYPES = CONTAINER_NODE_TYPES | {
    "function_definition",
    "function_declaration",
    "function_item",
    "decorated_definition",
    "method_definition",
    "method_declaration",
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


def _truncate_to_token_budget(text: str, max_tokens: int) -> tuple[str, int]:
    """Enforces a strict tiktoken ceiling even on 1-char-per-token minified bundles."""
    tokens = ENCODING.encode(text)
    if len(tokens) <= max_tokens:
        return text, len(tokens)
    suffix = "\n// ... [truncated to token budget]"
    suffix_tokens = ENCODING.encode(suffix)
    keep = max(1, max_tokens - len(suffix_tokens))
    clipped = ENCODING.decode(tokens[:keep]) + suffix
    return clipped, count_tokens(clipped)


@lru_cache(maxsize=24)
def _cached_parse_and_count(digest: str, lang: str, code: str):
    """Caches raw_tokens and parsed Tree-sitter CST across repeated cursor moves in the same buffer."""
    raw_tokens = count_tokens(code)
    code_bytes = code.encode("utf-8")
    try:
        tree = get_parser(lang).parse(code_bytes)
    except Exception:
        tree = None
    return raw_tokens, code_bytes, tree


def _get_parsed_buffer(code: str, lang: str):
    digest = hashlib.blake2b(code.encode("utf-8"), digest_size=16).hexdigest()
    return _cached_parse_and_count(digest, lang, code)


def _calc_reduction(raw_tokens: int, sliced_tokens: int) -> float:
    if raw_tokens <= 0:
        return 0.0
    return max(0.0, round(((raw_tokens - sliced_tokens) / raw_tokens) * 100, 2))


def _snap_to_nonempty_row(lines: list[str], target_row: int, radius: int = 2) -> int:
    """If cursor sits on an empty separator line, snap to nearest non-empty line within +-2 lines."""
    if not lines:
        return 0
    row = max(0, min(len(lines) - 1, target_row))
    if lines[row].strip():
        return row
    for offset in range(1, radius + 1):
        if row + offset < len(lines) and lines[row + offset].strip():
            return row + offset
        if row - offset >= 0 and lines[row - offset].strip():
            return row - offset
    return row


def _extract_symbol_name(node, code_bytes: bytes) -> str:
    if node.type == "decorated_definition":
        for child in node.children:
            if child.type in ("function_definition", "class_definition", "method_definition"):
                node = child
                break

    for child in node.children:
        if child.type in (
            "identifier",
            "type_identifier",
            "property_identifier",
            "tag_name",
            "selectors",
            "qualified_name",
        ):
            return code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore")
    return node.type


def _format_node_stub(node, lines: list[str], lang: str, max_line_chars: int = 160) -> str:
    """Captures full multi-line signatures up to ':' or '{' and caps minified lines."""
    start_row = node.start_point[0]
    end_row = min(node.end_point[0], start_row + 6)
    sig_lines: list[str] = []

    for r in range(start_row, end_row + 1):
        raw_line = lines[r]
        if len(raw_line) > max_line_chars:
            raw_line = raw_line[:max_line_chars] + " ..."
        sig_lines.append(raw_line)

        stripped = raw_line.strip()
        if stripped.startswith("@"):
            continue
        if lang == "python" and stripped.endswith(":"):
            break
        if lang != "python" and ("{" in stripped or stripped.endswith(";")):
            break

    header_block = "\n".join(sig_lines)
    last_header = sig_lines[-1]
    indent = " " * (len(last_header) - len(last_header.lstrip()) + 4)
    placeholder = "..." if lang == "python" else "// ..."
    return f"{header_block}\n{indent}{placeholder}"


def _collect_top_and_inner_nodes(root_node, target_row: int, min_container_lines: int = 35):
    """Descends into large classes/namespaces so inner methods are isolated cleanly."""
    nodes = []
    container_node = None

    for child in root_node.children:
        if child.type in CONTAINER_NODE_TYPES:
            span = child.end_point[0] - child.start_point[0]
            if child.start_point[0] <= target_row <= child.end_point[0] and span >= min_container_lines:
                inner_targets = []
                for sub in child.children:
                    if sub.type in TARGET_NODE_TYPES:
                        inner_targets.append(sub)
                    elif sub.type in ("declaration_list", "class_body", "block"):
                        for member in sub.children:
                            if member.type in TARGET_NODE_TYPES:
                                inner_targets.append(member)

                if any(m.start_point[0] <= target_row <= m.end_point[0] for m in inner_targets):
                    container_node = child
                    nodes.extend(inner_targets)
                    continue

        nodes.append(child)

    return nodes, container_node


def _resolve_local_python_imports(imports: list[str], base_dir: str | None) -> list[str]:
    """Resolves 1-hop local module function/class signatures when base_dir is supplied."""
    if not base_dir or not os.path.isdir(base_dir):
        return []

    resolved_stubs: list[str] = []
    for imp in imports:
        m = re.match(r"^\s*from\s+\.?([a-zA-Z0-9_]+)\s+import\s+(.+)$", imp, re.DOTALL)
        if not m:
            continue
        mod_name, symbols_raw = m.group(1), m.group(2)
        mod_path = os.path.join(base_dir, f"{mod_name}.py")
        if not os.path.isfile(mod_path):
            continue

        cleaned = re.sub(r"[()\r\n]", " ", symbols_raw)
        wanted = {
            s.strip().split(" as ")[0].strip()
            for s in cleaned.split(",")
            if s.strip()
        }
        try:
            with open(mod_path, "r", encoding="utf-8", errors="ignore") as f:
                mod_code = f.read()
            mod_lines = mod_code.splitlines()
            _, mod_bytes, tree = _get_parsed_buffer(mod_code, "python")
            if tree is None:
                continue
            for child in tree.root_node.children:
                if child.type in TARGET_NODE_TYPES:
                    sym = _extract_symbol_name(child, mod_bytes)
                    if sym in wanted:
                        resolved_stubs.append(f"# From {mod_name}.py:\n{_format_node_stub(child, mod_lines, 'python')}")
        except Exception:
            continue

    return resolved_stubs


def _line_window_fallback(
    lines: list[str],
    line: int,
    raw_tokens: int,
    window: int = 20,
    max_output_tokens: int = 1200,
) -> dict:
    start = max(0, line - 1 - window)
    end = min(len(lines), line + window)
    raw_window = "\n".join(lines[start:end])
    sliced_code, sliced_tokens = _truncate_to_token_budget(raw_window, max_output_tokens)
    return {
        "mode": "line_window",
        "target_symbol": None,
        "effective_line": line,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "tokens_saved": max(0, raw_tokens - sliced_tokens),
        "reduction_pct": _calc_reduction(raw_tokens, sliced_tokens),
        "sliced_code": sliced_code,
    }


def _slice_html_document(code: str, raw_tokens: int, max_output_tokens: int = 3200) -> dict:
    """Preserves HTML body and script blocks while compacting oversized inline <style> blocks."""
    def _compact_style(match: re.Match) -> str:
        body = match.group(2)
        style_lines = body.splitlines()
        if len(style_lines) <= 12:
            return match.group(0)
        return f"{match.group(1)}\n/* ... {len(style_lines)} CSS lines omitted ... */\n{match.group(3)}"

    compacted = re.sub(
        r"(<style\b[^>]*>)([\s\S]*?)(</style>)",
        _compact_style,
        code,
        flags=re.IGNORECASE,
    )
    sliced_code, sliced_tokens = _truncate_to_token_budget(compacted, max_output_tokens)
    return {
        "mode": "html_structure",
        "target_symbol": "FILE_SCOPE",
        "effective_line": None,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "tokens_saved": max(0, raw_tokens - sliced_tokens),
        "reduction_pct": _calc_reduction(raw_tokens, sliced_tokens),
        "sliced_code": sliced_code,
    }


def _slice_file_skeleton(
    lines: list[str],
    lang: str,
    raw_tokens: int,
    code_bytes: bytes,
    tree,
    max_output_tokens: int = 1200,
) -> dict:
    imports: list[str] = []
    stubs: list[str] = []

    if tree is not None:
        for child in tree.root_node.children:
            if child.type in IMPORT_NODE_TYPES:
                imports.append(code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore"))
            elif child.type in TARGET_NODE_TYPES:
                stubs.append(_format_node_stub(child, lines, lang))

    sections = []
    if imports:
        sections.append("\n".join(imports))
    if stubs:
        sections.append("\n".join(stubs[:40]))

    raw_skel = "\n\n".join(sections) if sections else "\n".join(lines[:25])
    sliced_code, sliced_tokens = _truncate_to_token_budget(raw_skel, max_output_tokens)
    return {
        "mode": f"skeleton_{lang}",
        "target_symbol": "FILE_OUTLINE",
        "effective_line": None,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "tokens_saved": max(0, raw_tokens - sliced_tokens),
        "reduction_pct": _calc_reduction(raw_tokens, sliced_tokens),
        "sliced_code": sliced_code,
    }


def _slice_selection(
    lines: list[str],
    sel_start: int,
    sel_end: int,
    raw_tokens: int,
    code_bytes: bytes,
    tree,
) -> dict:
    start_idx = max(0, sel_start - 1)
    end_idx = min(len(lines), sel_end)
    selected_block = "\n".join(lines[start_idx:end_idx])

    imports: list[str] = []
    if tree is not None:
        for child in tree.root_node.children:
            if child.type in IMPORT_NODE_TYPES:
                imports.append(code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore"))

    parts = ["\n".join(imports), selected_block] if imports else [selected_block]
    sliced_code = "\n\n".join(parts)
    sliced_tokens = count_tokens(sliced_code)
    return {
        "mode": "user_selection",
        "target_symbol": f"lines_{sel_start}_{sel_end}",
        "effective_line": sel_start,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "tokens_saved": max(0, raw_tokens - sliced_tokens),
        "reduction_pct": _calc_reduction(raw_tokens, sliced_tokens),
        "sliced_code": sliced_code,
    }


def _slice_treesitter(
    lines: list[str],
    line: int,
    lang: str,
    raw_tokens: int,
    code_bytes: bytes,
    tree,
    include_sibling_stubs: bool = True,
    max_sibling_stubs: int = 25,
    base_dir: str | None = None,
) -> dict | None:
    if tree is None:
        return None

    root = tree.root_node
    target_row = _snap_to_nonempty_row(lines, line - 1)
    nodes, container_node = _collect_top_and_inner_nodes(root, target_row)

    imports: list[str] = []
    sibling_nodes: list[tuple[int, int, str]] = []
    target_snippet: str | None = None
    target_name: str | None = None

    for child in root.children:
        if child.type in IMPORT_NODE_TYPES:
            imports.append(code_bytes[child.start_byte : child.end_byte].decode("utf-8", errors="ignore"))

    effective_stub_cap = min(max_sibling_stubs, 15) if container_node is not None else max_sibling_stubs

    for node in nodes:
        if node.type in TARGET_NODE_TYPES:
            if node.start_point[0] <= target_row <= node.end_point[0]:
                target_snippet = code_bytes[node.start_byte : node.end_byte].decode("utf-8", errors="ignore")
                target_name = _extract_symbol_name(node, code_bytes)
            elif include_sibling_stubs:
                dist = abs(node.start_point[0] - target_row)
                sibling_nodes.append((dist, node.start_point[0], _format_node_stub(node, lines, lang)))

    if not target_snippet:
        return None

    nearest_stubs = [
        stub
        for _, _, stub in sorted(
            sorted(sibling_nodes, key=lambda x: x[0])[:effective_stub_cap],
            key=lambda x: x[1],
        )
    ]

    local_import_stubs = _resolve_local_python_imports(imports, base_dir) if lang == "python" else []

    sections: list[str] = []
    if imports:
        sections.append("\n".join(imports))
    if local_import_stubs:
        sections.append("\n".join(local_import_stubs))
    if nearest_stubs:
        sections.append("# Module Signatures:\n" + "\n".join(nearest_stubs))
    if container_node is not None:
        container_sig = lines[container_node.start_point[0]].strip()
        sections.append(f"# Enclosing Container: {container_sig}\n{target_snippet}")
    else:
        sections.append(target_snippet)

    sliced_code = "\n\n".join(sections)
    sliced_tokens = count_tokens(sliced_code)
    return {
        "mode": f"treesitter_{lang}",
        "target_symbol": target_name,
        "effective_line": target_row + 1,
        "raw_tokens": raw_tokens,
        "sliced_tokens": sliced_tokens,
        "tokens_saved": max(0, raw_tokens - sliced_tokens),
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
    max_sibling_stubs: int = 25,
    base_dir: str | None = None,
) -> dict:
    lines = code.splitlines()
    ext = os.path.splitext(filename)[1].lower() or ".py"
    lang = EXT_TO_LANG.get(ext, "python")
    raw_tokens, code_bytes, tree = _get_parsed_buffer(code, lang)

    if raw_tokens <= min_slice_tokens:
        return {
            "mode": "full_file_compact",
            "target_symbol": "FULL_FILE",
            "effective_line": error_line or selection_start or line,
            "raw_tokens": raw_tokens,
            "sliced_tokens": raw_tokens,
            "tokens_saved": 0,
            "reduction_pct": 0.0,
            "sliced_code": code,
        }

    if selection_start and selection_end and selection_end >= selection_start:
        return _slice_selection(lines, selection_start, selection_end, raw_tokens, code_bytes, tree)

    effective_line = error_line if (error_line and error_line > 0) else line

    if effective_line is None or effective_line <= 0:
        if lang == "html":
            return _slice_html_document(code, raw_tokens)
        return _slice_file_skeleton(lines, lang, raw_tokens, code_bytes, tree)

    ts_res = _slice_treesitter(
        lines=lines,
        line=effective_line,
        lang=lang,
        raw_tokens=raw_tokens,
        code_bytes=code_bytes,
        tree=tree,
        include_sibling_stubs=include_sibling_stubs,
        max_sibling_stubs=max_sibling_stubs,
        base_dir=base_dir,
    )
    if ts_res:
        if lang == "html" and re.search(r"<style\b[^>]*>[\s\S]{300,}</style>", code, re.IGNORECASE):
            html_res = _slice_html_document(code, raw_tokens)
            html_res["mode"] = ts_res["mode"]
            return html_res
        return ts_res

    if lang == "html":
        return _slice_html_document(code, raw_tokens)

    return _line_window_fallback(lines, effective_line, raw_tokens)


def slice_for_error_audit(
    code: str,
    line: int | None = None,
    filename: str = "file.py",
    error_line: int | None = None,
    max_full_file_tokens: int = 1500,
    base_dir: str | None = None,
) -> dict:
    result = slice_code_context(
        code=code,
        line=line,
        filename=filename,
        error_line=error_line,
        base_dir=base_dir,
    )

    if (
        error_line
        or result["mode"] in ("full_file_compact", "user_selection")
        or result["mode"].startswith("treesitter_")
    ):
        return result

    raw_tokens = result["raw_tokens"]
    if raw_tokens <= max_full_file_tokens:
        return {
            "mode": "full_file_audit",
            "target_symbol": "FULL_FILE",
            "effective_line": None,
            "raw_tokens": raw_tokens,
            "sliced_tokens": raw_tokens,
            "tokens_saved": 0,
            "reduction_pct": 0.0,
            "sliced_code": code,
        }

    return slice_code_context(code=code, line=None, filename=filename, error_line=None, min_slice_tokens=0)