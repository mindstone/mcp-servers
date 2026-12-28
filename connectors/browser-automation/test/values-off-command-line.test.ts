import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserNotLaunched } from './helpers/cli-input.js';
import { createTestClient, type McpTestClient } from './helpers/mcp-test-client.js';

// A process's command line can be read by every account on the machine (ps,
// /proc/<pid>/cmdline, Task Manager). What a person typed, or a value the AI
// supplies, must therefore never be passed to agent-browser as an argument:
// it goes on the CLI's standard input, which only this process can write.

vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: vi.fn() }));

vi.mock('node:util', () => ({
  promisify: () => async (...args: unknown[]) => {
    const { execFile } = await import('node:child_process');
    const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>;
    return new Promise((resolve, reject) => {
      mockExecFile(...args, (error: Error | null, stdout: string, stderr: string) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
    });
  },
}));

const CANARY = 'S3cret-canary-1234';

interface Run {
  argv: string[];
  env: Record<string, string | undefined>;
  stdin: string;
}

// The only command lines a run may have: fixed options, no values.
const FIXED_ARGV = [
  ['batch', '--bail'],
  ['batch', '--bail', '--headed'],
  ['batch', '--bail', '--headed', 'false'],
  ['batch', '--bail', '--content-boundaries'],
  ['batch', '--bail', '--headed', '--content-boundaries'],
  ['batch', '--bail', '--headed', 'false', '--content-boundaries'],
  ['batch', '--json'],
  ['batch', '--json', '--headed'],
  ['batch', '--json', '--headed', 'false'],
];

function expectNothingOnTheCommandLine(runs: Run[], ...values: string[]) {
  expect(runs.length).toBeGreaterThan(0);
  for (const run of runs) {
    expect(FIXED_ARGV).toContainEqual(run.argv);
    const environment = Object.entries(run.env).map(([key, value]) => `${key}=${value ?? ''}`).join('\n');
    for (const value of values) expect(environment).not.toContain(value);
  }
}

describe('values never reach the command line', () => {
  let testClient: McpTestClient | undefined;
  let workspace: string;
  let runs: Run[];

  beforeEach(async () => {
    vi.resetModules();
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-argv-test-'));
    runs = [];
    const childProcess = await import('node:child_process');
    const execFile = childProcess.execFile as unknown as ReturnType<typeof vi.fn>;
    execFile.mockReset();
    execFile.mockImplementation((_file: string, argv: string[], options: { env?: Record<string, string | undefined> }, callback: Function) => {
      // Answer once the input is in, as the real CLI does. A run that never
      // writes its input is answered at once, so the test cannot hang.
      if (argv[0] === 'get') return callback(browserNotLaunched());
      const run: Run = { argv: [...argv], env: { ...options?.env }, stdin: '' };
      runs.push(run);
      const answer = () => {
        const text = `${run.argv.join(' ')} ${run.stdin}`;
        if (text.includes('snapshot')) callback(null, `- textbox "${CANARY}" [ref=e1]`, '');
        else if (run.stdin.includes('attr')) callback(null, JSON.stringify(['password', 'current-password'].map((value) => ({ success: true, result: { value } }))), '');
        else callback(null, '', '');
      };
      let answered = false;
      queueMicrotask(() => {
        if (!answered && run.stdin === '') {
          answered = true;
          answer();
        }
      });
      return {
        stdin: {
          on: () => undefined,
          end: (data: string) => {
            run.stdin += data;
            if (!answered) {
              answered = true;
              answer();
            }
          },
        },
      };
    });
    testClient = await createTestClient({
      env: { DISPLAY: ':1', AGENT_BROWSER_SHOW_WINDOW: 'false', MCP_WORKSPACE_PATH: workspace },
    });
  });

  afterEach(async () => {
    if (testClient) {
      await testClient.close();
      testClient = undefined;
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const cases: Array<[string, () => Record<string, unknown>]> = [
    ['browser_fill', () => ({ ref: '#password', value: CANARY })],
    ['browser_type', () => ({ ref: '#password', text: CANARY })],
    ['browser_select', () => ({ ref: '#choice', value: CANARY })],
    ['browser_press_key', () => ({ key: CANARY })],
    ['browser_evaluate', () => ({ script: `document.title = "${CANARY}"` })],
    ['browser_click', () => ({ ref: `#${CANARY}` })],
    ['browser_hover', () => ({ ref: `#${CANARY}` })],
    ['browser_get_text', () => ({ ref: `#${CANARY}` })],
    ['browser_wait', () => ({ selector: `#${CANARY}` })],
    ['browser_navigate', () => ({ url: `https://example.com/?code=${CANARY}` })],
    ['browser_authenticate', () => ({ url: `https://example.com/?code=${CANARY}` })],
    ['browser_upload', () => {
      fs.writeFileSync(path.join(workspace, `${CANARY}.txt`), 'bytes');
      return { ref: `#${CANARY}`, file_paths: [`${CANARY}.txt`] };
    }],
  ];

  it.each(cases)('%s passes the value on standard input only', async (name, args) => {
    const result = await testClient!.client.callTool({ name, arguments: args() });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(JSON.parse(text).ok, text).toBe(true);

    expectNothingOnTheCommandLine(runs, CANARY);
    expect(runs.some((run) => run.stdin.includes(CANARY))).toBe(true);
  });

  it('browser_snapshot asks about fields by ref on standard input only', async () => {
    const result = await testClient!.client.callTool({ name: 'browser_snapshot', arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(JSON.parse(text).ok, text).toBe(true);

    expectNothingOnTheCommandLine(runs, CANARY, '@e1');
    expect(runs.some((run) => run.stdin.includes('"@e1"'))).toBe(true);
  });

  it('browser_scroll and browser_tabs pass their numbers on standard input only', async () => {
    await testClient!.client.callTool({ name: 'browser_scroll', arguments: { direction: 'down', amount: 4321 } });
    await testClient!.client.callTool({ name: 'browser_tabs', arguments: { tab_number: 98765 } });

    expectNothingOnTheCommandLine(runs, '4321', 't98765');
    expect(runs.some((run) => run.stdin.includes('4321'))).toBe(true);
    expect(runs.some((run) => run.stdin.includes('t98765'))).toBe(true);
  });
});
