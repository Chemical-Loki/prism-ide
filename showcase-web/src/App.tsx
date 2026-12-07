import { useEffect, useMemo, useRef, useState } from 'react';
import { DiffReviewPanel } from './components/DiffReviewPanel';
import { EXT_TO_LANG, sliceCodeWithWasm, type SliceResult, type WorkspaceFile } from './engine/cstSlicer';
import { buildRecommendedCatalog, QUANT_MULTIPLIERS } from './engine/hardwareCatalog';
import { WORKSPACE_PRESETS } from './engine/presets';
import {
  detectApiProvider,
  dispatchWorkspacePrompt,
  extractProposedFiles,
  probeLocalDaemon,
  type DispatchOutcome,
  type ProviderMode,
} from './engine/providerRouter';
import type { ParsedFileEntry } from './engine/scaffoldParser';
import { BrowserSemanticCache, type CacheLookupResult } from './engine/semanticCache';
import { runInBrowserDiagnostics, type DiagnosticCheckResult } from './engine/selfDiagnostics';

type CenterTab = 'inspector' | 'editor' | 'diff';
type RightTab = 'slice' | 'cache' | 'tests';

const INITIAL_PRESET = WORKSPACE_PRESETS[0];

export function App() {
  const cacheRef = useRef<BrowserSemanticCache>(new BrowserSemanticCache());

  const [presetId, setPresetId] = useState<string>(INITIAL_PRESET.id);
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>(() =>
    INITIAL_PRESET.files.map((f) => ({ ...f }))
  );
  const [activeFile, setActiveFile] = useState<string>(INITIAL_PRESET.activeFile);
  const [cursorLine, setCursorLine] = useState<number>(INITIAL_PRESET.cursorLine);
  const [taskType, setTaskType] = useState<'edit' | 'fix_error' | 'explain' | 'scaffold'>(
    INITIAL_PRESET.taskType
  );
  const [prompt, setPrompt] = useState<string>(INITIAL_PRESET.prompt);

  const [providerMode, setProviderMode] = useState<ProviderMode>('demo_engine');
  const [apiKey, setApiKey] = useState<string>('');
  const [daemonUrl, setDaemonUrl] = useState<string>('http://127.0.0.1:8000');
  const [daemonProbeNote, setDaemonProbeNote] = useState<string>('');

  const [centerTab, setCenterTab] = useState<CenterTab>('inspector');
  const [rightTab, setRightTab] = useState<RightTab>('tests');

  const [sliceResult, setSliceResult] = useState<SliceResult | null>(null);
  const [sliceError, setSliceError] = useState<string>('');

  const [isDispatching, setIsDispatching] = useState<boolean>(false);
  const [dispatchError, setDispatchError] = useState<string>('');
  const [lastOutcome, setLastOutcome] = useState<DispatchOutcome | null>(null);
  const [proposedFiles, setProposedFiles] = useState<ParsedFileEntry[]>([]);
  const [lastCacheLookup, setLastCacheLookup] = useState<CacheLookupResult | null>(null);
  const [, setStatsTick] = useState<number>(0);

  const [diagnostics, setDiagnostics] = useState<DiagnosticCheckResult[]>([]);
  const [diagRunning, setDiagRunning] = useState<boolean>(false);

  const [ramGb, setRamGb] = useState<number>(16);
  const [quant, setQuant] = useState<string>('q4_K_M');

  const activeFileObj = useMemo(
    () => workspaceFiles.find((f) => f.path === activeFile) ?? workspaceFiles[0] ?? null,
    [workspaceFiles, activeFile]
  );

  // Recompute real Tree-sitter WASM slice whenever file, cursor, or workspace changes
  useEffect(() => {
    let cancelled = false;
    const code = activeFileObj?.content ?? '';
    const filename = activeFileObj?.path ?? 'main.py';

    sliceCodeWithWasm({
      code,
      filename,
      line: cursorLine,
      workspaceFiles,
    })
      .then((res) => {
        if (!cancelled) {
          setSliceResult(res);
          setSliceError('');
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setSliceError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeFileObj, cursorLine, workspaceFiles]);

  // Run automated in-browser verification suite on first paint
  const executeDiagnostics = async () => {
    setDiagRunning(true);
    try {
      const results = await runInBrowserDiagnostics();
      setDiagnostics(results);
    } finally {
      setDiagRunning(false);
    }
  };

  useEffect(() => {
    void executeDiagnostics();
  }, []);

  const selectPreset = (id: string) => {
    const found = WORKSPACE_PRESETS.find((p) => p.id === id);
    if (!found) return;
    setPresetId(found.id);
    setWorkspaceFiles(found.files.map((f) => ({ ...f })));
    setActiveFile(found.activeFile);
    setCursorLine(found.cursorLine);
    setTaskType(found.taskType);
    setPrompt(found.prompt);
    setProposedFiles([]);
    setLastOutcome(null);
    setDispatchError('');
    setCenterTab('inspector');
  };

  const runPromptFlow = async (overridePrompt?: string) => {
    const queryText = (overridePrompt ?? prompt).trim();
    if (!queryText) return;
    if (overridePrompt) setPrompt(overridePrompt);

    setIsDispatching(true);
    setDispatchError('');

    try {
      const currentSlice =
        sliceResult ??
        (await sliceCodeWithWasm({
          code: activeFileObj?.content ?? '',
          filename: activeFileObj?.path ?? 'main.py',
          line: cursorLine,
          workspaceFiles,
        }));

      const targetSym = currentSlice.targetSymbol ?? 'FILE_OUTLINE';
      const cacheHit = cacheRef.current.lookup(
        queryText,
        currentSlice.slicedCode,
        taskType,
        targetSym
      );
      setLastCacheLookup(cacheHit);

      if (cacheHit.hitType !== 'miss' && cacheHit.entry) {
        const hitType = cacheHit.hitType === 'exact' ? 'exact_cache' : 'semantic_cache';
        cacheRef.current.recordSavings(
          hitType,
          `${cacheHit.hitType.toUpperCase()} hit (${targetSym})`,
          currentSlice.rawTokens || 180
        );
        const rawResp = cacheHit.entry.response;
        const files = extractProposedFiles(rawResp, taskType);
        setLastOutcome({
          providerLabel: `Semantic Cache (${cacheHit.hitType.toUpperCase()})`,
          modelName: cacheHit.entry.modelName,
          complexityTier: 'fast',
          assembledPrompt: '[Served directly from local cache — 0 upstream LLM tokens spent]',
          rawResponse: rawResp,
          proposedFiles: files,
        });
        setProposedFiles(files);
        setRightTab('cache');
        if (files.length > 0) setCenterTab('diff');
        setStatsTick((t) => t + 1);
        return;
      }

      const outcome = await dispatchWorkspacePrompt({
        mode: providerMode,
        apiKey,
        presetId,
        taskType,
        prompt: queryText,
        filename: activeFileObj?.path ?? 'main.py',
        slice: currentSlice,
        workspaceFiles,
        daemonUrl,
      });

      if (currentSlice.tokensSaved > 0) {
        cacheRef.current.recordSavings(
          'ast_slice',
          `CST slice (${targetSym})`,
          currentSlice.tokensSaved
        );
      }

      cacheRef.current.store(
        queryText,
        currentSlice.slicedCode,
        taskType,
        targetSym,
        outcome.rawResponse,
        outcome.modelName,
        Math.max(currentSlice.rawTokens, 200)
      );

      setLastOutcome(outcome);
      setProposedFiles(outcome.proposedFiles);
      if (outcome.proposedFiles.length > 0) {
        setCenterTab('diff');
      }
      setRightTab('slice');
      setStatsTick((t) => t + 1);
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsDispatching(false);
    }
  };

  const applyAcceptedFile = (file: ParsedFileEntry) => {
    setWorkspaceFiles((prev) => {
      const idx = prev.findIndex((f) => f.path === file.path);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { path: file.path, content: file.content };
        return next;
      }
      return [...prev, { path: file.path, content: file.content }];
    });
    setActiveFile(file.path);
    setProposedFiles((prev) => prev.filter((p) => p.path !== file.path));
  };

  const acceptAllFiles = () => {
    if (proposedFiles.length === 0) return;
    setWorkspaceFiles((prev) => {
      const map = new Map(prev.map((f) => [f.path, f.content]));
      for (const p of proposedFiles) {
        map.set(p.path, p.content);
      }
      return Array.from(map.entries()).map(([path, content]) => ({ path, content }));
    });
    setActiveFile(proposedFiles[0].path);
    setProposedFiles([]);
    setCenterTab('inspector');
  };

  const handleDeclineFile = (path: string) => {
    setProposedFiles((prev) => prev.filter((p) => p.path !== path));
  };

  const cacheStats = cacheRef.current.getStats();
  const detectedKey = detectApiProvider(apiKey);
  const catalogRows = useMemo(() => buildRecommendedCatalog(ramGb, quant), [ramGb, quant]);
  const currentPreset = WORKSPACE_PRESETS.find((p) => p.id === presetId) ?? INITIAL_PRESET;
  const keptLineSet = useMemo(() => new Set(sliceResult?.keptLineNumbers ?? []), [sliceResult]);
  const codeLines = useMemo(
    () => (activeFileObj?.content ?? '').split(/\r?\n/),
    [activeFileObj?.content]
  );
  const passedChecks = diagnostics.filter((d) => d.passed).length;

  return (
    <div>
      <div className="prism-accent-bar" />
      <main className="page-shell">
        <header className="topbar">
          <div className="brand-row">
            <svg
              width="34"
              height="34"
              viewBox="0 0 24 24"
              fill="none"
              stroke="url(#prismGrad)"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <defs>
                <linearGradient id="prismGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#38bdf8" />
                  <stop offset="55%" stopColor="#a78bfa" />
                  <stop offset="100%" stopColor="#fbbf24" />
                </linearGradient>
              </defs>
              <polygon points="12 3 21 19 3 19" />
              <line x1="2" y1="12" x2="8.5" y2="12" />
              <line x1="15.5" y1="11" x2="22" y2="8.5" />
              <line x1="16.5" y1="13" x2="22" y2="13" />
              <line x1="15.5" y1="15" x2="22" y2="17.5" />
            </svg>
            <div>
              <h1 className="brand-title">PrismIDE — Interactive Web Sandbox &amp; Architecture</h1>
              <p className="brand-sub">
                Real in-browser Tree-sitter WASM CST slicing, tiktoken budgeting, symbol-scoped cache safety, and multi-file Accept/Decline review
              </p>
            </div>
          </div>

          <div className="pill-row">
            <span className={`stat-pill ${passedChecks === diagnostics.length && diagnostics.length > 0 ? 'good' : 'warn'}`}>
              Self-Checks: {passedChecks}/{diagnostics.length || 4} Passed
            </span>
            <span className="stat-pill">
              Slice: {sliceResult ? `${sliceResult.rawTokens} -> ${sliceResult.slicedTokens} tok (-${sliceResult.reductionPct}%)` : 'Initializing...'}
            </span>
            <span className="stat-pill good">
              Saved: {cacheStats.totalTokensSaved.toLocaleString()} tok | Hits: {cacheStats.totalHits}
            </span>
            <a
              className="btn"
              href="https://github.com/Chemical-Loki/prism-ide"
              target="_blank"
              rel="noreferrer"
            >
              GitHub Repo
            </a>
          </div>
        </header>

        <section className="hero-card" aria-label="Core thesis">
          <div>
            <h2>Cut Full-File Prompt Bloat Before Inference — Verifiable Live in Your Browser</h2>
            <p>
              This static sandbox executes PrismIDE&apos;s real <strong>web-tree-sitter</strong> CST slicer,{' '}
              <strong>cl100k_base</strong> token counter, path-safe multi-file parser, and collision-guarded cache locally with zero cold starts and zero required API keys.
            </p>
          </div>
          <div className="btn-row">
            <button type="button" className="btn btn-primary" onClick={() => void runPromptFlow()} disabled={isDispatching}>
              {isDispatching ? 'Running...' : 'Run Active Scenario'}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => void runPromptFlow(currentPreset.paraphrasePrompt)}
              disabled={isDispatching}
            >
              Test Paraphrase Cache Hit
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setRightTab('tests');
                void executeDiagnostics();
              }}
              disabled={diagRunning}
            >
              {diagRunning ? 'Verifying...' : 'Re-run Self-Checks'}
            </button>
          </div>
        </section>

        <section className="preset-strip" aria-label="Interactive Scenarios">
          {WORKSPACE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={`preset-btn ${preset.id === presetId ? 'active' : ''}`}
              onClick={() => selectPreset(preset.id)}
            >
              <div className="preset-head">
                <span>{preset.title}</span>
                <span className="preset-badge">{preset.badge}</span>
              </div>
              <p className="preset-desc">{preset.description}</p>
            </button>
          ))}
        </section>

        <section className="ide-grid" aria-label="Interactive PrismIDE Workspace">
          {/* Left Panel: Files & Prompt Composer */}
          <div className="panel">
            <div className="panel-header">
              <span>Workspace &amp; Composer</span>
              <button type="button" className="tab-btn" onClick={() => selectPreset(presetId)}>
                Reset Preset
              </button>
            </div>
            <div className="panel-body">
              <div>
                <span className="field-label">Virtual Workspace Files ({workspaceFiles.length})</span>
                {workspaceFiles.length === 0 ? (
                  <div className="status-note muted">
                    Empty workspace (0-to-1 scaffold mode). Click <strong>Run Active Scenario</strong> to generate linked files.
                  </div>
                ) : (
                  <div className="file-list">
                    {workspaceFiles.map((f) => (
                      <button
                        key={f.path}
                        type="button"
                        className={`file-item ${f.path === activeFileObj?.path ? 'active' : ''}`}
                        onClick={() => {
                          setActiveFile(f.path);
                          setCursorLine(1);
                        }}
                      >
                        <span>{f.path}</span>
                        <span className="muted">{f.content.split(/\r?\n/).length}L</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <label htmlFor="task-select" className="field-label">
                  Task Type
                </label>
                <select
                  id="task-select"
                  value={taskType}
                  onChange={(e) => setTaskType(e.target.value as typeof taskType)}
                >
                  <option value="edit">edit (Targeted Symbol Refactor)</option>
                  <option value="fix_error">fix_error (Cross-File Bug Fix)</option>
                  <option value="explain">explain (Symbol Architecture)</option>
                  <option value="scaffold">scaffold (0-to-1 Multi-File Project)</option>
                </select>
              </div>

              <div>
                <label htmlFor="provider-select" className="field-label">
                  Execution Engine
                </label>
                <select
                  id="provider-select"
                  value={providerMode}
                  onChange={(e) => setProviderMode(e.target.value as ProviderMode)}
                >
                  <option value="demo_engine">Deterministic Demo Synthesizer (Zero-Key)</option>
                  <option value="api_direct">Direct BYOK API (Gemini / Claude / Groq / OpenAI)</option>
                  <option value="local_daemon">Local PrismIDE FastAPI Daemon (Manual Connect)</option>
                </select>
              </div>

              {providerMode === 'api_direct' && (
                <div>
                  <label htmlFor="byok-input" className="field-label">
                    API Key (Stateless, memory-only — {detectedKey.label})
                  </label>
                  <input
                    id="byok-input"
                    type="password"
                    value={apiKey}
                    placeholder="AIza... | sk-ant-... | gsk_... | sk-..."
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                </div>
              )}

              {providerMode === 'local_daemon' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <label htmlFor="daemon-url" className="field-label">
                    Local Backend URL
                  </label>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <input
                      id="daemon-url"
                      type="text"
                      value={daemonUrl}
                      onChange={(e) => setDaemonUrl(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        const res = await probeLocalDaemon(daemonUrl);
                        setDaemonProbeNote(res.detail);
                      }}
                    >
                      Connect
                    </button>
                  </div>
                  {daemonProbeNote && <div className="status-note muted">{daemonProbeNote}</div>}
                </div>
              )}

              <div>
                <label htmlFor="prompt-box" className="field-label">
                  Prompt
                </label>
                <textarea
                  id="prompt-box"
                  rows={4}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                />
              </div>

              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ flex: 1 }}
                  onClick={() => void runPromptFlow()}
                  disabled={isDispatching}
                >
                  {isDispatching ? 'Processing...' : 'Ask / Generate Diff'}
                </button>
              </div>

              {dispatchError && (
                <div className="status-note" style={{ borderColor: 'rgba(248,113,113,0.45)', color: '#fca5a5' }}>
                  {dispatchError}
                </div>
              )}

              {lastOutcome && (
                <div className="status-note muted">
                  <strong>Provider:</strong> {lastOutcome.providerLabel} ({lastOutcome.modelName}, tier=
                  {lastOutcome.complexityTier})
                </div>
              )}
            </div>
          </div>

          {/* Center Panel: Interactive Source / CST Line Highlighter / Diff Gate */}
          <div className="panel">
            <div className="panel-header">
              <span>
                {activeFileObj ? activeFileObj.path : 'New Scaffold Workspace'} (Cursor Line {cursorLine})
              </span>
              <div className="tabs">
                <button
                  type="button"
                  className={`tab-btn ${centerTab === 'inspector' ? 'active' : ''}`}
                  onClick={() => setCenterTab('inspector')}
                >
                  CST Line Map
                </button>
                <button
                  type="button"
                  className={`tab-btn ${centerTab === 'editor' ? 'active' : ''}`}
                  onClick={() => setCenterTab('editor')}
                >
                  Edit Source
                </button>
                <button
                  type="button"
                  className={`tab-btn ${centerTab === 'diff' ? 'active' : ''}`}
                  onClick={() => setCenterTab('diff')}
                >
                  Diff Review {proposedFiles.length > 0 ? `(${proposedFiles.length})` : ''}
                </button>
              </div>
            </div>

            <div className="panel-body">
              {centerTab === 'inspector' && (
                <>
                  <div className="muted" style={{ fontSize: '0.76rem' }}>
                    Click any line below to reposition the cursor and watch Tree-sitter WASM re-slice live.{' '}
                    <span style={{ color: 'var(--accent)' }}>Blue</span> = target symbol,{' '}
                    <span style={{ color: 'var(--green)' }}>Green</span> = kept imports/enclosing header, dimmed = stripped context.
                  </div>
                  {activeFileObj ? (
                    <div className="code-viewer" role="region" aria-label="CST Annotated Source Viewer">
                      {codeLines.map((lineText, idx) => {
                        const ln = idx + 1;
                        const inTarget =
                          sliceResult?.targetRange !== null &&
                          sliceResult?.targetRange !== undefined &&
                          ln >= sliceResult.targetRange[0] &&
                          ln <= sliceResult.targetRange[1];
                        const isKept = keptLineSet.has(ln);
                        const isCursor = ln === cursorLine;
                        const cls = [
                          'code-line',
                          inTarget ? 'target' : isKept ? 'kept' : 'pruned',
                          isCursor ? 'cursor' : '',
                        ]
                          .filter(Boolean)
                          .join(' ');
                        return (
                          <div key={ln} className={cls} onClick={() => setCursorLine(ln)}>
                            <span className="ln-num">{ln}</span>
                            <span className="ln-mark" style={{ color: inTarget ? '#38bdf8' : isKept ? '#34d399' : '#475569' }}>
                              {inTarget ? '▶' : isKept ? '│' : ' '}
                            </span>
                            <span className="ln-text">{lineText || ' '}</span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="status-note muted">
                      No files in workspace yet. Run this scaffold preset or switch to Preset 1 / 2.
                    </div>
                  )}
                </>
              )}

              {centerTab === 'editor' && (
                <textarea
                  className="code-input"
                  aria-label="Editable file source"
                  value={activeFileObj?.content ?? ''}
                  onChange={(e) => {
                    const updated = e.target.value;
                    if (!activeFileObj) return;
                    setWorkspaceFiles((prev) =>
                      prev.map((f) => (f.path === activeFileObj.path ? { ...f, content: updated } : f))
                    );
                  }}
                />
              )}

              {centerTab === 'diff' && (
                <DiffReviewPanel
                  workspaceFiles={workspaceFiles}
                  proposedFiles={proposedFiles}
                  rawResponse={lastOutcome?.rawResponse ?? ''}
                  onAcceptFile={applyAcceptedFile}
                  onDeclineFile={handleDeclineFile}
                  onAcceptAll={acceptAllFiles}
                />
              )}
            </div>
          </div>

          {/* Right Panel: Sliced Prompt Inspector, Cache Ledger & Live Self-Checks */}
          <div className="panel">
            <div className="panel-header">
              <span>PrismLens Telemetry</span>
              <div className="tabs">
                <button
                  type="button"
                  className={`tab-btn ${rightTab === 'tests' ? 'active' : ''}`}
                  onClick={() => setRightTab('tests')}
                >
                  Self-Checks
                </button>
                <button
                  type="button"
                  className={`tab-btn ${rightTab === 'slice' ? 'active' : ''}`}
                  onClick={() => setRightTab('slice')}
                >
                  Sliced Payload
                </button>
                <button
                  type="button"
                  className={`tab-btn ${rightTab === 'cache' ? 'active' : ''}`}
                  onClick={() => setRightTab('cache')}
                >
                  Cache ({cacheStats.totalEntries})
                </button>
              </div>
            </div>

            <div className="panel-body">
              {rightTab === 'slice' && (
                <>
                  {sliceError && <div className="status-note">{sliceError}</div>}
                  <div className="metrics-grid">
                    <div className="metric-box">
                      <div className="k">Raw File Tokens</div>
                      <div className="v">{sliceResult?.rawTokens ?? 0}</div>
                    </div>
                    <div className="metric-box">
                      <div className="k">Sliced CST Tokens</div>
                      <div className="v" style={{ color: 'var(--green)' }}>
                        {sliceResult?.slicedTokens ?? 0} (-{sliceResult?.reductionPct ?? 0}%)
                      </div>
                    </div>
                    <div className="metric-box">
                      <div className="k">Mode / Target Symbol</div>
                      <div className="v mono" style={{ fontSize: '0.8rem' }}>
                        {sliceResult?.mode ?? '—'} :: {sliceResult?.targetSymbol ?? '—'}
                      </div>
                    </div>
                    <div className="metric-box">
                      <div className="k">1-Hop Imports / Stubs</div>
                      <div className="v" style={{ fontSize: '0.82rem' }}>
                        {sliceResult?.resolvedImports.join(', ') || 'None'} ({sliceResult?.siblingStubCount ?? 0} stubs)
                      </div>
                    </div>
                  </div>
                  <span className="field-label">Exact Sliced Context Sent Upstream</span>
                  <pre className="sliced-pre">{sliceResult?.slicedCode || '(empty workspace)'}</pre>
                </>
              )}

              {rightTab === 'cache' && (
                <>
                  <div className="btn-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="muted" style={{ fontSize: '0.76rem' }}>
                      In-browser deterministic vector + code-hash guard
                    </span>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        cacheRef.current.clear();
                        setLastCacheLookup(null);
                        setStatsTick((t) => t + 1);
                      }}
                    >
                      Clear Cache
                    </button>
                  </div>

                  {lastCacheLookup && (
                    <div className="diag-item">
                      <div className="diag-head">
                        <span>Last Lookup: {lastCacheLookup.hitType.toUpperCase()}</span>
                        <span>{lastCacheLookup.latencyMs} ms</span>
                      </div>
                      <div className="muted" style={{ marginTop: '4px' }}>
                        {lastCacheLookup.reason}
                      </div>
                    </div>
                  )}

                  <span className="field-label">Stored Symbol-Scoped Entries ({cacheStats.totalEntries})</span>
                  {cacheStats.entries.length === 0 ? (
                    <div className="status-note muted">
                      Run a prompt once to store an entry, then click <strong>Test Paraphrase Cache Hit</strong>.
                    </div>
                  ) : (
                    cacheStats.entries.slice(0, 5).map((entry) => (
                      <div key={entry.id} className="diag-item">
                        <div className="diag-head">
                          <span className="mono">{entry.targetSymbol}</span>
                          <span style={{ color: 'var(--green)' }}>{entry.hits} hit(s)</span>
                        </div>
                        <div className="muted" style={{ marginTop: '3px' }}>
                          {entry.prompt}
                        </div>
                      </div>
                    ))
                  )}
                </>
              )}

              {rightTab === 'tests' && (
                <>
                  <div className="status-note muted">
                    These checks execute live inside your browser using the actual WASM CST slicer,{' '}
                    <code>cl100k_base</code> tokenizer, cache collision guard, and manifest sanitizer.
                  </div>
                  {diagnostics.map((d) => (
                    <div key={d.id} className="diag-item">
                      <div className="diag-head">
                        <span>{d.name}</span>
                        <span style={{ color: d.passed ? 'var(--green)' : 'var(--red)' }}>
                          {d.passed ? `PASS (${d.durationMs}ms)` : 'FAIL'}
                        </span>
                      </div>
                      <div className="muted" style={{ marginTop: '4px', fontFamily: 'var(--font-mono)', fontSize: '0.72rem' }}>
                        {d.summary}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        </section>

        {/* Below-the-fold Semantic Showcase Sections */}
        <section className="two-col" style={{ marginTop: '24px' }}>
          <div className="section-block" style={{ marginTop: 0 }}>
            <h3>Hardware &amp; Quantization Advisor (Desktop Ollama Mode)</h3>
            <p className="muted" style={{ fontSize: '0.84rem', marginTop: 0 }}>
              Mirrors <code>backend/model_manager.py</code> hardware filtering for local offline coding models. In the native VS Code + FastAPI stack, macOS and Windows users can install Ollama and pull these quantizations with progress tracking.
            </p>
            <div style={{ display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '12px' }}>
              <div style={{ flex: 1 }}>
                <label htmlFor="ram-slider" className="field-label">
                  Simulated System RAM: <strong>{ramGb} GB</strong>
                </label>
                <input
                  id="ram-slider"
                  type="range"
                  min={4}
                  max={64}
                  step={4}
                  value={ramGb}
                  onChange={(e) => setRamGb(Number(e.target.value))}
                  style={{ width: '100%' }}
                />
              </div>
              <div style={{ width: '210px' }}>
                <label htmlFor="quant-select" className="field-label">
                  Quantization
                </label>
                <select id="quant-select" value={quant} onChange={(e) => setQuant(e.target.value)}>
                  {Object.entries(QUANT_MULTIPLIERS).map(([qKey, qVal]) => (
                    <option key={qKey} value={qKey}>
                      {qVal.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Model Tag</th>
                    <th>Est. Disk</th>
                    <th>Req. RAM</th>
                    <th>Fit</th>
                  </tr>
                </thead>
                <tbody>
                  {catalogRows.map((row) => (
                    <tr key={row.id}>
                      <td className="mono">
                        {row.tag}{' '}
                        {row.recommended && <span className="preset-badge">Recommended</span>}
                      </td>
                      <td>{row.estimatedDiskGb} GB</td>
                      <td>{row.requiredRamGb} GB</td>
                      <td style={{ color: row.fitsRam ? 'var(--green)' : 'var(--red)' }}>
                        {row.fitsRam ? 'Fits' : 'Low RAM'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="section-block" style={{ marginTop: 0 }}>
            <h3>1:1 Repository Architecture &amp; Honest Scope</h3>
            <p className="muted" style={{ fontSize: '0.84rem', marginTop: 0 }}>
              Supported CST extensions ({Object.keys(EXT_TO_LANG).length} patterns):{' '}
              <code>{Object.keys(EXT_TO_LANG).join(', ')}</code>. Backend test suite verifies{' '}
              <strong>47 tests</strong> across polyglot grammars, 5,000-line slicing, thread safety, and multi-file scaffolding.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Capability</th>
                    <th>Repo Source Module</th>
                    <th>Web vs. Desktop Behavior</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>CST Slicing &amp; Token Budget</td>
                    <td className="mono">backend/ast_slicer.py</td>
                    <td>Identical logic running via <code>web-tree-sitter</code> + <code>js-tiktoken</code></td>
                  </tr>
                  <tr>
                    <td>Semantic Cache &amp; Collision Guard</td>
                    <td className="mono">backend/semantic_cache.py</td>
                    <td>In-browser symbol/code-hash guard here; SQLite WAL + <code>all-MiniLM-L6-v2</code> in backend</td>
                  </tr>
                  <tr>
                    <td>Multi-File Manifest Parser</td>
                    <td className="mono">backend/scaffold_parser.py</td>
                    <td>Identical delimiter/Markdown/JSON extraction &amp; traversal sanitization</td>
                  </tr>
                  <tr>
                    <td>VS Code Diff Accept/Decline</td>
                    <td className="mono">vscode-extension/src/diffReviewer.ts</td>
                    <td>Virtual side-by-side Diff + .zip export here; native VS Code editor buffers in extension</td>
                  </tr>
                  <tr>
                    <td>Local Ollama &amp; Chrome Bridge</td>
                    <td className="mono">backend/model_manager.py, chrome-extension/</td>
                    <td>Desktop-only OS process &amp; browser DOM extension; optional manual connect here</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <pre className="sliced-pre" style={{ marginTop: '12px' }}>
{`# Run full desktop verification suite from repository root:
./backend/venv/bin/pytest backend/tests -v
./backend/venv/bin/uvicorn main:app --app-dir backend --host 127.0.0.1 --port 8000`}
            </pre>
          </div>
        </section>
      </main>
    </div>
  );
}
export default App;
