import { execFile, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export type Exec = (
  args: string[],
  env: Record<string, string>,
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * Run `bin` with the given argv. Never throws on a non-zero exit; the code is
 * returned. A spawn failure (binary missing) comes back as code 127.
 */
export function execFileExec(bin: string): Exec {
  return (args, env) =>
    new Promise((resolve) => {
      execFile(
        bin,
        args,
        { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (!err) return resolve({ code: 0, stdout, stderr });
          const code = typeof err.code === 'number' ? err.code : 127;
          resolve({ code, stdout, stderr: stderr || err.message });
        },
      );
    });
}

export type ExecBytes = (
  args: string[],
  limits: { maxBytes: number; timeoutMs: number },
) => Promise<{ code: number; stdout: Buffer; stderr: string; over: boolean }>;

/**
 * Run `bin` and hand back its raw stdout. A program that writes past `maxBytes` (`over`) or runs past
 * `timeoutMs` is killed. Never throws, as execFileExec.
 */
export function execBytes(bin: string): ExecBytes {
  return (args, { maxBytes, timeoutMs }) =>
    new Promise((resolve) => {
      const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      let size = 0;
      let stderr = '';
      // Decode across chunk boundaries: a multi-byte character split between pipe chunks is still that character.
      const stderrDecoder = new StringDecoder('utf8');
      let over = false;
      const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
      const done = (code: number) => {
        clearTimeout(timer);
        resolve({ code, stdout: over ? Buffer.alloc(0) : Buffer.concat(chunks), stderr, over });
      };
      p.stdout.on('data', (c: Buffer) => {
        if (over) return;
        size += c.length;
        if (size > maxBytes) {
          over = true;
          chunks.length = 0;
          p.kill('SIGKILL');
        } else chunks.push(c);
      });
      p.stderr.on('data', (c: Buffer) => (stderr = (stderr + stderrDecoder.write(c)).slice(-4000)));
      p.on('error', (e) => {
        stderr ||= e.message;
        done(127);
      });
      p.on('close', (code) => { stderr = (stderr + stderrDecoder.end()).slice(-4000); done(code ?? 1); });
    });
}
