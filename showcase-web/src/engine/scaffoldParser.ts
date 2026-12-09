export interface ParsedFileEntry {
  path: string;
  content: string;
}

export interface ScaffoldManifest {
  projectName: string;
  setupCommands: string[];
  runCommand: string;
  files: ParsedFileEntry[];
}

const META_BLOCK_RE = /<<<PRISM_META>>>([\s\S]*?)<<<END_PRISM_META>>>/;
const FILE_BLOCK_RE = /<<<PRISM_FILE:\s*([^\n>]+?)\s*>>>[ \t]*(?:\r?\n)?([\s\S]*?)<<<END_PRISM_FILE>>>/g;
const MD_FILE_FENCE_RE =
  /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*|\*\*|[-*]|\d+\.|File(?:\s+\d+)?:|[ \t]|`)*([A-Za-z0-9_.\-/]+\.[A-Za-z0-9_+-]+)(?:`|\*\*|:|[ \t])*\r?\n```[\w+-]*[ \t]*\r?\n([\s\S]*?)```/gm;
const FENCE_BLOCK_RE = /```([\w+-]*)[ \t]*\r?\n([\s\S]*?)```/g;
const FIRST_LINE_PATH_RE =
  /^[ \t]*(?:#|\/\/|\/\*|--)[ \t]*(?:File(?:\s+\d+)?:[ \t]*)?`?([A-Za-z0-9_.\-/]+\.[A-Za-z0-9_+-]+)`?[ \t]*(?:\*\/)?[ \t]*$/;

const LANG_TO_DEFAULT_FILE: Record<string, string> = {
  python: 'main.py',
  py: 'main.py',
  javascript: 'index.js',
  js: 'index.js',
  typescript: 'index.ts',
  ts: 'index.ts',
  html: 'index.html',
  css: 'styles.css',
  json: 'config.json',
  bash: 'run.sh',
  sh: 'run.sh',
};

function posixNormalize(p: string): string {
  const parts = p.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else {
        stack.push('..');
      }
    } else {
      stack.push(part);
    }
  }
  return stack.length ? stack.join('/') : '.';
}

export function sanitizeRelativePath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/^["'`]+|["'`]+$/g, '').replace(/\\/g, '/');
  if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw new Error(`Unsafe or absolute file path rejected: ${JSON.stringify(rawPath)}`);
  }
  const normalized = posixNormalize(cleaned);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Path traversal rejected: ${JSON.stringify(rawPath)}`);
  }
  return normalized;
}

function inferSetupCommands(files: ParsedFileEntry[]): string[] {
  const paths = new Set(files.map((f) => f.path));
  if (paths.has('requirements.txt')) return ['pip install -r requirements.txt'];
  if (paths.has('package.json')) return ['npm install'];
  return [];
}

function inferRunCommand(files: ParsedFileEntry[]): string {
  const paths = files.map((f) => f.path);
  const pathSet = new Set(paths);
  const combined = files.map((f) => f.content).join('\n').toLowerCase();

  if (pathSet.has('package.json')) return 'npm start';
  if (pathSet.has('manage.py')) return 'python manage.py runserver';

  for (const candidate of ['main.py', 'app.py', 'src/main.py', 'app/main.py', 'run.py']) {
    if (pathSet.has(candidate)) {
      if (combined.includes('fastapi') || combined.includes('uvicorn')) {
        const mod = candidate.slice(0, -3).replace(/\//g, '.');
        return `uvicorn ${mod}:app --reload`;
      }
      return `python ${candidate}`;
    }
  }

  for (const p of paths) {
    const base = p.split('/').pop() ?? p;
    if (p.endsWith('.py') && !base.startsWith('test_') && base !== 'conftest.py') {
      return `python ${p}`;
    }
  }
  return '';
}

export function extractMarkdownCodeFiles(
  rawResponse: string,
  allowSingleFallback = true
): ParsedFileEntry[] {
  const files: ParsedFileEntry[] = [];
  const seen = new Set<string>();

  for (const match of rawResponse.matchAll(MD_FILE_FENCE_RE)) {
    try {
      const safePath = sanitizeRelativePath(match[1]);
      if (seen.has(safePath)) continue;
      seen.add(safePath);
      files.push({ path: safePath, content: match[2].replace(/\r?\n$/, '') });
    } catch {
      continue;
    }
  }
  if (files.length > 0) return files;

  for (const match of rawResponse.matchAll(FENCE_BLOCK_RE)) {
    const blockBody = match[2];
    const bodyLines = blockBody.split(/\r?\n/);
    if (!bodyLines.length) continue;
    const headerMatch = FIRST_LINE_PATH_RE.exec(bodyLines[0]);
    if (headerMatch) {
      try {
        const safePath = sanitizeRelativePath(headerMatch[1]);
        if (seen.has(safePath)) continue;
        seen.add(safePath);
        const cleanedBody = bodyLines.slice(1).join('\n').replace(/^\r?\n+|\r?\n+$/g, '');
        files.push({
          path: safePath,
          content: cleanedBody || (bodyLines.length === 1 ? blockBody.replace(/\r?\n$/, '') : ''),
        });
      } catch {
        continue;
      }
    }
  }
  if (files.length > 0) return files;

  if (!allowSingleFallback) return [];
  const single = /```([\w+-]*)[ \t]*\r?\n([\s\S]*?)```/.exec(rawResponse);
  if (single && single[2].trim()) {
    const lang = single[1].trim().toLowerCase();
    return [
      {
        path: LANG_TO_DEFAULT_FILE[lang] ?? 'main.py',
        content: single[2].replace(/\r?\n$/, ''),
      },
    ];
  }
  return [];
}

export function parseScaffoldManifest(rawResponse: string): ScaffoldManifest {
  const text = rawResponse.trim();
  const fileMatches = Array.from(text.matchAll(FILE_BLOCK_RE));

  if (fileMatches.length > 0) {
    let projectName = 'prism-scaffold-app';
    let setupCommands: string[] = [];
    let runCommand = '';

    const metaMatch = META_BLOCK_RE.exec(text);
    if (metaMatch) {
      for (const line of metaMatch[1].split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        const key = line.slice(0, idx).trim().toLowerCase();
        const val = line.slice(idx + 1).trim();
        if (key === 'project_name' && val) projectName = val;
        else if (key === 'setup_commands' && val && val.toLowerCase() !== 'none') {
          setupCommands = val
            .split('&&')
            .map((c) => c.trim())
            .filter(Boolean);
        } else if ((key === 'run_command' || key === 'entrypoint') && val && val.toLowerCase() !== 'none') {
          runCommand = val;
        }
      }
    }

    const sanitizedFiles: ParsedFileEntry[] = [];
    const seen = new Set<string>();
    for (const match of fileMatches) {
      const safePath = sanitizeRelativePath(match[1]);
      if (seen.has(safePath)) continue;
      seen.add(safePath);
      let cleanedContent = match[2].replace(/^\r?\n+|\r?\n+$/g, '');
      const innerFence = /^\s*```[\w+-]*[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(cleanedContent);
      if (innerFence) {
        cleanedContent = innerFence[1].replace(/^\r?\n+|\r?\n+$/g, '');
      }
      for (const q of ['"""', "'''"]) {
        if (
          cleanedContent.startsWith(q) &&
          cleanedContent.endsWith(q) &&
          cleanedContent.length > 6
        ) {
          const innerQ = cleanedContent.slice(3, -3).replace(/^\r?\n+|\r?\n+$/g, '');
          if (!innerQ.includes(q)) {
            cleanedContent = innerQ;
          }
          break;
        }
      }
      sanitizedFiles.push({ path: safePath, content: cleanedContent });
    }

    if (sanitizedFiles.length === 0) {
      throw new Error('No valid files found inside <<<PRISM_FILE>>> blocks.');
    }

    return {
      projectName,
      setupCommands,
      runCommand: runCommand || inferRunCommand(sanitizedFiles),
      files: sanitizedFiles,
    };
  }

  let candidateJson = text;
  const fenceMatch = /```(?:json)?\s*(\{[\s\S]*\})\s*```/.exec(text);
  if (fenceMatch) {
    candidateJson = fenceMatch[1];
  } else {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      candidateJson = text.slice(start, end + 1);
    }
  }

  try {
    const parsed = JSON.parse(candidateJson) as Record<string, unknown>;
    const rawFiles = parsed.files;
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      throw new Error("Scaffold manifest must contain a non-empty 'files' list.");
    }
    const sanitizedFiles: ParsedFileEntry[] = [];
    const seen = new Set<string>();
    for (const entry of rawFiles) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        !('path' in entry) ||
        !('content' in entry)
      ) {
        throw new Error("Each file entry must contain 'path' and 'content' keys.");
      }
      const safePath = sanitizeRelativePath(String(entry.path));
      if (seen.has(safePath)) continue;
      seen.add(safePath);
      sanitizedFiles.push({ path: safePath, content: String(entry.content) });
    }
    const rawSetup = parsed.setup_commands;
    const setupCommands = Array.isArray(rawSetup)
      ? rawSetup.map((c) => String(c).trim()).filter(Boolean)
      : rawSetup
      ? [String(rawSetup).trim()]
      : [];
    const runCommand = String(parsed.run_command ?? parsed.entrypoint ?? '').trim();
    return {
      projectName: String(parsed.project_name ?? 'prism-scaffold-app').trim(),
      setupCommands,
      runCommand: runCommand || inferRunCommand(sanitizedFiles),
      files: sanitizedFiles,
    };
  } catch (err) {
    const mdFiles = extractMarkdownCodeFiles(rawResponse);
    if (mdFiles.length > 0) {
      return {
        projectName: 'prism-scaffold-app',
        setupCommands: inferSetupCommands(mdFiles),
        runCommand: inferRunCommand(mdFiles),
        files: mdFiles,
      };
    }
    throw new Error(`Invalid scaffold manifest: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function extractMultifileManifest(rawResponse: string): ScaffoldManifest | null {
  const text = rawResponse.trim();
  if (!text) return null;
  if (new RegExp(FILE_BLOCK_RE.source).test(text)) {
    try {
      return parseScaffoldManifest(text);
    } catch {
      return null;
    }
  }
  const mdFiles = extractMarkdownCodeFiles(text, false);
  if (mdFiles.length >= 2) {
    return {
      projectName: 'prism-multifile-edit',
      setupCommands: inferSetupCommands(mdFiles),
      runCommand: inferRunCommand(mdFiles),
      files: mdFiles,
    };
  }
  return null;
}
