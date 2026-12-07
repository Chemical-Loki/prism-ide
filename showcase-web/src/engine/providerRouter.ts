import type { SliceResult, WorkspaceFile } from './cstSlicer';
import { extractMultifileManifest, parseScaffoldManifest, type ParsedFileEntry } from './scaffoldParser';

export type ProviderMode = 'demo_engine' | 'api_direct' | 'local_daemon';

export interface DetectedApiProvider {
  valid: boolean;
  provider: 'gemini' | 'anthropic' | 'groq' | 'openai' | null;
  label: string;
}

export interface DispatchOutcome {
  providerLabel: string;
  modelName: string;
  complexityTier: 'fast' | 'deep';
  assembledPrompt: string;
  rawResponse: string;
  proposedFiles: ParsedFileEntry[];
}

const TASK_DIRECTIVES: Record<string, string> = {
  edit: 'Edit ONLY the target code symbol cleanly. Preserve signatures unless asked and emit updated file blocks via <<<PRISM_FILE: path>>>.',
  fix_error: 'Diagnose root cause across imported modules and emit fixed code using <<<PRISM_FILE: path>>> delimiters.',
  explain: 'Explain concisely: purpose, inputs/outputs, and non-obvious edge cases.',
  scaffold: 'Generate a complete runnable multi-file project using <<<PRISM_META>>> and <<<PRISM_FILE: relative/path>>> delimiters.',
};

export function detectApiProvider(apiKey: string): DetectedApiProvider {
  const key = apiKey.trim();
  if (!key) return { valid: false, provider: null, label: 'No key provided' };
  if (key.startsWith('AIza') && key.length >= 20) {
    return { valid: true, provider: 'gemini', label: 'Google Gemini API' };
  }
  if (key.startsWith('sk-ant-') && key.length >= 20) {
    return { valid: true, provider: 'anthropic', label: 'Anthropic Claude API' };
  }
  if (key.startsWith('gsk_') && key.length >= 20) {
    return { valid: true, provider: 'groq', label: 'Groq API' };
  }
  if (key.startsWith('sk-') && key.length >= 20) {
    return { valid: true, provider: 'openai', label: 'OpenAI API' };
  }
  return { valid: false, provider: null, label: 'Unrecognized API key prefix' };
}

export function scoreComplexityTier(prompt: string, taskType: string, slicedTokens: number): 'fast' | 'deep' {
  if (taskType === 'scaffold' || taskType === 'fix_error') return 'deep';
  if (slicedTokens > 900 || prompt.length > 260) return 'deep';
  if (/\b(refactor|architecture|security|async|concurrent|multi-file|hmac|migrate)\b/i.test(prompt)) {
    return 'deep';
  }
  return 'fast';
}

export function assemblePrompt(params: {
  prompt: string;
  taskType: string;
  filename: string;
  slice: SliceResult;
}): string {
  const directive = TASK_DIRECTIVES[params.taskType] ?? TASK_DIRECTIVES.edit;
  if (params.taskType === 'scaffold' || params.slice.mode === 'empty_workspace') {
    return `[PrismIDE Directive: ${directive}]\n\nUser Request:\n${params.prompt}`;
  }
  return [
    `[PrismIDE Directive: ${directive}]`,
    `Active File: ${params.filename} (${params.slice.mode}, symbol=${params.slice.targetSymbol ?? 'outline'})`,
    `Tokens: ${params.slice.slicedTokens} (pruned from ${params.slice.rawTokens}, saved ${params.slice.tokensSaved})`,
    `\nSliced CST Context:\n\`\`\`${params.slice.language}\n${params.slice.slicedCode}\n\`\`\``,
    `\nUser Request:\n${params.prompt}`,
  ].join('\n');
}

function buildDemoResponse(params: {
  presetId: string;
  taskType: string;
  prompt: string;
  slice: SliceResult;
  workspaceFiles: WorkspaceFile[];
}): { rawResponse: string; modelName: string } {
  const { presetId, taskType, slice, workspaceFiles } = params;

  if (taskType === 'explain') {
    return {
      modelName: 'prism-demo-cst-analyzer',
      rawResponse: [
        `### Symbol Analysis: \`${slice.targetSymbol ?? 'FILE_OUTLINE'}\``,
        `- **Extraction Mode**: \`${slice.mode}\` at line ${slice.effectiveLine ?? 1}`,
        `- **Token Budget**: Sent **${slice.slicedTokens}** tokens instead of **${slice.rawTokens}** raw tokens (**${slice.reductionPct}%** reduction).`,
        `- **Resolved Dependencies**: ${slice.resolvedImports.length ? slice.resolvedImports.join(', ') : 'None required'}`,
        '',
        'The CST slicer preserved imports, sibling signatures, and the full enclosing function body while omitting unrelated helpers.',
      ].join('\n'),
    };
  }

  if (presetId === 'cross-file-bug' || workspaceFiles.some((f) => f.path === 'token_utils.py')) {
    const rawResponse = `Updated both \`token_utils.py\` and \`session_handler.py\` to enforce HMAC-SHA256 signatures, \`hmac.compare_digest\`, and timestamp expiration:

<<<PRISM_META>>>
project_name: secure-session-fix
run_command: python session_handler.py
<<<END_PRISM_META>>>

<<<PRISM_FILE: token_utils.py>>>
"""HMAC-SHA256 token verification helper imported by session_handler.py."""

import hashlib
import hmac
import time


def sign_payload(secret: str, payload: str) -> str:
    return hmac.new(secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()


def verify_hmac_signature(secret: str, payload: str, provided_sig: str, expires_at: int) -> bool:
    if not secret or not payload or not provided_sig:
        return False
    if int(time.time()) > expires_at:
        return False
    expected = sign_payload(secret, payload)
    return hmac.compare_digest(expected, provided_sig.strip())
<<<END_PRISM_FILE>>>

<<<PRISM_FILE: session_handler.py>>>
from token_utils import verify_hmac_signature


def authenticate_session(headers: dict[str, str], app_secret: str) -> dict[str, str]:
    token = headers.get("x-session-token", "").strip()
    sig = headers.get("x-session-signature", "").strip()
    try:
        expires_at = int(headers.get("x-session-expires", "0"))
    except ValueError as exc:
        raise PermissionError("Malformed expiration header") from exc
    if not token or not verify_hmac_signature(app_secret, token, sig, expires_at):
        raise PermissionError("Invalid or expired session token")
    return {"status": "authenticated", "token": token}
<<<END_PRISM_FILE>>>`;
    return { rawResponse, modelName: 'prism-demo-diff-synth' };
  }

  if (taskType === 'scaffold' || workspaceFiles.length === 0) {
    const rawResponse = `<<<PRISM_META>>>
project_name: prism-task-runner
setup_commands: none
run_command: python main.py
<<<END_PRISM_META>>>

<<<PRISM_FILE: worker.py>>>
"""Background job execution primitives."""

from dataclasses import dataclass


@dataclass(frozen=True)
class JobResult:
    job_id: str
    status: str
    duration_ms: float


def process_job(job_id: str, payload: dict[str, object]) -> JobResult:
    if not job_id.strip():
        raise ValueError("job_id must not be empty")
    items = payload.get("items", 1)
    work_ms = 12.5 * float(items if isinstance(items, (int, float)) else 1)
    return JobResult(job_id=job_id, status="completed", duration_ms=round(work_ms, 2))
<<<END_PRISM_FILE>>>

<<<PRISM_FILE: main.py>>>
"""Entrypoint importing worker.py."""

from worker import JobResult, process_job


def run_batch() -> list[JobResult]:
    queue = [("job-01", {"items": 3}), ("job-02", {"items": 5})]
    return [process_job(job_id, data) for job_id, data in queue]


if __name__ == "__main__":
    results = run_batch()
    print(f"Processed {len(results)} jobs:", results)
<<<END_PRISM_FILE>>>`;
    return { rawResponse, modelName: 'prism-demo-scaffold-synth' };
  }

  // Default monolith edit on orders_service.py
  const existingOrders = workspaceFiles.find((f) => f.path === 'orders_service.py')?.content ?? '';
  const updatedOrders = existingOrders.includes('max_discount = normalize_currency(subtotal * 0.50)')
    ? existingOrders
    : existingOrders.replace(
        `        discount = normalize_currency(subtotal * rule.percent_off)\n        return discount, None`,
        `        if rule.percent_off <= 0:\n            return 0.0, "Invalid discount rule"\n        raw_discount = normalize_currency(subtotal * rule.percent_off)\n        max_discount = normalize_currency(subtotal * 0.50)\n        return min(raw_discount, max_discount), None`
      );

  const rawResponse = `Applied bounded discount cap in \`orders_service.py\` using CST-sliced context (\`${slice.targetSymbol ?? 'apply_promo_discount'}\`):

<<<PRISM_FILE: orders_service.py>>>
${updatedOrders}
<<<END_PRISM_FILE>>>`;
  return { rawResponse, modelName: 'prism-demo-edit-synth' };
}

function selectDirectModel(provider: DetectedApiProvider['provider'], tier: 'fast' | 'deep'): string {
  const isDeep = tier === 'deep';
  if (provider === 'gemini') return isDeep ? 'gemini-2.5-pro' : 'gemini-2.5-flash';
  if (provider === 'anthropic') return isDeep ? 'claude-sonnet-4-20250514' : 'claude-haiku-4-5-20251001';
  if (provider === 'groq') return isDeep ? 'llama-3.3-70b-versatile' : 'llama-3.1-8b-instant';
  return isDeep ? 'gpt-4.1' : 'gpt-4.1-mini';
}

async function callByokDirectApi(
  apiKey: string,
  assembledPrompt: string,
  tier: 'fast' | 'deep'
): Promise<{ text: string; providerLabel: string; modelName: string }> {
  const info = detectApiProvider(apiKey);
  if (!info.valid || !info.provider) {
    throw new Error('Invalid API key format. Supported prefixes: AIza, sk-ant-, gsk_, sk-.');
  }
  const modelName = selectDirectModel(info.provider, tier);
  const key = apiKey.trim();

  if (info.provider === 'gemini') {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: assembledPrompt }] }] }),
      }
    );
    if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}`);
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
    if (!text) throw new Error('Gemini API returned empty response.');
    return { text, providerLabel: info.label, modelName };
  }

  if (info.provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: modelName,
        max_tokens: 4096,
        messages: [{ role: 'user', content: assembledPrompt }],
      }),
    });
    if (!res.ok) throw new Error(`Anthropic API HTTP ${res.status}`);
    const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
    const text = (data.content ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    if (!text) throw new Error('Anthropic API returned empty response.');
    return { text, providerLabel: info.label, modelName };
  }

  const endpoint =
    info.provider === 'groq'
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: modelName,
      messages: [{ role: 'user', content: assembledPrompt }],
    }),
  });
  if (!res.ok) throw new Error(`${info.label} HTTP ${res.status}`);
  const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const text = data.choices?.[0]?.message?.content ?? '';
  if (!text) throw new Error(`${info.label} returned empty response.`);
  return { text, providerLabel: info.label, modelName };
}

export function extractProposedFiles(rawResponse: string, taskType: string): ParsedFileEntry[] {
  if (taskType === 'explain') return [];
  const multi = extractMultifileManifest(rawResponse);
  if (multi && multi.files.length > 0) return multi.files;
  if (taskType === 'scaffold') {
    try {
      return parseScaffoldManifest(rawResponse).files;
    } catch {
      return [];
    }
  }
  return [];
}

export async function dispatchWorkspacePrompt(params: {
  mode: ProviderMode;
  apiKey: string;
  presetId: string;
  taskType: string;
  prompt: string;
  filename: string;
  slice: SliceResult;
  workspaceFiles: WorkspaceFile[];
  daemonUrl: string;
}): Promise<DispatchOutcome> {
  const tier = scoreComplexityTier(params.prompt, params.taskType, params.slice.slicedTokens);
  const assembledPrompt = assemblePrompt({
    prompt: params.prompt,
    taskType: params.taskType,
    filename: params.filename,
    slice: params.slice,
  });

  if (params.mode === 'api_direct') {
    const { text, providerLabel, modelName } = await callByokDirectApi(
      params.apiKey,
      assembledPrompt,
      tier
    );
    return {
      providerLabel,
      modelName,
      complexityTier: tier,
      assembledPrompt,
      rawResponse: text,
      proposedFiles: extractProposedFiles(text, params.taskType),
    };
  }

  if (params.mode === 'local_daemon') {
    const baseUrl = params.daemonUrl.replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: params.prompt,
        code: params.workspaceFiles.find((f) => f.path === params.filename)?.content ?? '',
        line: params.slice.effectiveLine,
        filename: params.filename,
        task_type: params.taskType,
      }),
    });
    if (!res.ok) {
      throw new Error(`Local PrismIDE daemon returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      status?: string;
      response?: string;
      assembled_prompt?: string;
      model_name?: string;
    };
    const rawResponse = data.response || data.assembled_prompt || JSON.stringify(data, null, 2);
    return {
      providerLabel: 'Local FastAPI Daemon',
      modelName: data.model_name || 'prism-local-orchestrator',
      complexityTier: tier,
      assembledPrompt: data.assembled_prompt || assembledPrompt,
      rawResponse,
      proposedFiles: extractProposedFiles(rawResponse, params.taskType),
    };
  }

  const demo = buildDemoResponse({
    presetId: params.presetId,
    taskType: params.taskType,
    prompt: params.prompt,
    slice: params.slice,
    workspaceFiles: params.workspaceFiles,
  });
  return {
    providerLabel: 'Built-in Demo Synthesizer (Zero-Key Sandbox)',
    modelName: demo.modelName,
    complexityTier: tier,
    assembledPrompt,
    rawResponse: demo.rawResponse,
    proposedFiles: extractProposedFiles(demo.rawResponse, params.taskType),
  };
}

export async function probeLocalDaemon(daemonUrl: string): Promise<{ ok: boolean; detail: string }> {
  const baseUrl = daemonUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${baseUrl}/health`, { method: 'GET' });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status} at ${baseUrl}/health` };
    const data = (await res.json()) as Record<string, unknown>;
    return {
      ok: true,
      detail: `Connected (${String(data.status ?? 'ok')}) at ${baseUrl}`,
    };
  } catch (err) {
    return {
      ok: false,
      detail: `Not reachable at ${baseUrl} (${err instanceof Error ? err.message : 'offline'})`,
    };
  }
}
