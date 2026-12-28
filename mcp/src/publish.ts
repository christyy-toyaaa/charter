/**
 * Publishing a folder of static files to a home's web address: what `charter publish` and `charter-mcp publish`
 * do. The files go over SSH into SITE_DIR in the home, which the host serves at the home's address
 * (src/host/site.ts). src/publish.ts and mcp/src/publish.ts are the same file, since charter-mcp is its own
 * package; a test keeps them equal.
 */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** The folder in the tenant's home directory that the host serves. */
export const SITE_DIR = 'charter-public';
/**
 * The most a home's site may hold, all files together, and how many files. The host holds a copy in memory while
 * it serves one, so this bounds what a home costs it; it fits an ordinary site with its images, and is too small to
 * be worth much as a free file or video host.
 */
export const SITE_MAX_BYTES = 20 * 1024 * 1024;
export const SITE_MAX_FILES = 1000;
export const SITE_MAX_TEXT = '20 MiB or 1000 files';

/** Whether one name in a path is served: a hidden one (.env, .git) never is, but for .well-known. */
export function servedName(name: string): boolean {
  return name !== '' && (!name.startsWith('.') || name === '.well-known');
}

export interface SiteFile {
  /** Relative to the folder, with / between names. */
  path: string;
  data: Buffer;
}

export interface LocalSite {
  files: SiteFile[];
  bytes: number;
  /** Hidden files and folders left out. */
  skipped: string[];
}

/**
 * The folder's files, checked before anything is sent. A symlink is refused rather than followed or dropped: it
 * could name a file outside the folder. So is anything else that is not a regular file or a folder.
 */
export function collectSite(dir: string): LocalSite {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${dir} is not a folder`);
  const found: string[] = [];
  const skipped: string[] = [];
  let size = 0;
  const tooBig = () => new Error(`${dir} is over what a home's site may hold (${SITE_MAX_TEXT}); nothing was sent`);
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      if (!servedName(name)) {
        skipped.push(path);
        continue;
      }
      if (/[\u0000-\u001f\u007f\\]/.test(name)) throw new Error(`${JSON.stringify(path)}: a name with a control character or a backslash cannot be published; nothing was sent`);
      const s = lstatSync(join(dir, path));
      if (s.isSymbolicLink()) throw new Error(`${path} is a symlink: put the file itself in the folder; nothing was sent`);
      if (s.isDirectory()) walk(path);
      else if (!s.isFile()) throw new Error(`${path} is not a regular file; nothing was sent`);
      else {
        found.push(path);
        size += s.size;
        if (found.length > SITE_MAX_FILES || size > SITE_MAX_BYTES) throw tooBig();
      }
    }
  };
  walk('');
  if (found.length === 0) throw new Error(`${dir} holds no files to publish`);
  let bytes = 0;
  const files = found.map((path) => {
    // NOFOLLOW, and the opened file looked at again: it may have been swapped since the walk.
    const fd = openSync(join(dir, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const s = fstatSync(fd);
      if (!s.isFile() || bytes + s.size > SITE_MAX_BYTES) throw new Error(`${path} changed while it was read; nothing was sent`);
      const data = readFileSync(fd);
      bytes += data.length;
      return { path, data };
    } finally {
      closeSync(fd);
    }
  });
  if (bytes > SITE_MAX_BYTES) throw tooBig();
  return { files, bytes, skipped };
}

const BLOCK = 512;

function tarEntry(name: Buffer, type: string, data: Buffer): Buffer[] {
  const h = Buffer.alloc(BLOCK);
  name.copy(h, 0, 0, 100);
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write('ustar\u000000', 257);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return [h, data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)];
}

/** A pax record is `<its own length in bytes> path=<name>\n`. */
function paxPath(path: Buffer): Buffer {
  const rest = Buffer.concat([Buffer.from(' path='), path, Buffer.from('\n')]);
  let len = rest.length + 1;
  while (String(len).length + rest.length !== len) len = String(len).length + rest.length;
  return Buffer.concat([Buffer.from(String(len)), rest]);
}

/** A tar of regular files, mode 644. A name that does not fit a plain header, or is not ASCII, goes in a pax record. */
export function tarOf(files: SiteFile[]): Buffer {
  const out: Buffer[] = [];
  for (const f of files) {
    const name = Buffer.from(f.path, 'utf8');
    if (name.length > 100 || name.length !== f.path.length) out.push(...tarEntry(Buffer.from('pax'), 'x', paxPath(name)));
    out.push(...tarEntry(name, '0', f.data));
  }
  out.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(out);
}

/** The last file of an upload: without it the upload was cut short. Hidden, so never served. */
const COMPLETE = '.charter-complete';

export function uploadOf(files: SiteFile[]): Buffer {
  return tarOf([...files, { path: COMPLETE, data: Buffer.alloc(0) }]);
}

/**
 * Run in the home with the upload on stdin. It is unpacked beside the folder and swapped in whole, so a cut upload
 * changes nothing. What was published before stays in ~/.charter-public.old until the next publish.
 */
export const REMOTE_SCRIPT = `set -eu
umask 022
cd "$HOME"
rm -rf .${SITE_DIR}.new
mkdir .${SITE_DIR}.new
tar -xf - -C .${SITE_DIR}.new
rm .${SITE_DIR}.new/${COMPLETE}
rm -rf .${SITE_DIR}.old
if [ -e ${SITE_DIR} ] || [ -L ${SITE_DIR} ]; then mv ${SITE_DIR} .${SITE_DIR}.old; fi
mv .${SITE_DIR}.new ${SITE_DIR}`;

export interface PublishIo {
  /** Runs `ssh` with these args and the upload on its stdin. */
  ssh: (args: string[], stdin: Buffer) => Promise<{ code: number; stderr: string }>;
  /** The body a GET of `url` answers with status 200, at most `maxBytes` of it; undefined for anything else. */
  get: (url: string, maxBytes: number) => Promise<Buffer | undefined>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Where a home is reached, as the caller already checked it. */
export interface PublishTarget {
  ssh: { host: string; port: number };
  url: string;
}

export interface Published {
  url: string;
  files: number;
  bytes: number;
  skipped: string[];
  /** There is an index.html at the top, so the address itself answers a page. */
  index: boolean;
  /** The address was seen answering a file just sent. */
  live: boolean;
}

/** The host reads the folder again within seconds, and a new name first waits for its certificate. */
const LIVE_WAIT_MS = 60_000;

/** Puts the folder's files on the home's web address, in place of what was published before. */
export async function publishSite(io: PublishIo, dir: string, to: PublishTarget, identity?: string): Promise<Published> {
  const site = collectSite(dir);
  const r = await io.ssh(
    [
      '-p', String(to.ssh.port),
      // No prompts: the caller may be an agent with no terminal.
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      ...(identity ? ['-i', identity, '-o', 'IdentitiesOnly=yes'] : []),
      '--', `tenant@${to.ssh.host}`, REMOTE_SCRIPT,
    ],
    uploadOf(site.files),
  );
  if (r.code !== 0) throw new Error(`the files were not published: ssh ended with ${r.code}: ${r.stderr.trim().slice(-500) || 'no reason given'}`);
  const index = site.files.find((f) => f.path === 'index.html');
  const probe = index ?? site.files[0]!;
  const probeUrl = `${to.url}/${index ? '' : probe.path.split('/').map(encodeURIComponent).join('/')}`;
  const until = io.now() + LIVE_WAIT_MS;
  let live = false;
  for (;;) {
    live = (await io.get(probeUrl, probe.data.length + 1))?.equals(probe.data) === true;
    if (live || io.now() >= until) break;
    await io.sleep(3_000);
  }
  return { url: to.url, files: site.files.length, bytes: site.bytes, skipped: site.skipped, index: index !== undefined, live };
}

export const publishIo: PublishIo = {
  ssh: (args, stdin) =>
    new Promise((resolve) => {
      const p = spawn('ssh', args, { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      // Decode across chunk boundaries: a multi-byte character split between pipe chunks is still that character.
      const stderrDecoder = new StringDecoder('utf8');
      p.stderr.on('data', (c: Buffer) => (stderr = (stderr + stderrDecoder.write(c)).slice(-4000)));
      p.on('error', (e) => resolve({ code: 127, stderr: e.message }));
      p.on('close', (code) => resolve({ code: code ?? 1, stderr: (stderr + stderrDecoder.end()).slice(-4000) }));
      // ssh that ends early closes the pipe: its exit code says why.
      p.stdin.on('error', () => undefined);
      p.stdin.end(stdin);
    }),
  get: async (url, maxBytes) => {
    try {
      const res = await fetch(url, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
      if (res.status !== 200 || !res.body) return void (await res.body?.cancel());
      const chunks: Uint8Array[] = [];
      let n = 0;
      for await (const c of res.body) {
        chunks.push(c);
        if ((n += c.length) >= maxBytes) break;
      }
      return Buffer.concat(chunks);
    } catch {
      return undefined;
    }
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
