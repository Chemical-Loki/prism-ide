from fastapi import FastAPI
from pydantic import BaseModel
from ast_slicer import slice_code_context, slice_for_error_audit

app = FastAPI(title="PrismIDE Local Orchestrator", version="0.1.4")


class SliceRequest(BaseModel):
    code: str
    line: int | None = None
    filename: str = "file.py"
    error_line: int | None = None
    selection_start: int | None = None
    selection_end: int | None = None
    min_slice_tokens: int = 600
    include_sibling_stubs: bool = True
    audit_mode: bool = False


@app.get("/health", operation_id="health_check")
def health_check():
    return {"status": "ok", "service": "prism-orchestrator", "version": "0.1.4"}


@app.post("/slice", operation_id="slice_code")
def slice_endpoint(req: SliceRequest):
    if req.audit_mode:
        return slice_for_error_audit(
            code=req.code,
            line=req.line,
            filename=req.filename,
            error_line=req.error_line,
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
    )