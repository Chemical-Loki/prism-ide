import ast
import os
import re
import time
import uuid
import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from ast_slicer import _get_parsed_buffer, count_tokens, slice_code_context, slice_for_error_audit
from prompt_builder import build_assembled_prompt, build_scaffold_prompt
from scaffold_parser import parse_scaffold_manifest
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


def select_dynamic_gemini_model(
    task_type: str, sliced_tokens: int, has_traceback: bool
) -> str | None:
    enabled = [m["label"] for m in AVAILABLE_GEMINI_MODELS if m.get("enabled", True)]
    if not enabled:
        return None

    needs_deep_reasoning = (
        task_type in ("fix_error", "refactor", "scaffold")
        or has_traceback
        or sliced_tokens > 1200
    )

    preferred_keywords = (
        ["pro", "thinking", "deep", "neon", "carbon"]
        if needs_deep_reasoning
        else ["fast", "flash", "auto", "hydrogen"]
    )

    for kw in preferred_keywords:
        for label in enabled:
            if kw in label.lower():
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
    provider: str = "gemini_web"  # gemini_web | ollama_local
    task_type: str = "general"
    language: str = "python"
    target_symbol: str | None = None
    tokens_saved: int = 0
    sliced_tokens: int = 0
    ollama_model: str = "qwen2.5-coder:7b"


class JobResultPayload(BaseModel):
    job_id: str
    ai_response: str
    provider: str = "gemini_web"


@app.get("/health", operation_id="health_check")
def health_check():
    return {
        "status": "ok",
        "service": "prism-orchestrator",
        "version": "0.5.0",
        "discovered_gemini_models": AVAILABLE_GEMINI_MODELS,
    }


@app.post("/bridge/capabilities", operation_id="register_bridge_capabilities")
def register_bridge_capabilities(payload: BridgeCapabilitiesPayload):
    global AVAILABLE_GEMINI_MODELS
    AVAILABLE_GEMINI_MODELS = payload.models
    return {"status": "registered", "count": len(AVAILABLE_GEMINI_MODELS)}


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


@app.post("/query", operation_id="query_orchestrator")
def query_orchestrator(req: QueryRequest):
    is_scaffold = (
        req.task_type.lower() == "scaffold"
        or (not req.code.strip() and len(req.workspace_files) == 0)
    )

    if is_scaffold:
        assembly = build_scaffold_prompt(
            user_prompt=req.prompt,
            workspace_files=req.workspace_files,
            preferred_provider=req.preferred_provider,
            offline_mode=req.offline_mode,
        )
        assembly["target_gemini_model"] = select_dynamic_gemini_model(
            task_type="scaffold",
            sliced_tokens=1500,
            has_traceback=False,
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

    # 1. AST Context Slicing (<10ms)
    sliced = slice_endpoint(target_req)
    lang = _detect_language(target_filename, sliced["mode"])

    # 2. Local SQLite + Semantic Vector Cache Check
    if not target_req.force_refresh:
        cached = cache.lookup(
            prompt=target_req.prompt,
            sliced_code=sliced["sliced_code"],
            task_type=target_req.task_type,
            language=lang,
            similarity_threshold=target_req.similarity_threshold,
        )
        if cached:
            effective_saved = int(cached.get("tokens_saved") or 0)
            if effective_saved == 0 and int(sliced.get("raw_tokens") or 0) > 0:
                effective_saved = int(sliced["raw_tokens"])
                cache.record_token_savings("cache_hit", effective_saved)
            cached["effective_tokens_saved"] = effective_saved
            return {
                "dispatch_to_ai": False,
                "is_scaffold": False,
                "target_filename": target_filename,
                "slice": sliced,
                "cache": cached,
                "assembly": None,
                "response": cached["ai_response"],
            }

    # 3. Cache Miss -> Assemble Diff-Oriented Prompt & Select Provider/Model
    assembly = build_assembled_prompt(
        user_prompt=target_req.prompt,
        sliced_payload=sliced,
        filename=target_filename,
        task_type=target_req.task_type,
        stderr_traceback=effective_traceback,
        preferred_provider=target_req.preferred_provider,
        offline_mode=target_req.offline_mode,
    )
    assembly["target_gemini_model"] = select_dynamic_gemini_model(
        task_type=target_req.task_type,
        sliced_tokens=int(sliced.get("sliced_tokens", 0)),
        has_traceback=bool(effective_traceback and effective_traceback.strip()),
    )

    return {
        "dispatch_to_ai": True,
        "is_scaffold": False,
        "target_filename": target_filename,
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


@app.post("/dispatch/enqueue", operation_id="enqueue_dispatch_job")
def enqueue_dispatch_job(req: DispatchRequest):
    # Optional offline local execution via Ollama (Qwen 7B)
    if req.provider == "ollama_local":
        try:
            resp = httpx.post(
                "http://127.0.0.1:11434/api/chat",
                json={
                    "model": req.ollama_model,
                    "messages": [{"role": "user", "content": req.assembled_prompt}],
                    "stream": False,
                },
                timeout=120.0,
            )
            resp.raise_for_status()
            ai_text = resp.json()["message"]["content"]
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Ollama local error: {exc}")

        scaffold_manifest = None
        scaffold_error = None
        effective_saved = max(0, int(req.tokens_saved or 0))
        if req.task_type == "scaffold":
            try:
                scaffold_manifest = parse_scaffold_manifest(ai_text)
                effective_saved = sum(
                    count_tokens(f["content"]) for f in scaffold_manifest["files"]
                )
                cache.record_token_savings("scaffold", effective_saved)
            except ValueError as exc:
                scaffold_error = str(exc)
        elif effective_saved > 0:
            cache.record_token_savings("slice", effective_saved)

        job_id = str(uuid.uuid4())
        COMPLETED_JOBS[job_id] = {
            "job_id": job_id,
            "status": "completed",
            "ai_response": ai_text,
            "provider": "ollama_local",
            "scaffold_manifest": scaffold_manifest,
            "scaffold_error": scaffold_error,
            "tokens_saved": effective_saved,
            "completed_at": time.time(),
        }
        if req.task_type != "scaffold":
            cache.store(
                prompt=req.prompt,
                sliced_code=req.sliced_code,
                ai_response=ai_text,
                provider="ollama_local",
                task_type=req.task_type,
                language=req.language,
                target_symbol=req.target_symbol,
                tokens_saved=effective_saved,
            )
        return {
            "status": "completed",
            "job_id": job_id,
            "provider": "ollama_local",
            "ai_response": ai_text,
            "scaffold_manifest": scaffold_manifest,
            "scaffold_error": scaffold_error,
            "tokens_saved": effective_saved,
        }

    # Default: Queue job for the Gemini Chrome extension bridge
    token_estimate = req.sliced_tokens or (len(req.sliced_code) // 4)
    target_model = select_dynamic_gemini_model(
        task_type=req.task_type,
        sliced_tokens=token_estimate,
        has_traceback="STDERR TRACEBACK" in req.assembled_prompt,
    )

    job_id = str(uuid.uuid4())
    PENDING_JOBS[job_id] = {
        "job_id": job_id,
        "provider": "gemini_web",
        "target_model": target_model,
        "assembled_prompt": req.assembled_prompt,
        "raw_prompt": req.prompt,
        "sliced_code": req.sliced_code,
        "task_type": req.task_type,
        "language": req.language,
        "target_symbol": req.target_symbol,
        "tokens_saved": req.tokens_saved,
        "created_at": time.time(),
    }
    return {
        "status": "queued",
        "job_id": job_id,
        "provider": "gemini_web",
        "target_model": target_model,
    }


@app.get("/dispatch/next", operation_id="poll_next_job")
def poll_next_job():
    for job_id in list(PENDING_JOBS.keys()):
        job = PENDING_JOBS.pop(job_id)
        COMPLETED_JOBS[job_id] = {**job, "status": "in_progress"}
        return {"has_job": True, "job": job}
    return {"has_job": False, "job": None}


@app.post("/dispatch/result", operation_id="submit_job_result")
def submit_job_result(res: JobResultPayload):
    job_meta = COMPLETED_JOBS.get(res.job_id, {})
    scaffold_manifest = None
    scaffold_error = None

    if job_meta.get("task_type") == "scaffold":
        try:
            scaffold_manifest = parse_scaffold_manifest(res.ai_response)
        except ValueError as exc:
            scaffold_error = str(exc)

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
        "scaffold_error": scaffold_error,
        "tokens_saved": effective_saved,
        "completed_at": time.time(),
    }

    if (
        job_meta.get("task_type") != "scaffold"
        and "raw_prompt" in job_meta
        and "sliced_code" in job_meta
    ):
        cache.store(
            prompt=job_meta["raw_prompt"],
            sliced_code=job_meta["sliced_code"],
            ai_response=res.ai_response,
            provider=res.provider,
            task_type=job_meta.get("task_type", "general"),
            language=job_meta.get("language", "python"),
            target_symbol=job_meta.get("target_symbol"),
            tokens_saved=job_meta.get("tokens_saved", 0),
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