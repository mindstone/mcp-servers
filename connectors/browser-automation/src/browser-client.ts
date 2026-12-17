import { execFile, spawn, type ExecFileOptions } from 'node:child_process';
import { chmodSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ConnectorError, DEFAULT_TIMEOUT_MS, SESSION_NAME } from './types.js';
import { wrapUntrusted } from './untrusted-content.js';

const execFileAsync = promisify(execFile);

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  timeoutMs?: number;
  headed?: boolean;
  /**
   * The command prints page text: have the CLI mark it as page content
   * (`--content-boundaries`), so page text can never read as the CLI's own
   * confirmation request, and return it without the marks.
   */
  pageText?: boolean;
}

const MAX_BUFFER = 10 * 1024 * 1024; // 10MB for large snapshots

// The CLI scans every argument for options, so a value that is exactly an option
// is read as one, whatever position it is in. (Newer CLIs accept a `--`
// terminator; this check does not rely on any particular CLI version.) Tool
// values come from the model and from pages, and options can change what the CLI
// launches, so such a value is refused. Longer text ("--foo bar") and numbers
// ("-5") are not options to the CLI and pass.
const OPTION_SHAPED = /^--?[a-zA-Z][\w-]*(=[\s\S]*)?$/;
// The options this connector itself passes, by command.
const OWN_OPTIONS: Record<string, string[]> = {
  snapshot: ['-i'],
  screenshot: ['--full', '--annotate'],
};
// Commands that run directly, not through `batch`, because the CLI handles them
// fully only then: `close` clears stored session settings the CLI refuses to
// load (in a batch the daemon must start first, and that is what fails), and
// `--annotate` is a global option, which the CLI refuses inside a batch item.
// Neither ever carries a tool value, so nothing is exposed on the command line.
const DIRECT_COMMANDS = new Set(['close', 'screenshot']);
// What the CLI prints, with exit status 0, for an action its own settings
// (confirm-actions) hold for confirmation. The action has not run, and this
// connector cannot confirm it.
const CONFIRMATION_REQUIRED = /^Confirmation required:\n[\s\S]*\n\s*Run: agent-browser confirm \S+\n\s*Or: +agent-browser deny \S+\s*$/;
// How the CLI marks page text with `--content-boundaries`: a line before and
// after it carrying a nonce the CLI picks at random for each run, so a page
// cannot write the closing line. A confirmation request is never marked.
const PAGE_CONTENT = /^--- AGENT_BROWSER_PAGE_CONTENT nonce=(\S+) [^\n]*---\n([\s\S]*?)\n?--- END_AGENT_BROWSER_PAGE_CONTENT nonce=\1 ---\n?$/;
/**
 * Whether the CLI held the command for confirmation. With the CLI's json
 * setting on (a user config can turn it on, and the environment cannot turn
 * it off), the hold is a field of the result: of the batch item that echoes
 * the command sent, or of `data` for a direct run. The CLI can hold reads too
 * (`get text` is its action `gettext`); its page text is marked
 * (ExecOptions.pageText), so it cannot read as a hold. (`eval` prints its
 * value as JSON, so a string cannot imitate the text form.)
 */
function heldForConfirmation(stdout: string, commands: string[][], direct: boolean): boolean {
  if (CONFIRMATION_REQUIRED.test(stdout)) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return false; // Text output, checked above.
  }
  const held = (result: unknown) => (result as { confirmation_required?: unknown } | null | undefined)?.confirmation_required === true;
  if (direct) return held((parsed as { data?: unknown } | null)?.data);
  return Array.isArray(parsed) && parsed.some((item: { command?: unknown; result?: unknown } | null, i) =>
    JSON.stringify(item?.command) === JSON.stringify(commands[i]) && held(item?.result));
}

// Whether this process has run an agent-browser command, so it may have started
// (or picked up) the background agent-browser daemon. See closeBrowserOnStop.
let ranBrowserCommand = false;
// Aborted once the host is stopping this server: commands still running end,
// and no new ones start.
const stopping = new AbortController();

// How long a close gets before the daemon is force-stopped. `agent-browser
// close` normally takes well under a second, but it queues behind any command
// the daemon is stuck on, and saving the session from a stuck page is slow.
const CLOSE_BUDGET_MS = 8_000;
// The daemon exits just after it answers a close.
const DAEMON_EXIT_WAIT_MS = 1_000;
const FORCE_STOP_TIMEOUT_MS = 2_000;

// What `agent-browser` needs to reach a running daemon. Its other settings can
// be launch settings, and any launch setting makes the CLI launch a browser
// before running the command: with no usable browser, `close` then fails
// without reaching the daemon.
const DAEMON_ADDRESS_ENV = new Set([
  'AGENT_BROWSER_SESSION',
  'AGENT_BROWSER_SESSION_NAME',
  'AGENT_BROWSER_SOCKET_DIR',
  'AGENT_BROWSER_NAMESPACE',
]);

// The folder this module is in; see runAgentBrowser.
const CONNECTOR_DIR = fileURLToPath(new URL('.', import.meta.url));

let bundledBinary: string | null = null;

/**
 * Path to the native binary of the agent-browser package this connector depends
 * on. Always this one, run directly: the package's Node wrapper, which is also
 * what an npm install puts on PATH, does not pass signals on, so ending it leaves
 * the real client running, and a client that outlives its daemon starts a new
 * one to retry its command. Directly also means no `.cmd` shim, which execFile
 * cannot start on Windows without a shell. Throws MODULE_NOT_FOUND when the
 * dependency is missing.
 */
function resolveBundledBinary(): string {
  if (!bundledBinary) {
    // The binary is in a platform package, an optional dependency of
    // agent-browser, so it is resolved from agent-browser's own folder.
    const fromAgentBrowser = createRequire(createRequire(import.meta.url).resolve('agent-browser/package.json'));
    const glibc = (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
    // There is one Windows binary, which ARM Windows runs by emulation.
    const platformPackage = process.platform === 'win32'
      ? '@agent-browser/cli-win32-x64-msvc'
      : process.platform === 'linux'
        ? `@agent-browser/cli-linux-${process.arch}-${glibc ? 'gnu' : 'musl'}`
        : `@agent-browser/cli-${process.platform}-${process.arch}`;
    const name = process.platform === 'win32' ? 'agent-browser.exe' : 'agent-browser';
    bundledBinary = join(dirname(fromAgentBrowser.resolve(`${platformPackage}/package.json`)), 'bin', name);
    // Hosts may install without lifecycle scripts, which set this.
    if (process.platform !== 'win32') {
      try {
        chmodSync(bundledBinary, 0o755);
      } catch {
        // Already executable, or missing: running it reports which.
      }
    }
  }
  return bundledBinary;
}

function withoutLaunchSettings(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('AGENT_BROWSER_') || DAEMON_ADDRESS_ENV.has(name)),
  );
}

function buildEnv(): Record<string, string> {
  const env: Record<string, string> = { ...process.env as Record<string, string> };

  // Which daemon to use is decided here, never by an agent-browser config file
  // (the environment wins over one), so a stop can find the daemon by its pid
  // file. See runningDaemonPid.
  env.AGENT_BROWSER_SESSION ||= 'default';
  env.AGENT_BROWSER_NAMESPACE ??= '';

  // Always use session persistence
  if (!env.AGENT_BROWSER_SESSION_NAME) {
    env.AGENT_BROWSER_SESSION_NAME = SESSION_NAME;
  }

  // A session name turns on the CLI's periodic autosave (every 30s by
  // default, agent-browser >= 0.31.2). Each save opens a temporary tab, which
  // brings a visible browser window in front of the user's other apps.
  // Save-on-close still persists the session, so periodic saves stay off
  // unless the host sets an interval. A host value, including an empty
  // string, passes through untouched; the CLI treats empty or non-numeric
  // values as its 30s default. The daemon reads this only when it starts.
  if (env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS === undefined) {
    env.AGENT_BROWSER_AUTOSAVE_INTERVAL_MS = '0';
  }

  return env;
}

/**
 * Resolve whether the browser window should be visible for this invocation.
 *
 * Resolution order (highest precedence first):
 *   1. Explicit `options.headed` from the caller (true → headed, false → headless).
 *      Used by `browser_authenticate` and any future caller that wants to
 *      override the user's preference for a specific operation.
 *   2. The `AGENT_BROWSER_SHOW_WINDOW` env var, set by the host application
 *      from the user's connector setupField:
 *        - 'false' / '0' → headless (work out of sight)
 *        - 'true' / '1' / unset → headed (visible window)
 *
 * The visible default is deliberate: showing the browser builds user trust by
 * letting them watch what the agent is doing. Hosts (or power users) who
 * prefer the quieter behaviour can opt out by setting the env var to 'false'.
 */
function resolveHeaded(optionHeaded: boolean | undefined, env: Record<string, string>): boolean {
  if (optionHeaded !== undefined) return optionHeaded;
  const raw = env.AGENT_BROWSER_SHOW_WINDOW?.trim().toLowerCase();
  if (raw === 'false' || raw === '0') return false;
  return true;
}

/**
 * Build the ConnectorError message for a failed CLI invocation.
 *
 * stdout/stderr from the CLI can carry page-derived, attacker-controlled
 * text (including prompt injection and forged envelope close tags), so the
 * detail is wrapped in an untrusted-content envelope before it can reach the
 * model. When neither stream has content, fall back to a static description
 * naming only the subcommand: Node's own error message echoes the full
 * argument vector, which may carry sensitive values (URLs with userinfo,
 * typed text, evaluation scripts).
 */
function cliFailureMessage(
  command: string,
  stderr: string | undefined,
  stdout: string | undefined,
): string {
  const detail = stderr?.trim() || stdout?.trim() || '';
  if (!detail) {
    return `agent-browser ${command} exited with a non-zero status and produced no error output`;
  }
  return `agent-browser ${command} failed: ${wrapUntrusted(detail, 'browser-automation:cli-error')}`;
}

/**
 * Execute an agent-browser CLI command.
 *
 * The command and its values go to the CLI on standard input, never as
 * arguments: a process's arguments can be read by every account on the
 * machine (ps, /proc/<pid>/cmdline, Task Manager), and the values here include
 * what a person typed, passwords among them. See runAgentBrowser. An action
 * the CLI's own settings hold for confirmation fails with
 * CONFIRMATION_REQUIRED, since it has not run.
 *
 * Visibility default is HEADED — users see the browser window so they can
 * watch what the agent is doing (the trust-by-transparency choice). Hosts
 * that want quiet operation set `AGENT_BROWSER_SHOW_WINDOW=false`. Callers
 * can override per-call with `options.headed`. There is no `--headless` flag
 * on the CLI — passing one would be a CLI error — so headless is the absence
 * of `--headed`.
 *
 * Runs the native binary of the connector's own agent-browser dependency, with
 * execFile and no shell, so nothing is ever interpreted by a shell.
 */
export function execAgentBrowser(
  args: string[],
  options?: ExecOptions,
): Promise<ExecResult> {
  return execAgentBrowserCommands([args], options, false);
}

/**
 * Execute several read-only agent-browser commands in one CLI run. Every
 * command runs even if an earlier one fails, and stdout is the CLI's JSON
 * array of results, one per command.
 */
export function execAgentBrowserBatch(
  commands: string[][],
  options?: ExecOptions,
): Promise<ExecResult> {
  return execAgentBrowserCommands(commands, options, true);
}

function execAgentBrowserCommands(
  commands: string[][],
  options: ExecOptions | undefined,
  json: boolean,
): Promise<ExecResult> {
  if (stopping.signal.aborted) {
    return Promise.reject(new ConnectorError(
      'The browser is closing because the app is stopping this connector',
      'STOPPING',
      'Try again once the app is running again.',
    ));
  }
  for (const [command, ...values] of commands) {
    if (values.some((value) => OPTION_SHAPED.test(value) && !OWN_OPTIONS[command]?.includes(value))) {
      return Promise.reject(new ConnectorError(
        'This value cannot be used because the browser tool would read it as a command-line option',
        'OPTION_SHAPED_VALUE',
        'Use a different value. An exact option such as --name or -n cannot be typed, selected or passed to the browser.',
      ));
    }
  }
  return runAgentBrowser(commands, options, json);
}

/**
 * Run commands through the CLI's `batch` command, which reads them from
 * standard input as a JSON array of string arrays, so no value is ever on the
 * command line. For one command, the CLI's output and exit status are the
 * same as running it directly. `--bail` stops at a failing command and exits
 * non-zero; with `--json` every command runs and each result is reported.
 * The DIRECT_COMMANDS, which carry no values, run directly instead.
 */
async function runAgentBrowser(
  commands: string[][],
  options?: ExecOptions,
  json = false,
): Promise<ExecResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const command = commands.length === 1 ? commands[0][0] : 'batch';
  const closing = command === 'close';
  const direct = !json && DIRECT_COMMANDS.has(command);
  const env = closing ? withoutLaunchSettings(buildEnv()) : buildEnv();
  ranBrowserCommand = true;

  // Headless is the absence of --headed; the CLI has no --headless flag. A
  // direct run takes it after the command name, which the CLI reads first.
  const headed = !closing && resolveHeaded(options?.headed, env) ? ['--headed'] : [];
  const execOptions: ExecFileOptions = {
    env,
    // The CLI loads a project config, agent-browser.json, from its working
    // directory, and that file can choose what it launches. The host's
    // working directory may be any project, so the CLI runs in this
    // connector's own folder, which has none. The user's own config in
    // ~/.agent-browser still applies.
    cwd: CONNECTOR_DIR,
    timeout: timeoutMs,
    signal: stopping.signal,
    maxBuffer: MAX_BUFFER,
    // GUI hosts should not open a console window for each CLI call on Windows.
    windowsHide: true,
  };

  let result: ExecResult;
  try {
    if (direct) {
      const [[, ...values]] = commands;
      const { stdout, stderr } = await execFileAsync(resolveBundledBinary(), [command, ...headed, ...values], { ...execOptions, encoding: 'utf8' });
      result = { stdout, stderr: stderr ?? '' };
    } else {
      // Only fixed options go on the command line.
      const marked = options?.pageText ? ['--content-boundaries'] : [];
      const args = ['batch', json ? '--json' : '--bail', ...headed, ...marked];
      result = await execFileWithInput(resolveBundledBinary(), args, JSON.stringify(commands), execOptions);
    }
  } catch (error: unknown) {
    throw classifyFailure(error, command, timeoutMs);
  }

  if (!json && heldForConfirmation(result.stdout, commands, direct)) {
    throw new ConnectorError(
      `The browser did not run ${command}: agent-browser's own settings on this computer hold it for a confirmation, which this connector cannot give`,
      'CONFIRMATION_REQUIRED',
      "Ask the person to do this step in the browser window, or to remove it from agent-browser's confirm-actions setting (AGENT_BROWSER_CONFIRM_ACTIONS, or confirmActions in ~/.agent-browser/config.json).",
    );
  }
  // With the CLI's json setting on, the text is a field of the JSON and is
  // left as the CLI printed it.
  const page = options?.pageText ? PAGE_CONTENT.exec(result.stdout) : null;
  if (page) return { ...result, stdout: page[2] };
  return result;
}

/** execFile, with `input` written to the child's standard input. */
function execFileWithInput(
  file: string,
  args: string[],
  input: string,
  options: ExecFileOptions,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr: stderr ?? '' });
    });
    // A CLI that exits before reading its input (it failed to start, or was
    // stopped) closes the pipe; the exit itself is what the callback reports.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

function classifyFailure(error: unknown, command: string, timeoutMs: number): ConnectorError {
  const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean };

  // Timeout — name only the subcommand: the full argument vector may carry
  // sensitive values (URLs with userinfo, selectors, filenames, typed
  // values, evaluation scripts) and must not be echoed to the model.
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || err.killed) {
    return new ConnectorError(
      `Command timed out after ${timeoutMs}ms: agent-browser ${command}`,
      'TIMEOUT',
      'The browser operation took too long. Try a simpler action or increase the timeout.',
    );
  }

  // The bundled dependency could not be started.
  if (err.code === 'MODULE_NOT_FOUND' || err.code === 'ENOENT') {
    return new ConnectorError(
      'The copy of agent-browser bundled with this connector could not be found',
      'BINARY_NOT_FOUND',
      "This connector's installation is incomplete. Reinstall the connector.",
    );
  }

  // Other errors — include the (enveloped) stderr for diagnostics
  return new ConnectorError(
    cliFailureMessage(command, err.stderr, err.stdout),
    'CLI_ERROR',
    'The agent-browser CLI command failed. Check that agent-browser is installed and the browser session is active.',
  );
}

/**
 * Close the browser and its agent-browser daemon when this server stops.
 *
 * The daemon detaches from this process and, for a visible browser, never
 * stops by itself, so without this it outlives the host and a later run reuses
 * it with stale settings. Does nothing if this process never ran a browser
 * command, so a server started only to list its tools never touches a browser
 * it did not use. Once called, new browser commands are refused.
 *
 * A host kills a stopping server after a short grace, which a close can
 * outlast, and a close killed part-way leaves the daemon running. So the work
 * runs in a process of its own (see closeBrowserForGood), and this one can exit
 * at once. That process has no host to report to. Commands still running end
 * first: a client left waiting would start a new daemon once the old one goes.
 */
export async function closeBrowserOnStop(): Promise<void> {
  stopping.abort();
  if (!ranBrowserCommand) return;
  await new Promise<void>((resolve, reject) => {
    const closer = spawn(process.execPath, [fileURLToPath(new URL('./close-browser.js', import.meta.url))], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    closer.once('error', reject);
    closer.once('spawn', () => {
      closer.unref();
      resolve();
    });
  });
}

/**
 * Close the browser, saving the session so sign-ins persist, and make sure the
 * daemon has gone. Force-stops a daemon that a close cannot reach or that is
 * stuck: it runs commands one at a time, and a signal waits for them too. Acts
 * only on the daemon running now: a settings restart can start a replacement
 * while this runs, and that browser is not ours to close.
 */
export async function closeBrowserForGood(): Promise<void> {
  const daemon = runningDaemonPid();
  await runAgentBrowser([['close']], { timeoutMs: CLOSE_BUDGET_MS }).catch(() => {});
  if (daemon === null) return;

  const deadline = Date.now() + DAEMON_EXIT_WAIT_MS;
  while (runningDaemonPid() === daemon && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (runningDaemonPid() === daemon) await forceStop(daemon);
}

/**
 * The daemon's pid, read from the file it removes when it exits. Asking the
 * daemon would queue behind whatever it is stuck on. Follows the CLI's own
 * lookup for the settings a host can use.
 */
function runningDaemonPid(): number | null {
  const { AGENT_BROWSER_NAMESPACE, AGENT_BROWSER_SESSION, AGENT_BROWSER_SOCKET_DIR, XDG_RUNTIME_DIR } = process.env;
  const base = AGENT_BROWSER_SOCKET_DIR
    || (XDG_RUNTIME_DIR ? join(XDG_RUNTIME_DIR, 'agent-browser') : join(homedir(), '.agent-browser'));
  const dir = AGENT_BROWSER_NAMESPACE ? join(base, 'namespaces', AGENT_BROWSER_NAMESPACE, 'run') : base;
  try {
    const text = readFileSync(join(dir, `${AGENT_BROWSER_SESSION || 'default'}.pid`), 'utf8').trim();
    const pid = Number(text);
    // 0 and negative pids would signal whole process groups.
    if (!/^\d+$/.test(text) || pid <= 1) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** Stop the daemon and its children: Chrome and, on Linux, a display server. */
async function forceStop(pid: number): Promise<void> {
  const options = { timeout: FORCE_STOP_TIMEOUT_MS, windowsHide: true };
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], options).catch(() => {});
    return;
  }
  // Chrome's own helper processes exit with Chrome. pgrep fails when there are no children.
  const children = await execFileAsync('pgrep', ['-P', String(pid)], options).catch(() => ({ stdout: '' }));
  for (const target of [...children.stdout.split('\n').filter(Boolean).map(Number), pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}
