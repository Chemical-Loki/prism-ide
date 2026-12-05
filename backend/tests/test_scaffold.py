import pytest
from fastapi.testclient import TestClient
from main import app
from scaffold_parser import parse_scaffold_manifest

client = TestClient(app)


def test_parse_valid_scaffold_with_fences():
    raw = """```json
    {
      "project_name": "todo-api",
      "setup_commands": ["pip install -r requirements.txt"],
      "files": [
        {"path": "app/main.py", "content": "from fastapi import FastAPI\\napp = FastAPI()\\n"},
        {"path": "requirements.txt", "content": "fastapi\\nuvicorn\\n"}
      ]
    }
    ```"""
    manifest = parse_scaffold_manifest(raw)
    assert manifest["project_name"] == "todo-api"
    assert len(manifest["files"]) == 2
    assert manifest["files"][0]["path"] == "app/main.py"


def test_rejects_path_traversal():
    bad = '{"files": [{"path": "../../etc/passwd", "content": "bad"}]}'
    with pytest.raises(ValueError, match="Path traversal rejected"):
        parse_scaffold_manifest(bad)


def test_query_auto_detects_empty_workspace_scaffold():
    resp = client.post(
        "/query",
        json={
            "code": "",
            "workspace_files": [],
            "prompt": "Build a FastAPI + SQLite URL shortener",
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["is_scaffold"] is True
    assert body["assembly"]["task_type"] == "scaffold"
    assert "[TASK: SCAFFOLD_PROJECT]" in body["assembly"]["assembled_prompt"]