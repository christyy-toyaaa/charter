/**
 * Rent a Charter home with a Vercel AI SDK agent: rent, read the SSH address, extend one hour.
 *
 *   npm run rent -- --ssh-public-key-file ~/.charter/home_ed25519.pub [--dry-run]
 *
 * Exit codes: 0 success, 2 usage or configuration error (nothing started), 1 refusal or failure.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { MCPTransport } from '@ai-sdk/mcp';
import { Experimental_StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import type { LanguageModel } from 'ai';
import { MAX_PAID_TICKS, MAX_TICK_MICRO, Refusal, microToUsdc, runCharterAgent, usdcToMicro, type RentResult } from './charter-agent.ts';
import { ModelConfigError, modelFromEnv } from './model.ts';

export const CHARTER_MCP_VERSION = '0.10.0';
export const CHARTER_MCP = ['-y', `charter-mcp@${CHARTER_MCP_VERSION}`];
/** Public Base RPC used only to read the two transaction receipts; CHARTER_BASE_RPC overrides it. */
export const DEFAULT_BASE_RPC = 'https://mainnet.base.org';
const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_EVIDENCE = join(HERE, '..', 'evidence', 'last-run.json');
/** The only variables charter-mcp is started with, besides CHARTER_*. Never process.env wholesale. */
export const RUNTIME_VARS = ['PATH', 'HOME', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'] as const;
const passes = (k: string) => k.startsWith('CHARTER_') || (RUNTIME_VARS as readonly string[]).includes(k);

class UsageError extends Error {}

export const basescan = (tx: string) => `https://basescan.org/tx/${tx}`;

/** The repository this file sits in, so a key file inside it is refused. */
function repoRoot(from: string): string | null {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d;
    if (dirname(d) === d) return null;
  }
}

/** CHARTER_MCP_KEY_FILE must name an existing file outside this repository. Never read here. */
export function checkKeyFile(env: NodeJS.ProcessEnv, required: boolean): string | null {
  const p = env.CHARTER_MCP_KEY_FILE;
  if (!p) {
    if (required) throw new UsageError('set CHARTER_MCP_KEY_FILE to the path of charter-mcp\'s payer key file, outside this repository');
    return null;
  }
  if (!isAbsolute(p)) throw new UsageError('CHARTER_MCP_KEY_FILE must be an absolute path');
  if (!existsSync(p)) {
    // A dry run pays nothing, so it may run with no key; charter-mcp then reports its paid tools off.
    if (!required) return p;
    throw new UsageError(`CHARTER_MCP_KEY_FILE names no file: ${p}. This example never creates a key.`);
  }
  const root = repoRoot(HERE);
  if (root) {
    const rel = relative(realpathSync(root), realpathSync(p));
    if (!rel.startsWith('..') && !isAbsolute(rel)) throw new UsageError('CHARTER_MCP_KEY_FILE is inside the repository; keep the key outside it');
  }
  return p;
}

/** The environment charter-mcp runs with: CHARTER_* plus RUNTIME_VARS, never a model or cloud key. */
export function charterMcpEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && passes(k)) out[k] = v;
  const hour = env.CHARTER_MAX_USDC_PER_HOUR;
  if (hour !== undefined) {
    let m: bigint;
    try {
      m = usdcToMicro(hour);
    } catch {
      throw new UsageError('CHARTER_MAX_USDC_PER_HOUR must be a plain USDC amount such as 0.02');
    }
    out.CHARTER_MAX_USDC_PER_HOUR = microToUsdc(m < MAX_TICK_MICRO ? m : MAX_TICK_MICRO);
  } else {
    out.CHARTER_MAX_USDC_PER_HOUR = microToUsdc(MAX_TICK_MICRO);
  }
  out.CHARTER_MCP_NO_NEW_KEY = '1'; // this example never makes a wallet
  return out;
}

export function readPublicKey(path: string): string {
  if (!path.endsWith('.pub')) throw new UsageError('--ssh-public-key-file must be a .pub file; a private key is never read');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new UsageError(`cannot read ${path}: ${(e as Error).message}`);
  }
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1 || !/^(?:ssh|ecdsa|sk-)[\w@.-]* [A-Za-z0-9+/=]{20,}( .*)?$/.test(lines[0]!)) {
    throw new UsageError(`${path} must hold exactly one SSH public key line`);
  }
  return lines[0]!;
}

export interface MainDeps {
  env?: NodeJS.ProcessEnv;
  model?: { model: LanguageModel; label: string };
  transport?: (env: Record<string, string>) => MCPTransport;
  out?: (line: string) => void;
  err?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Used for the receipt reads only; tests replace it. */
  fetch?: typeof fetch;
}

/** The most of an RPC answer read: a transaction receipt is small JSON, never megabytes. */
const MAX_RPC_BYTES = 1024 * 1024;

/** `res`'s text up to the cap, read a chunk at a time instead of buffered whole; null past it. */
async function cappedText(res: Response): Promise<string | null> {
  const declared = res.headers.get('content-length');
  const encoding = (res.headers.get('content-encoding') ?? 'identity').trim().toLowerCase();
  if (declared !== null && encoding === 'identity' && /^\d+$/.test(declared.trim()) && Number(declared) > MAX_RPC_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (res.body === null) return null;
  const reader = res.body.getReader({ mode: 'byob' });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const want = Math.min(64 * 1024, MAX_RPC_BYTES - size + 1);
      const { done, value } = await reader.read(new Uint8Array(want));
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RPC_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value.slice());
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { joined.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(joined);
}

/** eth_getTransactionReceipt over a public Base RPC (a free read): the receipt's status, e.g. 0x1. */
export async function txStatus(rpc: string, tx: string, doFetch: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await doFetch(rpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [tx] }),
    });
    const text = await cappedText(res);
    if (text === null) return null;
    const body = JSON.parse(text) as { result?: { status?: unknown } | null };
    return typeof body.result?.status === 'string' ? body.result.status : null;
  } catch {
    return null;
  }
}

export async function main(argv: string[], deps: MainDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const out = deps.out ?? ((l: string) => process.stdout.write(`${l}\n`));
  const err = deps.err ?? ((l: string) => process.stderr.write(`${l}\n`));

  let args;
  let sshPublicKey: string;
  let model: { model: LanguageModel; label: string };
  let mcpEnv: Record<string, string>;
  try {
    ({ values: args } = parseArgs({
      args: argv,
      options: {
        'ssh-public-key-file': { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        'poll-interval-seconds': { type: 'string', default: '60' },
        'poll-timeout-seconds': { type: 'string', default: '600' },
        'evidence-file': { type: 'string', default: DEFAULT_EVIDENCE },
      },
      strict: true,
    }));
    if (!args['ssh-public-key-file']) throw new UsageError('--ssh-public-key-file is required');
    for (const k of ['poll-interval-seconds', 'poll-timeout-seconds'] as const) {
      if (!/^\d+$/.test(args[k]!) || Number(args[k]) < 1) throw new UsageError(`--${k} must be a whole number of seconds`);
    }
    sshPublicKey = readPublicKey(args['ssh-public-key-file']);
    checkKeyFile(env, !args['dry-run']);
    mcpEnv = charterMcpEnv(env);
    model = deps.model ?? modelFromEnv(env);
  } catch (e) {
    if (e instanceof UsageError || e instanceof ModelConfigError || (e as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      err(`usage error: ${(e as Error).message}`);
      return 2;
    }
    throw e;
  }

  const dryRun = args['dry-run']!;
  err(`${dryRun ? 'DRY RUN (stops before the first paid call)' : 'PAID RUN'}: model ${model.label}; at most ${MAX_PAID_TICKS} paid intervals of at most ${microToUsdc(MAX_TICK_MICRO)} USDC each`);
  const transport = deps.transport
    ? deps.transport(mcpEnv)
    : new Experimental_StdioMCPTransport({ command: 'npx', args: CHARTER_MCP, env: mcpEnv, stderr: 'inherit' });

  try {
    const result = await runCharterAgent({
      model: model.model,
      transport,
      sshPublicKey,
      dryRun,
      pollIntervalMs: Number(args['poll-interval-seconds']) * 1000,
      pollTimeoutMs: Number(args['poll-timeout-seconds']) * 1000,
      log: (l) => err(l),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });
    if ('dryRun' in result) {
      out(JSON.stringify(result, null, 2));
      return 0;
    }
    const rpc = env.CHARTER_BASE_RPC || DEFAULT_BASE_RPC;
    const doFetch = deps.fetch ?? fetch;
    const [openStatus, extendStatus] = await Promise.all([
      result.openTx ? txStatus(rpc, result.openTx, doFetch) : null,
      result.extendTx ? txStatus(rpc, result.extendTx, doFetch) : null,
    ]);
    const evidence = evidenceOf(result, { openTxStatus: openStatus, extendTxStatus: extendStatus });
    writeEvidence(args['evidence-file']!, evidence);
    for (const line of evidenceLines(evidence)) out(line);
    err(`evidence written to ${args['evidence-file']}`);
    if (!evidence.receiptCheck.ok) {
      err('receipt check did not pass: expected both tx statuses 0x1 and paidIntervals 2');
      return 1;
    }
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      err(`refused: ${e.message}`);
      if (e.paid.leaseId || e.paid.openTx) {
        const partial = { ...evidenceOf(e.paid, { openTxStatus: null, extendTxStatus: null }), complete: false, stoppedBecause: e.message };
        writeEvidence(args['evidence-file']!, partial);
        for (const line of evidenceLines(partial)) out(line);
      }
      return 1;
    }
    err(`failed: ${(e as Error).message}`);
    return 1;
  }
}

/** The evidence of a paid run: exactly the fields PR_BODY.md's Evidence section asks for. */
export function evidenceOf(r: Partial<RentResult>, st: { openTxStatus: string | null; extendTxStatus: string | null }) {
  const paidIntervals = r.paidIntervals ?? null;
  return {
    leaseId: r.leaseId ?? null,
    openTx: r.openTx ?? null,
    openTxUrl: r.openTx ? basescan(r.openTx) : null,
    extendTx: r.extendTx ?? null,
    extendTxUrl: r.extendTx ? basescan(r.extendTx) : null,
    usdcPaid: r.paidUsdc ?? null,
    paidThrough: r.paidThrough ?? null,
    ssh: r.ssh?.how ?? null,
    receiptCheck: {
      openTxStatus: st.openTxStatus,
      extendTxStatus: st.extendTxStatus,
      paidIntervals,
      ok: st.openTxStatus === '0x1' && st.extendTxStatus === '0x1' && paidIntervals === 2,
    },
  };
}

export function evidenceLines(e: ReturnType<typeof evidenceOf>): string[] {
  const rc = e.receiptCheck;
  return [
    `leaseId:       ${e.leaseId ?? 'none'}`,
    `open tx:       ${e.openTx ?? 'not reported'}${e.openTxUrl ? `  ${e.openTxUrl}` : ''}`,
    `extend tx:     ${e.extendTx ?? 'not reported'}${e.extendTxUrl ? `  ${e.extendTxUrl}` : ''}`,
    `USDC paid:     ${e.usdcPaid ?? 'unknown'}`,
    `paidThrough:   ${e.paidThrough ?? 'unknown'}`,
    `ssh:           ${e.ssh ?? 'not published'}`,
    `receipt check: open status ${rc.openTxStatus ?? 'unknown'}, extend status ${rc.extendTxStatus ?? 'unknown'}, paidIntervals: ${rc.paidIntervals ?? 'unknown'} -> ${rc.ok ? 'ok' : 'NOT ok'}`,
  ];
}

function writeEvidence(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`failed: ${(e as Error).stack ?? String(e)}\n`);
      process.exit(1);
    },
  );
}
