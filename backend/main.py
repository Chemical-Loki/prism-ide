import ast
import hashlib
import os
import re
import time
import uuid
import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from ast_slicer import _get_parsed_buffer, count_tokens, slice_code_context, slice_for_error_audit
from model_manager import (
    OLLAMA_BASE_URL,
    PULL_JOBS,
    QUANT_MULTIPLIERS,
    SETUP_JOBS,
    build_recommended_catalog,
    call_direct_api,
    delete_ollama_model,
    detect_api_provider,
    ensure_ollama_running_sync,
    get_system_specs,
    list_ollama_models,
    start_ollama_pull,
    start_ollama_setup,
    uninstall_ollama,
)
from prompt_builder import build_assembled_prompt, build_scaffold_prompt
from scaffold_parser import extract_multifile_manifest, extract_terminal_commands, parse_scaffold_manifest
from semantic_cache import SemanticPromptCache

app = FastAPI(title="PrismIDE Local Orchestrator", version="0.5.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_private_network_access_header(request, call_next):
    response = await call_next(request)
    response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response

cache = SemanticPromptCache()

PENDING_JOBS: dict[str, dict] = {}
COMPLETED_JOBS: dict[str, dict] = {}
AVAILABLE_GEMINI_MODELS: list[dict] = []
PENDING_NEW_CHAT_REQUESTS = 0

EXT_TO_LANG: dict[str, str] = {
    ".py": "python",
    ".js": "javascript",
    ".jsx": "javascript",
    ".ts": "typescript",
    ".tsx": "typescript",
    ".html": "html",
    ".css": "css",
    ".java": "java",
    ".cpp": "cpp",
    ".c": "c",
    ".go": "go",
    ".rs": "rust",
    ".cs": "csharp",
}


def _detect_language(filename: str, slice_mode: str = "") -> str:
    ext = os.path.splitext(filename)[1].lower()
    if ext in EXT_TO_LANG:
        return EXT_TO_LANG[ext]
    cleaned = slice_mode.replace("treesitter_", "").replace("skeleton_", "")
    return cleaned if cleaned and cleaned != "line_window" else "unknown"


_DEEP_INTENT_RE = re.compile(
    r"\b("
    r"race condition|deadlock|memory leak|concurren(?:t|cy)|thread[- ]?safe|async(?:io)?|"
    r"architect(?:ure)?|design pattern|state machine|security|vulnerabilit(?:y|ies)|"
    r"sql injection|xss|csrf|authenticat(?:e|ion)|authoriz(?:e|ation)|"
    r"optimi[sz]e|time complexity|big[- ]?o|bottleneck|profil(?:e|ing)|"
    r"cross[- ]?file|migration|schema|edge[- ]?cases?|root cause|stack trace|traceback|"
    r"refactor|rewrite|debug|fix"
    r")\b",
    re.IGNORECASE,
)

_TRIVIAL_INTENT_RE = re.compile(
    r"\b(rename|typo|docstring|comment|format|one[- ]?liner|summarize|tldr)\b",
    re.IGNORECASE,
)

_DEEP_MODEL_PATTERNS = [
    re.compile(r"\bpro\b", re.I),
    re.compile(r"\bthinking\b", re.I),
    re.compile(r"\bdeep\b", re.I),
    re.compile(r"\breasoning\b", re.I),
    re.compile(r"\bcarbon\b", re.I),
    re.compile(r"\bultra\b", re.I),
    re.compile(r"\bneon\b", re.I),
]

_BALANCED_MODEL_PATTERNS = [
    re.compile(r"\bneon\b", re.I),
    re.compile(r"\bpro\b", re.I),
    re.compile(r"\bthinking\b", re.I),
    re.compile(r"\bhydrogen\b", re.I),
    re.compile(r"\bflash\b", re.I),
    re.compile(r"\bauto\b", re.I),
]

_FAST_MODEL_PATTERNS = [
    re.compile(r"\bflash[- ]?lite\b", re.I),
    re.compile(r"\bfast\b", re.I),
    re.compile(r"\bflash\b", re.I),
    re.compile(r"\bhydrogen\b", re.I),
    re.compile(r"\blite\b", re.I),
    re.compile(r"\bmini\b", re.I),
    re.compile(r"\bauto\b", re.I),
]


def score_prompt_complexity(
    task_type: str,
    sliced_tokens: int,
    has_traceback: bool,
    prompt: str = "",
    cross_file_count: int = 0,
) -> dict[str, object]:
    """Scores prompt + context complexity deterministically into fast / balanced / deep tiers."""
    score = 0
    reasons: list[str] = []
    normalized_task = (task_type or "general").lower()

    if normalized_task == "scaffold":
        score += 4
        reasons.append("scaffold_task")
    elif normalized_task == "fix_error":
        score += 3
        reasons.append("fix_error_task")
    elif normalized_task == "refactor":
        score += 2
        reasons.append("refactor_task")
    elif normalized_task == "write_tests":
        score += 1
        reasons.append("write_tests_task")

    if has_traceback:
        score += 2
        reasons.append("has_traceback")

    if cross_file_count > 0:
        score += 2
        reasons.append("cross_file_context")

    if sliced_tokens > 1800:
        score += 2
        reasons.append("large_slice")
    elif sliced_tokens > 900:
        score += 1
        reasons.append("medium_slice")

    prompt_clean = (prompt or "").strip()
    if prompt_clean:
        deep_hits = {m.group(0).lower() for m in _DEEP_INTENT_RE.finditer(prompt_clean)}
        if len(deep_hits) >= 2:
            score += 3
            reasons.append("multi_deep_signals")
        elif len(deep_hits) == 1:
            score += 2
            reasons.append("deep_intent_signal")

        if len(prompt_clean) > 280 or prompt_clean.count("\n") >= 3:
            score += 1
            reasons.append("detailed_prompt")

        if _TRIVIAL_INTENT_RE.search(prompt_clean) and not deep_hits and not has_traceback:
            score = max(0, score - 2)
            reasons.append("trivial_intent")

    if score >= 4:
        tier = "deep"
    elif score >= 2:
        tier = "balanced"
    else:
        tier = "fast"

    return {"tier": tier, "score": score, "reasons": reasons}


def select_dynamic_gemini_model(
    task_type: str,
    sliced_tokens: int,
    has_traceback: bool,
    prompt: str = "",
    cross_file_count: int = 0,
) -> str | None:
    enabled = [
        str(m["label"]).strip()
        for m in AVAILABLE_GEMINI_MODELS
        if m.get("enabled", True) and str(m.get("label", "")).strip()
    ]
    if not enabled:
        return None

    complexity = score_prompt_complexity(
        task_type=task_type,
        sliced_tokens=sliced_tokens,
        has_traceback=has_traceback,
        prompt=prompt,
        cross_file_count=cross_file_count,
    )
    tier = complexity["tier"]

    if tier == "deep":
        pattern_groups = [_DEEP_MODEL_PATTERNS, _BALANCED_MODEL_PATTERNS]
    elif tier == "balanced":
        pattern_groups = [_BALANCED_MODEL_PATTERNS, _DEEP_MODEL_PATTERNS, _FAST_MODEL_PATTERNS]
    else:
        pattern_groups = [_FAST_MODEL_PATTERNS, _BALANCED_MODEL_PATTERNS]

    for patterns in pattern_groups:
        for pat in patterns:
            for label in enabled:
                if pat.search(label):
                    return label

    return enabled[0]


class SliceRequest(BaseModel):
    code: str
    line: int | None = None
    filename: str = "file.py"
    error_line: int | None = None
    selection_start: int | None = None
    selection_end: int | None = None
    min_slice_tokens: int = 600
    include_sibling_stubs: bool = True
    max_sibling_stubs: int = 25
    audit_mode: bool = False
    base_dir: str | None = None


class QueryRequest(SliceRequest):
    prompt: str
    task_type: str = "general"  # general | explain | fix_error | refactor | write_tests | scaffold
    workspace_root: str | None = None
    workspace_files: list[str] = []
    imported_files: list[dict] = []
    stderr_traceback: str | None = None
    preferred_provider: str | None = None
    offline_mode: bool = False
    force_refresh: bool = False
    similarity_threshold: float = 0.82


class StoreResponseRequest(BaseModel):
    prompt: str
    sliced_code: str
    ai_response: str
    provider: str = "gemini_web"
    task_type: str = "general"
    language: str | None = None
    filename: str | None = None
    target_symbol: str | None = None
    tokens_saved: int = 0


class BridgeCapabilitiesPayload(BaseModel):
    models: list[dict]  # [{"label": "Fast", "enabled": True}, ...]


class DispatchRequest(BaseModel):
    prompt: str
    sliced_code: str
    assembled_prompt: str
    provider: str = "gemini_web"  # gemini_web | ollama_local | api_direct
    task_type: str = "general"
    language: str = "python"
    target_symbol: str | None = None
    tokens_saved: int = 0
    sliced_tokens: int = 0
    ollama_model: str = "qwen2.5-coder:7b"
    api_key: str | None = None


class ModelPullRequest(BaseModel):
    model: str


class ApiKeyDetectRequest(BaseModel):
    api_key: str


class JobResultPayload(BaseModel):
    job_id: str
    ai_response: str = ""
    provider: str = "gemini_web"
    error: str | None = None


class CacheInvalidateRequest(BaseModel):
    prompt: str
    sliced_code: str = ""
    task_type: str = "general"


@app.get("/health", operation_id="health_check")
def health_check():
    return {
        "status": "ok",
        "service": "prism-orchestrator",
        "version": "0.5.0",
        "discovered_gemini_models": AVAILABLE_GEMINI_MODELS,
    }


_VALID_GEMINI_LABEL_RE = re.compile(
    r"\b(?:gemini|flash|pro|thinking|fast|deep|auto|reasoning|experimental|hydrogen|carbon|neon|\d+\.\d+)\b",
    re.IGNORECASE,
)


@app.post("/bridge/capabilities", operation_id="register_bridge_capabilities")
def register_bridge_capabilities(payload: BridgeCapabilitiesPayload):
    global AVAILABLE_GEMINI_MODELS
    filtered: list[dict] = []
    for m in payload.models:
        if not isinstance(m, dict):
            continue
        label = str(m.get("label") or "")
        if _VALID_GEMINI_LABEL_RE.search(label) and not re.search(
            r"\b(share|export|pin|rename|delete|drafts|modify)\b", label, re.IGNORECASE
        ):
            filtered.append(m)
    AVAILABLE_GEMINI_MODELS = filtered
    return {"status": "registered", "count": len(AVAILABLE_GEMINI_MODELS)}


@app.post("/bridge/new-chat", operation_id="request_bridge_new_chat")
def request_bridge_new_chat():
    global PENDING_NEW_CHAT_REQUESTS
    PENDING_NEW_CHAT_REQUESTS += 1
    return {"status": "queued", "pending": PENDING_NEW_CHAT_REQUESTS}


@app.post("/slice", operation_id="slice_code")
def slice_endpoint(req: SliceRequest):
    if req.audit_mode:
        return slice_for_error_audit(
            code=req.code,
            line=req.line,
            filename=req.filename,
            error_line=req.error_line,
            base_dir=req.base_dir,
        )
    return slice_code_context(
        code=req.code,
        line=req.line,
        filename=req.filename,
        error_line=req.error_line,
        selection_start=req.selection_start,
        selection_end=req.selection_end,
        min_slice_tokens=req.min_slice_tokens,
        include_sibling_stubs=req.include_sibling_stubs,
        max_sibling_stubs=req.max_sibling_stubs,
        base_dir=req.base_dir,
    )


def _find_syntax_error_in_code(code: str, filename: str) -> tuple[int, str] | None:
    if not code.strip():
        return None
    if filename.lower().endswith(".py"):
        try:
            ast.parse(code, filename=filename)
            return None
        except SyntaxError as exc:
            return (exc.lineno or 1, f"{type(exc).__name__}: {exc.msg} (line {exc.lineno or 1})")

    lang = _detect_language(filename)
    if lang == "unknown":
        return None
    _, _, tree = _get_parsed_buffer(code, lang)
    if tree is None or not tree.root_node.has_error:
        return None

    stack = [tree.root_node]
    while stack:
        node = stack.pop(0)
        if node.type == "ERROR" or node.is_missing:
            err_line = node.start_point[0] + 1
            return (err_line, f"SyntaxError near line {err_line}")
        stack.extend(node.children)
    return (1, "SyntaxError detected in file")


def _discover_local_imports_from_disk(code: str, base_dir: str | None) -> list[dict[str, str]]:
    if not base_dir or not os.path.isdir(base_dir):
        return []
    found: list[dict[str, str]] = []
    seen: set[str] = set()
    for line in code.splitlines():
        m = re.match(r"^\s*(?:from\s+\.?([a-zA-Z0-9_.]+)\s+import|import\s+([a-zA-Z0-9_.]+))", line)
        if not m:
            continue
        mod = (m.group(1) or m.group(2) or "").strip()
        if not mod:
            continue
        rel = mod.replace(".", os.sep)
        for cand in (os.path.join(base_dir, f"{rel}.py"), os.path.join(base_dir, rel, "__init__.py")):
            abs_cand = os.path.abspath(cand)
            if abs_cand not in seen and os.path.isfile(abs_cand):
                seen.add(abs_cand)
                try:
                    with open(abs_cand, "r", encoding="utf-8", errors="ignore") as f:
                        found.append({"filename": abs_cand, "code": f.read()})
                except OSError:
                    pass
    return found


def _collect_related_slices_for_prompt(
    req: QueryRequest,
    target_filename: str,
) -> list[dict]:
    """Slices up to 4 related/mentioned workspace files so a single prompt gets full cross-file context."""
    root_dir = req.workspace_root or req.base_dir
    target_abs = os.path.abspath(target_filename) if target_filename else ""
    candidates: list[dict[str, str]] = []
    seen_paths: set[str] = set()

    def _add_candidate(raw_path: str, code_text: str) -> None:
        if not raw_path or not code_text.strip() or len(candidates) >= 4:
            return
        norm_key = os.path.abspath(raw_path) if os.path.isabs(raw_path) else raw_path.replace("\\", "/")
        if norm_key == target_abs or raw_path == target_filename or norm_key in seen_paths:
            return
        seen_paths.add(norm_key)
        candidates.append({"filename": raw_path, "code": code_text})

    for imp in req.imported_files or []:
        _add_candidate(str(imp.get("filename") or ""), str(imp.get("code") or ""))

    if len(candidates) < 4 and root_dir and os.path.isdir(root_dir):
        prompt_lower = (req.prompt or "").lower()
        for rel_wf in req.workspace_files or []:
            if len(candidates) >= 4:
                break
            rel_norm = str(rel_wf).replace("\\", "/")
            base_lower = os.path.basename(rel_norm).lower()
            if rel_norm.lower() in prompt_lower or (len(base_lower) >= 4 and base_lower in prompt_lower):
                disk_path = os.path.join(root_dir, rel_norm)
                if os.path.isfile(disk_path):
                    try:
                        with open(disk_path, "r", encoding="utf-8", errors="ignore") as f:
                            _add_candidate(disk_path, f.read())
                    except OSError:
                        pass

        if len(candidates) < 4 and req.code:
            for imp in _discover_local_imports_from_disk(req.code, req.base_dir or root_dir):
                _add_candidate(str(imp.get("filename") or ""), str(imp.get("code") or ""))

    sliced_related: list[dict] = []
    for item in candidates[:4]:
        fpath = item["filename"]
        if root_dir and os.path.isabs(fpath):
            try:
                display_name = os.path.relpath(fpath, root_dir).replace("\\", "/")
            except ValueError:
                display_name = os.path.basename(fpath)
        else:
            display_name = fpath.replace("\\", "/")

        sliced_rel = slice_code_context(
            code=item["code"],
            line=None,
            filename=fpath,
            min_slice_tokens=900,
            include_sibling_stubs=True,
            max_sibling_stubs=15,
            base_dir=os.path.dirname(os.path.abspath(fpath)) if os.path.isabs(fpath) else root_dir,
        )
        sliced_related.append(
            {
                "filename": fpath,
                "display_name": display_name,
                "target_symbol": sliced_rel.get("target_symbol") or "FILE_SCOPE",
                "mode": sliced_rel.get("mode") or "slice",
                "sliced_code": sliced_rel.get("sliced_code") or "",
            }
        )
    return sliced_related


_TERMINAL_ONLY_PROMPT_RE = re.compile(
    r"\b(install|pip|venv|virtual\s+env(?:ironment)?|pytest|uvicorn|npm|yarn|pnpm|git|run\s+|execute\s+|terminal|shell|command)\b",
    re.I,
)
_SCAFFOLD_INTENT_RE = re.compile(
    r"\b(create|build|scaffold|generate|bootstrap|make\s+a\s+new|project|app|website|api)\b",
    re.I,
)


@app.post("/query", operation_id="query_orchestrator")
def query_orchestrator(req: QueryRequest):
    looks_terminal_only = bool(
        _TERMINAL_ONLY_PROMPT_RE.search(req.prompt)
        and not _SCAFFOLD_INTENT_RE.search(req.prompt)
    )
    is_scaffold = (
        req.task_type.lower() == "scaffold"
        or (not req.code.strip() and len(req.workspace_files) == 0 and not looks_terminal_only)
    )

    if is_scaffold:
        assembly = build_scaffold_prompt(
            user_prompt=req.prompt,
            workspace_files=req.workspace_files,
            preferred_provider=req.preferred_provider,
            offline_mode=req.offline_mode,
        )
        assembly["complexity"] = score_prompt_complexity(
            task_type="scaffold",
            sliced_tokens=1500,
            has_traceback=False,
            prompt=req.prompt,
        )
        assembly["target_gemini_model"] = select_dynamic_gemini_model(
            task_type="scaffold",
            sliced_tokens=1500,
            has_traceback=False,
            prompt=req.prompt,
        )
        return {
            "dispatch_to_ai": True,
            "is_scaffold": True,
            "target_filename": req.filename,
            "slice": {
                "mode": "project_scaffold",
                "target_symbol": "PROJECT_SCAFFOLD",
                "original_tokens": 0,
                "sliced_tokens": len(assembly["assembled_prompt"]) // 4,
                "tokens_saved": 0,
                "reduction_pct": 0.0,
                "sliced_code": "",
            },
            "cache": {"cache_hit": False},
            "assembly": assembly,
            "response": None,
        }

    # 0. Cross-file syntax/import error resolution when fixing without an explicit error_line
    target_req = req
    target_filename = req.filename
    effective_traceback = req.stderr_traceback

    if req.task_type == "fix_error" and req.error_line is None:
        active_err = _find_syntax_error_in_code(req.code, req.filename)
        if active_err is not None:
            err_line, err_msg = active_err
            target_req = req.model_copy(update={"error_line": err_line, "audit_mode": True})
            if not effective_traceback:
                effective_traceback = f'File "{req.filename}", line {err_line}\n{err_msg}'
        else:
            candidates = list(req.imported_files or [])
            if not candidates and req.base_dir:
                candidates = _discover_local_imports_from_disk(req.code, req.base_dir)
            for imp in candidates:
                imp_name = str(imp.get("filename") or "")
                imp_code = str(imp.get("code") or "")
                if not imp_name or not imp_code.strip():
                    continue
                imp_err = _find_syntax_error_in_code(imp_code, imp_name)
                if imp_err is not None:
                    err_line, err_msg = imp_err
                    target_filename = imp_name
                    target_req = req.model_copy(
                        update={
                            "code": imp_code,
                            "filename": imp_name,
                            "line": err_line,
                            "error_line": err_line,
                            "selection_start": None,
                            "selection_end": None,
                            "audit_mode": True,
                            "base_dir": os.path.dirname(os.path.abspath(imp_name))
                            if os.path.isabs(imp_name)
                            else req.base_dir,
                        }
                    )
                    caller_note = f'Imported by "{os.path.basename(req.filename)}"\n'
                    tb = f'{caller_note}File "{imp_name}", line {err_line}\n{err_msg}'
                    effective_traceback = (
                        f"{effective_traceback.strip()}\n\n{tb}"
                        if effective_traceback and effective_traceback.strip()
                        else tb
                    )
                    break

    # 1. AST Context Slicing (<10ms) + related workspace files
    sliced = slice_endpoint(target_req)
    related_slices = _collect_related_slices_for_prompt(target_req, target_filename)
    lang = _detect_language(target_filename, sliced["mode"])

    # 2. Local SQLite + Semantic Vector Cache Check
    cache_lookup_code = sliced["sliced_code"]
    if related_slices:
        rel_sig = hashlib.blake2b(
            "\n".join(f"{r['display_name']}:{r['sliced_code']}" for r in related_slices).encode("utf-8"),
            digest_size=8,
        ).hexdigest()
        cache_lookup_code = f"{cache_lookup_code}\n#REL:{rel_sig}"
    if effective_traceback and effective_traceback.strip():
        tb_sig = hashlib.blake2b(effective_traceback.strip().encode("utf-8"), digest_size=8).hexdigest()
        cache_lookup_code = f"{cache_lookup_code}\n#TB:{tb_sig}"

    if not target_req.force_refresh:
        cached = cache.lookup(
            prompt=target_req.prompt,
            sliced_code=cache_lookup_code,
            task_type=target_req.task_type,
            language=lang,
            similarity_threshold=target_req.similarity_threshold,
        )
        if cached:
            effective_saved = int(cached.get("tokens_saved") or 0)
            if effective_saved <= 0:
                response_tokens = count_tokens(str(cached.get("ai_response") or ""))
                effective_saved = max(int(sliced.get("raw_tokens") or 0), response_tokens)
                if effective_saved > 0:
                    cache.record_token_savings("cache_hit", effective_saved)
            cached["effective_tokens_saved"] = effective_saved
            return {
                "dispatch_to_ai": False,
                "is_scaffold": False,
                "target_filename": target_filename,
                "related_files": [r["display_name"] for r in related_slices],
                "slice": sliced,
                "cache": cached,
                "assembly": None,
                "response": cached["ai_response"],
                "multi_file_manifest": extract_multifile_manifest(cached["ai_response"]),
                "terminal_commands": extract_terminal_commands(cached["ai_response"]),
            }

    # 3. Cache Miss -> Assemble Single-Shot Diff/Multi-File Prompt & Select Provider/Model
    assembly = build_assembled_prompt(
        user_prompt=target_req.prompt,
        sliced_payload=sliced,
        filename=target_filename,
        task_type=target_req.task_type,
        stderr_traceback=effective_traceback,
        preferred_provider=target_req.preferred_provider,
        offline_mode=target_req.offline_mode,
        workspace_files=target_req.workspace_files,
        related_files=related_slices,
    )
    has_tb = bool(effective_traceback and effective_traceback.strip())
    cross_count = len(assembly.get("cross_file_frames") or []) + max(
        len(related_slices), len(req.imported_files or [])
    )
    assembly["complexity"] = score_prompt_complexity(
        task_type=target_req.task_type,
        sliced_tokens=int(sliced.get("sliced_tokens", 0)),
        has_traceback=has_tb,
        prompt=target_req.prompt,
        cross_file_count=cross_count,
    )
    assembly["target_gemini_model"] = select_dynamic_gemini_model(
        task_type=target_req.task_type,
        sliced_tokens=int(sliced.get("sliced_tokens", 0)),
        has_traceback=has_tb,
        prompt=target_req.prompt,
        cross_file_count=cross_count,
    )

    return {
        "dispatch_to_ai": True,
        "is_scaffold": False,
        "target_filename": target_filename,
        "related_files": [r["display_name"] for r in related_slices],
        "slice": sliced,
        "cache": {"cache_hit": False},
        "assembly": assembly,
        "response": None,
    }


@app.post("/cache/store", operation_id="store_cached_response")
def store_cached_response(req: StoreResponseRequest):
    resolved_lang = req.language or (
        _detect_language(req.filename) if req.filename else "python"
    )
    cache.store(
        prompt=req.prompt,
        sliced_code=req.sliced_code,
        ai_response=req.ai_response,
        provider=req.provider,
        task_type=req.task_type,
        language=resolved_lang,
        target_symbol=req.target_symbol,
        tokens_saved=req.tokens_saved,
    )
    return {"status": "stored"}


@app.get("/cache/stats", operation_id="cache_stats")
def cache_stats():
    return cache.stats()


@app.get("/cache/recent", operation_id="cache_recent")
def cache_recent(limit: int = 10):
    return {"entries": cache.recent(limit=limit)}


@app.delete("/cache/clear", operation_id="cache_clear")
def cache_clear(include_ledger: bool = False):
    return cache.clear(include_ledger=include_ledger)


@app.post("/cache/invalidate", operation_id="cache_invalidate_entry")
def cache_invalidate(req: CacheInvalidateRequest):
    removed = cache.invalidate(req.prompt, req.sliced_code, req.task_type)
    return {"removed": removed}


@app.get("/models/overview", operation_id="models_overview")
def models_overview(quant: str = "q4_K_M"):
    specs = get_system_specs()
    ollama = list_ollama_models()
    recommended = build_recommended_catalog(specs, quant=quant)
    return {
        "specs": specs,
        "quant_options": QUANT_MULTIPLIERS,
        "ollama_installed": ollama["ollama_installed"],
        "ollama_managed_by_prismide": ollama["ollama_managed_by_prismide"],
        "ollama_running": ollama["ollama_running"],
        "installed_models": ollama["models"],
        "recommended_models": recommended,
    }


@app.post("/models/ollama/setup", operation_id="setup_ollama_runtime")
def setup_ollama_runtime():
    return start_ollama_setup()


@app.get("/models/ollama/setup/status/{job_id}", operation_id="setup_ollama_status")
def setup_ollama_status(job_id: str):
    job = SETUP_JOBS.get(job_id)
    if not job:
        return {"status": "not_found", "job_id": job_id}
    return job


@app.delete("/models/ollama/uninstall", operation_id="uninstall_ollama_runtime")
def uninstall_ollama_runtime(remove_models: bool = False):
    try:
        return uninstall_ollama(remove_models=remove_models)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Ollama uninstall failed: {exc}")


@app.post("/models/pull", operation_id="pull_local_model")
def pull_local_model(req: ModelPullRequest):
    try:
        return start_ollama_pull(req.model)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/models/pull/status/{job_id}", operation_id="pull_model_status")
def pull_model_status(job_id: str):
    job = PULL_JOBS.get(job_id)
    if not job:
        return {"status": "not_found", "job_id": job_id}
    return job


@app.delete("/models/delete", operation_id="delete_local_model")
def remove_local_model(model: str):
    try:
        return delete_ollama_model(model)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Could not delete model: {exc}")


@app.post("/apikey/detect", operation_id="detect_api_key_provider")
def detect_api_key_provider(req: ApiKeyDetectRequest):
    return detect_api_provider(req.api_key)


def _finalize_sync_dispatch(
    req: DispatchRequest, ai_text: str, resolved_provider: str, target_model: str
) -> dict:
    scaffold_manifest = None
    scaffold_error = None
    multi_file_manifest = None
    terminal_commands = extract_terminal_commands(ai_text)
    effective_saved = max(0, int(req.tokens_saved or 0))
    if req.task_type == "scaffold":
        try:
            scaffold_manifest = parse_scaffold_manifest(ai_text)
            effective_saved = sum(
                count_tokens(f["content"]) for f in scaffold_manifest["files"]
            )
            cache.record_token_savings("scaffold", effective_saved)
        except ValueError as exc:
            if not (terminal_commands and "<<<PRISM_FILE:" not in ai_text):
                scaffold_error = str(exc)
    else:
        multi_file_manifest = extract_multifile_manifest(ai_text)
        if effective_saved > 0:
            cache.record_token_savings("slice", effective_saved)

    job_id = str(uuid.uuid4())
    COMPLETED_JOBS[job_id] = {
        "job_id": job_id,
        "status": "completed",
        "ai_response": ai_text,
        "provider": resolved_provider,
        "target_model": target_model,
        "scaffold_manifest": scaffold_manifest,
        "multi_file_manifest": multi_file_manifest,
        "terminal_commands": terminal_commands,
        "scaffold_error": scaffold_error,
        "tokens_saved": effective_saved,
        "completed_at": time.time(),
    }
    if req.task_type != "scaffold":
        response_tokens = count_tokens(ai_text)
        cache_entry_tokens = max(
            effective_saved,
            max(0, int(req.sliced_tokens or 0)) + response_tokens,
        )
        cache.store(
            prompt=req.prompt,
            sliced_code=req.sliced_code,
            ai_response=ai_text,
            provider=resolved_provider,
            task_type=req.task_type,
            language=req.language,
            target_symbol=req.target_symbol,
            tokens_saved=cache_entry_tokens,
        )
    return {
        "status": "completed",
        "job_id": job_id,
        "provider": resolved_provider,
        "target_model": target_model,
        "ai_response": ai_text,
        "scaffold_manifest": scaffold_manifest,
        "multi_file_manifest": multi_file_manifest,
        "terminal_commands": terminal_commands,
        "scaffold_error": scaffold_error,
        "tokens_saved": effective_saved,
    }


@app.post("/dispatch/enqueue", operation_id="enqueue_dispatch_job")
def enqueue_dispatch_job(req: DispatchRequest):
    token_estimate = req.sliced_tokens or (len(req.sliced_code) // 4)
    has_tb = "STDERR TRACEBACK" in req.assembled_prompt
    cross_count = req.assembled_prompt.count("RELATED TRACEBACK FRAME:")
    complexity = score_prompt_complexity(
        task_type=req.task_type,
        sliced_tokens=token_estimate,
        has_traceback=has_tb,
        prompt=req.prompt,
        cross_file_count=cross_count,
    )

    if req.provider == "api_direct":
        if not req.api_key or not req.api_key.strip():
            raise HTTPException(status_code=400, detail="API key is required for api_direct provider.")
        try:
            ai_text, resolved_provider, target_model = call_direct_api(
                api_key=req.api_key,
                assembled_prompt=req.assembled_prompt,
                complexity_tier=str(complexity["tier"]),
            )
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Direct API error: {exc}")
        return _finalize_sync_dispatch(req, ai_text, resolved_provider, target_model)

    if req.provider == "ollama_local":
        if not ensure_ollama_running_sync():
            raise HTTPException(
                status_code=503,
                detail="Ollama is not installed or running. Open Models & Keys in PrismIDE to install/start Ollama, or switch to Gemini Web / API Key.",
            )
        selected_model = req.ollama_model
        installed_info = list_ollama_models()
        installed_names = [
            str(m.get("name"))
            for m in (installed_info.get("models") or [])
            if m.get("name") and "embed" not in str(m.get("name")).lower()
        ]
        if installed_names and selected_model not in installed_names:
            family_prefix = selected_model.split(":", 1)[0]
            family_match = next((n for n in installed_names if n.startswith(family_prefix)), None)
            selected_model = family_match or installed_names[0]
        try:
            resp = httpx.post(
                f"{OLLAMA_BASE_URL}/api/chat",
                json={
                    "model": selected_model,
                    "messages": [{"role": "user", "content": req.assembled_prompt}],
                    "stream": False,
                },
                timeout=httpx.Timeout(180.0, connect=10.0),
            )
            if resp.status_code == 404:
                raise HTTPException(
                    status_code=404,
                    detail=f"Local model '{selected_model}' is not downloaded in Ollama yet. Open Models & Keys and install or select an installed model.",
                )
            resp.raise_for_status()
            ai_text = resp.json()["message"]["content"]
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Ollama local error: {exc}")
        return _finalize_sync_dispatch(req, ai_text, "ollama_local", selected_model)

    # Default: Queue job for the Gemini Chrome extension bridge
    target_model = select_dynamic_gemini_model(
        task_type=req.task_type,
        sliced_tokens=token_estimate,
        has_traceback=has_tb,
        prompt=req.prompt,
        cross_file_count=cross_count,
    )

    job_id = str(uuid.uuid4())
    PENDING_JOBS[job_id] = {
        "job_id": job_id,
        "provider": "gemini_web",
        "target_model": target_model,
        "complexity_tier": complexity["tier"],
        "assembled_prompt": req.assembled_prompt,
        "raw_prompt": req.prompt,
        "sliced_code": req.sliced_code,
        "task_type": req.task_type,
        "language": req.language,
        "target_symbol": req.target_symbol,
        "tokens_saved": req.tokens_saved,
        "sliced_tokens": req.sliced_tokens,
        "created_at": time.time(),
    }
    return {
        "status": "queued",
        "job_id": job_id,
        "provider": "gemini_web",
        "target_model": target_model,
        "complexity": complexity,
    }


@app.get("/dispatch/next", operation_id="poll_next_job")
def poll_next_job():
    global PENDING_NEW_CHAT_REQUESTS
    new_chat = False
    if PENDING_NEW_CHAT_REQUESTS > 0:
        PENDING_NEW_CHAT_REQUESTS -= 1
        new_chat = True

    for job_id in list(PENDING_JOBS.keys()):
        job = PENDING_JOBS.pop(job_id)
        COMPLETED_JOBS[job_id] = {**job, "status": "in_progress"}
        return {"has_job": True, "job": job, "new_chat": new_chat}
    return {"has_job": False, "job": None, "new_chat": new_chat}


@app.post("/dispatch/result", operation_id="submit_job_result")
def submit_job_result(res: JobResultPayload):
    job_meta = COMPLETED_JOBS.get(res.job_id, {})
    if res.error:
        COMPLETED_JOBS[res.job_id] = {
            **job_meta,
            "status": "failed",
            "error": res.error,
            "ai_response": res.ai_response,
            "provider": res.provider,
            "completed_at": time.time(),
        }
        return {"status": "failed", "job_id": res.job_id, "error": res.error}

    scaffold_manifest = None
    scaffold_error = None
    multi_file_manifest = None
    terminal_commands = extract_terminal_commands(res.ai_response)

    if job_meta.get("task_type") == "scaffold":
        try:
            scaffold_manifest = parse_scaffold_manifest(res.ai_response)
        except ValueError as exc:
            if not (terminal_commands and "<<<PRISM_FILE:" not in res.ai_response):
                scaffold_error = str(exc)
    else:
        multi_file_manifest = extract_multifile_manifest(res.ai_response)

    effective_saved = int(job_meta.get("tokens_saved", 0) or 0)
    if job_meta.get("task_type") == "scaffold" and scaffold_manifest:
        effective_saved = sum(
            count_tokens(f["content"]) for f in scaffold_manifest["files"]
        )
        cache.record_token_savings("scaffold", effective_saved)
    elif job_meta.get("task_type") != "scaffold" and effective_saved > 0:
        cache.record_token_savings("slice", effective_saved)

    COMPLETED_JOBS[res.job_id] = {
        **job_meta,
        "status": "completed",
        "ai_response": res.ai_response,
        "provider": res.provider,
        "scaffold_manifest": scaffold_manifest,
        "multi_file_manifest": multi_file_manifest,
        "terminal_commands": terminal_commands,
        "scaffold_error": scaffold_error,
        "tokens_saved": effective_saved,
        "completed_at": time.time(),
    }

    if (
        job_meta.get("task_type") != "scaffold"
        and "raw_prompt" in job_meta
        and "sliced_code" in job_meta
    ):
        response_tokens = count_tokens(res.ai_response)
        cache_entry_tokens = max(
            int(job_meta.get("tokens_saved", 0) or 0),
            max(0, int(job_meta.get("sliced_tokens", 0) or 0)) + response_tokens,
        )
        cache.store(
            prompt=job_meta["raw_prompt"],
            sliced_code=job_meta["sliced_code"],
            ai_response=res.ai_response,
            provider=res.provider,
            task_type=job_meta.get("task_type", "general"),
            language=job_meta.get("language", "python"),
            target_symbol=job_meta.get("target_symbol"),
            tokens_saved=cache_entry_tokens,
        )
    return {
        "status": "recorded",
        "job_id": res.job_id,
        "has_scaffold": scaffold_manifest is not None,
    }


@app.get("/dispatch/status/{job_id}", operation_id="get_job_status")
def get_job_status(job_id: str):
    if job_id in COMPLETED_JOBS:
        return COMPLETED_JOBS[job_id]
    if job_id in PENDING_JOBS:
        return {"status": "queued", "job_id": job_id}
    return {"status": "not_found", "job_id": job_id}


@app.post("/dispatch/cancel/{job_id}", operation_id="cancel_dispatch_job")
def cancel_dispatch_job(job_id: str):
    existed_pending = PENDING_JOBS.pop(job_id, None) is not None
    existing_done = COMPLETED_JOBS.get(job_id)
    if existing_done:
        COMPLETED_JOBS[job_id] = {**existing_done, "status": "cancelled"}
    elif existed_pending:
        COMPLETED_JOBS[job_id] = {"job_id": job_id, "status": "cancelled"}
    return {"status": "cancelled", "job_id": job_id, "was_pending": existed_pending}