/**
 * Auto-resolving a pending T3 Code `user_action_request` card after a live-view checkpoint or sign-in completes.
 *
 * Opens a short-lived local session via `t3 auth session issue` (revoked before returning), mints a one-use WebSocket
 * ticket, locates the waiting `user_action_request` card if the caller did not specify one, and sends
 * `userActions.answerRequest` over Effect RPC JSON frames. Every failure is returned as `{ resolved: false, reason }`
 * so the caller's primary command never fails because T3 Code is absent or on an older version.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const T3_ORCHESTRATION_PROTOCOL = 2;
export const USER_ACTION_ITEM_PREFIX = 'turn-item:user-action-request:';
const DEFAULT_TIMEOUT_MS = 15_000;

export interface ResolveT3UserActionOpts {
  /** Explicit T3 thread id. Falls back to $T3CODE_THREAD_ID when omitted. */
  threadId?: string;
  /** Explicit `user_action_request` turn item id. When omitted, discovered from the shell snapshot. */
  turnItemId?: string;
  /** Account ids (e.g. target account and linked provider account) used to match a card when threadId is unknown. */
  accountIds?: string[];
  /** Answer to send (default: `'complete'`). */
  answer?: 'complete' | 'decline';
  /** T3 Code data directory (else $T3CODE_HOME, else ~/.t3). */
  baseDir?: string;
  /** Path to the `t3` binary (else $T3_BIN, PATH, or per-user Nix profile). */
  t3?: string;
  /** Environment override (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Timeout for CLI and RPC calls in milliseconds (default: 15000). */
  timeoutMs?: number;
}

export type ResolveT3UserActionResult =
  | { resolved: true; threadId: string; turnItemId: string; answer: 'complete' | 'decline' }
  | { resolved: false; reason: string; threadId?: string; turnItemId?: string };

interface ShellThreadSummary {
  id?: unknown;
  pendingRuntimeRequest?: { id?: unknown; kind?: unknown } | null;
}

interface TurnItemRecord {
  id?: unknown;
  type?: unknown;
  actionStatus?: unknown;
  label?: unknown;
  reason?: unknown;
  url?: unknown;
}

/** The `t3` command as argv: explicit `t3`, else `$T3_BIN` (may carry arguments), else PATH, else per-user Nix profile. */
export function findT3Bin(t3?: string, env: Record<string, string | undefined> = process.env): string[] | null {
  if (typeof t3 === 'string' && t3.trim()) return [t3.trim()];
  if (env.T3_BIN?.trim()) return env.T3_BIN.trim().split(/\s+/);
  const onPath = Bun.which('t3', env.PATH ? { PATH: env.PATH } : undefined);
  if (onPath) return [onPath];
  const user = env.USER;
  const profile = user ? `/etc/profiles/per-user/${user}/bin/t3` : null;
  return profile && existsSync(profile) ? [profile] : null;
}

/** T3 Code's data directory: explicit `baseDir`, else `$T3CODE_HOME`, else `~/.t3`. */
export function t3BaseDir(baseDir?: string, env: Record<string, string | undefined> = process.env): string {
  if (typeof baseDir === 'string' && baseDir.trim()) return baseDir.trim();
  return env.T3CODE_HOME?.trim() || join(homedir(), '.t3');
}

/** The running server's origin, from `<baseDir>/userdata/server-runtime.json`; null when absent or invalid. */
export function readT3Origin(baseDir: string): string | null {
  try {
    const s = JSON.parse(readFileSync(join(baseDir, 'userdata', 'server-runtime.json'), 'utf8')) as { origin?: unknown };
    return typeof s.origin === 'string' && /^https?:\/\//.test(s.origin) ? s.origin.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

async function runT3(bin: string[], baseDir: string, path: string[], flags: string[], args: string[], timeoutMs: number) {
  const argv = [...bin, ...path, ...flags, '--base-dir', baseDir, ...args];
  const p = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function cliReason(r: { code: number; stderr: string }): string {
  const line = r.stderr.trim().split('\n').filter(Boolean).at(-1)?.trim();
  return line ? line.slice(0, 300) : `t3 exited with ${r.code}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsToken(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(needle)}(?:$|[^A-Za-z0-9_-])`);
  return re.test(haystack);
}

function matchesAccountIds(item: TurnItemRecord | null | undefined, accountIds: string[]): boolean {
  if (!item || item.type !== 'user_action_request' || item.actionStatus !== 'pending') return false;
  const parts = [item.url, item.reason, item.label].filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (!parts.length) return false;
  const haystack = parts.join('\n');
  for (const id of accountIds) {
    if (containsToken(haystack, id)) return true;
    const encoded = encodeURIComponent(id);
    if (encoded !== id && containsToken(haystack, encoded)) return true;
  }
  return false;
}

const KNOWN_REASON_TEXT: Record<string, string> = {
  already_answered: 'already answered',
  not_found: 'not found',
  agent_stopped: 'agent stopped',
  load_failed: 'could not load action request',
  record_failed: 'could not record answer',
};

function formatExitFailure(exit: any): string {
  const cause = Array.isArray(exit?.cause) ? exit.cause : [];
  for (const entry of cause) {
    if (entry?._tag === 'Fail') {
      const err = entry.error;
      if (typeof err?.reason === 'string') return KNOWN_REASON_TEXT[err.reason] ?? err.reason;
      if (typeof err?.message === 'string' && err.message.trim()) return err.message.trim();
      if (typeof err?._tag === 'string') return err._tag;
    }
  }
  for (const entry of cause) {
    if (entry?._tag === 'Die') {
      const d = entry.defect;
      if (typeof d === 'string' && d.trim()) return d.trim();
      if (typeof d?.message === 'string' && d.message.trim()) return d.message.trim();
    }
  }
  return 'RPC failed';
}

/** A single-use Effect RPC WebSocket connection to T3 Code. */
class T3RpcClient {
  private ws: WebSocket;
  private nextId = 1;
  private closed = false;
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private snapshotWaiters = new Map<string, { resolve: (threads: ShellThreadSummary[]) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (e) => {
      let m: any;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (m._tag === 'Ping') {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ _tag: 'Pong' }));
        return;
      }
      if (m._tag === 'Chunk') {
        const reqId = String(m.requestId);
        const snap = this.snapshotWaiters.get(reqId);
        if (snap) {
          for (const v of Array.isArray(m.values) ? m.values : []) {
            if (v?.kind === 'snapshot' && Array.isArray(v.snapshot?.threads)) {
              this.snapshotWaiters.delete(reqId);
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ _tag: 'Interrupt', requestId: reqId }));
              snap.resolve(v.snapshot.threads as ShellThreadSummary[]);
              return;
            }
          }
        }
        return;
      }
      if (m._tag === 'Exit') {
        const reqId = String(m.requestId);
        const snap = this.snapshotWaiters.get(reqId);
        if (snap) {
          this.snapshotWaiters.delete(reqId);
          snap.reject(new Error(`shell snapshot ended early: ${formatExitFailure(m.exit)}`));
          return;
        }
        const p = this.pending.get(reqId);
        if (!p) return;
        this.pending.delete(reqId);
        if (m.exit?._tag === 'Success') p.resolve(m.exit.value);
        else p.reject(new Error(formatExitFailure(m.exit)));
        return;
      }
      if (m._tag === 'Defect' || m._tag === 'ClientProtocolError') {
        this.failAll(new Error(`T3 RPC protocol error (${m._tag})`));
      }
    };
    ws.onclose = (e) => this.failAll(new Error(`T3 socket closed (${e.code})`));
    ws.onerror = () => this.failAll(new Error('T3 socket error'));
  }

  static async connect(origin: string, token: string, timeoutMs: number): Promise<T3RpcClient> {
    const tr = await fetch(`${origin}/api/auth/websocket-ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!tr.ok) throw new Error(`websocket ticket refused (HTTP ${tr.status})`);
    const { ticket } = (await tr.json()) as { ticket?: string };
    if (!ticket) throw new Error('websocket ticket response held no ticket');

    const u = new URL('/ws', origin);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.searchParams.set('orchestrationProtocol', String(T3_ORCHESTRATION_PROTOCOL));
    const plain = u.href.replace(/^ws/, 'http');
    u.searchParams.set('wsTicket', ticket);

    return await new Promise<T3RpcClient>((resolve, reject) => {
      const ws = new WebSocket(u.href);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error('timed out connecting to T3 Code'));
      }, timeoutMs);
      const failBeforeOpen = async (why: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const probe = await fetch(plain, { signal: AbortSignal.timeout(Math.min(5000, timeoutMs)) }).catch(() => null);
        if (probe?.status === 426) reject(new Error(`T3 Code speaks another orchestration protocol than ${T3_ORCHESTRATION_PROTOCOL}`));
        else reject(new Error(why));
      };
      ws.onopen = () => {
        if (settled) {
          try {
            ws.close();
          } catch {}
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(new T3RpcClient(ws));
      };
      ws.onclose = (e) => void failBeforeOpen(`T3 socket closed before open (${e.code})`);
      ws.onerror = () => void failBeforeOpen('T3 socket error before open');
    });
  }

  private failAll(err: Error) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    for (const s of this.snapshotWaiters.values()) s.reject(err);
    this.snapshotWaiters.clear();
  }

  async snapshot(timeoutMs: number): Promise<ShellThreadSummary[]> {
    const id = String(this.nextId++);
    return await new Promise<ShellThreadSummary[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.snapshotWaiters.delete(id);
        reject(new Error('timed out waiting for T3 shell snapshot'));
      }, timeoutMs);
      this.snapshotWaiters.set(id, {
        resolve: (threads) => {
          clearTimeout(timer);
          resolve(threads);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ _tag: 'Request', id, tag: 'orchestration.subscribeShell', payload: { omitOlderSettled: true, omitIdleSubagents: false }, headers: [] }));
    });
  }

  async call<T>(tag: string, payload: unknown, timeoutMs: number): Promise<T> {
    const id = String(this.nextId++);
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out calling ${tag}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }));
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('T3 socket closed'));
    try {
      this.ws.close();
    } catch {}
  }
}

/**
 * Resolves a pending `user_action_request` card in the local T3 Code server.
 * Never throws; returns `{ resolved: false, reason }` if T3 Code is unavailable, older, or ambiguous.
 */
export async function resolveT3UserAction(opts: ResolveT3UserActionOpts = {}): Promise<ResolveT3UserActionResult> {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const answer = opts.answer ?? 'complete';
  const effectiveThreadId = opts.threadId?.trim() || env.T3CODE_THREAD_ID?.trim() || undefined;
  const explicitTurnItemId = opts.turnItemId?.trim() || undefined;
  const accountIds = [...new Set((opts.accountIds ?? []).map((s) => s.trim()).filter(Boolean))];

  const bin = findT3Bin(opts.t3, env);
  if (!bin) return { resolved: false, reason: 't3 command not found' };
  const baseDir = t3BaseDir(opts.baseDir, env);
  const origin = readT3Origin(baseDir);
  if (!origin) return { resolved: false, reason: 'T3 Code is not running' };

  const issued = await runT3(
    bin,
    baseDir,
    ['auth', 'session', 'issue'],
    ['--scope', 'orchestration:read', '--scope', 'orchestration:operate', '--ttl', '5m', '--label', 'dither-accounts (user action)', '--json'],
    [],
    timeoutMs,
  );
  if (issued.code !== 0) return { resolved: false, reason: `t3 auth session issue: ${cliReason(issued)}` };

  let sessionId: string | undefined;
  let token: string | undefined;
  try {
    const parsed = JSON.parse(issued.stdout) as { sessionId?: string; token?: string };
    sessionId = parsed.sessionId;
    token = parsed.token;
  } catch {
    return { resolved: false, reason: 't3 auth session issue printed invalid JSON' };
  }
  if (!sessionId || !token) return { resolved: false, reason: 't3 auth session issue printed no session' };

  let rpc: T3RpcClient | null = null;
  let targetThreadId = effectiveThreadId;
  let targetTurnItemId = explicitTurnItemId;
  try {
    rpc = await T3RpcClient.connect(origin, token, timeoutMs);

    if (!targetThreadId || !targetTurnItemId) {
      const threads = await rpc.snapshot(timeoutMs);
      if (targetThreadId) {
        const thread = threads.find((t) => t.id === targetThreadId);
        const pendingId = typeof thread?.pendingRuntimeRequest?.id === 'string' ? thread.pendingRuntimeRequest.id : undefined;
        if (!pendingId || !pendingId.startsWith(USER_ACTION_ITEM_PREFIX)) {
          return { resolved: false, reason: 'no pending user action request on thread', threadId: targetThreadId };
        }
        targetTurnItemId = pendingId;
      } else {
        const candidates = threads
          .map((t) => ({
            threadId: typeof t.id === 'string' ? t.id : '',
            turnItemId: typeof t.pendingRuntimeRequest?.id === 'string' ? t.pendingRuntimeRequest.id : '',
          }))
          .filter((c) => c.threadId && c.turnItemId.startsWith(USER_ACTION_ITEM_PREFIX))
          .filter((c) => !explicitTurnItemId || c.turnItemId === explicitTurnItemId);

        if (candidates.length === 0) {
          return { resolved: false, reason: 'no pending user action request in T3 Code' };
        }

        if (accountIds.length > 0 && !explicitTurnItemId) {
          const matched: typeof candidates = [];
          for (const c of candidates) {
            const res = await rpc
              .call<{ item?: TurnItemRecord | null }>('orchestration.getTurnItem', { threadId: c.threadId, itemId: c.turnItemId }, timeoutMs)
              .catch(() => null);
            if (matchesAccountIds(res?.item, accountIds)) matched.push(c);
          }
          if (matched.length === 0) {
            return { resolved: false, reason: 'no pending user action request matches this account' };
          }
          if (matched.length > 1) {
            return { resolved: false, reason: 'multiple pending user action requests match this account; pass --t3-thread' };
          }
          targetThreadId = matched[0]!.threadId;
          targetTurnItemId = matched[0]!.turnItemId;
        } else if (candidates.length === 1) {
          targetThreadId = candidates[0]!.threadId;
          targetTurnItemId = candidates[0]!.turnItemId;
        } else {
          return { resolved: false, reason: 'multiple pending user action requests in T3 Code; pass --t3-thread' };
        }
      }
    }

    await rpc.call('userActions.answerRequest', { threadId: targetThreadId, turnItemId: targetTurnItemId, answer: { type: answer } }, timeoutMs);
    return { resolved: true, threadId: targetThreadId, turnItemId: targetTurnItemId, answer };
  } catch (e) {
    return {
      resolved: false,
      reason: e instanceof Error ? e.message : String(e),
      ...(targetThreadId ? { threadId: targetThreadId } : {}),
      ...(targetTurnItemId ? { turnItemId: targetTurnItemId } : {}),
    };
  } finally {
    rpc?.close();
    await runT3(bin, baseDir, ['auth', 'session', 'revoke'], [], [sessionId], Math.min(timeoutMs, 10_000)).catch(() => {});
  }
}
