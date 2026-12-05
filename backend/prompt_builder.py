import os
import re
from typing import Any
from ast_slicer import slice_code_context, slice_for_error_audit

# Add "scaffold" into TASK_DIRECTIVES:
TASK_DIRECTIVES: dict[str, str] = {
    "fix_error": (
        "Identify the root cause and return ONLY a minimal unified diff or corrected function block. "
        "Do not rewrite unrelated code or repeat boilerplate."
    ),
    "refactor": (
        "Refactor the target symbol for clarity and performance. "
        "Return ONLY the updated function/class block with brief inline rationale."
    ),
    "write_tests": (
        "Write focused unit tests covering edge cases for the target symbol. "
        "Return runnable test code only."
    ),
    "explain": (
        "Explain how the target symbol works concisely in bullet points, highlighting inputs, side effects, and edge cases."
    ),
    "scaffold": (
        "Generate a complete, runnable project structure as a strict JSON manifest."
    ),
    "general": (
        "Answer directly using the provided AST code context. Keep code snippets minimal and exact."
    ),
}

TRACEBACK_FRAME_RE = re.compile(r'File "([^"]+)", line (\d+), in (\S+)')


def recommend_provider(task_type: str, sliced_tokens: int, offline_mode: bool = False) -> str:
    """Routes tasks to the optimal provider based on complexity, token size, and offline preference."""
    if offline_mode:
        return "ollama_local"
    if task_type in ("fix_error", "refactor") and sliced_tokens <= 2500:
        return "claude_web"
    if task_type == "write_tests":
        return "chatgpt_web"
    return "gemini_web"


def extract_cross_file_traceback(stderr_text: str) -> list[dict[str, Any]]:
    """Extracts ordered stack frames (caller -> root-cause callee) from a Python traceback."""
    frames: list[dict[str, Any]] = []
    for match in TRACEBACK_FRAME_RE.finditer(stderr_text):
        filepath, line_str, func_name = match.groups()
        frames.append(
            {
                "filepath": filepath,
                "line": int(line_str),
                "function": func_name,
            }
        )
    return frames


def build_assembled_prompt(
    user_prompt: str,
    sliced_payload: dict[str, Any],
    filename: str = "file.py",
    task_type: str = "general",
    stderr_traceback: str | None = None,
    preferred_provider: str | None = None,
    offline_mode: bool = False,
) -> dict[str, Any]:
    """Formats compressed AST slices and optional stack traces into a minimal LLM prompt."""
    normalized_task = task_type if task_type in TASK_DIRECTIVES else "general"
    directive = TASK_DIRECTIVES[normalized_task]
    target_symbol = sliced_payload.get("target_symbol") or "FILE_SCOPE"
    mode = sliced_payload.get("mode", "unknown")
    sliced_code = sliced_payload.get("sliced_code", "")
    sliced_tokens = int(sliced_payload.get("sliced_tokens", 0))

    sections = [
        f"[TASK: {normalized_task.upper()}] {directive}",
        f"[CONTEXT: {os.path.basename(filename)} | Symbol: {target_symbol} | Mode: {mode}]",
        f"```\n{sliced_code}\n```",
    ]

    # Attach cross-file caller/callee context if a stderr traceback was supplied
    cross_file_frames: list[dict[str, Any]] = []
    if stderr_traceback and stderr_traceback.strip():
        frames = extract_cross_file_traceback(stderr_traceback)
        for frame in frames[-2:]:
            fpath = frame["filepath"]
            if os.path.isfile(fpath) and os.path.abspath(fpath) != os.path.abspath(filename):
                try:
                    with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                        caller_code = f.read()
                    caller_slice = slice_for_error_audit(
                        code=caller_code,
                        line=frame["line"],
                        filename=os.path.basename(fpath),
                        error_line=frame["line"],
                        base_dir=os.path.dirname(os.path.abspath(fpath)),
                    )
                    cross_file_frames.append(
                        {
                            "file": os.path.basename(fpath),
                            "line": frame["line"],
                            "symbol": caller_slice.get("target_symbol"),
                        }
                    )
                    sections.append(
                        f"[RELATED TRACEBACK FRAME: {os.path.basename(fpath)}:{frame['line']}]\n"
                        f"```\n{caller_slice['sliced_code']}\n```"
                    )
                except OSError:
                    pass

        sections.append(f"[STDERR TRACEBACK]\n```\n{stderr_traceback.strip()[-1200:]}\n```")

    sections.append(f"[USER REQUEST]\n{user_prompt.strip()}")
    assembled_prompt = "\n\n".join(sections)

    provider = preferred_provider or recommend_provider(
        task_type=normalized_task,
        sliced_tokens=sliced_tokens,
        offline_mode=offline_mode,
    )

    return {
        "assembled_prompt": assembled_prompt,
        "recommended_provider": provider,
        "task_type": normalized_task,
        "target_symbol": target_symbol,
        "cross_file_frames": cross_file_frames,
    }
def build_scaffold_prompt(
    user_prompt: str,
    workspace_files: list[str] | None = None,
    preferred_provider: str | None = None,
    offline_mode: bool = False,
) -> dict[str, Any]:
    """Builds a single-pass JSON manifest prompt for 0-to-1 project creation in empty/fresh folders."""
    existing = ", ".join(workspace_files) if workspace_files else "EMPTY_WORKSPACE"

    assembled_prompt = (
        f"[TASK: SCAFFOLD_PROJECT] {TASK_DIRECTIVES['scaffold']}\n\n"
        f"[WORKSPACE STATE]: {existing}\n\n"
        "[STRICT OUTPUT RULES]\n"
        "1. Return ONLY a valid JSON object matching this exact schema (no markdown fences, no commentary):\n"
        "{\n"
        '  "project_name": "string",\n'
        '  "setup_commands": ["pip install -r requirements.txt"],\n'
        '  "files": [\n'
        '    {"path": "relative/path/to/file.ext", "content": "complete runnable file content"}\n'
        "  ]\n"
        "}\n"
        "2. Include all required config/dependency files (requirements.txt, package.json, .gitignore, README.md) "
        "and clean, modular entrypoints.\n"
        "3. Write complete, runnable implementations—never emit TODO placeholders.\n\n"
        f"[USER REQUEST]\n{user_prompt.strip()}"
    )

    provider = (
        "ollama_local"
        if offline_mode
        else (preferred_provider or "gemini_web")
    )

    return {
        "assembled_prompt": assembled_prompt,
        "recommended_provider": provider,
        "task_type": "scaffold",
        "target_symbol": "PROJECT_SCAFFOLD",
        "cross_file_frames": [],
    }