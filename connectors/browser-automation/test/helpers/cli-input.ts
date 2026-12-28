/**
 * The connector sends agent-browser its commands on standard input, as the
 * CLI's `batch` JSON (see runAgentBrowser), so no value is on the command line.
 * Most tests are about the command, not that route, so `viaStdin` wraps an
 * execFile mock implementation to see each run as the command it carries:
 *
 * - one command: `[command, ...windowFlags, ...values]`, the shape a direct run
 *   would have had;
 * - several (`execAgentBrowserBatch`): `['batch', '--json', ...windowFlags, '["get","attr","@e1","type"]', ...]`,
 *   each command as its JSON so its tokens stay checkable.
 *
 * Anything else on the command line, or more than one command in a run that
 * stops at the first failure, is refused, so a test cannot pass over it.
 *
 * Like the real CLI, a batch item carrying a global option (`--annotate`) fails
 * the run without reaching the implementation.
 *
 * Runs that are not batch runs (pgrep, taskkill, and the commands the connector
 * runs directly) reach the implementation as they are. Like Node's execFile, the
 * callback's stdout and stderr also stand in for an error's own, so an
 * implementation may pass either.
 */
type Callback = (error: (Error & { stdout?: string; stderr?: string }) | null, stdout?: string, stderr?: string) => void;
type Implementation = (file: string, args: string[], ...rest: any[]) => unknown;

// `--content-boundaries` marks page text (ExecOptions.pageText); it changes
// only how the CLI prints, so the run is seen without it.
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
].map((argv) => argv.join(' '));

export function decodeRun(argv: string[], input: string): string[] {
  if (!FIXED_ARGV.includes(argv.join(' '))) throw new Error(`Unexpected agent-browser command line: ${JSON.stringify(argv)}`);
  const commands = JSON.parse(input) as string[][];
  if (!Array.isArray(commands) || !commands.every((command) => Array.isArray(command) && command.every((token) => typeof token === 'string'))) {
    throw new Error(`agent-browser input is not a JSON array of string arrays: ${input}`);
  }
  const flags = argv.slice(2).filter((arg) => arg !== '--content-boundaries');
  if (argv[1] === '--json') return ['batch', '--json', ...flags, ...commands.map((command) => JSON.stringify(command))];
  if (commands.length !== 1) throw new Error(`Expected one command per run, got ${commands.length}: ${input}`);
  const [[command, ...values]] = commands;
  return [command, ...flags, ...values];
}

export function browserNotLaunched() {
  return Object.assign(new Error(), { stdout: JSON.stringify({ success: false, data: null, error: 'Browser not launched' }) });
}

export function runningBrowser(cdpUrl: string) {
  return JSON.stringify({
    success: true,
    data: {
      cdpUrl,
      lifecycle: {
        effectiveLaunch: { browserLaunched: true, engine: 'chrome', launchHash: 17461799183016884555 },
        launched: false,
        relaunchedBrowser: false,
        restartedBackground: false,
        restoreStatus: 'missing',
      },
    },
  });
}

export function viaStdin(implementation: Implementation, mockProbe = true): Implementation {
  return (file: string, argv: string[], ...rest: any[]) => {
    if (mockProbe && argv.join(' ') === 'get cdp-url --json') {
      return rest.at(-1)(browserNotLaunched());
    }
    if (argv[0] !== 'batch') return implementation(file, argv, ...rest);
    const callback = rest.at(-1) as Callback;
    const options = rest.slice(0, -1);
    const done: Callback = (error, stdout, stderr) => {
      callback(error, stdout ?? error?.stdout ?? '', stderr ?? error?.stderr ?? '');
    };
    return {
      stdin: {
        on: () => undefined,
        end: (input: string) => {
          const run = decodeRun(argv, input);
          if ((JSON.parse(input) as string[][]).some((command) => command.includes('--annotate'))) {
            const stderr = '✗ Command 1: Pass global flags on the outer batch invocation, not inside a batch item.';
            done(Object.assign(new Error('Command failed'), { code: 1, stderr }), '', stderr);
            return;
          }
          implementation(file, run, ...options, done);
        },
      },
    };
  };
}
