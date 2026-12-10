import json
import posixpath
import re
import sys
from typing import Any

META_BLOCK_RE = re.compile(r"<<<PRISM_META>>>(.*?)<<<END_PRISM_META>>>", re.DOTALL)
FILE_BLOCK_RE = re.compile(
    r"<<<PRISM_FILE:\s*([^\n>]+?)\s*>>>[ \t]*(?:\r?\n)?(.*?)<<<END_PRISM_FILE>>>",
    re.DOTALL,
)
CMD_BLOCK_RE = re.compile(
    r"(?:<{1,3}PRISM_(?:CMD|TERMINAL)>{1,3}|(?:^|\n)>{2,3})[ \t]*(?:\r?\n)?(.*?)(?:<{1,3}(?:END_)?PRISM_(?:CMD|TERMINAL)>{1,3}|$)",
    re.DOTALL,
)
SHELL_FENCE_RE = re.compile(
    r"```(?:bash|sh|zsh|shell|console|powershell|cmd)[ \t]*\r?\n([\s\S]*?)```",
    re.IGNORECASE,
)
UNTAGGED_FENCE_RE = re.compile(r"```(?:text|txt)?[ \t]*\r?\n([\s\S]*?)```", re.IGNORECASE)
CLI_LINE_RE = re.compile(
    r"^(?:\$\s+|>\s+)?(?:"
    r"(?:python3?|py|pytest|pip3?|uv|poetry|conda|"
    r"npm|npx|yarn|pnpm|bun|node|uvicorn|flask|"
    r"go\s+run|cargo\s+run|javac?|gcc|g\+\+|make|git|"
    r"cd|mkdir|rm|cp|mv|touch|chmod|curl|wget|docker|echo|printf|which|env|"
    r"command\s+-v|test|source|export|unset|bash|sh)\b|"
    r"\.\s+[^\s]+|"
    r"\[\s+(?:!\s+)?-[a-zA-Z]\s+[^\]]+\]|"
    r"\"?\$\{?[A-Za-z_][A-Za-z0-9_]*\}?\"?(?:\s|$)|"
    r"[A-Za-z_][A-Za-z0-9_]*=\S|"
    r"\.\\[^\s]+(?:Activate\.ps1|activate(?:\.bat)?)\b"
    r")",
    re.IGNORECASE,
)
_STATEFUL_LINE_RE = re.compile(
    r"^(?:source\s+|\.\s+|cd\s+|export\s+|unset\s+|conda\s+activate\b|[A-Za-z_][A-Za-z0-9_]*=\S|\[\s+(?:!\s+)?-[a-zA-Z]\s+|test\s+|.*(?:Activate\.ps1|bin/activate|Scripts\\activate|-m\s+venv\b|\bvirtualenv\b))",
    re.IGNORECASE,
)
_WIN_ONLY_BLOCK_RE = re.compile(r"Activate\.ps1|Scripts\\activate|\bpowershell\b", re.IGNORECASE)
_POSIX_ONLY_BLOCK_RE = re.compile(r"(?:^|\n)\s*(?:source\s+|\.\s+)[^\n]*(?:/bin/activate|venv)", re.IGNORECASE)


def _is_opposite_os_block(block: str) -> bool:
    if sys.platform == "win32":
        return bool(_POSIX_ONLY_BLOCK_RE.search(block)) and not _WIN_ONLY_BLOCK_RE.search(block)
    return bool(_WIN_ONLY_BLOCK_RE.search(block)) and not _POSIX_ONLY_BLOCK_RE.search(block)


def extract_terminal_commands(raw_response: str) -> list[str]:
    """Extracts terminal/shell commands proposed by any LLM across <<<PRISM_CMD>>> or shell fences."""
    text = (raw_response or "").strip()
    if not text:
        return []

    cmd_search_text = FILE_BLOCK_RE.sub("", text).strip()
    raw_blocks = CMD_BLOCK_RE.findall(cmd_search_text)
    if not raw_blocks:
        # Ignore shell blocks that actually wrap delimiter manifests or target the opposite OS
        raw_blocks = [
            b
            for b in SHELL_FENCE_RE.findall(cmd_search_text)
            if "<<<PRISM_FILE:" not in b
            and "<<<PRISM_META>>>" not in b
            and not _is_opposite_os_block(b)
        ]
    if not raw_blocks:
        # Handle models that emit untagged/text fences containing only CLI runner lines
        for b in UNTAGGED_FENCE_RE.findall(cmd_search_text):
            if "<<<PRISM_FILE:" in b or "<<<PRISM_META>>>" in b or _is_opposite_os_block(b):
                continue
            cand_lines = [l.strip() for l in b.splitlines() if l.strip() and not l.strip().startswith("#")]
            if 1 <= len(cand_lines) <= 12 and all(CLI_LINE_RE.match(l) for l in cand_lines):
                raw_blocks.append(b)

    commands: list[str] = []
    seen: set[str] = set()
    for block in raw_blocks:
        block_lines: list[str] = []
        for line in block.splitlines():
            cleaned = (
                line.strip()
                .replace("\\vert{}", "|")
                .replace("\\vert", "|")
                .replace("\\_", "_")
                .replace("\\&", "&")
            )
            if (
                not cleaned
                or cleaned.startswith("#")
                or cleaned.startswith("```")
                or re.match(r"^<{1,3}(?:END_)?PRISM_[A-Z_]+[^>]*>{0,3}$", cleaned)
            ):
                continue
            if cleaned.startswith("$ "):
                cleaned = cleaned[2:].strip()
            elif cleaned.startswith("> "):
                cleaned = cleaned[2:].strip()
            if cleaned:
                block_lines.append(cleaned)

        if not block_lines:
            continue

        if len(block_lines) > 1 and any(_STATEFUL_LINE_RE.match(l) for l in block_lines):
            chained = " && ".join(block_lines)
            if chained not in seen:
                seen.add(chained)
                commands.append(chained)
        else:
            for cleaned in block_lines:
                if (
                    re.match(r"^pip3?\s+(?:list|freeze|show)\b", cleaned, re.IGNORECASE)
                    and commands
                    and re.search(r"(?:bin/activate|Activate\.ps1|Scripts\\activate)", commands[-1], re.IGNORECASE)
                ):
                    if cleaned not in commands[-1]:
                        commands[-1] = f"{commands[-1]} && {cleaned}"
                    continue
                if cleaned not in seen:
                    seen.add(cleaned)
                    commands.append(cleaned)
    return commands


def sanitize_relative_path(raw_path: str) -> str:
    """Normalizes a relative file path and blocks path traversal or absolute paths."""
    cleaned = raw_path.strip().strip("`\"'").replace("\\", "/")
    if not cleaned or cleaned.startswith("/") or re.match(r"^[A-Za-z]:", cleaned):
        raise ValueError(f"Unsafe or absolute file path rejected: {raw_path!r}")

    normalized = posixpath.normpath(cleaned)
    if normalized in (".", "..") or normalized.startswith("../"):
        raise ValueError(f"Path traversal rejected: {raw_path!r}")

    return normalized


_MD_FILE_FENCE_RE = re.compile(
    r"(?:^|\n)[ \t]*(?:#{1,6}[ \t]*|\*\*|[-*]|\d+\.|File(?:\s+\d+)?:|[ \t]|`)*([A-Za-z0-9_.\-/]+\.[A-Za-z0-9_+-]+)(?:`|\*\*|:|[ \t])*\r?\n```[\w+-]*[ \t]*\r?\n([\s\S]*?)```",
    re.MULTILINE,
)

_FENCE_BLOCK_RE = re.compile(r"```([\w+-]*)[ \t]*\r?\n([\s\S]*?)```")
_FIRST_LINE_PATH_RE = re.compile(
    r"^[ \t]*(?:#|//|/\*|--)[ \t]*(?:File(?:\s+\d+)?:[ \t]*)?`?([A-Za-z0-9_.\-/]+\.[A-Za-z0-9_+-]+)`?[ \t]*(?:\*/)?[ \t]*$"
)

_LANG_TO_DEFAULT_FILE: dict[str, str] = {
    "python": "main.py",
    "py": "main.py",
    "javascript": "index.js",
    "js": "index.js",
    "typescript": "index.ts",
    "ts": "index.ts",
    "html": "index.html",
    "css": "styles.css",
    "json": "config.json",
    "bash": "run.sh",
    "sh": "run.sh",
}


def _extract_markdown_code_files(raw_response: str, allow_single_fallback: bool = True) -> list[dict[str, str]]:
    """Fallback parser for local LLMs that emit Markdown file headers or comment-labeled code fences."""
    files: list[dict[str, str]] = []
    seen: set[str] = set()
    for raw_path, content in _MD_FILE_FENCE_RE.findall(raw_response):
        try:
            safe_path = sanitize_relative_path(raw_path)
        except ValueError:
            continue
        if safe_path in seen:
            continue
        seen.add(safe_path)
        files.append({"path": safe_path, "content": content.rstrip("\r\n")})

    if files:
        return files

    # Also detect fences whose first comment line names the file, e.g. "# utils.py" or "// main.ts"
    for _lang, block_body in _FENCE_BLOCK_RE.findall(raw_response):
        body_lines = block_body.splitlines()
        if not body_lines:
            continue
        m = _FIRST_LINE_PATH_RE.match(body_lines[0])
        if m:
            try:
                safe_path = sanitize_relative_path(m.group(1))
            except ValueError:
                continue
            if safe_path in seen:
                continue
            seen.add(safe_path)
            cleaned_body = "\n".join(body_lines[1:]).lstrip("\r\n").rstrip("\r\n")
            if cleaned_body or len(body_lines) == 1:
                files.append({"path": safe_path, "content": cleaned_body or block_body.rstrip("\r\n")})

    if files:
        return files

    if not allow_single_fallback:
        return []

    single = re.search(r"```([\w+-]*)[ \t]*\r?\n([\s\S]*?)```", raw_response)
    if single and single.group(2).strip():
        lang = single.group(1).strip().lower()
        default_name = _LANG_TO_DEFAULT_FILE.get(lang, "main.py")
        return [{"path": default_name, "content": single.group(2).rstrip("\r\n")}]
    return []


def extract_multifile_manifest(raw_response: str) -> dict[str, Any] | None:
    """Extracts a multi-file manifest from general/fix/refactor responses containing >=2 files or PRISM_FILE blocks."""
    text = raw_response.strip()
    if not text:
        return None
    if FILE_BLOCK_RE.search(text):
        try:
            return parse_scaffold_manifest(text)
        except ValueError:
            return None

    md_files = _extract_markdown_code_files(text, allow_single_fallback=False)
    if len(md_files) >= 2:
        return {
            "project_name": "prism-multifile-edit",
            "setup_commands": _infer_setup_commands(md_files),
            "run_command": _infer_run_command(md_files),
            "files": md_files,
        }
    return None


def _infer_setup_commands(files: list[dict[str, str]]) -> list[str]:
    paths = {f["path"] for f in files}
    cmds: list[str] = []
    if "requirements.txt" in paths:
        cmds.append("pip install -r requirements.txt")
    elif "package.json" in paths:
        cmds.append("npm install")
    return cmds


def _infer_run_command(files: list[dict[str, str]]) -> str:
    """Infers a reasonable entrypoint command when the LLM omits run_command."""
    paths = [f["path"] for f in files]
    path_set = set(paths)
    combined_content = "\n".join(f["content"] for f in files).lower()

    if "package.json" in path_set:
        return "npm start"
    if "manage.py" in path_set:
        return "python manage.py runserver"

    for candidate in ("main.py", "app.py", "src/main.py", "app/main.py", "run.py"):
        if candidate in path_set:
            if "fastapi" in combined_content or "uvicorn" in combined_content:
                module_path = candidate[:-3].replace("/", ".")
                return f"uvicorn {module_path}:app --reload"
            return f"python {candidate}"

    for p in paths:
        if p.endswith(".py") and not posixpath.basename(p).startswith("test_") and posixpath.basename(p) != "conftest.py":
            return f"python {p}"

    return ""


def parse_scaffold_manifest(raw_response: str) -> dict[str, Any]:
    """Extracts, validates, and sanitizes a 0-to-1 project scaffold from delimiter blocks or JSON."""
    text = raw_response.strip()

    file_matches = FILE_BLOCK_RE.findall(text)
    if file_matches:
        project_name = "prism-scaffold-app"
        setup_commands: list[str] = []
        run_command = ""

        meta_match = META_BLOCK_RE.search(text)
        if meta_match:
            for line in meta_match.group(1).splitlines():
                if ":" not in line:
                    continue
                key, val = line.split(":", 1)
                key = key.strip().lower()
                val = val.strip()
                if key == "project_name" and val:
                    project_name = val
                elif key == "setup_commands" and val and val.lower() != "none":
                    setup_commands = [c.strip() for c in val.split("&&") if c.strip()]
                elif key in ("run_command", "entrypoint") and val and val.lower() != "none":
                    run_command = val

        sanitized_files: list[dict[str, str]] = []
        seen_paths: set[str] = set()
        for raw_path, content in file_matches:
            safe_path = sanitize_relative_path(raw_path)
            if safe_path in seen_paths:
                continue
            seen_paths.add(safe_path)
            cleaned_content = content.strip("\r\n")
            inner_fence = re.match(
                r"^\s*```[\w+-]*[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$",
                cleaned_content,
            )
            if inner_fence:
                cleaned_content = inner_fence.group(1).strip("\r\n")
            for quote_tok in ('"""', "'''"):
                if (
                    cleaned_content.startswith(quote_tok)
                    and cleaned_content.endswith(quote_tok)
                    and len(cleaned_content) > 6
                ):
                    inner_q = cleaned_content[3:-3].strip("\r\n")
                    if quote_tok not in inner_q:
                        cleaned_content = inner_q
                    break
            sanitized_files.append({"path": safe_path, "content": cleaned_content})

        if not sanitized_files:
            raise ValueError("No valid files found inside <<<PRISM_FILE>>> blocks.")

        return {
            "project_name": project_name,
            "setup_commands": setup_commands,
            "run_command": run_command or _infer_run_command(sanitized_files),
            "files": sanitized_files,
        }

    fence_match = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, flags=re.DOTALL)
    if fence_match:
        text = fence_match.group(1)
    else:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1 and end > start:
            text = text[start : end + 1]

    try:
        data = json.loads(text, strict=False)
    except json.JSONDecodeError as exc:
        markdown_files = _extract_markdown_code_files(raw_response)
        if markdown_files:
            return {
                "project_name": "prism-scaffold-app",
                "setup_commands": _infer_setup_commands(markdown_files),
                "run_command": _infer_run_command(markdown_files),
                "files": markdown_files,
            }
        raise ValueError(f"Invalid scaffold manifest: {exc}") from exc

    if not isinstance(data, dict):
        raise ValueError("Scaffold manifest root must be a JSON object.")

    raw_files = data.get("files")
    if not isinstance(raw_files, list) or len(raw_files) == 0:
        raise ValueError("Scaffold manifest must contain a non-empty 'files' list.")

    sanitized_files = []
    seen_paths = set()
    for entry in raw_files:
        if not isinstance(entry, dict) or "path" not in entry or "content" not in entry:
            raise ValueError("Each file entry must contain 'path' and 'content' keys.")
        safe_path = sanitize_relative_path(str(entry["path"]))
        if safe_path in seen_paths:
            continue
        seen_paths.add(safe_path)
        sanitized_files.append({"path": safe_path, "content": str(entry["content"])})

    setup_cmds = data.get("setup_commands") or []
    if not isinstance(setup_cmds, list):
        setup_cmds = [str(setup_cmds)]

    raw_run_cmd = str(data.get("run_command") or data.get("entrypoint") or "").strip()
    return {
        "project_name": str(data.get("project_name") or "prism-scaffold-app").strip(),
        "setup_commands": [str(cmd).strip() for cmd in setup_cmds if str(cmd).strip()],
        "run_command": raw_run_cmd or _infer_run_command(sanitized_files),
        "files": sanitized_files,
    }
