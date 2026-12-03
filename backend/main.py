from fastapi import FastAPI
from pydantic import BaseModel
from ast_slicer import slice_code_context

app = FastAPI(title="PrismIDE Local Orchestrator", version="0.1.1")


class SliceRequest(BaseModel):
    code: str
    line: int
    filename: str = "file.py"


@app.get("/health")
def health_check():
    return {"status": "ok", "service": "prism-orchestrator", "version": "0.1.1"}


@app.post("/slice")
def slice_endpoint(req: SliceRequest):
    return slice_code_context(req.code, req.line, req.filename)