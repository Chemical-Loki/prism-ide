import { countTokens, sliceCodeWithWasm } from './cstSlicer';
import { WORKSPACE_PRESETS } from './presets';
import { extractMultifileManifest, sanitizeRelativePath } from './scaffoldParser';
import { BrowserSemanticCache } from './semanticCache';

export interface DiagnosticCheckResult {
  id: string;
  name: string;
  passed: boolean;
  durationMs: number;
  summary: string;
}

export async function runInBrowserDiagnostics(): Promise<DiagnosticCheckResult[]> {
  const checks: DiagnosticCheckResult[] = [];

  // 1. Tree-sitter WASM slicing + token savings + 1-hop import resolution
  {
    const t0 = performance.now();
    const monolith = WORKSPACE_PRESETS[0];
    const primary = monolith.files[0];
    const sliced = await sliceCodeWithWasm({
      code: primary.content,
      filename: primary.path,
      line: monolith.cursorLine,
      workspaceFiles: monolith.files,
    });
    const passed =
      sliced.mode === 'treesitter_python' &&
      sliced.targetSymbol === 'apply_promo_discount' &&
      sliced.tokensSaved > 0 &&
      sliced.resolvedImports.includes('pricing.py');
    checks.push({
      id: 'wasm-cst-slice',
      name: 'Tree-sitter WASM CST Slicer & Import Resolution',
      passed,
      durationMs: Number((performance.now() - t0).toFixed(1)),
      summary: `${sliced.rawTokens} -> ${sliced.slicedTokens} tokens (-${sliced.reductionPct}%), symbol=${sliced.targetSymbol}, resolved=${sliced.resolvedImports.join(',')}`,
    });
  }

  // 2. js-tiktoken cl100k_base token counting
  {
    const t0 = performance.now();
    const tokCount = countTokens('def apply_promo_discount(subtotal: float) -> float:\n    return subtotal * 0.9');
    checks.push({
      id: 'tiktoken-count',
      name: 'tiktoken (cl100k_base) Exact Token Counting',
      passed: tokCount > 10 && tokCount < 40,
      durationMs: Number((performance.now() - t0).toFixed(1)),
      summary: `Deterministic cl100k_base encode returned ${tokCount} tokens`,
    });
  }

  // 3. Semantic cache paraphrase hit + cross-function collision guard
  {
    const t0 = performance.now();
    const cache = new BrowserSemanticCache();
    const fnA = 'def apply_promo_discount(subtotal):\n    return subtotal * 0.9';
    const fnB = 'def reconcile_refund(total, refunded):\n    return total - refunded';
    cache.store(
      'Refactor apply_promo_discount to cap discount at 50%',
      fnA,
      'edit',
      'apply_promo_discount',
      'cached_fnA',
      'test-model',
      500
    );
    const sameSymbolHit = cache.lookup(
      'Clean up and cap discount in apply_promo_discount',
      fnA,
      'edit',
      'apply_promo_discount',
      0.4
    );
    const crossSymbolMiss = cache.lookup(
      'Refactor apply_promo_discount to cap discount at 50%',
      fnB,
      'edit',
      'reconcile_refund',
      0.4
    );
    const passed =
      sameSymbolHit.hitType !== 'miss' &&
      crossSymbolMiss.hitType === 'miss' &&
      crossSymbolMiss.blockedCollision;
    checks.push({
      id: 'semantic-cache-guard',
      name: 'Semantic Cache Hit & Cross-Function Safety Guard',
      passed,
      durationMs: Number((performance.now() - t0).toFixed(1)),
      summary: `Same-symbol=${sameSymbolHit.hitType} (${Math.round(sameSymbolHit.similarity * 100)}%), Cross-symbol=${crossSymbolMiss.hitType} (collisionBlocked=${crossSymbolMiss.blockedCollision})`,
    });
  }

  // 4. Multi-file <<<PRISM_FILE>>> parser + path traversal defense
  {
    const t0 = performance.now();
    let traversalBlocked = false;
    try {
      sanitizeRelativePath('../../etc/passwd');
    } catch {
      traversalBlocked = true;
    }
    const manifest = extractMultifileManifest(
      `<<<PRISM_FILE: worker.py>>>\ndef run():\n    return 1\n<<<END_PRISM_FILE>>>\n<<<PRISM_FILE: main.py>>>\nfrom worker import run\nprint(run())\n<<<END_PRISM_FILE>>>`
    );
    const passed = traversalBlocked && manifest !== null && manifest.files.length === 2;
    checks.push({
      id: 'multifile-scaffold',
      name: 'Multi-File Manifest Parser & Path-Traversal Guard',
      passed,
      durationMs: Number((performance.now() - t0).toFixed(1)),
      summary: `Extracted ${manifest?.files.length ?? 0} sanitized files; blocked '../' traversal=${traversalBlocked}`,
    });
  }

  return checks;
}
