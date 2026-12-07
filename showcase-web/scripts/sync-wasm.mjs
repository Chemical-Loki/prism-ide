import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'public', 'wasm');

fs.mkdirSync(outDir, { recursive: true });

const coreWasm = path.join(rootDir, 'node_modules', 'web-tree-sitter', 'tree-sitter.wasm');
if (fs.existsSync(coreWasm)) {
  fs.copyFileSync(coreWasm, path.join(outDir, 'tree-sitter.wasm'));
} else {
  throw new Error(`Missing core WASM binary: ${coreWasm}`);
}

const langWasms = [
  'tree-sitter-python.wasm',
  'tree-sitter-javascript.wasm',
  'tree-sitter-typescript.wasm',
  'tree-sitter-tsx.wasm',
  'tree-sitter-html.wasm',
  'tree-sitter-css.wasm',
  'tree-sitter-java.wasm',
  'tree-sitter-cpp.wasm',
  'tree-sitter-c.wasm',
  'tree-sitter-go.wasm',
  'tree-sitter-rust.wasm',
  'tree-sitter-c_sharp.wasm',
];

const wasmSourceDir = path.join(rootDir, 'node_modules', 'tree-sitter-wasms', 'out');
let copied = 0;
for (const filename of langWasms) {
  const src = path.join(wasmSourceDir, filename);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(outDir, filename));
    copied++;
  }
}

console.log(`Synced tree-sitter.wasm + ${copied} language WASM grammars -> public/wasm/`);
