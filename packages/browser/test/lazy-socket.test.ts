/**
 * LazySocketProxy (src/lazy-socket.ts) and cgroup v2 freeze/reclaim helpers (src/cgroup.ts).
 *
 * The proxy tests use a tiny Bun Unix echo server stand-in (no Xvfb/x11vnc needed); the cgroup tests run inside a real
 * temporary `systemd-run --user --scope` and skip when user scopes or writable cgroup v2 controls are unavailable; the
 * one that checks how much went to swap also skips on a machine with no free swap.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cgroupOfPid, cgroupWritable, freezeCgroup, readCgroupMemory, reclaimCgroup, thawCgroup } from '../src/cgroup.ts';
import { LazySocketProxy } from '../src/lazy-socket.ts';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dacc-lazy-'));
  dirs.push(d);
  return d;
}

/** Tiny Unix echo server process that listens on `argv[1]` and echoes every byte back. */
function spawnEcho(sock: string) {
  const code = `
    import { rmSync } from 'node:fs';
    const sock = process.argv[1];
    rmSync(sock, { force: true });
    const s = Bun.listen({
      unix: sock,
      socket: {
        data(c, d) { c.write(d); },
      },
    });
    process.on('SIGTERM', () => { s.stop(true); process.exit(0); });
  `;
  return Bun.spawn([process.execPath, '-e', code, sock], { stdout: 'ignore', stderr: 'ignore' });
}

async function waitFile(path: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > end) throw new Error(`${path} did not appear`);
    await Bun.sleep(10);
  }
}

async function roundTrip(sock: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('echo timed out')), 5000);
    void Bun.connect({
      unix: sock,
      socket: {
        open(s) {
          s.write(payload);
        },
        data(s, d) {
          out += Buffer.from(d).toString('utf8');
          if (out.length >= payload.length) {
            clearTimeout(timer);
            s.end();
            resolve(out);
          }
        },
        error(_s, e) {
          clearTimeout(timer);
          reject(e);
        },
      },
    }).catch((e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

describe('LazySocketProxy', () => {
  test('does not start backend until first client connects, coalesces concurrent clients, and stops on idle', async () => {
    const dir = tempDir();
    const pub = join(dir, 'pub.sock');
    const internal = join(dir, 'int.sock');
    let starts = 0;
    const viewerEvents: boolean[] = [];

    const proxy = new LazySocketProxy({
      name: 'echo',
      publicSocket: pub,
      internalSocket: internal,
      idleMs: 120,
      log: () => {},
      onClients: (has) => viewerEvents.push(has),
      start: async (sock) => {
        starts++;
        const p = spawnEcho(sock);
        await waitFile(sock);
        return p;
      },
    });
    cleanups.push(() => proxy.stop());

    proxy.start();
    expect(lstatSync(pub).isSocket()).toBe(true);
    expect(lstatSync(pub).mode & 0o777).toBe(0o600);
    expect(starts).toBe(0);
    expect(proxy.backendRunning).toBe(false);

    // Two concurrent clients coalesce on one backend start.
    const [a, b] = await Promise.all([roundTrip(pub, 'hello-1'), roundTrip(pub, 'hello-2')]);
    expect(a).toBe('hello-1');
    expect(b).toBe('hello-2');
    expect(starts).toBe(1);
    expect(viewerEvents[0]).toBe(true);

    // Wait for idle shutdown to stop the backend cleanly.
    const end = Date.now() + 3000;
    while (proxy.backendRunning && Date.now() < end) await Bun.sleep(20);
    expect(proxy.backendRunning).toBe(false);
    expect(existsSync(internal)).toBe(false);
    expect(viewerEvents.at(-1)).toBe(false);

    // A later client starts it again cleanly.
    expect(await roundTrip(pub, 'again')).toBe('again');
    expect(starts).toBe(2);
    expect(proxy.backendRunning).toBe(true);
  });

  test('preserves every byte on multi-megabyte bursts that trigger Unix socket short writes', async () => {
    const dir = tempDir();
    const pub = join(dir, 'big-pub.sock');
    const internal = join(dir, 'big-int.sock');
    // 4 MiB payload (same order as a 1280x800 raw VNC framebuffer update).
    const payload = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

    const proxy = new LazySocketProxy({
      name: 'big-echo',
      publicSocket: pub,
      internalSocket: internal,
      idleMs: 200,
      log: () => {},
      start: async (sock) => {
        // Server writes the whole 4 MiB payload back as soon as a client connects.
        const code = `
          import { rmSync } from 'node:fs';
          const sock = process.argv[1];
          rmSync(sock, { force: true });
          const payload = Buffer.alloc(4 * 1024 * 1024);
          for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
          const s = Bun.listen({
            unix: sock,
            socket: {
              open(c) {
                let off = 0;
                const push = () => {
                  while (off < payload.length) {
                    const n = c.write(payload.subarray(off));
                    if (n === 0) return;
                    off += n;
                  }
                };
                (c as any)._push = push;
                push();
              },
              drain(c) { (c as any)._push?.(); },
            },
          });
          process.on('SIGTERM', () => { s.stop(true); process.exit(0); });
        `;
        const p = Bun.spawn([process.execPath, '-e', code, sock], { stdout: 'ignore', stderr: 'ignore' });
        await waitFile(sock);
        return p;
      },
    });
    cleanups.push(() => proxy.stop());
    proxy.start();

    const received = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const timer = setTimeout(() => reject(new Error(`only got ${total} of ${payload.length} bytes`)), 5000);
      void Bun.connect({
        unix: pub,
        socket: {
          data(s, d) {
            const b = Buffer.from(d);
            chunks.push(b);
            total += b.length;
            if (total >= payload.length) {
              clearTimeout(timer);
              s.end();
              resolve(Buffer.concat(chunks, total));
            }
          },
          error(_s, e) {
            clearTimeout(timer);
            reject(e);
          },
        },
      }).catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    expect(received.length).toBe(payload.length);
    expect(Buffer.compare(received, payload)).toBe(0);
  });
});

const hasSystemdScope =
  process.platform === 'linux' &&
  Bun.spawnSync(['systemd-run', '--user', '--scope', '--quiet', '--collect', 'true'], { stdout: 'ignore', stderr: 'ignore', timeout: 5000 }).exitCode === 0;

/** What the stand-in process holds, and dirties so that the pages are its own. */
const HELD = 48 * 1024 * 1024;

/**
 * Whether this machine has free swap for the held pages. Without swap the kernel has nowhere to put a process's own
 * pages: `memory.reclaim` then frees a few kilobytes of file cache or nothing at all, so how much it moved says
 * nothing about our code.
 */
const hasSwap = (() => {
  try {
    const kb = Number(/^SwapFree:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0);
    return kb * 1024 >= 2 * HELD;
  } catch {
    return false;
  }
})();
if (hasSystemdScope && !hasSwap) console.warn('cgroup: the reclaim-to-swap part skipped, this machine has no free swap');

/** A process in a user scope of its own that holds `HELD` bytes; its cgroup, or null where we may not write its controls. */
async function scopedProcess(): Promise<{ proc: Bun.Subprocess; cg: string | null }> {
  const unit = `dacc-cg-test-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.scope`;
  const proc = Bun.spawn(
    [
      'systemd-run',
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      `--unit=${unit}`,
      '--',
      process.execPath,
      '-e',
      `const buf = Buffer.alloc(${HELD}, 1); setInterval(() => { buf[0] = (buf[0] + 1) & 0xff; }, 1000);`,
    ],
    { stdout: 'ignore', stderr: 'ignore' },
  );
  cleanups.push(async () => {
    const cg = cgroupOfPid(proc.pid);
    if (cg && cgroupWritable(cg)) await thawCgroup(cg).catch(() => {});
    try {
      proc.kill('SIGTERM');
    } catch {}
    await proc.exited.catch(() => {});
  });

  // Wait until the process is inside its scope and has dirtied its buffer.
  let cg: string | null = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const cur = cgroupOfPid(proc.pid);
    if (cur && cur.includes(unit) && readCgroupMemory(cur).ram > 40 * 1024 * 1024) {
      cg = cur;
      break;
    }
    await Bun.sleep(25);
  }
  expect(cg).not.toBeNull();
  return { proc, cg: cg && cgroupWritable(cg) ? cg : null };
}

const frozen = (cg: string) => /^frozen 1$/m.test(readFileSync(join(cg, 'cgroup.events'), 'utf8'));

describe.skipIf(!hasSystemdScope)('cgroup v2 freeze & reclaim', () => {
  test('freezes a scoped process and thaws it cleanly; a reclaim is no error, with swap or without', async () => {
    const { proc, cg } = await scopedProcess();
    if (!cg) return;

    await freezeCgroup(cg);
    expect(frozen(cg)).toBe(true);
    // Without swap the kernel moves next to nothing (the probe: 8 KiB of 50 MiB): that is no error, and the numbers add up.
    const rec = reclaimCgroup(cg);
    expect(rec.reclaimed).toBe(Math.max(0, rec.beforeRam - rec.afterRam));
    await thawCgroup(cg);
    expect(frozen(cg)).toBe(false);
    expect(proc.exitCode).toBeNull();
  });

  test.skipIf(!hasSwap)("reclaims a frozen process's RAM to swap", async () => {
    const { cg } = await scopedProcess();
    if (!cg) return;

    await freezeCgroup(cg);
    const rec = reclaimCgroup(cg);
    expect(rec.afterRam).toBeLessThan(rec.beforeRam);
    if (rec.reclaimed > 10 * 1024 * 1024) expect(rec.afterSwap).toBeGreaterThan(rec.beforeSwap);
    await thawCgroup(cg);
  });
});
