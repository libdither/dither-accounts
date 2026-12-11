import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/manager/src/db.ts';
import { cliproxyProvider, hubFile, hubFromEnvFile, magicLinkIn, needsRelink, soonestResetPriorities, weeklyReset } from '../packages/manager/src/providers/cliproxy.ts';
import { CallFailure } from '../packages/manager/src/router.ts';

test("the hub's keys.env gives its URL and management key", () => {
  expect(hubFromEnvFile('CLIPROXY_URL=http://127.0.0.1:8317/\nCLIPROXY_MANAGEMENT_KEY=k\nCLIPROXY_API_KEY=sk-a\n')).toEqual({ url: 'http://127.0.0.1:8317', managementKey: 'k' });
  expect(hubFromEnvFile('CLIPROXY_MANAGEMENT_KEY=k')).toEqual({ url: 'http://127.0.0.1:8317', managementKey: 'k' });
  expect(hubFromEnvFile('CLIPROXY_API_KEY=a')).toBeNull();
});

test("the sign-in link is found in claude.ai's mail, html or text", () => {
  const html = '<a href="https://links.example.com/ls/click?upn=x">Help</a><a href="https://claude.ai/magic-link#tok-EN_1.2~3%3D" class="b">Sign in</a>';
  expect(magicLinkIn(null, html)).toBe('https://claude.ai/magic-link#tok-EN_1.2~3%3D');
  expect(magicLinkIn('Sign in [https://claude.ai/magic-link#abc] If you', null)).toBe('https://claude.ai/magic-link#abc');
  expect(magicLinkIn('https://claude.ai/login', '<a href="https://claude.ai.evil/magic-link#x">')).toBeNull();
  expect(magicLinkIn('see https://fake.example/magic-link#x', null, 'http://127.0.0.1:9')).toBeNull();
});

test('weekly reset from the quota signals the hub keeps', () => {
  expect(weeklyReset({ 'anthropic-ratelimit-unified-7d-reset': '1794600000', 'anthropic-ratelimit-unified-5h-reset': '1794500000' })).toBe(1794600000000);
  expect(weeklyReset({ 'anthropic-ratelimit-unified-7d-reset': '2026-11-14T00:00:00Z' })).toBe(Date.parse('2026-11-14T00:00:00Z'));
  expect(weeklyReset({ 'anthropic-ratelimit-unified-7d-reset-after-seconds': '100' })).toBeNull();
  expect(weeklyReset({})).toBeNull();
  expect(weeklyReset(null)).toBeNull();
});

test('auth-files entries: email, sign-in needed, refresh refused, and status_message errors', () => {
  const f = hubFile({ name: 'claude-a@example.org.json', provider: 'claude', email: 'a@example.org', disabled: false, status: 'active', next_action: 'sign_in', quota: { signals: {} } });
  expect(f).toMatchObject({ name: 'claude-a@example.org.json', provider: 'claude', email: 'a@example.org', statusMessage: null, unavailable: false, needsSignIn: true, weeklyResetAt: null });
  expect(needsRelink(f)).toBe(true);
  const g = hubFile({ name: 'g', type: 'claude', refresh_error: { code: 'invalid_grant', http_status: 400, message: 'refresh token revoked' } });
  expect(needsRelink(g)).toBe(true);
  expect(needsRelink(hubFile({ name: 'h', provider: 'claude', refresh_error: { code: 'timeout', http_status: 503 } }))).toBe(false);

  // CLIProxyAPI 8.0.67 shape: status=error, status_message="invalid grant (retrying)", unavailable=true, no next_action/refresh_error.
  const v8 = hubFile({
    name: 'claude-11111111-a@example.org.json',
    provider: 'claude',
    email: 'a@example.org',
    disabled: false,
    status: 'error',
    status_message: 'invalid grant (retrying)',
    unavailable: true,
  });
  expect(v8).toMatchObject({ status: 'error', statusMessage: 'invalid grant (retrying)', unavailable: true, needsSignIn: false, refreshError: null });
  expect(needsRelink(v8)).toBe(true);

  expect(needsRelink(hubFile({ name: 'r1', provider: 'claude', status: 'error', status_message: 'refresh token expired', unavailable: true }))).toBe(true);
  expect(needsRelink(hubFile({ name: 'r2', provider: 'claude', status: 'error', status_message: '401 unauthorized', unavailable: true }))).toBe(true);
  expect(needsRelink(hubFile({ name: 'r3', provider: 'claude', status: 'active', status_message: 'invalid grant (retrying)', unavailable: true }))).toBe(true);

  // Transient / non-auth status_message errors and stale messages on healthy active files must not trigger relink.
  expect(needsRelink(hubFile({ name: 't1', provider: 'claude', status: 'error', status_message: '429 rate limited', unavailable: true }))).toBe(false);
  expect(needsRelink(hubFile({ name: 't2', provider: 'claude', status: 'error', status_message: '503 upstream timeout', unavailable: true }))).toBe(false);
  expect(needsRelink(hubFile({ name: 't3', provider: 'claude', status: 'active', status_message: 'invalid grant (retrying)', unavailable: false }))).toBe(false);
});

test('soonest weekly reset first; an unknown reset ranks with the soonest; disabled 0; other providers left out', () => {
  const files = [
    hubFile({ name: 'late', provider: 'claude', quota: { signals: { 'anthropic-ratelimit-unified-7d-reset': '2000' } } }),
    hubFile({ name: 'soon', provider: 'claude', quota: { signals: { 'anthropic-ratelimit-unified-7d-reset': '1000' } } }),
    hubFile({ name: 'unknown', provider: 'claude' }),
    hubFile({ name: 'off', provider: 'claude', disabled: true, quota: { signals: { 'anthropic-ratelimit-unified-7d-reset': '500' } } }),
    hubFile({ name: 'codex', provider: 'codex', quota: { signals: { 'x-7d-reset': '1' } } }),
  ];
  const p = soonestResetPriorities(files);
  expect(Object.fromEntries(p)).toEqual({ late: 1, soon: 2, unknown: 2, off: 0 });
  expect(Object.fromEntries(soonestResetPriorities([hubFile({ name: 'a', provider: 'claude' })]))).toEqual({ a: 0 });
});

async function withHarness(
  opts: {
    authFiles: () => Record<string, any>[];
    callAsPage: (account: string, op: string, input: Record<string, unknown>) => Promise<unknown>;
    email?: string;
  },
  body: (h: {
    provider: ReturnType<typeof cliproxyProvider>;
    req: (method: string, path: string, json?: unknown) => Promise<{ status: number; body: any }>;
    waitJob: (id: string) => Promise<any>;
    hubCalls: { method: string; path: string; body?: any }[];
    authUrlCount: () => number;
    claudeId: string;
    mailId: string;
  }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'cliproxy-test-'));
  const store = new Store(join(dir, 'accounts.sqlite'));
  const email = opts.email ?? 'alice@example.com';
  const claudeId = 'acc-claude-1';
  const mailId = 'acc-mail-1';
  const now = Date.now();
  store.run(
    'INSERT INTO account (id, kind, label, config, token, dir, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
    claudeId,
    'claude',
    'Claude alice',
    JSON.stringify({ email, mailAccount: mailId }),
    'tok-claude',
    join(dir, 'accounts', claudeId),
    now,
    now,
  );
  store.run(
    'INSERT INTO account (id, kind, label, config, token, dir, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
    mailId,
    'proton',
    'Mail alice',
    '{}',
    'tok-mail',
    join(dir, 'accounts', mailId),
    now,
    now,
  );

  const hubCalls: { method: string; path: string; body?: any }[] = [];
  let authUrls = 0;
  const redeemed = new Set<string>();
  const hub = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const u = new URL(req.url);
      const p = u.pathname.replace(/^\/v0\/management/, '');
      const b = req.method === 'GET' ? undefined : await req.json().catch(() => undefined);
      hubCalls.push({ method: req.method, path: p + u.search, body: b });
      if (req.method === 'GET' && p === '/auth-files') return Response.json({ files: opts.authFiles() });
      if (req.method === 'GET' && p === '/anthropic-auth-url') {
        authUrls++;
        const state = `st-${authUrls}`;
        return Response.json({
          url: `https://claude.ai/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&state=${state}&code_challenge=ch-${authUrls}`,
          state,
        });
      }
      if (req.method === 'POST' && p === '/oauth-callback') {
        const cb = new URL(String(b?.redirect_url ?? ''));
        const st = cb.searchParams.get('state');
        if (st) redeemed.add(st);
        return Response.json({ ok: true });
      }
      if (req.method === 'GET' && p === '/get-auth-status') {
        const st = u.searchParams.get('state') ?? '';
        return Response.json({ status: redeemed.has(st) ? 'ok' : 'wait' });
      }
      if (req.method === 'PATCH' && p === '/auth-files/fields') return Response.json({ ok: true });
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });

  const provider = cliproxyProvider({
    store,
    router: {
      callAsPage: (account: string, op: string, input: Record<string, unknown> = {}) => opts.callAsPage(account, op, input),
      lastEvent: () => null,
      accountsChanged: () => {},
    } as any,
    sup: { hold: () => () => {}, start: () => {} } as any,
    kinds: new Map([
      ['claude', { kind: 'claude', interfaces: ['claude'] } as any],
      ['proton', { kind: 'proton', interfaces: ['mail'] } as any],
    ]),
    dataDir: dir,
    publicUrl: 'http://127.0.0.1',
  });

  const req = async (method: string, path: string, json?: unknown) => {
    const r = await provider.routes(
      new Request(`http://127.0.0.1${path}`, {
        method,
        ...(json === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(json) }),
      }),
      new URL(`http://127.0.0.1${path}`),
    );
    return { status: r!.status, body: await r!.json() };
  };

  const waitJob = async (id: string) => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const { body: b } = await req('GET', `/api/providers/cliproxy/jobs/${id}`);
      if (['done', 'needs-you', 'error'].includes(b.job.step)) return b.job;
      await Bun.sleep(10);
    }
    throw new Error(`job ${id} did not finish`);
  };

  try {
    await req('PUT', '/api/providers/cliproxy/hub', { url: `http://127.0.0.1:${hub.port}`, managementKey: 'test-key' });
    await body({ provider, req, waitJob, hubCalls, authUrlCount: () => authUrls, claudeId, mailId });
  } finally {
    provider.stop?.();
    hub.stop(true);
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('watchdog detects CLIProxyAPI status_message "invalid grant (retrying)" and triggers relink', async () => {
  let healthy = false;
  const ops: { op: string; input: Record<string, unknown> }[] = [];
  await withHarness(
    {
      authFiles: () => [
        healthy
          ? { name: 'claude-11111111-alice@example.com.json', provider: 'claude', email: 'alice@example.com', disabled: false, status: 'active', status_message: '', unavailable: false }
          : {
              name: 'claude-11111111-alice@example.com.json',
              provider: 'claude',
              email: 'alice@example.com',
              disabled: false,
              status: 'error',
              status_message: 'invalid grant (retrying)',
              unavailable: true,
            },
      ],
      callAsPage: async (_account, op, input) => {
        ops.push({ op, input });
        if (op === 'claude.session') return { signedIn: true, email: 'alice@example.com' };
        if (op === 'claude.authorize') {
          healthy = true;
          const st = new URL(String(input.url)).searchParams.get('state');
          return { callbackUrl: `http://localhost:54545/callback?code=ok&state=${st}` };
        }
        throw new Error(`unexpected op ${op}`);
      },
    },
    async ({ req, waitJob }) => {
      // PUT /hub already called watch(), which should have started an auto relink job.
      const st = (await req('GET', '/api/providers/cliproxy')).body;
      const job = st.accounts[0]?.job;
      expect(job).toBeTruthy();
      expect(job.auto).toBe(true);
      const done = await waitJob(job.id);
      expect(done.step).toBe('done');
      expect(ops.map((x) => x.op)).toEqual(['claude.session', 'claude.authorize']);
    },
  );
});

test('step-up re-auth: signed-out during claude.authorize retries once with forced magic link and fresh auth URL', async () => {
  const ops: { op: string; input: Record<string, unknown> }[] = [];
  let authorizeCalls = 0;
  let mailSentAt = 0;
  await withHarness(
    {
      authFiles: () => [{ name: 'claude-11111111-alice@example.com.json', provider: 'claude', email: 'alice@example.com', disabled: false, status: 'active', unavailable: false }],
      callAsPage: async (_account, op, input) => {
        ops.push({ op, input });
        if (op === 'claude.session') return { signedIn: true, email: 'alice@example.com' };
        if (op === 'claude.authorize') {
          authorizeCalls++;
          if (authorizeCalls === 1) throw new CallFailure({ code: 'signed-out', message: 'claude.ai asked to sign in again', status: 409 });
          const st = new URL(String(input.url)).searchParams.get('state');
          return { callbackUrl: `http://localhost:54545/callback?code=fresh&state=${st}` };
        }
        if (op === 'claude.signin.start') {
          mailSentAt = Date.now();
          return { already: false, email: null, requestedAt: mailSentAt };
        }
        if (op === 'mail.search') {
          return {
            messages: [
              {
                id: 'msg-1',
                from: [{ email: 'no-reply@mail.anthropic.com' }],
                subject: 'Your secure link to Claude is here',
                date: mailSentAt,
                receivedAt: mailSentAt,
              },
            ],
          };
        }
        if (op === 'mail.get') return { text: 'https://claude.ai/magic-link#fresh-token-1', html: null };
        if (op === 'claude.signin.finish') return { email: 'alice@example.com' };
        throw new Error(`unexpected op ${op}`);
      },
    },
    async ({ req, waitJob, hubCalls, authUrlCount, claudeId }) => {
      const started = (await req('POST', `/api/providers/cliproxy/claude/${claudeId}/relink`)).body.job;
      const done = await waitJob(started.id);
      expect(done.step).toBe('done');
      expect(authUrlCount()).toBe(2);
      expect(ops.map((x) => x.op)).toEqual([
        'claude.session',
        'claude.authorize',
        'claude.signin.start',
        'mail.search',
        'mail.get',
        'claude.signin.finish',
        'claude.authorize',
      ]);
      expect(ops[2].input).toEqual({ force: true });
      expect(ops[5].input).toEqual({ link: 'https://claude.ai/magic-link#fresh-token-1' });
      // Second authorize used st-2, and oauth-callback + get-auth-status redeemed st-2.
      expect(new URL(String(ops[1].input.url)).searchParams.get('state')).toBe('st-1');
      expect(new URL(String(ops[6].input.url)).searchParams.get('state')).toBe('st-2');
      expect(hubCalls.find((c) => c.path === '/oauth-callback')?.body?.redirect_url).toBe('http://localhost:54545/callback?code=fresh&state=st-2');
      expect(hubCalls.some((c) => c.path === '/get-auth-status?state=st-2')).toBe(true);
    },
  );
});

test('step-up re-auth also triggers when initial non-forced signin.start returns already:true', async () => {
  const ops: { op: string; input: Record<string, unknown> }[] = [];
  let authorizeCalls = 0;
  await withHarness(
    {
      authFiles: () => [{ name: 'claude-11111111-alice@example.com.json', provider: 'claude', email: 'alice@example.com', disabled: false, status: 'active', unavailable: false }],
      callAsPage: async (_account, op, input) => {
        ops.push({ op, input });
        if (op === 'claude.session') return { signedIn: null, email: null };
        if (op === 'claude.signin.start') {
          if (!input.force) return { already: true, email: 'alice@example.com', requestedAt: null };
          return { already: false, email: null, requestedAt: Date.now() };
        }
        if (op === 'mail.search') {
          return {
            messages: [
              { id: 'msg-2', from: [{ email: 'no-reply@mail.anthropic.com' }], subject: 'Your secure link to Claude is here', date: Date.now(), receivedAt: Date.now() },
            ],
          };
        }
        if (op === 'mail.get') return { text: 'https://claude.ai/magic-link#fresh-token-2', html: null };
        if (op === 'claude.signin.finish') return { email: 'alice@example.com' };
        if (op === 'claude.authorize') {
          authorizeCalls++;
          if (authorizeCalls === 1) throw new CallFailure({ code: 'signed-out', message: 'claude.ai asked to sign in again', status: 409 });
          const st = new URL(String(input.url)).searchParams.get('state');
          return { callbackUrl: `http://localhost:54545/callback?code=ok2&state=${st}` };
        }
        throw new Error(`unexpected op ${op}`);
      },
    },
    async ({ req, waitJob, authUrlCount, claudeId }) => {
      const started = (await req('POST', `/api/providers/cliproxy/claude/${claudeId}/relink`)).body.job;
      const done = await waitJob(started.id);
      expect(done.step).toBe('done');
      expect(authUrlCount()).toBe(2);
      const starts = ops.filter((x) => x.op === 'claude.signin.start');
      expect(starts).toEqual([
        { op: 'claude.signin.start', input: {} },
        { op: 'claude.signin.start', input: { force: true } },
      ]);
    },
  );
});

test('signed-out after a fresh magic-link sign-in fails cleanly instead of looping', async () => {
  const ops: { op: string; input: Record<string, unknown> }[] = [];
  await withHarness(
    {
      authFiles: () => [{ name: 'claude-11111111-alice@example.com.json', provider: 'claude', email: 'alice@example.com', disabled: false, status: 'active', unavailable: false }],
      callAsPage: async (_account, op, input) => {
        ops.push({ op, input });
        if (op === 'claude.session') return { signedIn: false, email: null };
        if (op === 'claude.signin.start') return { already: false, email: null, requestedAt: Date.now() };
        if (op === 'mail.search') {
          return {
            messages: [
              { id: 'msg-3', from: [{ email: 'no-reply@mail.anthropic.com' }], subject: 'Your secure link to Claude is here', date: Date.now(), receivedAt: Date.now() },
            ],
          };
        }
        if (op === 'mail.get') return { text: 'https://claude.ai/magic-link#fresh-token-3', html: null };
        if (op === 'claude.signin.finish') return { email: 'alice@example.com' };
        if (op === 'claude.authorize') throw new CallFailure({ code: 'signed-out', message: 'claude.ai asked to sign in again', status: 409 });
        throw new Error(`unexpected op ${op}`);
      },
    },
    async ({ req, waitJob, authUrlCount, claudeId }) => {
      const started = (await req('POST', `/api/providers/cliproxy/claude/${claudeId}/relink`)).body.job;
      const done = await waitJob(started.id);
      expect(done.step).toBe('error');
      expect(done.error).toContain('claude.ai asked to sign in again');
      expect(authUrlCount()).toBe(1);
      expect(ops.filter((x) => x.op === 'claude.signin.start')).toHaveLength(1);
    },
  );
});
