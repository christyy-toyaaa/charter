/** Parsing for charter-resident's environment. */
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface ResidentConfig {
  moltbookKey: string;
  agentName: string;
  postIds: string[];
  gemini: { apiKey: string; modelWrite: string; modelCheck: string };
  /** GEMINI_CALLS_CAP_DAY, default 200. */
  geminiCallsCapDay: number;
  telegram: { token: string; chatId: string };
  siteUrl: string;
  doorUrl: string;
  stateDir: string;
  configDir: string;
  dryRun: boolean;
  /** Until when (epoch ms, with the setting's own text) the resident posts and comments unasked. Absent: replies only. */
  proactiveUntil?: { at: number; text: string };
  /** Wallets of the operator (lowercased): a fit run they paid for is not an outside sale. */
  operatorWallets: string[];
  /** Lowercased. */
  walletAddress?: string;
  baseRpcUrl: string;
}

const REQUIRED = ['GEMINI_API_KEY', 'GEMINI_MODEL_WRITE', 'GEMINI_MODEL_CHECK', 'TELEGRAM_CHAT_ID'] as const;

const ADDRESS = /^0x[0-9a-f]{40}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The key from Moltbook's register reply (JSON with an api_key, at the top level or under agent) or from a bare one-line file. */
export function moltbookKeyFrom(fileText: string): string {
  const text = fileText.trim();
  if (!text) return '';
  if (text.startsWith('{')) {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return '';
    }
    if (!isObj(raw)) return '';
    if (typeof raw.api_key === 'string' && raw.api_key.trim()) return raw.api_key.trim();
    if (isObj(raw.agent) && typeof raw.agent.api_key === 'string') return raw.agent.api_key.trim();
    return '';
  }
  return text.split(/\r?\n/)[0]?.trim() ?? '';
}

/** A secret read through `readFile` from the path in env var `name`; the name goes in `missing` when it is unset, unreadable or empty. */
function fromFile(name: string, path: string, readFile: (p: string) => string, parse: (t: string) => string, missing: string[]): string {
  if (!path) {
    missing.push(name);
    return '';
  }
  let value = '';
  try {
    value = parse(readFile(path));
  } catch {
    value = '';
  }
  if (!value) missing.push(name);
  return value;
}

/**
 * Parses the environment. Anything required and absent (or invalid) is listed in `missing` and no config is returned.
 * The Moltbook key and the Telegram token are read through `readFile` from their files and are never env values.
 * RESIDENT_DRY_RUN is on unless it is exactly "0".
 */
export function parseResidentConfig(env: NodeJS.ProcessEnv, readFile: (p: string) => string): { config?: ResidentConfig; missing: string[] } {
  const missing: string[] = [];
  const get = (k: string): string => (env[k] ?? '').trim();

  const moltbookKey = fromFile('MOLTBOOK_KEY_FILE', get('MOLTBOOK_KEY_FILE'), readFile, moltbookKeyFrom, missing);
  for (const k of REQUIRED) if (!get(k)) missing.push(k);
  const token = fromFile('TELEGRAM_BOT_TOKEN_FILE', get('TELEGRAM_BOT_TOKEN_FILE'), readFile, (t) => t.trim(), missing);

  const write = get('GEMINI_MODEL_WRITE');
  const check = get('GEMINI_MODEL_CHECK');
  if (write && check && write === check) missing.push('GEMINI_MODEL_CHECK must differ from GEMINI_MODEL_WRITE');

  let geminiCallsCapDay = 200;
  const cap = get('GEMINI_CALLS_CAP_DAY');
  if (cap) {
    const n = Number(cap);
    if (Number.isFinite(n) && n > 0) geminiCallsCapDay = n;
    else missing.push('GEMINI_CALLS_CAP_DAY must be a positive number');
  }

  const wallet = get('RESIDENT_WALLET_ADDRESS').toLowerCase();
  if (wallet && !ADDRESS.test(wallet)) missing.push('RESIDENT_WALLET_ADDRESS must be a 0x address (40 hex characters)');

  const untilText = get('RESIDENT_PROACTIVE_UNTIL');
  const untilAt = /^\d{4}-\d{2}-\d{2}$/.test(untilText) ? Date.parse(`${untilText}T00:00:00Z`) : NaN;
  // Date.parse rolls a day that does not exist (2027-02-31) into the next month; that would keep the
  // resident posting unasked past the day the operator named, so only a date that reads back is taken.
  if (untilText && (!Number.isFinite(untilAt) || new Date(untilAt).toISOString().slice(0, 10) !== untilText)) {
    missing.push('RESIDENT_PROACTIVE_UNTIL must be a date like 2027-01-15');
  }

  const operatorWallets = get('RESIDENT_OPERATOR_WALLETS').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (operatorWallets.some((w) => !ADDRESS.test(w))) missing.push('RESIDENT_OPERATOR_WALLETS must be 0x addresses, comma separated');

  if (missing.length) return { missing };
  return {
    missing,
    config: {
      moltbookKey,
      agentName: get('MOLTBOOK_AGENT_NAME') || 'charterresident',
      postIds: get('RESIDENT_POST_IDS').split(',').map((s) => s.trim()).filter(Boolean),
      gemini: { apiKey: get('GEMINI_API_KEY'), modelWrite: write, modelCheck: check },
      geminiCallsCapDay,
      telegram: { token, chatId: get('TELEGRAM_CHAT_ID') },
      siteUrl: get('CHARTER_SITE_URL') || 'charterhome.dev',
      doorUrl: get('CHARTER_DOOR_URL') || 'https://charterhome.dev',
      stateDir: get('STATE_DIR') || join(homedir(), '.charter', 'resident', 'state'),
      configDir: get('CONFIG_DIR') || join(homedir(), '.charter', 'resident', 'config'),
      dryRun: env.RESIDENT_DRY_RUN !== '0',
      ...(untilText ? { proactiveUntil: { at: untilAt, text: untilText } } : {}),
      operatorWallets,
      ...(wallet ? { walletAddress: wallet } : {}),
      baseRpcUrl: get('BASE_RPC_URL') || 'https://mainnet.base.org',
    },
  };
}
