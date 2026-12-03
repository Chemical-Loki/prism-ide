from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from ast_slicer import slice_python_context

app = FastAPI(title="PrismIDE Local Orchestrator", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class SliceRequest(BaseModel):
    code: str = Field(..., description="Full source code of the active file")
    line: int = Field(..., ge=1, description="1-based cursor line number")


@app.get("/health")
def health_check():
    return {"status": "ok", "service": "prism-orchestrator"}


@app.post("/slice")
def slice_endpoint(req: SliceRequest):
    return slice_python_context(req.code, req.line)
