/**
 * Auto-resolving T3 Code `user_action_request` cards after a live-view checkpoint or sign-in completes:
 * - `resolveT3UserAction`: explicit thread+turnItem, `$T3CODE_THREAD_ID` lookup, account-id matching via
 *   `orchestration.getTurnItem` with token-boundary checks, refusal when ambiguous, graceful fallback when T3 is
 *   absent / older / already answered, and guaranteed revocation of the short-lived T3 session.
 * - End-to-end CLI wiring: `scripts/browse.ts wait-clear --t3-resolve` against a real manager + in-process browser
 *   account, and `packages/manager/src/cli.ts sign-in --t3-resolve` against a fake manager API.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { register } from '@dither-accounts/client';
import { createManager, type Manager } from '@dither-accounts/manager';
import { kindOf } from '@dither-accounts/manager/kinds';
import { resolveT3UserAction } from '@dither-accounts/manager/t3-actions';
import { FakeT3 } from '../extractors/t3/test/fake-t3-server.ts';

setDefaultTimeout(30_000);

const ROOT = resolve(import.meta.dir, '..');
const FAKE_CLI = join(ROOT, 'extractors/t3/test/fake-t3.ts');
const BROWSE_CLI = join(ROOT, 'scripts/browse.ts');
const MANAGER_CLI = join(ROOT, 'packages/manager/src/cli.ts');

const fakeT3BinEnv = () => `${process.execPath} ${FAKE_CLI}`;

function allSessionsRevoked(t3: FakeT3): boolean {
  return [...t3.sessions.values()].every((s) => s.revoked);
}

describe('resolveT3UserAction', () => {
  let root: string;
  let t3: FakeT3;
  let t3Old: FakeT3;
  let t3ProtoMismatch: FakeT3;
  let baseMain: string;
  let baseOld: string;
  let baseMismatch: string;
  let baseStopped: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dacc-t3-ua-'));
    baseMain = join(root, 'main');
    baseOld = join(root, 'old');
    baseMismatch = join(root, 'mismatch');
    baseStopped = join(root, 'stopped');
    for (const d of [baseMain, baseOld, baseMismatch, baseStopped]) mkdirSync(d, { recursive: true });
    t3 = new FakeT3({ baseDir: baseMain });
    t3Old = new FakeT3({ baseDir: baseOld, noUserActions: true });
    t3ProtoMismatch = new FakeT3({ baseDir: baseMismatch, noShell: true });
  });

  afterAll(() => {
    t3?.stop();
    t3Old?.stop();
    t3ProtoMismatch?.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test('resolves explicit threadId + turnItemId, grants read+operate scopes, and revokes session', async () => {
    const ua = t3.addUserAction('thread-fix', {
      label: 'Clear browser checkpoint',
      reason: 'Solve the checkpoint for acc_acme_1.',
      url: 'https://accounts.example.test/#accounts/acc_acme_1',
      actionLabel: 'Open live view',
    });
    const beforeSessions = t3.sessions.size;
    const beforeAnswered = t3.answeredUserActions.length;

    const res = await resolveT3UserAction({
      threadId: 'thread-fix',
      turnItemId: ua.id,
      baseDir: baseMain,
      env: { T3_BIN: fakeT3BinEnv() },
    });

    expect(res).toEqual({ resolved: true, threadId: 'thread-fix', turnItemId: ua.id, answer: 'complete' });
    expect(t3.answeredUserActions.slice(beforeAnswered)).toEqual([
      { threadId: 'thread-fix', turnItemId: ua.id, answer: { type: 'complete' } },
    ]);
    expect(t3.userActions.get(`thread-fix\0${ua.id}`)?.actionStatus).toBe('completed');
    expect(t3.threads.get('thread-fix')?.pending).toBeNull();
    expect(t3.sessions.size).toBe(beforeSessions + 1);
    const issued = [...t3.sessions.values()].at(-1)!;
    expect(issued.scopes).toEqual(['orchestration:read', 'orchestration:operate']);
    expect(allSessionsRevoked(t3)).toBe(true);
  });

  test('discovers pending user_action_request from $T3CODE_THREAD_ID via shell snapshot', async () => {
    const ua = t3.addUserAction('thread-bug', {
      label: 'Sign in on live view',
      reason: 'Finish verification in the browser.',
      url: 'https://accounts.example.test/#accounts/acc_site_2',
    });

    const res = await resolveT3UserAction({
      baseDir: baseMain,
      env: { T3_BIN: fakeT3BinEnv(), T3CODE_THREAD_ID: 'thread-bug' },
    });

    expect(res).toEqual({ resolved: true, threadId: 'thread-bug', turnItemId: ua.id, answer: 'complete' });
    expect(t3.userActions.get(`thread-bug\0${ua.id}`)?.actionStatus).toBe('completed');
    expect(allSessionsRevoked(t3)).toBe(true);
  });

  test('auto-matches by accountIds with token boundaries when $T3CODE_THREAD_ID is absent', async () => {
    const ua1 = t3.addUserAction('thread-fix', {
      label: 'Clear checkpoint',
      reason: 'Account acc_1 needs a captcha solved.',
      url: 'https://accounts.example.test/#accounts/acc_1',
    });
    const ua10 = t3.addUserAction('thread-bug', {
      label: 'Clear checkpoint',
      reason: 'Account acc_10 needs a captcha solved.',
      url: 'https://accounts.example.test/#accounts/acc_10',
    });

    // Searching for acc_1 must NOT match acc_10 despite shared prefix.
    const res = await resolveT3UserAction({
      accountIds: ['acc_1'],
      baseDir: baseMain,
      env: { T3_BIN: fakeT3BinEnv() },
    });

    expect(res).toEqual({ resolved: true, threadId: 'thread-fix', turnItemId: ua1.id, answer: 'complete' });
    expect(t3.userActions.get(`thread-fix\0${ua1.id}`)?.actionStatus).toBe('completed');
    expect(t3.userActions.get(`thread-bug\0${ua10.id}`)?.actionStatus).toBe('pending');

    // Now resolve the second one via its own account id.
    const res2 = await resolveT3UserAction({
      accountIds: ['acc_10'],
      baseDir: baseMain,
      env: { T3_BIN: fakeT3BinEnv() },
    });
    expect(res2).toEqual({ resolved: true, threadId: 'thread-bug', turnItemId: ua10.id, answer: 'complete' });
    expect(allSessionsRevoked(t3)).toBe(true);
  });

  test('refuses to guess when multiple cards match or none match the account', async () => {
    const uaA = t3.addUserAction('thread-fix', {
      label: 'Verify account',
      reason: 'Sign in for acc_shared.',
      url: 'https://accounts.example.test/#accounts/acc_shared',
    });
    const uaB = t3.addUserAction('thread-bug', {
      label: 'Verify account again',
      reason: 'Another tab for acc_shared.',
      url: 'https://accounts.example.test/#accounts/acc_shared',
    });

    const ambig = await resolveT3UserAction({
      accountIds: ['acc_shared'],
      baseDir: baseMain,
      env: { T3_BIN: fakeT3BinEnv() },
    });
    expect(ambig.resolved).toBe(false);
    if (!ambig.resolved) expect(ambig.reason).toContain('multiple');

    const nomatch = await resolveT3UserAction({
      accountIds: ['acc_unrelated'],
      baseDir: baseMain,
      env: { T3_BIN: fakeT3BinEnv() },
    });
    expect(nomatch.resolved).toBe(false);
    if (!nomatch.resolved) expect(nomatch.reason).toContain('matches this account');

    // Neither card should have been answered.
    expect(t3.userActions.get(`thread-fix\0${uaA.id}`)?.actionStatus).toBe('pending');
    expect(t3.userActions.get(`thread-bug\0${uaB.id}`)?.actionStatus).toBe('pending');

    // Clean up both pending cards so later tests start clean.
    expect((await resolveT3UserAction({ threadId: 'thread-fix', baseDir: baseMain, env: { T3_BIN: fakeT3BinEnv() } })).resolved).toBe(true);
    expect((await resolveT3UserAction({ threadId: 'thread-bug', baseDir: baseMain, env: { T3_BIN: fakeT3BinEnv() } })).resolved).toBe(true);
    expect(allSessionsRevoked(t3)).toBe(true);
  });

  test('handles already_answered, no pending card, older server, protocol mismatch, and stopped T3 gracefully', async () => {
    const ua = t3.addUserAction('thread-fix', {
      label: 'Done already',
      reason: 'Already completed by user.',
      actionStatus: 'completed',
    });
    const already = await resolveT3UserAction({
      threadId: 'thread-fix',
      turnItemId: ua.id,
      baseDir: baseMain,
      env: { T3_BIN: fakeT3BinEnv() },
    });
    expect(already.resolved).toBe(false);
    if (!already.resolved) expect(already.reason).toContain('already answered');
    expect(allSessionsRevoked(t3)).toBe(true);

    const none = await resolveT3UserAction({
      threadId: 'thread-fix',
      baseDir: baseMain,
      env: { T3_BIN: fakeT3BinEnv() },
    });
    expect(none.resolved).toBe(false);
    if (!none.resolved) expect(none.reason).toContain('no pending user action');
    expect(allSessionsRevoked(t3)).toBe(true);

    // Older server without userActions.answerRequest still revokes its session.
    const uaOld = t3Old.addUserAction('thread-fix', { label: 'Check', reason: 'Old server test' });
    const oldRes = await resolveT3UserAction({
      threadId: 'thread-fix',
      turnItemId: uaOld.id,
      baseDir: baseOld,
      env: { T3_BIN: fakeT3BinEnv() },
    });
    expect(oldRes.resolved).toBe(false);
    if (!oldRes.resolved) expect(oldRes.reason).toContain('userActions.answerRequest');
    expect(allSessionsRevoked(t3Old)).toBe(true);

    // Protocol mismatch (HTTP 426) still revokes its session.
    const mmRes = await resolveT3UserAction({
      threadId: 'thread-fix',
      baseDir: baseMismatch,
      env: { T3_BIN: fakeT3BinEnv() },
    });
    expect(mmRes.resolved).toBe(false);
    if (!mmRes.resolved) expect(mmRes.reason).toContain('orchestration protocol');
    expect(allSessionsRevoked(t3ProtoMismatch)).toBe(true);

    // Stopped T3 (no server-runtime.json) and missing binary fail immediately.
    const stopped = await resolveT3UserAction({ baseDir: baseStopped, env: { T3_BIN: fakeT3BinEnv() } });
    expect(stopped).toEqual({ resolved: false, reason: 'T3 Code is not running' });

    const noBin = await resolveT3UserAction({ baseDir: baseMain, env: { PATH: '/nonexistent-path-only', USER: 'nobody-here' } });
    expect(noBin).toEqual({ resolved: false, reason: 't3 command not found' });
  });
});

describe('CLI wiring for --t3-resolve', () => {
  let root: string;
  let mgr: Manager;
  let t3: FakeT3;
  let t3Base: string;
  let credFile: string;
  let currentChallenge: string | null = 'captcha';
  let onChallengePoll: (() => void) | null = null;
  const BROWSER_ACC = 'acc_demo_site';

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'dacc-t3-cli-'));
    const mgrDir = join(root, 'mgr');
    t3Base = join(root, 't3');
    mkdirSync(mgrDir, { recursive: true });
    mkdirSync(t3Base, { recursive: true });
    t3 = new FakeT3({ baseDir: t3Base });

    const kinds = new Map([['fakesite', kindOf({ kind: 'fakesite', name: 'Demo Site', interfaces: ['browser'], entry: '' }, '')]]);
    mgr = await createManager({
      openPage: true,
      dataDir: mgrDir,
      port: 0,
      publicUrl: 'https://accounts.example.test',
      kinds,
      startAccounts: false,
      brokerPollMs: 40,
    });
    const now = Date.now();
    mgr.store.run(
      'INSERT INTO account (id, kind, label, config, token, dir, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
      BROWSER_ACC,
      'fakesite',
      'Demo Site',
      '{}',
      'tok-browser',
      join(mgrDir, BROWSER_ACC),
      now,
      now,
    );
    mgr.router.inProcess.set(BROWSER_ACC, async (op) => {
      if (op === 'browser._challenge') {
        const res = { tabId: 1, url: 'https://site.example.test/dashboard', title: 'Demo Site', challenge: currentChallenge };
        const notify = onChallengePoll;
        onChallengePoll = null;
        notify?.();
        return res;
      }
      throw new Error(`unexpected op ${op}`);
    });

    const reg = await register(mgr.url, { name: 'browser-cli', requests: [] });
    mgr.store.addGrant({ app_id: reg.app, interface: 'browser', accounts: [BROWSER_ACC], level: 'write' });
    credFile = join(root, 'browser-cli.json');
    writeFileSync(credFile, JSON.stringify({ url: mgr.url, app: reg.app, token: reg.token }));
  });

  afterAll(async () => {
    await mgr?.stop();
    t3?.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test('scripts/browse.ts wait-clear --t3-resolve resolves T3 card once challenge clears', async () => {
    currentChallenge = 'captcha';
    const ua = t3.addUserAction('thread-fix', {
      label: 'Clear Demo Site checkpoint',
      reason: `Clear captcha for ${BROWSER_ACC}`,
      url: `https://accounts.example.test/#accounts/${BROWSER_ACC}`,
    });

    const proc = Bun.spawn(
      [process.execPath, BROWSE_CLI, '--account', BROWSER_ACC, '--url', mgr.url, 'wait-clear', '--wait', '10', '--no-notify', '--t3-resolve', '--json'],
      {
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          DITHER_BROWSER_CLI_FILE: credFile,
          T3_BIN: fakeT3BinEnv(),
          T3CODE_HOME: t3Base,
          T3CODE_THREAD_ID: 'thread-fix',
        },
      },
    );

    // Wait until wait-clear has observed the active challenge before clearing it.
    await new Promise<void>((resolve) => {
      onChallengePoll = resolve;
    });
    currentChallenge = null;

    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(stderr).toBe('');
    const out = JSON.parse(stdout);
    expect(out.cleared).toBe(true);
    expect(out.t3).toEqual({ resolved: true, threadId: 'thread-fix', turnItemId: ua.id, answer: 'complete' });
    expect(t3.userActions.get(`thread-fix\0${ua.id}`)?.actionStatus).toBe('completed');
    expect(allSessionsRevoked(t3)).toBe(true);
  });

  test('scripts/browse.ts wait-clear --t3-resolve does not resolve card when challenge times out', async () => {
    currentChallenge = 'captcha';
    const ua = t3.addUserAction('thread-fix', {
      label: 'Clear Demo Site checkpoint',
      reason: `Clear captcha for ${BROWSER_ACC}`,
      url: `https://accounts.example.test/#accounts/${BROWSER_ACC}`,
    });

    const proc = Bun.spawn(
      [process.execPath, BROWSE_CLI, '--account', BROWSER_ACC, '--url', mgr.url, 'wait-clear', '--wait', '5', '--no-notify', '--t3-resolve'],
      {
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          DITHER_BROWSER_CLI_FILE: credFile,
          T3_BIN: fakeT3BinEnv(),
          T3CODE_HOME: t3Base,
          T3CODE_THREAD_ID: 'thread-fix',
        },
      },
    );

    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(3);
    expect(stderr).toContain('CHALLENGE still present');
    expect(stdout).toBe('');
    expect(t3.userActions.get(`thread-fix\0${ua.id}`)?.actionStatus).toBe('pending');
    // Clean up pending card.
    expect((await resolveT3UserAction({ threadId: 'thread-fix', baseDir: t3Base, env: { T3_BIN: fakeT3BinEnv() } })).resolved).toBe(true);
  });

  test('packages/manager/src/cli.ts sign-in --t3-resolve auto-matches linked provider account and resolves card', async () => {
    const cliData = join(root, 'cli-data');
    mkdirSync(cliData, { recursive: true });
    writeFileSync(join(cliData, 'cli.token'), 'test-cli-token');

    let started = false;
    const fakeMgr = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/health') return Response.json({ ok: true });
        if (u.pathname === '/api/accounts/acc_site_x/sign-in' && req.method === 'POST') {
          started = true;
          return Response.json({ ok: true });
        }
        if (u.pathname === '/api/accounts/acc_site_x/sign-in' && req.method === 'GET') {
          return Response.json({
            signIn: started
              ? { running: false, ok: true, note: 'signed in with demo provider' }
              : { running: true, ok: null, note: 'waiting' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      // Card mentions the answering provider account (acc_idp_y), and $T3CODE_THREAD_ID is intentionally unset.
      const ua = t3.addUserAction('thread-bug', {
        label: 'Approve sign-in in live view',
        reason: 'Approve the provider prompt on acc_idp_y.',
        url: 'https://accounts.example.test/#accounts/acc_idp_y',
      });

      const envWithoutThread = { ...process.env };
      delete envWithoutThread.T3CODE_THREAD_ID;

      const proc = Bun.spawn(
        [process.execPath, MANAGER_CLI, '--url', `http://127.0.0.1:${fakeMgr.port}`, '--data', cliData, 'sign-in', 'acc_site_x', '--with', 'acc_idp_y', '--t3-resolve'],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            ...envWithoutThread,
            T3_BIN: fakeT3BinEnv(),
            T3CODE_HOME: t3Base,
          },
        },
      );

      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code).toBe(0);
      expect(stderr).toBe('');
      expect(stdout).toContain('acc_site_x: signed in');
      expect(stdout).toContain('resolved T3 user action (thread-bug)');
      expect(t3.userActions.get(`thread-bug\0${ua.id}`)?.actionStatus).toBe('completed');
      expect(allSessionsRevoked(t3)).toBe(true);
    } finally {
      fakeMgr.stop(true);
    }
  });

  test('packages/manager/src/cli.ts add --t3-resolve --sign-in-with parses positionals and resolves card', async () => {
    const cliData = join(root, 'cli-add-data');
    mkdirSync(cliData, { recursive: true });
    writeFileSync(join(cliData, 'cli.token'), 'test-cli-token');

    let addedBody: any = null;
    const fakeMgr = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/health') return Response.json({ ok: true });
        if (u.pathname === '/api/state') {
          return Response.json({
            kinds: [
              { kind: 'site', add: { fields: [{ key: 'url', secret: false }] } },
              { kind: 'github-web', signsIn: ['github'] },
            ],
            accounts: [{ id: 'acc_gh_demo', kind: 'github-web' }],
          });
        }
        if (u.pathname === '/api/accounts' && req.method === 'POST') {
          addedBody = await req.json();
          return Response.json({ id: 'acc_new_site' });
        }
        if (u.pathname === '/api/accounts/acc_new_site/sign-in' && req.method === 'GET') {
          return Response.json({ signIn: { running: false, ok: true, note: 'signed in' } });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      const ua = t3.addUserAction('thread-fix', {
        label: 'Approve new site sign-in',
        reason: 'Approve sign-in for acc_gh_demo',
      });

      const proc = Bun.spawn(
        [
          process.execPath,
          MANAGER_CLI,
          '--url',
          `http://127.0.0.1:${fakeMgr.port}`,
          '--data',
          cliData,
          'add',
          'site',
          '--t3-resolve',
          'url=https://site.example.test',
          '--sign-in-with',
          'acc_gh_demo',
        ],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            ...process.env,
            T3_BIN: fakeT3BinEnv(),
            T3CODE_HOME: t3Base,
            T3CODE_THREAD_ID: 'thread-fix',
          },
        },
      );

      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code).toBe(0);
      expect(stderr).toBe('');
      expect(addedBody).toEqual({ kind: 'site', config: { url: 'https://site.example.test' }, signInWith: { github: 'acc_gh_demo' } });
      expect(stdout).toContain('resolved T3 user action (thread-fix)');
      expect(t3.userActions.get(`thread-fix\0${ua.id}`)?.actionStatus).toBe('completed');
      expect(allSessionsRevoked(t3)).toBe(true);
    } finally {
      fakeMgr.stop(true);
    }
  });
});
