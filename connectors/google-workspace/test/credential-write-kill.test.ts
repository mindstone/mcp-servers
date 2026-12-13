/**
 * A process killed in the middle of saving a credential never leaves a half-written file: the
 * file at the real path is always a whole earlier save or a whole later one. Partial temp files
 * may stay behind; sweepStaleTemps removes those.
 *
 * The real atomicCredentialWrite runs in a child node process (compiled from source here, so
 * the test needs no build), which is killed with SIGKILL at a random point while it saves.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const SRC_UTILS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'utils');
const ROUNDS = 12;
const PAYLOAD_BYTES = 4 * 1024 * 1024;

let root: string | undefined;

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function compile(name: string, outDir: string) {
  const source = fs.readFileSync(path.join(SRC_UTILS, `${name}.ts`), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  fs.writeFileSync(path.join(outDir, `${name}.js`), outputText);
}

const CHILD = `
import { writeSync } from 'node:fs';
import { atomicCredentialWrite } from './atomicCredentialWrite.js';
const [target, bytes] = process.argv.slice(2);
const filler = 'x'.repeat(Number(bytes));
for (let generation = 1; ; generation += 1) {
  const contents = JSON.stringify({ generation, filler, end: generation });
  // Said just before each write starts, so the parent can kill the child while one is under way.
  writeSync(1, \`start \${generation}\\n\`);
  await atomicCredentialWrite(target, contents);
}
`;

/** Kills the child shortly after write number `killAtWrite` (at least 2, so one save is complete) starts. */
function runUntilKilled(childDir: string, target: string, killAtWrite: number, delayMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(childDir, 'child.mjs'), target, String(PAYLOAD_BYTES)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    let output = '';
    let armed = false;
    child.stdout.on('data', chunk => {
      output += chunk;
      if (armed || !output.includes(`start ${killAtWrite}\n`)) return;
      armed = true;
      setTimeout(() => { child.kill('SIGKILL'); }, delayMs);
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal === 'SIGKILL') resolve();
      else reject(new Error(`child exited without being killed (code ${code}): ${stderr}`));
    });
  });
}

describe('credential writes under a hard kill', () => {
  it('the saved file is always whole, whenever the writer dies', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-credential-kill-'));
    const childDir = path.join(root, 'child');
    const credentials = path.join(root, 'credentials');
    fs.mkdirSync(childDir);
    compile('atomicCredentialWrite', childDir);
    compile('emfileRetry', childDir);
    fs.writeFileSync(path.join(childDir, 'child.mjs'), CHILD);
    const target = path.join(credentials, 'user-example-com.token.json');

    for (let round = 0; round < ROUNDS; round += 1) {
      await runUntilKilled(childDir, target, 2 + (round % 3), Math.floor(Math.random() * 4));
      const saved = JSON.parse(fs.readFileSync(target, 'utf8')) as { generation: number; filler: string; end: number };
      expect(saved.generation).toBeGreaterThanOrEqual(1);
      expect(saved.end).toBe(saved.generation);
      expect(saved.filler).toHaveLength(PAYLOAD_BYTES);
      // Anything else in the folder is a leftover temp file, never a second credential.
      for (const name of fs.readdirSync(credentials)) {
        if (name !== path.basename(target)) expect(name).toMatch(/^user-example-com\.token\.json\.tmp\.\d+\.[0-9a-f]+$/);
      }
    }
  }, 60_000);
});
