import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { browserNotLaunched, viaStdin } from './helpers/cli-input.js';

vi.mock('node:child_process', () => {
  const execFile = vi.fn();
  return {
    execFile,
    spawn: vi.fn(),
  };
});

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

describe('execAgentBrowser — argument shape', () => {
  let execAgentBrowser: typeof import('../src/browser-client.js')['execAgentBrowser'];
  const originalEnv = process.env.AGENT_BROWSER_SHOW_WINDOW;

  beforeEach(async () => {
    vi.resetModules();
    process.env.AGENT_BROWSER_SHOW_WINDOW = 'false';
    const mod = await import('../src/browser-client.js');
    execAgentBrowser = mod.execAgentBrowser;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalEnv === undefined) delete process.env.AGENT_BROWSER_SHOW_WINDOW;
    else process.env.AGENT_BROWSER_SHOW_WINDOW = originalEnv;
  });

  it('starts hidden with the CLI’s explicit false flag', async () => {
    const childProcess = await import('node:child_process');
    const mockExecFile = childProcess.execFile as unknown as ReturnType<typeof vi.fn>;

    let capturedArgs: string[] | undefined;
    mockExecFile.mockImplementation(viaStdin((_cmd: string, args: string[], _opts: unknown, callback: Function) => {
      capturedArgs = args;
      callback(null, '', '');
    }));

    await execAgentBrowser(['open', 'https://example.com']);

    expect(capturedArgs).toEqual(['open', '--headed', 'false', 'https://example.com']);
  });

  it('preserves command as the first positional before launch options', async () => {
    const childProcess = await import('node:child_process');
    const mockExecFile = childProcess.execFile as unknown as ReturnType<typeof vi.fn>;

    let capturedArgs: string[] | undefined;
    mockExecFile.mockImplementation(viaStdin((_cmd: string, args: string[], _opts: unknown, callback: Function) => {
      capturedArgs = args;
      callback(null, '', '');
    }));

    await execAgentBrowser(['snapshot', '-i']);

    expect(capturedArgs![0]).toBe('snapshot');
    expect(capturedArgs).toEqual(['snapshot', '--headed', 'false', '-i']);
  });

  it('passes only fixed options on the command line and the command on standard input', async () => {
    // A process's arguments can be read by every account on the machine, and
    // the values here include what a person typed.
    const childProcess = await import('node:child_process');
    const mockExecFile = childProcess.execFile as unknown as ReturnType<typeof vi.fn>;

    let argv: string[] | undefined;
    let input = '';
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, callback: Function) => {
      if (args[0] === 'get') return callback(browserNotLaunched());
      argv = args;
      return { stdin: { on: () => undefined, end: (data: string) => { input = data; callback(null, '', ''); } } };
    });

    await execAgentBrowser(['fill', '@e3', 'hunter2'], { headed: true });

    expect(argv).toEqual(['batch', '--bail', '--headed']);
    expect(JSON.parse(input)).toEqual([['fill', '@e3', 'hunter2']]);
  });

  it('runs several commands as one JSON batch, every command reported', async () => {
    const childProcess = await import('node:child_process');
    const mockExecFile = childProcess.execFile as unknown as ReturnType<typeof vi.fn>;

    let argv: string[] | undefined;
    let input = '';
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, callback: Function) => {
      if (args[0] === 'get') return callback(browserNotLaunched());
      argv = args;
      return { stdin: { on: () => undefined, end: (data: string) => { input = data; callback(null, '[]', ''); } } };
    });
    const { execAgentBrowserBatch } = await import('../src/browser-client.js');

    await execAgentBrowserBatch([['get', 'attr', '@e1', 'type'], ['get', 'attr', '@e1', 'autocomplete']]);

    expect(argv).toEqual(['batch', '--json', '--headed', 'false']);
    expect(JSON.parse(input)).toEqual([['get', 'attr', '@e1', 'type'], ['get', 'attr', '@e1', 'autocomplete']]);
  });

  it('passes --headed false when the environment opts out', async () => {
    const childProcess = await import('node:child_process');
    const mockExecFile = childProcess.execFile as unknown as ReturnType<typeof vi.fn>;

    let capturedArgs: string[] | undefined;
    mockExecFile.mockImplementation(viaStdin((_cmd: string, args: string[], _opts: unknown, callback: Function) => {
      capturedArgs = args;
      callback(null, '', '');
    }));

    await execAgentBrowser(['click', '@e1']);

    expect(capturedArgs).toEqual(['click', '--headed', 'false', '@e1']);
    expect(capturedArgs).not.toContain('--headless');
  });
});

describe('execAgentBrowser — the bundled agent-browser', () => {
  const originalEnv = process.env.AGENT_BROWSER_SHOW_WINDOW;
  // Matches either path separator, so the assertion holds on any host OS.
  const NATIVE_BINARY = /[\\/]node_modules[\\/]@agent-browser[\\/]cli-[a-z0-9-]+[\\/]bin[\\/]agent-browser(\.exe)?$/;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalEnv === undefined) delete process.env.AGENT_BROWSER_SHOW_WINDOW;
    else process.env.AGENT_BROWSER_SHOW_WINDOW = originalEnv;
  });

  async function runBundled(
    callerArgs: string[],
    options?: { headed?: boolean },
  ): Promise<{ calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }>; stdout: string }> {
    vi.resetModules();
    const childProcess = await import('node:child_process');
    const mockExecFile = childProcess.execFile as unknown as ReturnType<typeof vi.fn>;

    const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    mockExecFile.mockImplementation(viaStdin(
      (cmd: string, args: string[], opts: Record<string, unknown>, callback: Function) => {
        calls.push({ cmd, args, opts });
        callback(null, 'ok', '');
      },
    ));

    const { execAgentBrowser } = await import('../src/browser-client.js');
    const result = await execAgentBrowser(callerArgs, options);
    return { calls, stdout: result.stdout };
  }

  it('runs the bundled native binary directly, once, with no shell', async () => {
    process.env.AGENT_BROWSER_SHOW_WINDOW = 'false';
    const { calls, stdout } = await runBundled(['fill', '@e3', 'line one\nline two']);

    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toMatch(NATIVE_BINARY);
    expect(calls[0].args).toEqual(['fill', '--headed', 'false', '@e3', 'line one\nline two']);
    expect(calls[0].opts.windowsHide).toBe(true);
    expect(calls[0].opts).not.toHaveProperty('shell');
    expect(stdout).toBe('ok');
  });

  it('adds --headed in the bundled run', async () => {
    process.env.AGENT_BROWSER_SHOW_WINDOW = 'true';
    const { calls } = await runBundled(['open', 'https://example.com']);

    expect(calls[0].cmd).toMatch(NATIVE_BINARY);
    expect(calls[0].args).toEqual(['open', '--headed', 'https://example.com']);
  });
});

describe('execAgentBrowser — visibility resolution', () => {
  const originalEnv = process.env.AGENT_BROWSER_SHOW_WINDOW;
  let execAgentBrowser: typeof import('../src/browser-client.js')['execAgentBrowser'];

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalEnv === undefined) delete process.env.AGENT_BROWSER_SHOW_WINDOW;
    else process.env.AGENT_BROWSER_SHOW_WINDOW = originalEnv;
  });

  async function loadWithEnv(value: string | undefined): Promise<void> {
    if (value === undefined) delete process.env.AGENT_BROWSER_SHOW_WINDOW;
    else process.env.AGENT_BROWSER_SHOW_WINDOW = value;
    vi.resetModules();
    const mod = await import('../src/browser-client.js');
    execAgentBrowser = mod.execAgentBrowser;
  }

  async function runAndCaptureArgs(callerArgs: string[], options?: { headed?: boolean }): Promise<string[]> {
    const childProcess = await import('node:child_process');
    const mockExecFile = childProcess.execFile as unknown as ReturnType<typeof vi.fn>;

    let captured: string[] | undefined;
    mockExecFile.mockImplementation(viaStdin((_cmd: string, args: string[], _opts: unknown, callback: Function) => {
      captured = args;
      callback(null, '', '');
    }));

    await execAgentBrowser(callerArgs, options);
    return captured ?? [];
  }

  it('starts hidden when env is unset', async () => {
    await loadWithEnv(undefined);
    const args = await runAndCaptureArgs(['open', 'https://example.com']);
    expect(args).toEqual(['open', '--headed', 'false', 'https://example.com']);
  });

  it('defaults to --headed when env=true', async () => {
    await loadWithEnv('true');
    const args = await runAndCaptureArgs(['click', '@e1']);
    expect(args).toEqual(['click', '--headed', '@e1']);
  });

  it('passes --headed false when env=false', async () => {
    await loadWithEnv('false');
    const args = await runAndCaptureArgs(['click', '@e1']);
    expect(args).toEqual(['click', '--headed', 'false', '@e1']);
  });

  it('caller options.headed=true overrides env=false', async () => {
    await loadWithEnv('false');
    const args = await runAndCaptureArgs(['open', 'https://example.com'], { headed: true });
    expect(args).toEqual(['open', '--headed', 'https://example.com']);
  });

  it('caller options.headed=false overrides env=true', async () => {
    await loadWithEnv('true');
    const args = await runAndCaptureArgs(['snapshot'], { headed: false });
    expect(args).toEqual(['snapshot', '--headed', 'false']);
  });

  it('treats env=FALSE (uppercase) and env=0 as opt-out', async () => {
    await loadWithEnv('FALSE');
    expect(await runAndCaptureArgs(['click', '@e1'])).toEqual(['click', '--headed', 'false', '@e1']);
    await loadWithEnv('0');
    expect(await runAndCaptureArgs(['click', '@e1'])).toEqual(['click', '--headed', 'false', '@e1']);
  });

  it('starts hidden for unknown values', async () => {
    await loadWithEnv('maybe');
    const args = await runAndCaptureArgs(['open', 'https://example.com']);
    expect(args).toEqual(['open', '--headed', 'false', 'https://example.com']);
  });
});

describe('execAgentBrowser — session autosave', () => {
  const originalInterval = process.env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (originalInterval === undefined) delete process.env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS;
    else process.env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS = originalInterval;
  });

  async function capturedEnv(): Promise<Record<string, string> | undefined> {
    vi.resetModules();
    const childProcess = await import('node:child_process');
    const mockExecFile = childProcess.execFile as unknown as ReturnType<typeof vi.fn>;
    let env: Record<string, string> | undefined;
    mockExecFile.mockImplementation(viaStdin(
      (_cmd: string, _args: string[], opts: { env?: Record<string, string> }, callback: Function) => {
        env = opts.env;
        callback(null, '', '');
      },
    ));
    const { execAgentBrowser } = await import('../src/browser-client.js');
    await execAgentBrowser(['snapshot']);
    return env;
  }

  // The CLI's periodic autosave opens a temporary tab that brings a headed
  // browser to the foreground every interval (30s by default). Save-on-close
  // still persists the session, so the periodic save is off unless the host
  // asks for it.
  it('disables periodic autosave by default', async () => {
    delete process.env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS;
    expect((await capturedEnv())?.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS).toBe('0');
  });

  it('passes an empty host value through untouched (the CLI then uses its own default)', async () => {
    process.env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS = '';
    expect((await capturedEnv())?.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS).toBe('');
  });

  it('keeps an interval the host set explicitly', async () => {
    process.env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS = '60000';
    expect((await capturedEnv())?.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS).toBe('60000');
  });

  it('disables the daemon idle timeout by default for ordinary commands', async () => {
    vi.stubEnv('AGENT_BROWSER_IDLE_TIMEOUT_MS', undefined);
    expect((await capturedEnv())?.AGENT_BROWSER_IDLE_TIMEOUT_MS).toBe('0');
  });

  it('keeps the daemon idle timeout the host set explicitly', async () => {
    vi.stubEnv('AGENT_BROWSER_IDLE_TIMEOUT_MS', '60000');
    expect((await capturedEnv())?.AGENT_BROWSER_IDLE_TIMEOUT_MS).toBe('60000');
  });
});
