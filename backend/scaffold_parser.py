import json
import posixpath
import re
from typing import Any


def sanitize_relative_path(raw_path: str) -> str:
    """Normalizes a relative file path and blocks path traversal or absolute paths."""
    cleaned = raw_path.strip().replace("\\", "/")
    if not cleaned or cleaned.startswith("/") or re.match(r"^[A-Za-z]:", cleaned):
        raise ValueError(f"Unsafe or absolute file path rejected: {raw_path!r}")

    normalized = posixpath.normpath(cleaned)
    if normalized in (".", "..") or normalized.startswith("../"):
        raise ValueError(f"Path traversal rejected: {raw_path!r}")

    return normalized


def parse_scaffold_manifest(raw_response: str) -> dict[str, Any]:
    """Extracts, validates, and sanitizes a 0-to-1 project scaffold JSON manifest."""
    text = raw_response.strip()

    # Strip ```json ... ``` wrapper if present
    fence_match = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, flags=re.DOTALL)
    if fence_match:
        text = fence_match.group(1)
    else:
        # Fall back to outermost JSON object bounds
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1 and end > start:
            text = text[start : end + 1]

    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid scaffold JSON manifest: {exc}") from exc

    if not isinstance(data, dict):
        raise ValueError("Scaffold manifest root must be a JSON object.")

    raw_files = data.get("files")
    if not isinstance(raw_files, list) or len(raw_files) == 0:
        raise ValueError("Scaffold manifest must contain a non-empty 'files' list.")

    sanitized_files: list[dict[str, str]] = []
    seen_paths: set[str] = set()

    for entry in raw_files:
        if not isinstance(entry, dict) or "path" not in entry or "content" not in entry:
            raise ValueError("Each file entry must contain 'path' and 'content' keys.")

        safe_path = sanitize_relative_path(str(entry["path"]))
        if safe_path in seen_paths:
            continue
        seen_paths.add(safe_path)

        sanitized_files.append(
            {
                "path": safe_path,
                "content": str(entry["content"]),
            }
        )

    setup_commands = data.get("setup_commands") or []
    if not isinstance(setup_commands, list):
        setup_commands = [str(setup_commands)]

    return {
        "project_name": str(data.get("project_name") or "prism-scaffold-app").strip(),
        "setup_commands": [str(cmd).strip() for cmd in setup_commands if str(cmd).strip()],
        "files": sanitized_files,
    }