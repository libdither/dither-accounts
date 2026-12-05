/**
 * LazySocketProxy (src/lazy-socket.ts) and cgroup v2 freeze/reclaim helpers (src/cgroup.ts).
 *
 * The proxy tests use a tiny Bun Unix echo server stand-in (no Xvfb/x11vnc needed); the cgroup tests run inside a real
 * temporary `systemd-run --user --scope` and skip when user scopes or writable cgroup v2 controls are unavailable; the
 * one that checks how much went to swap also skips where such a scope may use no swap, and says why.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

/** What the stand-in process holds, and dirties so that the pages are its own. */
const HELD = 48 * 1024 * 1024;
const MiB = 1024 * 1024;

/**
 * One throwaway scope, asked where it is: whether this user may start scopes at all, and the cgroup they are made in
 * (the scope itself is gone by the time we read this; its parent stays).
 */
const scopeParent = (() => {
  if (process.platform !== 'linux') return null;
  const r = Bun.spawnSync(['systemd-run', '--user', '--scope', '--quiet', '--collect', '--', 'cat', '/proc/self/cgroup'], { stdout: 'pipe', stderr: 'ignore', timeout: 5000 });
  const path = r.exitCode === 0 ? /^0::(\/.+)$/m.exec(r.stdout.toString())?.[1] : undefined;
  return path ? dirname(join('/sys/fs/cgroup', path)) : null;
})();
const hasSystemdScope = scopeParent !== null;

const readNumber = (file: string): number | null => {
  try {
    const v = readFileSync(file, 'utf8').trim();
    return v === 'max' ? Infinity : Number.isFinite(Number(v)) ? Number(v) : null;
  } catch {
    return null;
  }
};

/**
 * Why a scope's own pages cannot go to swap here, or null when they can. The kernel moves a process's own pages only
 * to swap: where a scope may use none, `memory.reclaim` frees a few kilobytes of file cache or nothing at all, and how
 * much it moved says nothing about our code. Three things decide it: free swap on the machine, `vm.swappiness` (at 0 a
 * cgroup's reclaim looks at file pages only), and `memory.swap.max` of every cgroup above the scope.
 */
const noSwapBecause = ((): string | null => {
  if (!scopeParent) return 'no user scopes';
  const need = 2 * HELD;
  let free = 0;
  try {
    free = Number(/^SwapFree:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0) * 1024;
  } catch {}
  if (free < need) return `${Math.floor(free / MiB)} MiB of swap free on this machine`;
  if (readNumber('/proc/sys/vm/swappiness') === 0) return 'vm.swappiness is 0';
  for (let dir = scopeParent; dir.startsWith('/sys/fs/cgroup/'); dir = dirname(dir)) {
    const max = readNumber(join(dir, 'memory.swap.max'));
    if (max === null || max === Infinity) continue;
    const room = max - (readNumber(join(dir, 'memory.swap.current')) ?? 0);
    if (room < need) return `a cgroup above the scope leaves it ${Math.max(0, Math.floor(room / MiB))} MiB of swap (memory.swap.max)`;
  }
  return null;
})();
if (hasSystemdScope && noSwapBecause) console.warn(`cgroup: the reclaim-to-swap part skipped, ${noSwapBecause}`);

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
    // Where the scope may use no swap the kernel moves next to nothing (8 KiB of 50 MiB, or none) and may say EAGAIN:
    // neither is an error, so all this asks is that it does not throw. How much moved is the next test's.
    reclaimCgroup(cg);
    await thawCgroup(cg);
    expect(frozen(cg)).toBe(false);
    expect(proc.exitCode).toBeNull();
  });

  test.skipIf(noSwapBecause !== null)("reclaims a frozen process's RAM to swap: most of what it holds is handed to swap", async () => {
    const { cg } = await scopedProcess();
    if (!cg) return;

    await freezeCgroup(cg);
    const rec = reclaimCgroup(cg);
    const toSwap = rec.afterSwap - rec.beforeSwap;
    // Said before it fails, so a run on a machine we cannot look at tells us what it had.
    if (toSwap < HELD / 2) {
      const own = ['memory.swap.max', 'memory.max', 'memory.high'].map((f) => `${f}=${readNumber(join(cg, f))}`).join(' ');
      console.warn(`cgroup: little went to swap: ${JSON.stringify(rec)}; swappiness=${readNumber('/proc/sys/vm/swappiness')} ${own}`);
    }
    // Swap is what is asked: a page is counted there as soon as the kernel gives it a place in swap. How far RAM has
    // gone down by then depends on the swap: on zram a page is out of RAM at once, on a disk it stays in RAM (and is
    // counted in both) until it is written, which the reclaim does not wait for. A CI runner with swap on a disk had
    // 52 MiB in swap and 14 MiB less in RAM at this point.
    expect(toSwap).toBeGreaterThanOrEqual(HELD / 2);
    await thawCgroup(cg);
  });
});
