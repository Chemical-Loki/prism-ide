import json
import posixpath
import re
from typing import Any

META_BLOCK_RE = re.compile(r"<<<PRISM_META>>>(.*?)<<<END_PRISM_META>>>", re.DOTALL)
FILE_BLOCK_RE = re.compile(
    r"<<<PRISM_FILE:\s*([^\n>]+?)\s*>>>\r?\n(.*?)<<<END_PRISM_FILE>>>",
    re.DOTALL,
)


def sanitize_relative_path(raw_path: str) -> str:
    """Normalizes a relative file path and blocks path traversal or absolute paths."""
    cleaned = raw_path.strip().strip("`\"'").replace("\\", "/")
    if not cleaned or cleaned.startswith("/") or re.match(r"^[A-Za-z]:", cleaned):
        raise ValueError(f"Unsafe or absolute file path rejected: {raw_path!r}")

    normalized = posixpath.normpath(cleaned)
    if normalized in (".", "..") or normalized.startswith("../"):
        raise ValueError(f"Path traversal rejected: {raw_path!r}")

    return normalized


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
            cleaned_content = content.rstrip("\r\n")
            inner_fence = re.match(
                r"^\s*```[\w+-]*[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$",
                cleaned_content,
            )
            if inner_fence:
                cleaned_content = inner_fence.group(1).rstrip("\r\n")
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
