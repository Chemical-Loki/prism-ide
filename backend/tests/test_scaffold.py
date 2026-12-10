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
        "```\n"
    )
    cmds = extract_terminal_commands(gemini_web_style)
    assert len(cmds) == 1
    assert "python3 -m venv .venv" in cmds[0]
    assert "source .venv/bin/activate" in cmds[0]
    assert "pip install -r python_dependencies.txt" in cmds[0]
    assert " && " in cmds[0]
