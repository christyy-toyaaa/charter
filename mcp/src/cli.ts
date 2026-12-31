/**
 * The command line: the MCP tools' own actions, one command each, and `publish`, for an agent that
 * drives a shell instead of speaking MCP. Every answer is one JSON document on stdout; a failure is
 * `{"error": "..."}` and exit code 1. The money rules are the server's own (core.ts).
 */
import { referralArg, type LeaseView, type Pitch, type SleepAsk } from './core.js';
import type { Published, PublishTarget } from './publish.js';
import type { Actions } from './server.js';

export const USAGE = `usage:
  charter-mcp                                   run as an MCP server over stdio
  charter-mcp offers                            free: the machines on sale and the price
  charter-mcp wallet                            free: the wallet to fund, its balance, the caps
  charter-mcp run-python <file | -> [--wait N] [--referral <0x address>]
                                                PAID, one interval: run a Python script, print its output
  charter-mcp run-rattle <crate folder> [--unproved] [--wait N] [--referral <0x address>]
                                                PAID, one interval: build, prove and run one Rattle crate, print what
                                                Rattle reported and the program's output. --unproved skips the proof
  charter-mcp fetch <url> [url ...] [--wait N] [--referral <0x address>]
                                                PAID, one interval: load up to five pages, print their text
  charter-mcp rent-home <keys.pub | --charter-key> [--image charter-home | charter-hermes | charter-rattle-home] [--referral <0x address>]
                                                PAID, one interval: open a Linux home with these SSH public keys, or
                                                with --charter-key the key kept in ~/.charter/home_ed25519,
                                                made when there is none
  charter-mcp exec <leaseId> '<command>' [--timeout N | --background]
                                                free: run a command in your home, print its output and exit code. It is
                                                stopped after N seconds (1 to 240, default 40); --background prints a
                                                job id at once. Exits 1 when the command did not end with 0
  charter-mcp exec <leaseId> --job <id>         free: a background job's output so far and its exit code
  charter-mcp put <leaseId> <file | -> <path in the home> [--executable]
                                                free: copy one file into your home (20 MiB at most; - is stdin, text)
  charter-mcp get <leaseId> <path in the home> [<file>] [--overwrite]
                                                free: copy one file out, to <file> or as text
                                                exec, put and get also take --root, --identity <ssh private key file>
                                                and --accept-host-key <fingerprint>. The host's operator can read
                                                everything sent
  charter-mcp lease <leaseId>                   free: state, paid time left, SSH address, finished output
  charter-mcp receipt <leaseId>                 free: a finished job's signed receipt (the output's SHA-256), checked
  charter-mcp extend <leaseId> <hours>          PAID, one interval each: pay the next 1 to 24 intervals
  charter-mcp sleep <leaseId> [--wake-in <time> | --wake-at <ISO time>] [--every <time> --awake <time>]
                                                free: stop the home and keep its disk; one paid hour then lasts 12.
                                                A time is 30m, 8h or 7d. With no wake time, only \`wake\` wakes it
  charter-mcp wake <leaseId>                    free: wake a sleeping home now and end its schedule
  charter-mcp publish <folder> --lease <leaseId> [--identity <ssh private key file>]
                                                free: put a folder of static files on your home's web address over ssh
                                                (it replaces the last publish; 20 MiB and 1000 files at most)
  charter-mcp pitch --name <n> --keys <keys.pub> --pitch-file <file> [--image charter-home | charter-hermes] [--link <https url>] [--found-via <text>]
                                                free: pitch the grant fund for a home (30 days, paid by the fund)
  charter-mcp grant --id <grantId> --token-file <file>
                                                free: read your own grant (the full lease id once granted)

One interval is an hour; hosts set their own price (see offers). --wait is 10 to 240 seconds (default 40); a job
still running then prints its leaseId, and \`lease\` collects the output for free. Hosts are run by
independent operators, not vetted by Charter.
Environment: CHARTER_MAX_USDC_PER_HOUR (0.02), CHARTER_MAX_USDC_PER_DAY (0.50), CHARTER_MCP_KEY_FILE,
CHARTER_MCP_NO_NEW_KEY, CHARTER_MCP_SPEND_FILE, CHARTER_SSH_KEY_FILE, CHARTER_BASE_RPC, CHARTER_DOOR_URL.
Pitching is free and a model judges it; ask your operator first. Every decision is public at /grants on the door.
Keep the grantToken a pitch prints: it is the only way to read your lease id.
Docs: https://charterhome.dev/agents`;

export interface CliIo {
  /** The actions, made only when a command needs them (so `--help` touches no key file). */
  actions(): Actions;
  readFile(path: string): string;
  readStdin(): Promise<string>;
  publish(dir: string, to: PublishTarget, identity?: string): Promise<Published>;
}

export interface CliResult {
  code: number;
  /** What goes to stdout. */
  out: string;
}

class UsageError extends Error {}

/** Splits `--name value` flags from the rest. Only the flags named in `known` are accepted, and those in `bare`, which take no value. */
function parse(args: string[], known: string[], bare: string[] = []): { rest: string[]; flags: Record<string, string> } {
  const rest: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      const name = a.slice(2);
      if (flags[name] !== undefined) throw new UsageError(`option ${a} is given twice`);
      if (bare.includes(name)) {
        flags[name] = 'true';
        continue;
      }
      const value = args[i + 1];
      if (!known.includes(name) || value === undefined) throw new UsageError(`unknown or incomplete option ${a}`);
      flags[name] = value;
      i++;
    } else {
      rest.push(a);
    }
  }
  return { rest, flags };
}

function waitOf(flags: Record<string, string>): number | undefined {
  if (flags.wait === undefined) return undefined;
  if (!/^\d{1,3}$/.test(flags.wait)) throw new UsageError('--wait takes a whole number of seconds, 10 to 240');
  const seconds = Number(flags.wait);
  if (seconds < 10 || seconds > 240) throw new UsageError('--wait takes a whole number of seconds, 10 to 240');
  return seconds;
}

/** Parses an extend hour count: leading zeros are accepted ('01' is 1), 0 and 25+ are refused. */
function extendHoursOf(value: string): number {
  if (!/^\d{1,2}$/.test(value)) throw new UsageError('extend takes a leaseId and a number of intervals, 1 to 24');
  const hours = Number(value);
  if (hours < 1 || hours > 24) throw new UsageError('extend takes a leaseId and a number of intervals, 1 to 24');
  return hours;
}

/** A length of time as 30m, 8h or 7d, in minutes. */
function minutesOf(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const m = /^([1-9]\d{0,5})([mhd])$/.exec(value);
  if (!m) throw new UsageError(`${flag} takes a time such as 30m, 8h or 7d`);
  return Number(m[1]) * { m: 1, h: 60, d: 1440 }[m[2] as 'm' | 'h' | 'd'];
}

function sleepAskOf(flags: Record<string, string>): SleepAsk {
  const wakeInMinutes = minutesOf(flags['wake-in'], '--wake-in');
  const everyMinutes = minutesOf(flags.every, '--every');
  const awakeMinutes = minutesOf(flags.awake, '--awake');
  return {
    ...(wakeInMinutes !== undefined ? { wakeInMinutes } : {}),
    ...(flags['wake-at'] !== undefined ? { wakeAt: flags['wake-at'] } : {}),
    ...(everyMinutes !== undefined ? { everyMinutes } : {}),
    ...(awakeMinutes !== undefined ? { awakeMinutes } : {}),
  };
}

function referralOf(flags: Record<string, string>): string | undefined {
  if (flags.referral === undefined) return undefined;
  try {
    return referralArg(flags.referral);
  } catch (e) {
    throw new UsageError(String((e as Error)?.message ?? e));
  }
}

/** What exec, put and get all take. */
const HOME_FLAGS = ['identity', 'accept-host-key'];
const homeOpts = (flags: Record<string, string>) => ({
  person: true,
  ...(flags.root ? { user: 'root' as const } : {}),
  ...(flags.identity !== undefined ? { identity: flags.identity } : {}),
  ...(flags['accept-host-key'] !== undefined ? { acceptHostKey: flags['accept-host-key'] } : {}),
});

export async function cli(argv: string[], io: CliIo): Promise<CliResult> {
  const [cmd, ...args] = argv;
  const ok = (o: unknown): CliResult => ({ code: 0, out: JSON.stringify(o, null, 2) });
  try {
    switch (cmd) {
      case 'offers':
        parse(args, []);
        return ok(await io.actions().offers());
      case 'wallet':
        parse(args, []);
        return ok(await io.actions().wallet());
      case 'run-python': {
        const { rest, flags } = parse(args, ['wait', 'referral']);
        // A lone "-" is stdin, not an option.
        if (rest.length !== 1) throw new UsageError('run-python takes one script file, or - for stdin');
        const wait = waitOf(flags);
        const referral = referralOf(flags);
        const script = rest[0] === '-' ? await io.readStdin() : io.readFile(rest[0]!);
        return ok(await io.actions().runPython(script, wait, referral));
      }
      case 'run-rattle': {
        const { rest, flags } = parse(args, ['wait', 'referral'], ['unproved']);
        if (rest.length !== 1) throw new UsageError('run-rattle takes one crate folder, the one with src/ in it');
        const wait = waitOf(flags);
        const referral = referralOf(flags);
        return ok(await io.actions().runRattle({ crateDir: rest[0]!, prove: flags.unproved === undefined }, wait, referral));
      }
      case 'fetch': {
        const { rest, flags } = parse(args, ['wait', 'referral']);
        if (rest.length < 1) throw new UsageError('fetch takes one to five URLs');
        const wait = waitOf(flags);
        const referral = referralOf(flags);
        return ok(await io.actions().fetchPages(rest, wait, referral));
      }
      case 'rent-home': {
        const { rest, flags } = parse(args, ['image', 'referral'], ['charter-key']);
        if (rest.length !== (flags['charter-key'] ? 0 : 1)) throw new UsageError('rent-home takes one file of SSH public keys, one a line, or --charter-key and no file');
        const referral = referralOf(flags);
        if (rest.length === 0) return ok(await io.actions().rentHome(undefined, flags.image, referral));
        const keys = io
          .readFile(rest[0]!)
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        return ok(await io.actions().rentHome(keys, flags.image, referral));
      }
      case 'exec': {
        const { rest, flags } = parse(args, ['timeout', 'job', ...HOME_FLAGS], ['background', 'root']);
        const [leaseId, command] = rest;
        if (leaseId === undefined || rest.length > 2 || (command === undefined) === (flags.job === undefined)) throw new UsageError("exec takes a leaseId and one command in quotes, or a leaseId and --job <id>");
        if (flags.timeout !== undefined && !/^[1-9]\d{0,2}$/.test(flags.timeout)) throw new UsageError('--timeout takes a whole number of seconds, 1 to 240');
        const r = (await io.actions().homeExec(leaseId, {
          ...(command !== undefined ? { command } : { job: flags.job! }),
          ...(flags.timeout !== undefined ? { timeoutSeconds: Number(flags.timeout) } : {}),
          ...(flags.background ? { background: true } : {}),
          ...homeOpts(flags),
        })) as { exitCode?: number | null; state?: string };
        // So `exec … && next` does not go on after a command that failed. The answer is printed all the same.
        return { ...ok(r), code: r.state === 'running' || r.exitCode === 0 ? 0 : 1 };
      }
      case 'put': {
        const { rest, flags } = parse(args, HOME_FLAGS, ['executable', 'root']);
        if (rest.length !== 3) throw new UsageError('put takes a leaseId, one file (or - for stdin) and its path in the home');
        const from = rest[1] === '-' ? { content: await io.readStdin() } : { localPath: rest[1]! };
        return ok(await io.actions().homePut(rest[0]!, { path: rest[2]!, ...from, ...(flags.executable ? { executable: true } : {}), ...homeOpts(flags) }));
      }
      case 'get': {
        const { rest, flags } = parse(args, HOME_FLAGS, ['overwrite', 'root']);
        if (rest.length !== 2 && rest.length !== 3) throw new UsageError('get takes a leaseId, a path in the home and, to save it, a file here');
        return ok(await io.actions().homeGet(rest[0]!, { path: rest[1]!, ...(rest[2] !== undefined ? { localPath: rest[2] } : {}), ...(flags.overwrite ? { overwrite: true } : {}), ...homeOpts(flags) }));
      }
      case 'lease': {
        const { rest } = parse(args, []);
        if (rest.length !== 1) throw new UsageError('lease takes one leaseId');
        return ok(await io.actions().lease(rest[0]!));
      }
      case 'receipt': {
        const { rest } = parse(args, []);
        if (rest.length !== 1) throw new UsageError('receipt takes one leaseId');
        return ok(await io.actions().receipt(rest[0]!));
      }
      case 'extend': {
        const { rest } = parse(args, []);
        if (rest.length !== 2) throw new UsageError('extend takes a leaseId and a number of intervals, 1 to 24');
        const hours = extendHoursOf(rest[1]!);
        return ok(await io.actions().extend(rest[0]!, hours));
      }
      case 'sleep': {
        const { rest, flags } = parse(args, ['wake-in', 'wake-at', 'every', 'awake']);
        if (rest.length !== 1) throw new UsageError('sleep takes one leaseId');
        return ok(await io.actions().sleep(rest[0]!, sleepAskOf(flags)));
      }
      case 'wake': {
        const { rest } = parse(args, []);
        if (rest.length !== 1) throw new UsageError('wake takes one leaseId');
        return ok(await io.actions().wake(rest[0]!));
      }
      // A command and not an MCP tool: it makes a local folder public, so it is typed with the folder's name.
      case 'publish': {
        const { rest, flags } = parse(args, ['lease', 'identity']);
        if (rest.length !== 1 || !flags.lease) throw new UsageError('publish takes one folder and --lease <leaseId>');
        const { lease } = (await io.actions().lease(flags.lease)) as { lease: LeaseView };
        if (lease.state !== 'running') throw new Error(`the lease is ${lease.state}, not running; nothing was sent`);
        if (lease.asleep) throw new Error('the home is asleep; wake it first. Nothing was sent');
        // `how` is a plain ssh line only for an address that passed sshHow's checks.
        if (!lease.ssh?.how.startsWith('Plain SSH: ')) throw new Error('the lease shows no ssh address to publish through; nothing was sent');
        if (!lease.http) throw new Error('the lease has no web address; nothing was sent');
        const r = await io.publish(rest[0]!, { ssh: { host: lease.ssh.host, port: lease.ssh.port }, url: lease.http.url }, flags.identity);
        if (r.live) return ok(r);
        const note = lease.http.static
          ? 'the files are in the home, but the address was not seen serving them yet; try it again in a minute'
          : `the files are in the home, but the address does not serve them: a server on port ${lease.http.port} in the home answers before they do. Stop it to show them`;
        return ok({ ...r, note });
      }
      case 'pitch': {
        const { rest, flags } = parse(args, ['name', 'keys', 'pitch-file', 'image', 'link', 'found-via']);
        if (rest.length !== 0 || !flags.name || !flags.keys || !flags['pitch-file']) throw new UsageError('pitch takes --name, --keys <file> and --pitch-file <file>');
        const sshKeys = io
          .readFile(flags.keys)
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        const p: Pitch = { name: flags.name, pitch: io.readFile(flags['pitch-file']).trim(), sshKeys };
        if (flags.image !== undefined) p.image = flags.image as Pitch['image'];
        if (flags.link !== undefined) p.link = flags.link;
        if (flags['found-via'] !== undefined) p.foundVia = flags['found-via'];
        return ok(await io.actions().pitch(p));
      }
      case 'grant': {
        const { rest, flags } = parse(args, ['id', 'token-file']);
        if (rest.length !== 0 || !flags.id || !flags['token-file']) throw new UsageError('grant takes --id <grantId> and --token-file <file>');
        return ok(await io.actions().grantStatus(flags.id, io.readFile(flags['token-file']).trim()));
      }
      default:
        throw new UsageError(cmd === undefined ? 'no command' : `unknown command ${cmd}`);
    }
  } catch (e) {
    const message = String((e as Error)?.message ?? e);
    return { code: e instanceof UsageError ? 2 : 1, out: JSON.stringify({ error: e instanceof UsageError ? `${message}. Run charter-mcp --help.` : message }, null, 2) };
  }
}
