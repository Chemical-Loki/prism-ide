import os
import time
import uuid
import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from ast_slicer import slice_code_context, slice_for_error_audit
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

    # 1. AST Context Slicing (<10ms)
    sliced = slice_endpoint(req)
    lang = _detect_language(req.filename, sliced["mode"])

    # 2. Local SQLite + Semantic Vector Cache Check
    if not req.force_refresh:
        cached = cache.lookup(
            prompt=req.prompt,
            sliced_code=sliced["sliced_code"],
            task_type=req.task_type,
            language=lang,
            similarity_threshold=req.similarity_threshold,
        )
        if cached:
            return {
                "dispatch_to_ai": False,
                "is_scaffold": False,
                "slice": sliced,
                "cache": cached,
                "assembly": None,
                "response": cached["ai_response"],
            }

    # 3. Cache Miss -> Assemble Diff-Oriented Prompt & Select Provider/Model
    assembly = build_assembled_prompt(
        user_prompt=req.prompt,
        sliced_payload=sliced,
        filename=req.filename,
        task_type=req.task_type,
        stderr_traceback=req.stderr_traceback,
        preferred_provider=req.preferred_provider,
        offline_mode=req.offline_mode,
    )
    assembly["target_gemini_model"] = select_dynamic_gemini_model(
        task_type=req.task_type,
        sliced_tokens=int(sliced.get("sliced_tokens", 0)),
        has_traceback=bool(req.stderr_traceback and req.stderr_traceback.strip()),
    )

    return {
        "dispatch_to_ai": True,
        "is_scaffold": False,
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
        if req.task_type == "scaffold":
            try:
                scaffold_manifest = parse_scaffold_manifest(ai_text)
            except ValueError as exc:
                scaffold_error = str(exc)

        job_id = str(uuid.uuid4())
        COMPLETED_JOBS[job_id] = {
            "job_id": job_id,
            "status": "completed",
            "ai_response": ai_text,
            "provider": "ollama_local",
            "scaffold_manifest": scaffold_manifest,
            "scaffold_error": scaffold_error,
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
                tokens_saved=req.tokens_saved,
            )
        return {
            "status": "completed",
            "job_id": job_id,
            "provider": "ollama_local",
            "ai_response": ai_text,
            "scaffold_manifest": scaffold_manifest,
            "scaffold_error": scaffold_error,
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

    COMPLETED_JOBS[res.job_id] = {
        **job_meta,
        "status": "completed",
        "ai_response": res.ai_response,
        "provider": res.provider,
        "scaffold_manifest": scaffold_manifest,
        "scaffold_error": scaffold_error,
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