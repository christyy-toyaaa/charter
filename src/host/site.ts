import type { ServerResponse, IncomingMessage } from 'node:http';
import type { ExecBytes } from '../exec.js';
import { servedName, SITE_DIR, SITE_MAX_BYTES, SITE_MAX_FILES, SITE_MAX_TEXT } from '../publish.js';
import { containerName } from './runner.js';

/** What a tenant publishes: the files of this folder in its home, served by the host itself. */
export const SITE_PATH = `/home/tenant/${SITE_DIR}`;

/** A published site: each file by its path in the folder. */
export type Site = Map<string, Buffer>;
export type SiteRead = Site | 'none' | 'too_big';

/** A copy of the folder is served this long before it is read again. */
const SITE_TTL_MS = 10_000;
/** A copy nobody has asked for is dropped from memory after this. */
const SITE_IDLE_MS = 600_000;
/** Room for the archive's own headers beside the files. */
const ARCHIVE_MAX_BYTES = SITE_MAX_BYTES + 4 * 1024 * 1024;
const COPY_TIMEOUT_MS = 20_000;

/** A pax header's `path`, or undefined. Records are `<length> <key>=<value>\n`, the length in bytes of the whole. */
function paxPathOf(data: Buffer): string | undefined {
  let path: string | undefined;
  for (let at = 0; at < data.length; ) {
    const sp = data.indexOf(0x20, at);
    const len = sp < 0 ? NaN : Number(data.toString('latin1', at, sp));
    if (!Number.isSafeInteger(len) || len <= sp - at || at + len > data.length) throw new Error('bad pax record');
    const rec = data.toString('utf8', sp + 1, at + len - 1);
    if (rec.startsWith('path=')) path = rec.slice(5);
    at += len;
  }
  return path;
}

/**
 * The files in the archive `docker cp` writes of SITE_PATH. The tenant is root in its home, so nothing in here is
 * trusted: only regular files are kept (a symlink or a hard link is never followed), only under the folder's own
 * name, never a hidden name or one with `..`. Nothing is written to the host's disk. Over a cap, the whole site is
 * 'too_big'. A cut or damaged archive throws.
 */
export function parseSite(tar: Buffer): Site | 'too_big' {
  const site: Site = new Map();
  let total = 0;
  let count = 0;
  let longName: string | undefined;
  const text = (b: Buffer) => {
    const end = b.indexOf(0);
    return b.toString('utf8', 0, end < 0 ? b.length : end);
  };
  for (let at = 0; ; ) {
    const h = tar.subarray(at, at + 512);
    if (h.length < 512) throw new Error('the archive is cut short');
    if (h.every((b) => b === 0)) return site;
    const sizeText = text(h.subarray(124, 136)).trim();
    if (!/^[0-7]+$/.test(sizeText)) throw new Error('bad size in the archive');
    const size = parseInt(sizeText, 8);
    const data = tar.subarray(at + 512, at + 512 + size);
    if (data.length < size) throw new Error('the archive is cut short');
    at += 512 + Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(h[156]!);
    if (type === 'x') {
      longName = paxPathOf(data) ?? longName;
      continue;
    }
    const prefix = text(h.subarray(345, 500));
    const name = longName ?? (prefix ? `${prefix}/` : '') + text(h.subarray(0, 100));
    longName = undefined;
    if (type !== '0' && type !== '\0') continue;
    total += size;
    if (++count > SITE_MAX_FILES || total > SITE_MAX_BYTES) return 'too_big';
    const [top, ...names] = name.split('/');
    if (top !== SITE_DIR || names.length === 0 || !names.every(servedName)) continue;
    // A copy, so a small file does not keep the whole archive in memory.
    site.set(names.join('/'), Buffer.from(data));
  }
}

/** Reads SITE_PATH out of a lease's box. `docker cp` without -L archives a symlink as a symlink. */
export function dockerSiteCopy(docker: ExecBytes): (leaseId: string) => Promise<Buffer | 'none' | 'too_big'> {
  return async (leaseId) => {
    const r = await docker(['cp', `${containerName(leaseId)}:${SITE_PATH}`, '-'], { maxBytes: ARCHIVE_MAX_BYTES, timeoutMs: COPY_TIMEOUT_MS });
    if (r.over) return 'too_big';
    if (r.code === 0) return r.stdout;
    if (/could not find the file|no such file or directory/i.test(r.stderr)) return 'none';
    throw new Error(`docker cp ended with ${r.code}: ${r.stderr.trim()}`);
  };
}

/** The site of a running lease, read at most once every `ttlMs` however many ask. A failed read is not kept. */
export function siteReader(d: {
  copy: (leaseId: string) => Promise<Buffer | 'none' | 'too_big'>;
  now: () => number;
  ttlMs?: number;
}): (leaseId: string) => Promise<SiteRead> {
  const kept = new Map<string, { at: number; landed: boolean; site: Promise<SiteRead> }>();
  return (leaseId) => {
    const now = d.now();
    for (const [id, k] of kept) if (k.landed && now - k.at > SITE_IDLE_MS) kept.delete(id);
    const have = kept.get(leaseId);
    // A copy still being read is shared however long it takes (it may outlast the ttl); once it lands,
    // its age runs from then.
    if (have && (!have.landed || now - have.at <= (d.ttlMs ?? SITE_TTL_MS))) return have.site;
    const site = d.copy(leaseId).then((c) => (typeof c === 'string' ? c : parseSite(c)));
    const mine = { at: now, landed: false, site };
    kept.set(leaseId, mine);
    site.then(
      () => {
        mine.at = d.now();
        mine.landed = true;
      },
      () => {
        if (kept.get(leaseId) === mine) kept.delete(leaseId);
      },
    );
    return site;
  };
}

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8', xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm', pdf: 'application/pdf',
  mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm', webmanifest: 'application/manifest+json',
};

function note(res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(`${text}\n`);
}

/** The names in a request path, or undefined for one that is malformed, empty in the middle or names something never served. */
function namesOf(path: string): { names: string[]; folder: boolean } | undefined {
  try {
    const names = path.slice(1).split('/').map(decodeURIComponent);
    const folder = names.at(-1) === '';
    if (folder) names.pop();
    return path.startsWith('/') && names.every((n) => servedName(n) && !n.includes('/')) ? { names, folder } : undefined;
  } catch {
    return undefined;
  }
}

/** Answers one request from a site's files alone: GET and HEAD, `index.html` for a folder, 404 for the rest. */
export function serveSite(site: SiteRead, req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') return note(res, 405, 'This address serves files only.', { allow: 'GET, HEAD' });
  if (site === 'none') return note(res, 404, `Nothing is published here yet. Files in ${SITE_PATH} in the home are served at this address.`);
  if (site === 'too_big') return note(res, 503, `The files published here are over the limit (${SITE_MAX_TEXT}).`);
  const [path = '/', ...rest] = (req.url ?? '/').split('?');
  const at = namesOf(path);
  if (!at) return note(res, 404, 'Not found.');
  const key = at.folder ? [...at.names, 'index.html'].join('/') : at.names.join('/');
  const body = site.get(key);
  if (body === undefined) {
    // A folder asked for without its slash: its page's relative links need one.
    if (!at.folder && site.has(`${key}/index.html`)) {
      return note(res, 308, 'Moved.', { location: `/${at.names.map(encodeURIComponent).join('/')}/${rest.length ? `?${rest.join('?')}` : ''}` });
    }
    return note(res, 404, 'Not found.');
  }
  const ext = /\.([a-z0-9]+)$/i.exec(key)?.[1]?.toLowerCase();
  res.writeHead(200, {
    'content-type': (ext !== undefined && Object.hasOwn(TYPES, ext) ? TYPES[ext] : undefined) ?? 'application/octet-stream',
    'content-length': body.length,
    'x-content-type-options': 'nosniff',
    // Asked for again each time, so a new publish or a takedown shows at once.
    'cache-control': 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}
