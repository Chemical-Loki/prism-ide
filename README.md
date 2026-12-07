# PrismIDE

A local-first AI coding assistant consisting of a VS Code sidebar extension, a FastAPI orchestrator, and an optional Chrome bridge. PrismIDE narrows code context with Tree-sitter before sending prompts, caches prior responses locally in SQLite, and stages proposed single-file or multi-file workspace changes behind Accept / Decline controls.

<p align="center">
  <img src="https://www.sciencing.com/sciencing/happens-light-passes-through-prism-8557530/2c1f45fec56b4d67a88082b5181bec33.jpg" alt="White light dispersing into a spectrum through a glass prism" width="640" />
  <br />
  <sub>Image source: <a href="https://www.sciencing.com/happens-light-passes-through-prism-8557530/">Sciencing — What Happens to a White Light When It Passes Through a Prism and Why?</a></sub>
</p>

---

## Implemented Capabilities

### 1. Three Inference Backends
Switch between providers in the PrismIDE VS Code sidebar (`prismide.providerMode`):

- **Ollama Local (`ollama_local`)** — Talks to a local Ollama daemon (`http://127.0.0.1:11434` by default).
  - Detects system RAM to filter a curated coding-model catalog (`qwen2.5-coder` `1.5b`–`32b` and `deepseek-coder:6.7b`) across `q4_K_M`, `q5_K_M`, and `q8_0` quantizations.
  - Supports in-IDE Ollama installation and model pulling with percentage progress reporting on **macOS and Windows**, plus receipt-tracked uninstallation (`~/.prismide/ollama_install.json`) when installed by PrismIDE.
- **Direct API (`api_direct`)** — Calls provider REST APIs directly from the local backend using your key prefix (`AIza...` -> Gemini, `sk-ant-...` -> Anthropic, `gsk_...` -> Groq, `sk-...` -> OpenAI) without storing keys on disk.
- **Gemini Web Bridge (`gemini_web`)** — Manifest V3 Chrome extension (`chrome-extension/`) that relays prompts through an open, logged-in `https://gemini.google.com` tab via local polling on `127.0.0.1:8000`.

### 2. Tree-sitter CST Context Slicing (`backend/ast_slicer.py`)
- Uses `tree-sitter-language-pack` and `tiktoken` (`cl100k_base`) to extract the enclosing symbol/class, surrounding signatures, and relevant imports under a strict token ceiling instead of always uploading an entire file.
- Configured extensions: `.py`, `.js`, `.jsx`, `.ts`, `.tsx`, `.html`, `.htm`, `.css`, `.java`, `.cpp`, `.cc`, `.c`, `.go`, `.rs`, and `.cs`.
- Resolves local relative imports on disk and targets imported files when stack traces point into helper modules.
- Token reduction varies by file length and task: large single-symbol edits save significantly more tokens than short files or greenfield scaffolds.

### 3. Local SQLite Exact & Semantic Cache (`backend/semantic_cache.py`)
- Stores prompt/response pairs in `backend/prism_cache.db` (SQLite WAL mode, 2,000-entry LRU limit, 30-day default TTL) and tracks estimated token savings in `savings_ledger`.
- Uses `all-MiniLM-L6-v2` (`sentence-transformers`) embeddings for paraphrase matching while scoping lookups by symbol/code hash so `explain`, `edit`, and `fix_error` queries do not collide across different functions.

### 4. Workspace Staging & Accept / Decline Review
- Parses both structured multi-file responses (`<<<PRISM_FILE: path>>> ... <<<END_PRISM_FILE>>>`) and Markdown/comment-labeled fenced code blocks, rejecting absolute paths and `../` traversal.
- Writes or previews proposed changes across one or multiple workspace files with **Accept** and **Decline** actions in the extension.

---

## Repository Layout

```text
prism-ide/
├── backend/
│   ├── main.py                  # FastAPI endpoints (/query, /slice, /models/*, /dispatch/*, /cache/*)
│   ├── ast_slicer.py            # Tree-sitter CST context slicer & tiktoken token budgeter
│   ├── model_manager.py         # RAM detection, quantized catalog, Ollama setup/pull/uninstall, direct APIs
│   ├── prompt_builder.py        # Task directives & single/multi-file prompt templates
│   ├── scaffold_parser.py       # Manifest & Markdown multi-file response parser with path sanitization
│   ├── semantic_cache.py        # SQLite WAL cache with exact + MiniLM embedding lookup
│   ├── benchmarks/              # Comparison script (google-genai)
│   └── tests/                   # Pytest unit & robustness suite
├── chrome-extension/
│   ├── manifest.json            # Chrome MV3 manifest for gemini.google.com & 127.0.0.1:8000
│   ├── background.js            # Background service worker fetch relay
│   └── gemini_bridge.js         # Gemini web DOM bridge & model capability reporter
├── vscode-extension/
│   ├── package.json             # Extension manifest, commands, keybindings, settings
│   ├── media/prism-icon.svg     # Activity bar icon
│   └── src/
│       ├── extension.ts         # Activation, commands (Ask/Explain/Fix/Scaffold/Stats), diff scheme
│       ├── sidebarProvider.ts   # Sidebar webview UI, setup progress, Accept/Decline staging
│       ├── prismClient.ts       # Backend HTTP client
│       ├── diffReviewer.ts      # Virtual diff provider & workspace file staging/rollback
│       ├── scaffoldMaterializer.ts # Safe multi-file materialization & task execution helpers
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

### 2. Build / Run the VS Code Extension
Requires Node.js 18+ and VS Code `^1.85.0`:

```bash
cd vscode-extension
npm install
npm run compile
```

- Open `vscode-extension/` in VS Code and press `F5` to launch an Extension Development Host, or package with `npm run package` to build a `.vsix` for local installation.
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
# Backend unit, slicer, cache, scaffold & model-manager tests (47 tests)
./backend/venv/bin/pytest backend/tests -v

# Chrome extension JS syntax check
node --check chrome-extension/gemini_bridge.js && node --check chrome-extension/background.js

# VS Code extension strict TypeScript & build check
cd vscode-extension && npx tsc --noEmit --noUnusedLocals --noUnusedParameters && npm run compile
```
