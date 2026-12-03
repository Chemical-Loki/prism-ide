from fastapi import FastAPI
from pydantic import BaseModel
from ast_slicer import slice_code_context

app = FastAPI(title="PrismIDE Local Orchestrator", version="0.1.3")


class SliceRequest(BaseModel):
    code: str
    line: int | None = None
    filename: str = "file.py"
    error_line: int | None = None


@app.get("/health", operation_id="health_check")
def health_check():
    return {"status": "ok", "service": "prism-orchestrator", "version": "0.1.3"}


@app.post("/slice", operation_id="slice_code")
def slice_endpoint(req: SliceRequest):
    return slice_code_context(
        code=req.code,
        line=req.line,
        filename=req.filename,
        error_line=req.error_line,
    )