# PrismIDE

A local-first AI coding assistant consisting of a VS Code sidebar extension, a FastAPI orchestrator, and an optional Chrome bridge. PrismIDE compresses code and related workspace files with Tree-sitter AST/CST slicing before sending prompts, caches prior responses locally in SQLite, executes single-shot cross-file edits and terminal commands behind Accept / Decline controls, and maintains per-project chat history and structured JSONL diagnostics.

<p align="center">
  <img src="https://www.sciencing.com/sciencing/happens-light-passes-through-prism-8557530/2c1f45fec56b4d67a88082b5181bec33.jpg" alt="White light dispersing into a spectrum through a glass prism" width="640" />
  <br />
  <sub>Image source: <a href="https://www.sciencing.com/happens-light-passes-through-prism-8557530/">Sciencing — What Happens to a White Light When It Passes Through a Prism and Why?</a></sub>
</p>

---

## Implemented Capabilities

### 1. Three Inference Backends
Switch between providers in the PrismIDE VS Code sidebar (`prismide.providerMode`):

- **Gemini Web Bridge (`gemini_web`)** — Manifest V3 Chrome extension (`chrome-extension/`) that relays prompts through an open, logged-in `https://gemini.google.com` tab via local polling on `127.0.0.1:8000` (with automatic new-chat sync on folder change and capability filtering).
- **Direct API (`api_direct`)** — Calls provider REST APIs directly from the local backend using auto-detected key prefixes (`AIza...` / `AQ.` -> Gemini, `sk-ant-...` -> Anthropic, `gsk_...` -> Groq, `sk-...` -> OpenAI) stored only in VS Code SecretStorage.
- **Ollama Local (`ollama_local`)** — Talks to a local Ollama daemon (`http://127.0.0.1:11434` by default).
  - Detects system RAM to filter a curated coding-model catalog (`qwen2.5-coder` `1.5b`–`32b` and `deepseek-coder:6.7b`) across `q4_K_M`, `q5_K_M`, and `q8_0` quantizations.
  - Supports in-IDE Ollama installation and model pulling with percentage progress reporting on **macOS and Windows**, plus receipt-tracked uninstallation (`~/.prismide/ollama_install.json`) when installed by PrismIDE.

### 2. Tree-sitter CST Context Slicing & Single-Shot Workspace Context (`backend/ast_slicer.py`)
- Uses `tree-sitter-language-pack` and `tiktoken` (`cl100k_base`) to extract enclosing symbols, signatures, and imports within a token ceiling, plus smart HTML slicing that compacts oversized `<style>` blocks while preserving DOM structure and `<script>` logic.
- Automatically discovers and slices up to 4 related workspace files (local imports, HTML/template references, files named in your prompt, and key entrypoints/manifests) alongside a `[WORKSPACE FILES]` overview so prompts spanning multiple files and commands resolve in a single pass.
- Configured extensions: `.py`, `.js`, `.jsx`, `.ts`, `.tsx`, `.html`, `.htm`, `.css`, `.java`, `.cpp`, `.cc`, `.c`, `.go`, `.rs`, and `.cs`.
- Resolves local relative imports and workspace diagnostics across imported modules when fixing errors.

### 3. Local SQLite Exact & Semantic Cache (`backend/semantic_cache.py`)
- Stores prompt/response pairs in `backend/prism_cache.db` (SQLite WAL mode, 2,000-entry LRU limit, 30-day default TTL) and tracks estimated token savings in `savings_ledger`.
- Uses `all-MiniLM-L6-v2` (`sentence-transformers`) embeddings for paraphrase matching while scoping lookups by symbol, related-file signature, traceback signature, and task type, with automatic invalidation when a proposed diff or terminal command is declined.

### 4. Single-Shot Multi-File Staging, Diff Review & Terminal Execution
- Parses structured multi-file responses (`<<<PRISM_FILE: path>>> ... <<<END_PRISM_FILE>>>`), Markdown/comment-labeled fenced code blocks, unified diffs, and project scaffolds (`<<<PRISM_META>>>`) while blocking absolute paths and `../` traversal.
- Routes cross-file edits directly to their matching workspace file (even when another tab is active) and applies unified diff hunks cleanly or merges HTML changes without dropping unrelated `<script>` functions or compacted `<style>` blocks.
- Extracts runnable shell steps from `<<<PRISM_CMD>>>` or shell fences (chaining stateful `venv`/`cd` steps cleanly) and executes approved commands in VS Code integrated terminals behind **Accept / Decline** buttons — automatically unlocking chat when a long-running local server starts, surfacing clickable `localhost` links in chat, and feeding command errors back for autofix.
- Supports pasting a Git repository or folder URL to clone/pull into the workspace and optionally create a Python virtual environment and install dependencies.

### 5. Per-Project Chat Persistence, Controls & Activity Logs
- Stores chat history scoped per workspace folder so reloading VS Code preserves each project's conversation without leaking across folders, and triggers a fresh Gemini Web chat when switching workspaces.
- Locks duplicate sends while a prompt or non-server command is active (with an explicit **Stop** control to abort in-flight jobs).
- Logs structured per-project lifecycle events (`query`, `dispatch`, `parse`, `diff`, `scaffold`, `terminal`, `git`, `error`) to `~/.prism-ide/logs/<project>-<hash>.jsonl` with an in-sidebar log viewer.

---

## Repository Layout

```text
prism-ide/
├── backend/
│   ├── main.py                  # FastAPI endpoints (/query, /slice, /models/*, /dispatch/*, /cache/*, /bridge/*)
│   ├── ast_slicer.py            # Tree-sitter CST context slicer, HTML compactor & tiktoken budgeter
│   ├── model_manager.py         # RAM detection, quantized catalog, Ollama setup/pull/uninstall, direct APIs
│   ├── prompt_builder.py        # Task directives & single-shot cross-file / scaffold / command prompt templates
│   ├── scaffold_parser.py       # Manifest, multi-file, Markdown & OS-aware terminal command parser
│   ├── semantic_cache.py        # SQLite WAL cache with exact + MiniLM embedding lookup & invalidation
│   ├── benchmarks/              # Comparison script (google-genai)
│   └── tests/                   # Pytest unit, pipeline & robustness suite
├── chrome-extension/
│   ├── manifest.json            # Chrome MV3 manifest for gemini.google.com & 127.0.0.1:8000
│   ├── background.js            # Background service worker fetch relay
│   └── gemini_bridge.js         # Gemini web DOM bridge, new-chat sync & model capability reporter
├── vscode-extension/
│   ├── package.json             # Extension manifest, commands, keybindings, settings
│   ├── media/prism-icon.svg     # Activity bar icon
│   └── src/
│       ├── extension.ts         # Activation, commands (Ask/Explain/Fix/Scaffold/Stats), diff scheme
│       ├── sidebarProvider.ts   # Sidebar webview UI, scoped chat history, Stop/logs, Accept/Decline staging
│       ├── prismClient.ts       # Backend HTTP client, workspace/import discovery & cross-file error context
│       ├── diffReviewer.ts      # Virtual diff provider, cross-file targeting & HTML/diff merge helpers
│       ├── scaffoldMaterializer.ts # Workspace-aware multi-file staging, terminal runner & Git/venv importer
│       ├── activityLogger.ts    # Per-project JSONL activity logger (~/.prism-ide/logs/)
│       └── statusBar.ts         # Bottom status bar counter
└── requirements.txt             # Pinned Python dependencies
```

---

## Setup & Usage

### 1. Start the Local Backend
Requires Python 3.10+ (tested on Python 3.14):

```bash
python3 -m venv backend/venv
source backend/venv/bin/activate
pip install -r requirements.txt
./backend/venv/bin/uvicorn main:app --app-dir backend --host 127.0.0.1 --port 8000
```

Verify the server is up at `http://127.0.0.1:8000/health`.

### 2. Build / Install the VS Code Extension
Requires Node.js 18+ and VS Code `^1.85.0`:

```bash
cd vscode-extension
npm install
npm run compile
```

- Open `vscode-extension/` in VS Code and press `F5` to launch an Extension Development Host, or package & install locally with `npx @vscode/vsce package --allow-missing-repository --skip-license --out prism-ide-0.5.0.vsix && code --install-extension prism-ide-0.5.0.vsix --force`.
- Default shortcut: `Cmd+Shift+I` (macOS) / `Ctrl+Shift+I` (Windows/Linux) opens the **PrismIDE** sidebar.

### 3. Chrome Bridge (Optional — only for Gemini Web mode)
1. Open `chrome://extensions` in Google Chrome and enable **Developer mode**.
2. Click **Load unpacked** and select `chrome-extension/`.
3. Open `https://gemini.google.com`, sign in, and leave the tab open while using `gemini_web` mode.

---

## Limitations & Caveats

- **Ollama auto-install / uninstall is macOS and Windows only**: Linux users must install Ollama separately before using `ollama_local` mode. Receipt-based uninstall only removes Ollama if PrismIDE installed it.
- **Gemini Web mode relies on live page DOM selectors**: Changes to `gemini.google.com` markup, captchas, or session timeouts can interrupt the Chrome bridge until selectors are updated.
- **First semantic cache lookup loads embeddings**: `all-MiniLM-L6-v2` is lazy-loaded on first cache use (and requires Hugging Face model weights to be downloaded on first run if not cached locally).
- **CST slicing covers 13 extension families**: Unsupported file types fall back cleanly to raw/truncated context rather than structural slicing.
- **Model output format dependency**: Multi-file staging depends on the chosen LLM emitting fenced code blocks or `<<<PRISM_FILE: ...>>>` markers; smaller local models can still require manual review or adjustment.
- **Local single-user design**: The FastAPI server binds to `127.0.0.1:8000` with no authentication layer and is intended strictly for local workstation use.

---

## Verification Checks

Run all automated checks from the repository root:

```bash
# Backend unit, slicer, cache, scaffold & model-manager tests (60 tests)
./backend/venv/bin/pytest backend/tests -v

# Chrome extension JS syntax check
node --check chrome-extension/gemini_bridge.js && node --check chrome-extension/background.js

# VS Code extension strict TypeScript & build check
cd vscode-extension && npx tsc --noEmit --noUnusedLocals --noUnusedParameters && npm run compile
```
