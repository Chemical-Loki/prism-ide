import os
import re
from typing import Any
from ast_slicer import slice_for_error_audit

# Add "scaffold" into TASK_DIRECTIVES:
TASK_DIRECTIVES: dict[str, str] = {
    "fix_error": (
        "Identify the root cause and return ONLY a single fenced code block containing the corrected function/class "
        "(or minimal unified diff). Preserve exact indentation and do not rewrite unrelated code."
    ),
    "refactor": (
        "Refactor the target symbol for clarity and performance. "
        "Return ONLY a single fenced code block with the updated function/class block and brief inline comments."
    ),
    "write_tests": (
        "Write focused unit tests covering edge cases for the target symbol. "
        "Return runnable test code only."
    ),
    "explain": (
        "Explain how the target symbol works concisely in bullet points, highlighting inputs, side effects, and edge cases."
    ),
    "scaffold": (
        "Generate a complete, runnable project structure using <<<PRISM_META>>> and <<<PRISM_FILE>>> blocks."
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
    workspace_files: list[str] | None = None,
    related_files: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Formats compressed AST slices, related workspace files, and stack traces into a single-shot LLM prompt."""
    normalized_task = task_type if task_type in TASK_DIRECTIVES else "general"
    directive = TASK_DIRECTIVES[normalized_task]
    if (
        normalized_task == "fix_error"
        and stderr_traceback
        and ("exit " in stderr_traceback.lower() or "command not found" in stderr_traceback.lower())
    ):
        directive = (
            "Diagnose the failing command/code. Return fixed code in a single fenced block "
            "OR corrected command(s) in <<<PRISM_CMD>>> ... <<<END_PRISM_CMD>>>."
        )
    target_symbol = sliced_payload.get("target_symbol") or "FILE_SCOPE"
    mode = sliced_payload.get("mode", "unknown")
    sliced_code = sliced_payload.get("sliced_code", "")
    sliced_tokens = int(sliced_payload.get("sliced_tokens", 0))

    raw_norm = (filename or "file.py").replace("\\", "/")
    parts = [p for p in raw_norm.split("/") if p]
    display_ctx = "/".join(parts[-2:]) if len(parts) >= 2 else (parts[0] if parts else "file.py")

    wants_code_change = bool(
        re.search(
            r"\b(add|feature|edit|modify|change|update|fix|refactor|rewrite|implement|insert|persist|keep|create|make|build|generate|write|connect|integrate)\b",
            user_prompt,
            re.I,
        )
    )
    wants_terminal = bool(
        re.search(
            r"\b(run|execute|terminal|shell|command|cli|install|setup|venv|virtual\s+env(?:ironment)?|requirements|dependencies|packages|pip\s+install|npm\s+install|pytest|uvicorn|npm\s+run|git\s+)\b",
            user_prompt,
            re.I,
        )
    )
    wants_multi_file = bool(
        re.search(
            r"\b(\d+|two|three|four|five|multiple|both|all|every|across|separate)\s+(?:files?|pages?|templates?|modules?)\b|imports?\s+the\s+other|\b(create|make|add|generate|write)\s+(?:a\s+)?(?:new\s+|separate\s+)?file\b",
            user_prompt,
            re.I,
        )
        or (related_files and len(related_files) > 0 and wants_code_change)
    )

    use_edit_format = bool(
        sliced_code.strip()
        and normalized_task in ("general", "fix_error", "refactor")
        and wants_code_change
        and (
            raw_norm.lower().endswith((".html", ".htm", ".css", ".jsx", ".tsx", ".vue", ".svelte"))
            or target_symbol in ("FILE_SCOPE", "FULL_FILE", "FILE_OUTLINE")
        )
    )
    if (use_edit_format or wants_multi_file) and normalized_task in ("general", "fix_error", "refactor"):
        if wants_multi_file:
            directive = (
                "Produce the COMPLETE solution across all needed workspace files and commands in THIS SINGLE RESPONSE "
                "using the provided AST contexts so no follow-up prompts are required."
            )
        elif normalized_task == "general":
            directive = "Apply the requested change completely in a single response using the provided AST code context."

    sections = [
        f"[TASK: {normalized_task.upper()}] {directive}",
        f"[CONTEXT: {display_ctx} | Symbol: {target_symbol} | Mode: {mode}]",
    ]
    if sliced_code.strip():
        sections.append(f"```\n{sliced_code}\n```")

    if workspace_files:
        file_list = ", ".join(workspace_files[:40])
        if len(workspace_files) > 40:
            file_list += f", ... (+{len(workspace_files) - 40} more)"
        sections.append(f"[WORKSPACE FILES] {file_list}")

    if related_files:
        for rel_item in related_files[:4]:
            rel_name = str(rel_item.get("display_name") or rel_item.get("filename") or "related_file")
            rel_sym = str(rel_item.get("target_symbol") or "FILE_SCOPE")
            rel_mode = str(rel_item.get("mode") or "slice")
            rel_code = str(rel_item.get("sliced_code") or "").strip()
            if rel_code:
                sections.append(
                    f"[RELATED FILE: {rel_name} | Symbol: {rel_sym} | Mode: {rel_mode}]\n```\n{rel_code}\n```"
                )

    if use_edit_format:
        sections.append(
            "[EDIT FORMAT] Do NOT output a bare partial snippet that omits existing code. "
            "For single-file edits to the active file, return EITHER a unified diff (```diff with @@ hunks) OR the COMPLETE updated file preserving all existing HTML/code."
        )

    if wants_multi_file or (workspace_files and wants_code_change and normalized_task != "explain"):
        sections.append(
            "[MULTI-FILE OUTPUT FORMAT]\n"
            "When creating new files, editing MORE than one file, or editing a workspace file OTHER than the active [CONTEXT] file, "
            "output EVERY modified/created file in this single response using exact relative workspace paths:\n"
            "<<<PRISM_FILE: relative/path.ext>>>\ncomplete updated file content (preserve existing code)\n<<<END_PRISM_FILE>>>"
        )

    if wants_terminal:
        sections.append(
            "[CMD FORMAT] Output runnable shell command(s) for the current OS inside <<<PRISM_CMD>>> wrapped in a ```bash code block (prevents $ variables from formatting as math), chaining stateful steps (cd, venv, source) with &&. If code edits are also needed, emit the <<<PRISM_FILE>>> / code block AND the <<<PRISM_CMD>>> block together in the same response."
        )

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
    """Builds a single-pass multi-file scaffold prompt using quote-safe delimiter blocks."""
    existing = ", ".join(workspace_files) if workspace_files else "EMPTY_WORKSPACE"

    assembled_prompt = (
        f"[TASK: SCAFFOLD_PROJECT] {TASK_DIRECTIVES['scaffold']}\n\n"
        f"[WORKSPACE STATE]: {existing}\n\n"
        "[STRICT OUTPUT FORMAT]\n"
        "Output ONLY the project metadata and file blocks using these exact delimiters inside a single ```text fenced block (no conversational commentary outside the block):\n\n"
        "```text\n"
        "<<<PRISM_META>>>\n"
        "project_name: your-project-name\n"
        "setup_commands: pip install -r requirements.txt\n"
        "run_command: python main.py\n"
        "<<<END_PRISM_META>>>\n\n"
        "<<<PRISM_FILE: path/to/file.ext>>>\n"
        "complete runnable file content here (preserve exact 4-space indentation)\n"
        "<<<END_PRISM_FILE>>>\n"
        "```\n\n"
        "[RULES]\n"
        "1. Output every requested file cleanly; include config/dependency files (e.g. requirements.txt, package.json) only if third-party packages are needed.\n"
        "2. Write complete, runnable implementations—never emit TODO placeholders, and if multiple files interact, use explicit import/from statements matching the filenames.\n"
        "3. Put a newline right after <<<PRISM_FILE: relative/path>>>, do NOT wrap file code in \"\"\" quotes, and end every file with <<<END_PRISM_FILE>>>.\n\n"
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