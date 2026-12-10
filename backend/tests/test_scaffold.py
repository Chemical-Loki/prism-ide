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


def test_parse_delimiter_scaffold_preserves_indentation_and_run_command():
    raw = (
        "<<<PRISM_META>>>\n"
        "project_name: demo-api\n"
        "setup_commands: pip install -r requirements.txt\n"
        "run_command: uvicorn src.main:app --reload\n"
        "<<<END_PRISM_META>>>\n\n"
        "<<<PRISM_FILE: src/main.py>>>\n"
        "def hello():\n"
        "    return {'ok': True}\n"
        "<<<END_PRISM_FILE>>>\n"
    )
    manifest = parse_scaffold_manifest(raw)
    assert manifest["project_name"] == "demo-api"
    assert manifest["setup_commands"] == ["pip install -r requirements.txt"]
    assert manifest["run_command"] == "uvicorn src.main:app --reload"
    assert manifest["files"][0]["content"] == "def hello():\n    return {'ok': True}"


def test_stats_credit_scaffold_and_slice_tokens_saved(tmp_path, monkeypatch):
    import main
    from semantic_cache import SemanticPromptCache

    monkeypatch.setattr(main, "cache", SemanticPromptCache(db_path=str(tmp_path / "stats.db")))
    local_client = TestClient(main.app)

    enq = local_client.post(
        "/dispatch/enqueue",
        json={
            "prompt": "Build hello script",
            "sliced_code": "",
            "assembled_prompt": "[TASK: SCAFFOLD_PROJECT]",
            "provider": "gemini_web",
            "task_type": "scaffold",
            "tokens_saved": 0,
        },
    ).json()

    polled = local_client.get("/dispatch/next").json()
    assert polled["has_job"] is True
    assert polled["job"]["job_id"] == enq["job_id"]

    res = local_client.post(
        "/dispatch/result",
        json={
            "job_id": enq["job_id"],
            "provider": "gemini_web",
            "ai_response": (
                "<<<PRISM_META>>>\n"
                "project_name: hello-cli\n"
                "<<<END_PRISM_META>>>\n"
                "<<<PRISM_FILE: main.py>>>\n"
                "def greet():\n    print('hi')\n"
                "<<<END_PRISM_FILE>>>"
            ),
        },
    )
    assert res.status_code == 200
    assert res.json()["has_scaffold"] is True

    stats = local_client.get("/cache/stats").json()
    assert stats["total_tokens_saved"] > 0


def test_parse_markdown_fallback_for_local_models():
    raw = (
        "Here is your app:\n\n"
        "### `src/app.py`\n"
        "```python\n"
        "def run():\n"
        "    return 'ok'\n"
        "```\n\n"
        "**requirements.txt**:\n"
        "```txt\n"
        "fastapi\n"
        "```\n"
    )
    manifest = parse_scaffold_manifest(raw)
    assert len(manifest["files"]) == 2
    assert manifest["files"][0]["path"] == "src/app.py"
    assert manifest["files"][0]["content"] == "def run():\n    return 'ok'"
    assert manifest["files"][1]["path"] == "requirements.txt"
    assert manifest["setup_commands"] == ["pip install -r requirements.txt"]
    assert manifest["run_command"] == "python src/app.py"


def test_extract_multifile_manifest_from_comment_labeled_fences():
    from scaffold_parser import extract_multifile_manifest

    raw = (
        "Here are the 2 Python files:\n\n"
        "```python\n"
        "# math_utils.py\n"
        "def multiply(a, b):\n"
        "    return a * b\n"
        "```\n\n"
        "```python\n"
        "# main.py\n"
        "from math_utils import multiply\n"
        "print(multiply(3, 4))\n"
        "```\n"
    )
    manifest = extract_multifile_manifest(raw)
    assert manifest is not None
    assert [f["path"] for f in manifest["files"]] == ["math_utils.py", "main.py"]
    assert "def multiply(a, b):" in manifest["files"][0]["content"]
    assert "from math_utils import multiply" in manifest["files"][1]["content"]


def test_parse_scaffold_strips_inline_triple_quotes_without_newline():
    raw = (
        "```text\n"
        "<<<PRISM_META>>>\n"
        "project_name: import_example\n"
        "run_command: python src/main.py\n"
        "<<<END_PRISM_META>>>\n\n"
        '<<<PRISM_FILE: src/helper.py>>>"""\n'
        "def greet(name):\n"
        '    return f"Hello {name}"\n'
        '"""\n'
        "<<<END_PRISM_FILE>>>\n\n"
        '<<<PRISM_FILE: src/main.py>>>"""\n'
        "from helper import greet\n"
        'print(greet("World"))\n'
        '"""\n'
        "<<<END_PRISM_FILE>>>\n"
        "```"
    )
    manifest = parse_scaffold_manifest(raw)
    assert [f["path"] for f in manifest["files"]] == ["src/helper.py", "src/main.py"]
    assert manifest["files"][0]["content"].startswith("def greet")
    assert '"""' not in manifest["files"][0]["content"]
    assert manifest["files"][1]["content"].startswith("from helper import greet")


def test_extract_terminal_commands_for_all_providers():
    from scaffold_parser import extract_terminal_commands

    raw_cmd_block = (
        "Run tests using pytest:\n"
        "<<<PRISM_CMD>>>\n"
        "$ pip install -r requirements.txt\n"
        "# run unit tests\n"
        "pytest backend/tests -v\n"
        "<<<END_PRISM_CMD>>>"
    )
    assert extract_terminal_commands(raw_cmd_block) == [
        "pip install -r requirements.txt",
        "pytest backend/tests -v",
    ]

    raw_bash_fence = "```bash\npython3 main.py --port 8000\n```"
    assert extract_terminal_commands(raw_bash_fence) == ["python3 main.py --port 8000"]

    truncated_prefix = ">>>pytest test_sample.py\n<<<END_PRISM_CMD>>>"
    assert extract_terminal_commands(truncated_prefix) == ["pytest test_sample.py"]

    short_brackets = "<<<PRISM_CMD>>\npytest -q\n<<<END_PRISM_CMD>>>"
    assert extract_terminal_commands(short_brackets) == ["pytest -q"]

    untagged_cli = "Run your script:\n```\npython main.py\n```"
    assert extract_terminal_commands(untagged_cli) == ["python main.py"]


def test_extract_venv_install_commands_chains_stateful_lines_and_skips_opposite_os():
    from prompt_builder import build_assembled_prompt
    from scaffold_parser import extract_terminal_commands

    assembled = build_assembled_prompt(
        user_prompt="use the python_dependencies.txt to install the requied packages and make sure that the packages are installed in a virtual environment",
        sliced_payload={"sliced_code": "", "sliced_tokens": 0},
        filename="python_dependencies.txt",
        task_type="general",
    )
    assert "[CMD FORMAT]" in assembled["assembled_prompt"]

    gemini_web_style = (
        "Create and activate a virtual environment:\n\n"
        "```\n"
        "python3 -m venv .venv\n"
        "source .venv/bin/activate\n"
        "pip install --upgrade pip\n"
        "pip install -r python_dependencies.txt\n"
        "```\n\n"
        "On Windows (PowerShell):\n\n"
        "```\n"
        "python -m venv .venv\n"
        ".\\.venv\\Scripts\\Activate.ps1\n"
        "pip install --upgrade pip\n"
        "pip install -r python_dependencies.txt\n"
        "```\n\n"
        "Verify:\n```\npip list\n```\n"
    )
    cmds = extract_terminal_commands(gemini_web_style)
    assert len(cmds) == 1
    assert "python3 -m venv .venv" in cmds[0]
    assert "source .venv/bin/activate" in cmds[0]
    assert "pip install -r python_dependencies.txt" in cmds[0]
    assert "pip list" in cmds[0]
    assert " && " in cmds[0]


def test_all_three_providers_terminal_and_empty_workspace_handling(monkeypatch):
    from fastapi.testclient import TestClient
    import main
    import model_manager

    client = TestClient(main.app)

    # 1. Empty workspace + terminal-only prompt should NOT force scaffold mode
    q_resp = client.post(
        "/query",
        json={
            "code": "",
            "filename": "python_dependencies.txt",
            "prompt": "use python_dependencies.txt to install packages in a virtual environment",
            "task_type": "auto",
            "workspace_files": [],
        },
    )
    assert q_resp.status_code == 200
    assert q_resp.json()["is_scaffold"] is False

    # 2. Gemini Web (/dispatch/enqueue + /dispatch/result)
    enq_web = client.post(
        "/dispatch/enqueue",
        json={
            "provider": "gemini_web",
            "sliced_code": "",
            "assembled_prompt": "Install deps",
            "prompt": "install deps",
            "task_type": "scaffold",
        },
    )
    assert enq_web.status_code == 200
    web_job_id = enq_web.json()["job_id"]
    res_web = client.post(
        "/dispatch/result",
        json={
            "job_id": web_job_id,
            "ai_response": "<<<PRISM_CMD>>>\npython3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt\n<<<END_PRISM_CMD>>>",
            "provider": "gemini_web",
        },
    )
    assert res_web.status_code == 200
    status_web = client.get(f"/dispatch/status/{web_job_id}").json()
    assert status_web["scaffold_error"] is None
    assert len(status_web["terminal_commands"]) == 1

    # 3. Ollama Local (skips embed models + extracts terminal command)
    monkeypatch.setattr(main, "ensure_ollama_running_sync", lambda: True)
    monkeypatch.setattr(
        main,
        "list_ollama_models",
        lambda: {"models": [{"name": "nomic-embed-text:latest"}, {"name": "qwen2.5-coder:7b"}]},
    )

    class _FakeResp:
        status_code = 200
        def raise_for_status(self): pass
        def json(self):
            return {"message": {"content": "<<<PRISM_CMD>>>\npytest -q\n<<<END_PRISM_CMD>>>"}}

    seen_models = []
    def _fake_ollama_post(url, json=None, timeout=None):
        seen_models.append(json["model"])
        return _FakeResp()

    monkeypatch.setattr(main.httpx, "post", _fake_ollama_post)
    res_local = client.post(
        "/dispatch/enqueue",
        json={
            "provider": "ollama_local",
            "ollama_model": "missing-model:latest",
            "sliced_code": "",
            "assembled_prompt": "Run tests",
            "prompt": "run tests",
            "task_type": "general",
        },
    )
    assert res_local.status_code == 200
    assert seen_models == ["qwen2.5-coder:7b"]
    assert res_local.json()["terminal_commands"] == ["pytest -q"]

    # 4. API Direct (retries 429 once and extracts terminal command)
    attempts = {"count": 0}
    class _FakeApiResp:
        def __init__(self, status_code, payload):
            self.status_code = status_code
            self._payload = payload
        def raise_for_status(self):
            if self.status_code >= 400:
                raise main.httpx.HTTPStatusError("err", request=None, response=None)
        def json(self):
            return self._payload

    def _fake_api_post(url, **kwargs):
        attempts["count"] += 1
        if attempts["count"] == 1:
            return _FakeApiResp(429, {})
        return _FakeApiResp(200, {
            "candidates": [{"content": {"parts": [{"text": "<<<PRISM_CMD>>>\nuvicorn main:app\n<<<END_PRISM_CMD>>>"}]}}]
        })

    monkeypatch.setattr(model_manager.httpx, "post", _fake_api_post)
    monkeypatch.setattr(model_manager.time, "sleep", lambda _: None)
    res_api = client.post(
        "/dispatch/enqueue",
        json={
            "provider": "api_direct",
            "api_key": "AIzaSyDummyKeyForTest1234567890",
            "sliced_code": "",
            "assembled_prompt": "Start server",
            "prompt": "start server",
            "task_type": "general",
        },
    )
    assert res_api.status_code == 200
    assert attempts["count"] == 2
    assert res_api.json()["terminal_commands"] == ["uvicorn main:app"]


def test_edit_format_guard_included_for_html_feature_additions():
    from prompt_builder import build_assembled_prompt

    assembled = build_assembled_prompt(
        user_prompt="add a feature so chat is not gone when the webpage is changed",
        sliced_payload={"sliced_code": "<html><body><div id='chat'></div></body></html>", "target_symbol": "FILE_SCOPE", "mode": "file_outline", "sliced_tokens": 20},
        filename="/tmp/proj/templates/index.html",
        task_type="general",
    )
    assert "[EDIT FORMAT]" in assembled["assembled_prompt"]


def test_html_slicing_preserves_body_and_script_while_compacting_style():
    from ast_slicer import slice_code_context

    big_css = "\n".join(f".cls_{i} {{ margin: {i}px; padding: {i}px; }}" for i in range(120))
    html = (
        "<!DOCTYPE html>\n<html>\n<head>\n<style>\n"
        f"{big_css}\n"
        "</style>\n</head>\n<body>\n<div id='chatBox'></div>\n"
        "<script>\nconst chatHistory = [];\nfunction sendQuery() {}\n</script>\n</body>\n</html>"
    )
    res = slice_code_context(code=html, line=15, filename="templates/index.html", min_slice_tokens=300)
    assert "html" in res["mode"]
    assert "<div id='chatBox'></div>" in res["sliced_code"]
    assert "const chatHistory = [];" in res["sliced_code"]
    assert "CSS lines omitted" in res["sliced_code"]


def test_extract_untagged_shell_assignments_and_bracket_tests():
    from scaffold_parser import extract_terminal_commands

    untagged_var_script = (
        "Setup:\n```\n"
        "PY_BIN=$(command -v python3.12 || command -v python3)\n"
        "\"$PY_BIN\" -m venv .venv\n"
        "source .venv/bin/activate\n"
        "pip install -r python_dependencies.txt\n"
        "```"
    )
    cmds1 = extract_terminal_commands(untagged_var_script)
    assert len(cmds1) == 1
    assert "PY_BIN=" in cmds1[0]
    assert "pip install -r python_dependencies.txt" in cmds1[0]

    bracket_script = (
        "Run:\n```\n"
        "[ -d .venv ] || python3 -m venv .venv\n"
        "source .venv/bin/activate\n"
        "python app.py\n"
        "```"
    )
    cmds2 = extract_terminal_commands(bracket_script)
    assert len(cmds2) == 1
    assert "[ -d .venv ]" in cmds2[0]
    assert "python app.py" in cmds2[0]

    # Ensure Python assignments are NOT misclassified as shell commands
    python_snippet = "```\nx = 1\ny = 2\n```"
    assert extract_terminal_commands(python_snippet) == []

    # Gemini Web sometimes closes <<<PRISM_CMD>>> with <<<PRISM_CMD>>> instead of <<<END_PRISM_CMD>>>
    dup_tag = "<<<PRISM_CMD>>>\npython3 -m venv .venv && source .venv/bin/activate && pip install -r reqs.txt\n<<<PRISM_CMD>>>"
    assert extract_terminal_commands(dup_tag) == [
        "python3 -m venv .venv && source .venv/bin/activate && pip install -r reqs.txt"
    ]


def test_bridge_capabilities_accepts_dict_models():
    from fastapi.testclient import TestClient
    import main

    client = TestClient(main.app)
    resp = client.post(
        "/bridge/capabilities",
        json={"models": [{"label": "2.5 Flash", "enabled": True}, {"label": "Share", "enabled": True}]},
    )
    assert resp.status_code == 200
    assert resp.json()["count"] == 1


def test_single_shot_query_attaches_related_files_and_extracts_files_plus_commands(monkeypatch):
    from fastapi.testclient import TestClient
    import main
    import model_manager

    client = TestClient(main.app)
    q_resp = client.post(
        "/query",
        json={
            "code": "from rag_agent import ExamPrepRAG\napp = None\n",
            "filename": "/tmp/proj/app.py",
            "base_dir": "/tmp/proj",
            "workspace_root": "/tmp/proj",
            "workspace_files": ["app.py", "rag_agent.py", "templates/index.html", "templates/bank.html"],
            "imported_files": [
                {"filename": "/tmp/proj/templates/index.html", "code": "<html><body><div id='chatBox'></div></body></html>"},
            ],
            "prompt": "persist chat in templates/index.html, update app.py route, and run pytest",
            "task_type": "general",
            "force_refresh": True,
        },
    )
    assert q_resp.status_code == 200
    data = q_resp.json()
    assert data["related_files"] == ["templates/index.html"]
    assembled = data["assembly"]["assembled_prompt"]
    assert "[WORKSPACE FILES]" in assembled
    assert "[RELATED FILE: templates/index.html" in assembled
    assert "[MULTI-FILE OUTPUT FORMAT]" in assembled
    assert "[CMD FORMAT]" in assembled

    mock_resp = (
        "<<<PRISM_FILE: app.py>>>\n"
        "print('updated app')\n"
        "<<<END_PRISM_FILE>>>\n"
        "<<<PRISM_FILE: templates/index.html>>>\n"
        "<html><body>updated</body></html>\n"
        "<<<END_PRISM_FILE>>>\n"
        "<<<PRISM_CMD>>>\n"
        "pytest -q\n"
        "<<<END_PRISM_CMD>>>"
    )
    monkeypatch.setattr(
        model_manager, "call_direct_api", lambda **kwargs: (mock_resp, "gemini", "gemini-2.5-flash")
    )
    monkeypatch.setattr(
        main, "call_direct_api", lambda **kwargs: (mock_resp, "gemini", "gemini-2.5-flash")
    )
    d_resp = client.post(
        "/dispatch/enqueue",
        json={
            "provider": "api_direct",
            "api_key": "AIzaSyDummyKeyForTest1234567890",
            "sliced_code": "print('old')",
            "assembled_prompt": assembled,
            "prompt": "persist chat and run pytest",
            "task_type": "general",
        },
    )
    assert d_resp.status_code == 200
    d_json = d_resp.json()
    assert [f["path"] for f in d_json["multi_file_manifest"]["files"]] == [
        "app.py",
        "templates/index.html",
    ]
    assert d_json["terminal_commands"] == ["pytest -q"]

