/**
 * The edges of extractors outliving the manager (docs/supervisor.md): what an extractor started ends with it, an
 * adopted one that never reconnects or is SIGKILLed, a stop during staggered restarts, the self-exit without a manager,
 * the choice of launch, the scope launch (a stand-in for systemd-run, and the real one where this machine has a user
 * systemd), and main.ts on SIGTERM: a restart leaves extractors running, a stop stops them.
 */
import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createManager, kindOf, type Manager } from '@dither-accounts/manager';
import { newToken, Store } from '../packages/manager/src/db.ts';
import { cgroupMembers, cgroupOf, ownService, procAlive, procsWithEnv, restartJob, restartQueued, serviceOf } from '../packages/manager/src/procs.ts';
import { chooseLaunch } from '../packages/manager/src/supervisor.ts';
import chatFakeManifest from '../extractors/chat-fake/manifest.ts';
import fakeManifest from '../extractors/fake/manifest.ts';
import { managerHandshake } from '../packages/chat-protocol/src/outlive.ts';

// These tests start real extractor processes, and under load one start can take seconds. A test's limit is longer
// than the waits inside it, so one that hangs fails saying what it waited for, not with bun's bare 5 s timeout.
setDefaultTimeout(30_000);

const ROOT = resolve(import.meta.dir, '..');
// Account ids are machine-wide: a manager will not start an account some live process already runs, from any data
// directory (acquireLock). This file can run in several checkouts at once, so its ids carry this run's pid.
const RUN = process.pid.toString(36);
const MAIN = join(ROOT, 'packages/manager/src/main.ts');
const dirs: string[] = [];
const managers: Manager[] = [];
const units: string[] = [];

/** Every process a test's data directory started, by its environment: none may outlive the tests. */
const ofDir = (dir: string) => procsWithEnv((env) => env.DITHER_MANAGER_DATA?.startsWith(dir) === true);

afterAll(async () => {
  for (const m of managers) await m.stop().catch(() => {});
  for (const u of units) Bun.spawnSync(['systemctl', '--user', 'stop', u], { stdout: 'ignore', stderr: 'ignore' });
  for (const d of dirs) {
    for (const p of ofDir(d)) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {}
    }
    rmSync(d, { recursive: true, force: true });
  }
});

const until = async (f: () => boolean | Promise<boolean>, ms = 15_000, what = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const kinds = () => new Map([['fake', kindOf(fakeManifest, join(ROOT, 'extractors/fake'))]]);
const tempDir = (name: string) => {
  const d = mkdtempSync(join(tmpdir(), `dacc-outlive-${name}-`));
  dirs.push(d);
  return d;
};

type Opts = Partial<Parameters<typeof createManager>[0]>;
async function manager(dir: string, o: Opts = {}) {
  // Every backend can run here, whatever this machine has (http.ts backendCheck): these tests are the queue's.
  const m = await createManager({ openPage: true, dataDir: dir, port: 0, kinds: kinds(), launch: 'detached', fingerprint: () => 'v1', restartPauseMs: 50, backendCheck: () => ({ availability: 'ready', why: null }), ...o });
  managers.push(m);
  return m;
}

function insertAccount(store: Store, dir: string, id: string, config: Record<string, unknown> = {}) {
  const accDir = join(dir, 'accounts', id);
  mkdirSync(accDir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  store.run(
    'INSERT INTO account (id, kind, label, config, token, dir, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
    id,
    'fake',
    'Fake',
    JSON.stringify(config),
    newToken(),
    accDir,
    now,
    now,
  );
  return accDir;
}

const online = (m: Manager, id: string) => m.sup.state(id).online;
/** Lets go of the pauses a manager's restarts for changed code wait in now (a test holds them with a long restartPauseMs). */
const endPauses = (m: Manager) => {
  const pauses = (m.sup as any).pauses as Set<{ timer: Timer; done: () => void }>;
  for (const p of pauses) {
    clearTimeout(p.timer);
    pauses.delete(p);
    p.done();
  }
};
const pidsOf = async (m: Manager, id: string) => (await m.sup.command(id, { t: 'pid' })) as { pid: number; children: number[] };
const allGone = (pids: number[]) => pids.every((p) => !procAlive(p));

async function started(m: Manager, dir: string, id: string, config: Record<string, unknown> = { children: true }) {
  insertAccount(m.store, dir, id, config);
  m.sup.start(id);
  await until(() => online(m, id), 15_000, `${id} online`);
  return pidsOf(m, id);
}

test('a stopped account ends its extractor and everything it started: its process group, a session of its own, one with no environment (by its sandbox.json)', async () => {
  const dir = tempDir('children');
  const m = await manager(dir);
  const p = await started(m, dir, `acc-children-1-${RUN}`);
  expect(p.children).toHaveLength(3);
  // The third carries no environment: no account id to find it by.
  expect(readFileSync(`/proc/${p.children[2]}/environ`, 'utf8')).toBe('');
  expect(p.children.every((c) => procAlive(c))).toBe(true);
  await m.sup.stop(`acc-children-1-${RUN}`);
  await until(() => allGone([p.pid, ...p.children]), 10_000, 'the extractor and its children gone');
  // A crash: what it started goes before the next one starts.
  const q = await (async () => {
    m.sup.start(`acc-children-1-${RUN}`);
    await until(() => online(m, `acc-children-1-${RUN}`), 15_000, 'online again');
    return pidsOf(m, `acc-children-1-${RUN}`);
  })();
  process.kill(q.pid, 'SIGKILL');
  await until(() => allGone(q.children), 15_000, "the crashed one's children gone");
  await until(() => online(m, `acc-children-1-${RUN}`), 20_000, 'started again');
  await m.stop();
  expect(ofDir(dir)).toEqual([]);
});

test('an adopted extractor that never reconnects is started afresh, and the old one and its children end first', async () => {
  const dir = tempDir('stuck');
  const m1 = await manager(dir);
  const p = await started(m1, dir, `acc-stuck-1-${RUN}`);
  await m1.stop({ leaveExtractors: true });
  // A new port: the old extractor keeps knocking on the old one and never connects.
  const m2 = await manager(dir, { adoptConnectMs: 1500 });
  await until(() => m2.sup.details(`acc-stuck-1-${RUN}`).adopted, 5000, 'adopted');
  await until(() => allGone([p.pid, ...p.children]), 20_000, 'the stuck one and its children gone');
  await until(() => online(m2, `acc-stuck-1-${RUN}`), 15_000, 'a fresh one online');
  expect((await pidsOf(m2, `acc-stuck-1-${RUN}`)).pid).not.toBe(p.pid);
  await m2.stop();
});

test('an adopted extractor that is SIGKILLed is a crash ("killed"): recorded, its children ended, started again', async () => {
  const dir = tempDir('killed');
  const m1 = await manager(dir);
  const p = await started(m1, dir, `acc-killed-1-${RUN}`);
  const port = m1.http.server.port!;
  await m1.stop({ leaveExtractors: true });
  // Its end is seen on the next look in /proc: often here, rather than a second's wait out of the test's 5 s.
  const m2 = await manager(dir, { port, errors: true, watchMs: 50 });
  await until(() => online(m2, `acc-killed-1-${RUN}`), 15_000, 'adopted and back');
  process.kill(p.pid, 'SIGKILL');
  await until(() => m2.sup.details(`acc-killed-1-${RUN}`).lastExit?.signal === 'killed', 10_000, 'its end seen');
  await until(() => allGone(p.children), 10_000, 'its children gone');
  await until(() => online(m2, `acc-killed-1-${RUN}`), 20_000, 'started again');
  m2.errors!.flush();
  const recs = readFileSync(join(dir, 'traces/errors.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(recs.some((r) => r.where === 'extractor fake' && r.extra?.signal === 'killed')).toBe(true);
  await m2.stop();
});

test('an account stopped while staggered restarts wait stays stopped; the others restart; the counts say so', async () => {
  const dir = tempDir('stagger');
  const m1 = await manager(dir);
  const a = await started(m1, dir, `acc-stagger-a-${RUN}`, {});
  const b = await started(m1, dir, `acc-stagger-b-${RUN}`, {});
  const port = m1.http.server.port!;
  await m1.stop({ leaveExtractors: true });
  // The pause before each restart is held until the test lets it go, so both still wait however slow the start was.
  const m2 = await manager(dir, { port, fingerprint: () => 'v2', restartPauseMs: 600_000 });
  await until(() => online(m2, `acc-stagger-a-${RUN}`) && online(m2, `acc-stagger-b-${RUN}`), 15_000, 'both adopted and back');
  expect(m2.sup.codeRestarts()).toMatchObject({ queued: 2, active: 0, restarted: 0 });
  // Stopped on purpose (the page, an app) while it waits its turn.
  await m2.sup.stop(`acc-stagger-a-${RUN}`);
  expect(procAlive(a.pid)).toBe(false);
  // The pauses let go as each comes: a's turn (passed over), then b's.
  await until(() => (endPauses(m2), online(m2, `acc-stagger-b-${RUN}`) && !m2.sup.details(`acc-stagger-b-${RUN}`).adopted), 20_000, 'b restarted');
  expect((await pidsOf(m2, `acc-stagger-b-${RUN}`)).pid).not.toBe(b.pid);
  // The restarts are over: a was passed over, and nothing is left to start it.
  await until(() => m2.sup.codeRestarts().active === 0, 10_000, 'the restarts over');
  expect(m2.sup.state(`acc-stagger-a-${RUN}`).running).toBe(false);
  expect(m2.sup.codeRestarts()).toEqual({ queued: 0, active: 0, restarted: 1, online: 1, crashed: 0 });
  const health = (await (await fetch(`${m2.url}/api/health`)).json()) as any;
  expect(health.codeRestarts).toEqual({ queued: 0, active: 0, restarted: 1, online: 1, crashed: 0 });
  // A restart asked for (the page, an app after a gap) is no crash of the new code.
  await m2.sup.restart(`acc-stagger-b-${RUN}`);
  await until(() => online(m2, `acc-stagger-b-${RUN}`), 15_000, 'b back after its restart');
  expect(m2.sup.codeRestarts().crashed).toBe(0);
  // An exit nobody asked for is.
  process.kill((await pidsOf(m2, `acc-stagger-b-${RUN}`)).pid, 'SIGKILL');
  await until(() => m2.sup.codeRestarts().crashed === 1, 10_000, 'the crash counted');
  await m2.stop();
});

test('a start right after a stop waits for it: the new extractor is the one that runs, and nothing it started is ended', async () => {
  const dir = tempDir('race');
  // Its shutdown takes a while (a browser closing), so the start comes while the stop is still under way.
  const m = await manager(dir);
  const p = await started(m, dir, `acc-race-1-${RUN}`, { children: true, slowExit: 1500 });
  const stopping = m.sup.stop(`acc-race-1-${RUN}`);
  await Bun.sleep(20);
  m.sup.start(`acc-race-1-${RUN}`);
  await stopping;
  expect(allGone([p.pid, ...p.children])).toBe(true);
  await until(() => online(m, `acc-race-1-${RUN}`), 15_000, 'the new one online');
  const q = await pidsOf(m, `acc-race-1-${RUN}`);
  expect(q.pid).not.toBe(p.pid);
  // Still there a moment later, with what it started, and the manager knows it runs.
  await Bun.sleep(1500);
  expect([q.pid, ...q.children].every((c) => procAlive(c))).toBe(true);
  expect(m.sup.state(`acc-race-1-${RUN}`)).toMatchObject({ running: true, online: true });
  await m.stop();
  expect(allGone([q.pid, ...q.children])).toBe(true);
  expect(ofDir(dir)).toEqual([]);
}, 30_000);

test('a stop of the whole manager fits well inside systemd\'s TimeoutStopSec (30 s), even for an extractor slow to go', async () => {
  const dir = tempDir('slowstop');
  const m = await manager(dir, { launch: 'child' });
  const p = await started(m, dir, `acc-slowstop-1-${RUN}`, { children: true, slowExit: 60_000 });
  const t0 = Date.now();
  await m.stop();
  expect(Date.now() - t0).toBeLessThan(15_000);
  expect(allGone([p.pid, ...p.children])).toBe(true);
}, 30_000);

test('an extractor with no manager for DITHER_MANAGER_GONE_EXIT_S ends itself, and says how', async () => {
  const dir = tempDir('gone');
  const accDir = join(dir, 'acc');
  mkdirSync(accDir);
  const free = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = free.port;
  free.stop(true);
  const p = Bun.spawn(['bun', join(ROOT, 'extractors/fake/src/main.ts')], {
    env: { ...process.env, DITHER_HUB_URL: `ws://127.0.0.1:${port}/extractor`, DITHER_ACCOUNT_ID: `acc-gone-1-${RUN}`, DITHER_ADAPTER_TOKEN: 'x', DITHER_ACCOUNT_DIR: accDir, DITHER_MANAGER_GONE_EXIT_S: '1', DITHER_EXTRACTOR_LAUNCH: 'detached', DITHER_MANAGER_DATA: dir },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const code = await Promise.race([p.exited, Bun.sleep(10_000).then(() => 'still running')]);
  if (code === 'still running') p.kill('SIGKILL');
  expect(code).toBe(0);
  expect(JSON.parse(readFileSync(join(accDir, 'extractor.exit'), 'utf8'))).toMatchObject({ pid: p.pid, code: 0 });
});

test('launch: a process that only inherited INVOCATION_ID is not a service; scope needs the main process of one, and the reason is said', () => {
  const was = process.env.INVOCATION_ID;
  process.env.INVOCATION_ID = 'inherited-from-a-service';
  try {
    const c = chooseLaunch('auto');
    expect(c).toMatchObject({ launch: 'child', unit: null });
    expect(c.why).toMatch(/^(not a systemd service|in .+\.service, (whose main process is|which is no service of this user's systemd))/);
  } finally {
    if (was === undefined) delete process.env.INVOCATION_ID;
    else process.env.INVOCATION_ID = was;
  }
  expect(ownService(process.pid, () => 1, 1)).toBe(null);
  expect(chooseLaunch('auto', { service: () => 'dither-accounts.service', probe: () => true })).toMatchObject({ launch: 'scope', unit: 'dither-accounts.service' });
  expect(chooseLaunch('auto', { service: () => 'dither-accounts.service', probe: () => 'systemd-run --user --scope failed (1): no bus' })).toEqual({ launch: 'child', unit: 'dither-accounts.service', why: 'systemd-run --user --scope failed (1): no bus' });
  expect(chooseLaunch('detached', { service: () => null }).launch).toBe('detached');
  // Right at a service's start systemd may not have its MainPID yet (0): asked again, then it is this process.
  let asked = 0;
  const unitOfThis = cgroupOf(process.pid)?.split('/').pop() ?? '';
  if (unitOfThis.endsWith('.service')) expect(serviceOf(process.pid, () => (++asked < 3 ? null : process.pid), 5)).toEqual({ unit: unitOfThis, why: `the main process of ${unitOfThis}` });
  // systemd's job for the unit says restart or stop.
  expect(restartQueued('dither-accounts.service', () => '1026808 dither-accounts.service restart running\n')).toBe(true);
  expect(restartQueued('dither-accounts.service', () => '1026833 dither-accounts.service stop running\n')).toBe(false);
  expect(restartQueued('dither-accounts.service', () => '7 other.service restart running\n')).toBe(false);
  expect(restartQueued('dither-accounts.service', () => '')).toBe(false);
  expect(restartJob('dither-accounts.service', () => '7 other.service restart running\n')).toEqual({ restart: false, why: 'no job for dither-accounts.service' });
  expect(restartJob('dither-accounts.service', () => '9 dither-accounts.service restart running\n')).toEqual({ restart: true, why: 'its job: restart running' });
  // systemctl failing is a stop (extractors stopped, never left orphaned), and says how it failed.
  expect(restartJob('dither-accounts.service', () => {
    throw new Error('systemctl --user list-jobs exited 1: Failed to connect to bus');
  })).toEqual({ restart: false, why: 'systemctl --user list-jobs exited 1: Failed to connect to bus' });
});

test('a second manager on a data directory in use refuses to start', async () => {
  const dir = tempDir('second');
  const m = await manager(dir);
  await expect(manager(dir)).rejects.toThrow(/another manager/);
  await m.stop();
  const again = await manager(dir);
  await again.stop();
});

test('the scope launch goes through systemd-run (a stand-in here) and the extractor runs as usual', async () => {
  const dir = tempDir('fakescope');
  const bin = join(dir, 'systemd-run');
  const args = join(dir, 'args');
  // Takes the options as systemd-run does, then runs the command in place.
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(args)}\nwhile [ "$#" -gt 0 ]; do case "$1" in --*) shift;; *) break;; esac; done\nexec "$@"\n`);
  chmodSync(bin, 0o755);
  const m = await manager(dir, { launch: 'scope', systemdRun: bin });
  const p = await started(m, dir, `acc-fakescope-1-${RUN}`, {});
  const argv = readFileSync(args, 'utf8').split('\n');
  expect(argv.slice(0, 4)).toEqual(['--user', '--scope', '--quiet', '--collect']);
  expect(argv.some((a) => new RegExp(`^--unit=dither-accounts-x-acc-fakescope-1-${RUN}-[a-z0-9]+\\.scope$`).test(a))).toBe(true);
  await m.stop();
  expect(procAlive(p.pid)).toBe(false);
});

/** A user systemd this test may make transient units in. */
const systemd = Bun.spawnSync(['systemd-run', '--user', '--scope', '--quiet', '--collect', 'true'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;

test.skipIf(!systemd)('real systemd: an extractor in its own scope; a stop empties the scope', async () => {
  const dir = tempDir('scope');
  const m = await manager(dir, { launch: 'scope' });
  const p = await started(m, dir, `acc-scope-1-${RUN}`);
  await until(() => !!cgroupOf(p.pid)?.includes('dither-accounts-x-acc-scope-1-'), 5000, 'its own scope');
  const cg = cgroupOf(p.pid)!;
  expect(cgroupMembers(cg).map((r) => r.pid)).toEqual(expect.arrayContaining([p.pid, ...p.children]));
  await m.sup.stop(`acc-scope-1-${RUN}`);
  expect(allGone([p.pid, ...p.children])).toBe(true);
  expect(cgroupMembers(cg)).toEqual([]);
  await m.stop();
});

test.skipIf(!systemd)('real systemd: main.ts as a service: a restart leaves its extractors to the next one, a stop stops them', async () => {
  const dir = tempDir('svc');
  const s = new Store(join(dir, 'accounts.sqlite'));
  insertAccount(s, dir, `acc-svc-1-${RUN}`, { children: true });
  s.db.close();
  const free = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = free.port;
  free.stop(true);
  const unit = `dacc-test-${process.pid}-${Date.now().toString(36)}.service`;
  units.push(unit);
  // Its output to a file: the start line says which launch it chose, and why.
  const out = join(dir, 'manager.out');
  const run = Bun.spawnSync(['systemd-run', '--user', '--quiet', `--unit=${unit}`, '--collect', `--setenv=PATH=${process.env.PATH}`, `--working-directory=${ROOT}`, `--property=StandardOutput=append:${out}`, `--property=StandardError=append:${out}`, process.execPath, MAIN, '--data', dir, '--port', String(port), '--trace', '0', '--errors', '0', '--prepare-bins', '0'], { stdout: 'pipe', stderr: 'pipe' });
  expect(run.exitCode).toBe(0);
  const said = () => (existsSync(out) ? readFileSync(out, 'utf8') : '');
  const adapterLog = join(dir, `accounts/acc-svc-1-${RUN}/adapter.log`);
  const logged = () => (existsSync(adapterLog) ? readFileSync(adapterLog, 'utf8') : '');
  const health = async () => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
    } catch {
      return false;
    }
  };
  // Bun running the extractor: not systemd-run, which for a moment carries its environment and entry in the service's
  // own control group before its scope exists (CI caught it there once).
  const extractors = () =>
    procsWithEnv((env) => env.DITHER_ACCOUNT_ID === `acc-svc-1-${RUN}` && env.DITHER_MANAGER_DATA === dir).filter((r) => {
      const c = readFileSync(`/proc/${r.pid}/cmdline`, 'utf8').split('\0');
      return /(^|\/)bun[^/]*$/.test(c[0] ?? '') && c.slice(1).some((a) => a.endsWith('/src/main.ts'));
    });
  // A failure says what both managers and the extractor said: whether the first one took its stop for a restart, and
  // whether the next one adopted or started afresh.
  try {
    await until(health, 20_000, 'the manager up');
    // Which launch it chose: a clear failure, with its reason, if not scope.
    await until(() => /launch=\w+: /.test(said()), 10_000, 'the manager to say its launch');
    expect(said().match(/launch=(\w+): (.*)/)?.slice(1)).toEqual(['scope', `the main process of ${unit}, and systemd-run --user --scope works`]);
    await until(() => extractors().length === 1 && /dither-accounts-x-acc-svc-1-/.test(cgroupOf(extractors()[0]!.pid) ?? ''), 20_000, 'its extractor running in a scope of its own');
    const [x] = extractors();

    const restart = Bun.spawnSync(['systemctl', '--user', 'restart', unit], { stdout: 'pipe', stderr: 'pipe' });
    expect({ code: restart.exitCode, err: restart.stderr.toString() }).toEqual({ code: 0, err: '' });
    // The first manager has gone by then (a restart waits for its stop), and took it for a restart.
    expect(said()).toContain('dither-accounts going: a restart, extractors left running for the next manager');
    await until(health, 20_000, 'the manager back');
    await until(() => logged().includes(`took over the running fake extractor (pid ${x!.pid})`), 20_000, 'adopted');
    expect(procAlive(x!.pid, x!.start)).toBe(true);
    expect(existsSync(join(dir, 'handover.json'))).toBe(false);

    Bun.spawnSync(['systemctl', '--user', 'stop', unit]);
    await until(() => !procAlive(x!.pid, x!.start), 20_000, 'a stop stops it');
    await until(() => ofDir(dir).length === 0, 10_000, 'and everything it started');
  } catch (e) {
    (e as Error).message += `\n--- manager.out\n${said()}\n--- adapter.log\n${logged()}`;
    throw e;
  }
}, 90_000);

test('main.ts without systemd: SIGTERM leaves a detached launch running, and stops a child launch', async () => {
  for (const launch of ['detached', 'child'] as const) {
    const dir = tempDir(`main-${launch}`);
    const s = new Store(join(dir, 'accounts.sqlite'));
    insertAccount(s, dir, `acc-main-${launch}-${RUN}`, {});
    s.db.close();
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('DITHER_ACCOUNTS_') && k !== 'INVOCATION_ID'));
    const p = Bun.spawn(['bun', MAIN, '--data', dir, '--port', '0', '--launch', launch, '--trace', '0', '--errors', '0', '--prepare-bins', '0'], { env: clean, stdout: 'ignore', stderr: 'ignore' });
    const extractors = () => ofDir(dir).filter((r) => readFileSync(`/proc/${r.pid}/cmdline`, 'utf8').includes('/src/main.ts'));
    await until(() => extractors().length === 1, 20_000, `${launch}: its extractor`);
    const [x] = extractors();
    // Connected by then, so it can say it holds its events.
    await until(() => readFileSync(join(dir, `accounts/acc-main-${launch}-${RUN}/adapter.log`), 'utf8').includes('fake extractor up'), 15_000, `${launch}: online`);
    p.kill('SIGTERM');
    await p.exited;
    await Bun.sleep(500);
    expect(procAlive(x!.pid, x!.start)).toBe(launch === 'detached');
    if (launch === 'detached') {
      expect(JSON.parse(readFileSync(join(dir, 'handover.json'), 'utf8')).holding).toEqual([`acc-main-${launch}-${RUN}`]);
      process.kill(x!.pid, 'SIGTERM');
    }
  }
}, 60_000);

test("both links answer a going manager and say on their return whether they held their events (a sync of dither-chat's protocol copy must not drop it)", async () => {
  // The chat extractors' link (packages/chat-protocol adapter-client.ts) and the others' (packages/link).
  const dir = tempDir('handshake');
  const both = new Map([...kinds(), ['chat-fake', kindOf(chatFakeManifest, join(ROOT, 'extractors/chat-fake'))]]);
  const m1 = await manager(dir, { kinds: both });
  const ids = [`acc-hs-fake-${RUN}`, `acc-hs-chat-${RUN}`];
  insertAccount(m1.store, dir, ids[0]!);
  insertAccount(m1.store, dir, ids[1]!);
  m1.store.run('UPDATE account SET kind = ? WHERE id = ?', 'chat-fake', ids[1]);
  for (const id of ids) m1.sup.start(id);
  await until(() => ids.every((id) => online(m1, id)), 15_000, 'both online');
  const port = m1.http.server.port!;
  await m1.stop({ leaveExtractors: true });
  expect(JSON.parse(readFileSync(join(dir, 'handover.json'), 'utf8')).holding.sort()).toEqual([...ids].sort());
  const m2 = await manager(dir, { kinds: both, port });
  await until(() => ids.every((id) => online(m2, id) && m2.sup.details(id).adopted), 15_000, 'both adopted and back');
  await m2.stop();

  // The handshake itself: holding after manager-going, and `resumed` says so on the next socket.
  const sent: string[] = [];
  const ws = { send: (x: string) => sent.push(x) };
  const h = managerHandshake();
  h.opened(ws);
  expect(sent).toEqual([]);
  expect(h.message({ t: 'manager-going' }, ws)).toBe(true);
  expect(h.holding).toBe(true);
  h.closed();
  h.opened(ws);
  expect(sent.map((x) => JSON.parse(x))).toEqual([{ t: 'holding' }, { t: 'resumed', held: true }]);
  expect(h.holding).toBe(false);
  h.closed();
  h.opened(ws);
  expect(JSON.parse(sent.at(-1)!)).toEqual({ t: 'resumed', held: false });
  expect(h.message({ t: 'shutdown' }, ws)).toBe(false);
  // Held, but its queue overflowed meanwhile: events were dropped, so it says it did not hold them.
  h.message({ t: 'manager-going' }, ws);
  h.dropped();
  h.closed();
  h.opened(ws);
  expect(JSON.parse(sent.at(-1)!)).toEqual({ t: 'resumed', held: false });
}, 30_000);

test('a Stop asked for while a Restart waits for its stop wins: the account stays stopped', async () => {
  const dir = tempDir('restartstop');
  const m = await manager(dir);
  const p = await started(m, dir, `acc-rs-1-${RUN}`, { slowExit: 1500 });
  const restarting = m.sup.restart(`acc-rs-1-${RUN}`);
  await Bun.sleep(20);
  await m.sup.stop(`acc-rs-1-${RUN}`);
  await restarting;
  expect(procAlive(p.pid)).toBe(false);
  await Bun.sleep(1000);
  expect(m.sup.state(`acc-rs-1-${RUN}`).running).toBe(false);
  // A Restart of a stopped account starts it.
  await m.sup.restart(`acc-rs-1-${RUN}`);
  await until(() => online(m, `acc-rs-1-${RUN}`), 15_000, 'started by a restart');
  await m.stop();
}, 30_000);

test('restarts for changed code: one at a time per kind, different kinds side by side', async () => {
  const dir = tempDir('perkind');
  const two = new Map([...kinds(), ['fake2', kindOf({ ...fakeManifest, kind: 'fake2' }, join(ROOT, 'extractors/fake'))]]);
  const m1 = await manager(dir, { kinds: two });
  const ids = [`acc-pk-a1-${RUN}`, `acc-pk-a2-${RUN}`, `acc-pk-b1-${RUN}`];
  for (const id of ids) insertAccount(m1.store, dir, id, {});
  m1.store.run('UPDATE account SET kind = ? WHERE id = ?', 'fake2', `acc-pk-b1-${RUN}`);
  for (const id of ids) m1.sup.start(id);
  await until(() => ids.every((id) => online(m1, id)), 15_000, 'all online');
  const port = m1.http.server.port!;
  await m1.stop({ leaveExtractors: true });
  // The pauses are held until the count below is in place, then let go as they come.
  const m2 = await manager(dir, { kinds: two, port, fingerprint: () => 'v2', restartPauseMs: 600_000 });
  // Each restart as it begins, counted where it is recorded, not sampled.
  let maxActive = 0;
  const rollingNow = (m2.sup as any).rollingNow as Set<string>;
  const add = rollingNow.add.bind(rollingNow);
  rollingNow.add = (id: string) => {
    add(id);
    maxActive = Math.max(maxActive, rollingNow.size);
    return rollingNow;
  };
  await until(() => ids.every((id) => online(m2, id)), 15_000, 'all adopted and back');
  let bothFakeDown = false;
  const watch = setInterval(() => {
    if (!online(m2, `acc-pk-a1-${RUN}`) && !online(m2, `acc-pk-a2-${RUN}`)) bothFakeDown = true;
  }, 5);
  try {
    await until(() => (endPauses(m2), ids.every((id) => online(m2, id) && !m2.sup.details(id).adopted)), 30_000, 'all restarted');
  } finally {
    clearInterval(watch);
  }
  expect(maxActive).toBe(2);
  expect(bothFakeDown).toBe(false);
  await until(() => m2.sup.codeRestarts().active === 0, 5000, 'the last restart done');
  expect(m2.sup.codeRestarts()).toEqual({ queued: 0, active: 0, restarted: 3, online: 3, crashed: 0 });
  await m2.stop();
}, 60_000);

test("a restarted extractor that does not come online on its new code stops its kind's restarts; the others keep their old code", async () => {
  const dir = tempDir('stuckroll');
  const m1 = await manager(dir);
  const a = await started(m1, dir, `acc-sr-a-${RUN}`, { hangOn: 'v2' });
  const b = await started(m1, dir, `acc-sr-b-${RUN}`, { hangOn: 'v2' });
  const port = m1.http.server.port!;
  await m1.stop({ leaveExtractors: true });
  const m2 = await manager(dir, { port, fingerprint: () => 'v2', restartPauseMs: 1000, restartOnlineMs: 1500 });
  expect(m2.sup.details(`acc-sr-a-${RUN}`).adopted && m2.sup.details(`acc-sr-b-${RUN}`).adopted).toBe(true);
  await until(() => { const c = m2.sup.codeRestarts(); return c.queued === 0 && c.active === 0 && c.restarted === 1; }, 15_000, 'the restarts stopped');
  expect(m2.sup.codeRestarts()).toEqual({ queued: 0, active: 0, restarted: 1, online: 0, crashed: 0 });
  // One was restarted and hangs; the other still runs its old code, adopted.
  const kept = [a, b].filter((p) => procAlive(p.pid));
  expect(kept).toHaveLength(1);
  expect(m2.sup.details(kept[0] === a ? `acc-sr-a-${RUN}` : `acc-sr-b-${RUN}`)).toMatchObject({ adopted: true, pid: kept[0]!.pid });
  await m2.stop();
}, 30_000);

test("calls to an extractor that goes away fail at once ('offline'), not after their timeout", async () => {
  const dir = tempDir('detach');
  const m = await manager(dir);
  await started(m, dir, `acc-detach-1-${RUN}`, { slowExit: 1000 });
  const t0 = Date.now();
  const slow = m.sup.command(`acc-detach-1-${RUN}`, { t: 'slow', ms: 20_000 }).catch((e) => e);
  await Bun.sleep(50);
  const stopping = m.sup.stop(`acc-detach-1-${RUN}`);
  await until(() => !!(m.sup as any).running.get(`acc-detach-1-${RUN}`)?.stopping, 2000, 'its stop under way');
  // Asked while it stops: it would never answer.
  expect(((await m.sup.command(`acc-detach-1-${RUN}`, { t: 'echo', text: 'x' }).catch((e) => e)) as { code?: string }).code).toBe('offline');
  expect(((await slow) as { code?: string }).code).toBe('offline');
  expect(Date.now() - t0).toBeLessThan(10_000);
  await stopping;
  await m.stop();
}, 30_000);

/** Each restart of the roll as it begins, counted where it is recorded (rollingNow), not sampled. */
function countRestarts(m: Manager) {
  const seen = { max: 0, started: [] as string[] };
  const rollingNow = (m.sup as any).rollingNow as Set<string>;
  const add = rollingNow.add.bind(rollingNow);
  rollingNow.add = (id: string) => {
    add(id);
    seen.started.push(id);
    seen.max = Math.max(seen.max, rollingNow.size);
    return rollingNow;
  };
  return seen;
}
/** Whether two of these accounts were ever down at once, from now until stop(). */
function watchDown(m: Manager, ids: string[]) {
  const w = { two: false, stop: () => clearInterval(t) };
  const t = setInterval(() => {
    if (ids.filter((id) => !online(m, id)).length > 1) w.two = true;
  }, 5);
  return w;
}
const backendNow = (m: Manager, id: string) => (m.sup as any).running.get(id)?.backend as string | undefined;
const putDefault = (m: Manager, v: string | null) => fetch(`${m.url}/api/display`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ default: v }) });

test('two new defaults in quick succession share one queue per kind: never two of a kind restarting at once', async () => {
  const dir = tempDir('twodefaults');
  const m = await manager(dir, { restartPauseMs: 600_000 });
  const ids = [1, 2, 3].map((n) => `acc-td-${n}-${RUN}`);
  for (const id of ids) insertAccount(m.store, dir, id, {});
  for (const id of ids) m.sup.start(id);
  await until(() => ids.every((id) => online(m, id)), 15_000, 'all online');
  const seen = countRestarts(m);
  const down = watchDown(m, ids);
  expect((await putDefault(m, 'tigervnc')).status).toBe(200);
  expect((await putDefault(m, 'wayland')).status).toBe(200);
  // The pauses between them are let go as they come; each account ends on the last default.
  await until(() => (endPauses(m), ids.every((id) => online(m, id) && backendNow(m, id) === 'wayland')), 30_000, 'all on wayland');
  // An account asked for twice may still be in the queue, with nothing left to do: its pause is let go like the others.
  await until(() => (endPauses(m), (m.sup as any).rollingKinds.size === 0), 5000, 'the roll over');
  down.stop();
  expect(down.two).toBe(false);
  expect(seen.max).toBe(1);
  // One restart each, onto the default it finds by its turn (the first, asked for, may have gone to tigervnc first).
  expect(seen.started.filter((id) => id !== ids[0])).toEqual(ids.slice(1));
  // A screen move is not a deploy's restart for changed code.
  expect(m.sup.codeRestarts().restarted).toBe(0);
  await m.stop();
}, 60_000);

test('a new default during a deploy roll joins its queue: never two of a kind restarting at once', async () => {
  const dir = tempDir('rollanddefault');
  const m1 = await manager(dir);
  const ids = [1, 2, 3].map((n) => `acc-rd-${n}-${RUN}`);
  for (const id of ids) insertAccount(m1.store, dir, id, {});
  for (const id of ids) m1.sup.start(id);
  await until(() => ids.every((id) => online(m1, id)), 15_000, 'all online');
  const port = m1.http.server.port!;
  await m1.stop({ leaveExtractors: true });
  // Changed code: every one is queued, and held at its first pause until let go.
  const m2 = await manager(dir, { port, fingerprint: () => 'v2', restartPauseMs: 600_000 });
  const seen = countRestarts(m2);
  await until(() => ids.every((id) => online(m2, id)) && m2.sup.codeRestarts().queued === 3, 15_000, 'all adopted and queued');
  const down = watchDown(m2, ids);
  expect((await putDefault(m2, 'tigervnc')).status).toBe(200);
  await until(() => (endPauses(m2), ids.every((id) => online(m2, id) && backendNow(m2, id) === 'tigervnc' && !m2.sup.details(id).adopted)), 30_000, 'all restarted on tigervnc');
  await until(() => (endPauses(m2), (m2.sup as any).rollingKinds.size === 0), 5000, 'the roll over');
  down.stop();
  expect(down.two).toBe(false);
  expect(seen.max).toBe(1);
  // Each restarted once: its new code and its new screen in the same restart.
  expect([...seen.started].sort()).toEqual([...ids].sort());
  await m2.stop();
}, 60_000);

test("a moved account that comes back without its live view stops its kind's moves; the others stay on their screen", async () => {
  const dir = tempDir('noscreen');
  const m = await manager(dir, { restartPauseMs: 50, restartOnlineMs: 1500 });
  const ids = [1, 2].map((n) => `acc-ns-${n}-${RUN}`);
  // A pretend live view (the fake offers one at this path), none on wayland: as a screen that cannot start there.
  const config = { vncSocket: join(dir, 'pretend-vnc.sock'), noLiveViewOn: 'wayland' };
  for (const id of ids) insertAccount(m.store, dir, id, config);
  for (const id of ids) m.sup.start(id);
  await until(() => ids.every((id) => online(m, id) && !!m.router.liveView(id)), 15_000, 'both online with a live view');
  const pids = Object.fromEntries(ids.map((id) => [id, m.sup.details(id).pid]));
  const seen = countRestarts(m);
  expect((await putDefault(m, 'wayland')).status).toBe(200);
  await until(() => seen.started.length === 1 && (m.sup as any).rollingKinds.size === 0, 15_000, 'the moves stopped');
  const [moved] = seen.started;
  const other = ids.find((id) => id !== moved)!;
  // The moved one is back online on wayland, with no live view; the other was not moved: same process, on kasmvnc.
  expect(m.sup.details(moved!)).toMatchObject({ displayBackend: 'wayland' });
  expect(online(m, moved!) && !m.router.liveView(moved!)).toBe(true);
  expect(m.sup.details(other)).toMatchObject({ pid: pids[other], displayBackend: 'kasmvnc' });
  expect(!!m.router.liveView(other)).toBe(true);
  const log = readFileSync(join(dir, 'accounts', moved!, 'adapter.log'), 'utf8');
  expect(log).toMatch(/not back with its screen on wayland in 2 s: the 1 other fake account\(s\) waiting keep running on their screen/);
  await m.stop();
}, 30_000);
