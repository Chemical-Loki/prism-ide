export interface CacheEntry {
  id: number;
  exactKey: string;
  codeHash: string;
  targetSymbol: string;
  taskType: string;
  prompt: string;
  response: string;
  modelName: string;
  tokensAvoided: number;
  vector: Float32Array;
  hits: number;
  createdAt: number;
}

export interface CacheLookupResult {
  hitType: 'exact' | 'semantic' | 'miss';
  similarity: number;
  latencyMs: number;
  entry: CacheEntry | null;
  blockedCollision: boolean;
  reason: string;
}

export interface SavingsEvent {
  id: string;
  timestamp: number;
  eventType: 'ast_slice' | 'exact_cache' | 'semantic_cache' | 'scaffold';
  label: string;
  tokensSaved: number;
}

function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function computeHexDigest(text: string): string {
  const h1 = fnv1a32(text).toString(16).padStart(8, '0');
  const h2 = fnv1a32(text.split('').reverse().join('') + '::prism').toString(16).padStart(8, '0');
  return `${h1}${h2}`;
}

export function computeExactKey(prompt: string, slicedCode: string, taskType: string): string {
  const normPrompt = prompt.trim().toLowerCase().replace(/\s+/g, ' ');
  return computeHexDigest(`${taskType}::${normPrompt}::${slicedCode.trim()}`);
}

export function computeCodeHash(slicedCode: string): string {
  return computeHexDigest(slicedCode.trim());
}

const SYNONYMS: Record<string, string> = {
  refactor: 'improve',
  cleanup: 'improve',
  clean: 'improve',
  optimize: 'improve',
  bug: 'error',
  issue: 'error',
  crash: 'error',
  traceback: 'error',
  repair: 'fix',
  resolve: 'fix',
  debug: 'fix',
  summarize: 'explain',
  describe: 'explain',
  walkthrough: 'explain',
  clarify: 'explain',
};

/**
 * Zero-download deterministic 192-dim normalized text embedding (unigram + synonym + char-trigram hashing).
 * Note: Browser demo avoids external HuggingFace CDN downloads for zero-latency offline/headless reliability;
 * the local FastAPI backend pairs this exact cache isolation model with sentence-transformers/all-MiniLM-L6-v2.
 */
export function embedPromptVector(text: string): Float32Array {
  const dim = 192;
  const vec = new Float32Array(dim);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .map((w) => SYNONYMS[w] ?? w);

  for (const tok of tokens) {
    const idx = fnv1a32(`w:${tok}`) % dim;
    vec[idx] += 2.0;
    for (let i = 0; i <= tok.length - 3; i++) {
      const tri = tok.slice(i, i + 3);
      const tIdx = fnv1a32(`t:${tri}`) % dim;
      vec[tIdx] += 0.65;
    }
  }

  let normSq = 0;
  for (let i = 0; i < dim; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < dim; i++) vec[i] /= norm;
  }
  return vec;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return Number(Math.max(0, Math.min(1, dot)).toFixed(4));
}

export class BrowserSemanticCache {
  private entries: CacheEntry[] = [];
  private nextId = 1;
  private ledger: SavingsEvent[] = [];

  public lookup(
    prompt: string,
    slicedCode: string,
    taskType: string,
    targetSymbol: string,
    threshold = 0.58
  ): CacheLookupResult {
    const t0 = performance.now();
    const exactKey = computeExactKey(prompt, slicedCode, taskType);
    const codeHash = computeCodeHash(slicedCode);

    const exactHit = this.entries.find((e) => e.exactKey === exactKey);
    if (exactHit) {
      exactHit.hits += 1;
      return {
        hitType: 'exact',
        similarity: 1.0,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        entry: exactHit,
        blockedCollision: false,
        reason: `Exact Blake-style key match (${exactKey.slice(0, 8)}...) for symbol "${targetSymbol}".`,
      };
    }

    const qVec = embedPromptVector(prompt);
    let bestSameSymbol: { score: number; entry: CacheEntry } | null = null;
    let blockedCrossSymbol = false;

    for (const candidate of this.entries) {
      if (candidate.taskType !== taskType) continue;
      const sim = cosineSimilarity(qVec, candidate.vector);
      const codeMatches = candidate.codeHash === codeHash && candidate.targetSymbol === targetSymbol;

      if (!codeMatches) {
        if (sim >= threshold) {
          blockedCrossSymbol = true;
        }
        continue;
      }
      if (sim >= threshold && (!bestSameSymbol || sim > bestSameSymbol.score)) {
        bestSameSymbol = { score: sim, entry: candidate };
      }
    }

    if (bestSameSymbol) {
      bestSameSymbol.entry.hits += 1;
      return {
        hitType: 'semantic',
        similarity: bestSameSymbol.score,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        entry: bestSameSymbol.entry,
        blockedCollision: false,
        reason: `Semantic paraphrase hit (${Math.round(bestSameSymbol.score * 100)}% cosine similarity) scoped cleanly to "${targetSymbol}".`,
      };
    }

    return {
      hitType: 'miss',
      similarity: 0,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      entry: null,
      blockedCollision: blockedCrossSymbol,
      reason: blockedCrossSymbol
        ? `Cross-function collision guard blocked a semantic match because code_hash / target_symbol ("${targetSymbol}") differs.`
        : 'Cache miss — no matching entry for this symbol & task.',
    };
  }

  public store(
    prompt: string,
    slicedCode: string,
    taskType: string,
    targetSymbol: string,
    response: string,
    modelName: string,
    tokensAvoided: number
  ): CacheEntry {
    const exactKey = computeExactKey(prompt, slicedCode, taskType);
    const existing = this.entries.find((e) => e.exactKey === exactKey);
    if (existing) {
      existing.response = response;
      return existing;
    }
    const entry: CacheEntry = {
      id: this.nextId++,
      exactKey,
      codeHash: computeCodeHash(slicedCode),
      targetSymbol,
      taskType,
      prompt,
      response,
      modelName,
      tokensAvoided,
      vector: embedPromptVector(prompt),
      hits: 0,
      createdAt: Date.now(),
    };
    this.entries.unshift(entry);
    if (this.entries.length > 200) this.entries.pop();
    return entry;
  }

  public recordSavings(
    eventType: SavingsEvent['eventType'],
    label: string,
    tokensSaved: number
  ): void {
    if (tokensSaved <= 0) return;
    this.ledger.unshift({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      timestamp: Date.now(),
      eventType,
      label,
      tokensSaved,
    });
    if (this.ledger.length > 50) this.ledger.pop();
  }

  public getStats() {
    const totalHits = this.entries.reduce((acc, e) => acc + e.hits, 0);
    const totalTokensSaved = this.ledger.reduce((acc, ev) => acc + ev.tokensSaved, 0);
    return {
      totalEntries: this.entries.length,
      totalHits,
      totalTokensSaved,
      entries: [...this.entries],
      ledger: [...this.ledger],
    };
  }

  public clear(): void {
    this.entries = [];
    this.ledger = [];
  }
}
