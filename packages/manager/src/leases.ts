/**
 * Ephemeral phone-signed capability leases (`dither-lease-v1`, docs/approver.md):
 *
 * Allows an app or agent to request temporary, strictly scoped, op-level permission on a single account directly from
 * the owner's paired phone (or desk signer), without modifying permanent grants in `grant_`.
 *
 * Security invariants:
 * - A lease is NEVER activated without a valid P-256 signature from a paired device in `approvers.json` over a
 *   canonical `dither-approval-v1` statement carrying a canonical `dither-lease-v1` payload bound to this `appId`.
 * - Single-use anti-replay: every `approval_id` is recorded in `lease_used` before the lease is stored.
 * - Built-in manager accounts (`approver`, `notices`) can never be leased.
 * - Every call authorized by a lease re-checks expiry, `maxUses`, `ops`, `urlPrefix` (same-origin + normalized href
 *   prefix), and `maxCents` (blocking uncapped card creation when a cap is set).
 */
import {
  askText,
  b64u,
  cleanTitle,
  type Display,
  displayHash,
  formatLeaseTtl,
  LEASE_MAX_OPS,
  LEASE_MAX_USES,
  LEASE_TTL_MAX,
  LEASE_TTL_MIN,
  leasePayload,
  type LeasePayload,
  sha256hex,
  type SignedApproval,
  verifyLeaseApproval,
} from '@dither-accounts/approval';
import { type Level, levelRank } from '@dither-accounts/spec';
import type { LeaseInfo } from './api-types.ts';
import type { Approvals } from './approvals.ts';
import type { Approvers } from './approvers.ts';
import { newId, type Row, type Store } from './db.ts';
import type { Kind } from './kinds.ts';

const REPLAY_KEEP_MS = 7 * 86_400_000;
const LEASE_HISTORY_MS = 86_400_000;
const MAX_PENDING_PER_APP = 5;
const MAX_REQUESTS_PER_HOUR = 20;
const DEFAULT_WAIT_SEC = 180;
const MAX_WAIT_SEC = 3_600;

export interface LeaseRequestInput {
  account: string;
  interface: string;
  ops: string[];
  ttlSec: number;
  maxUses?: number;
  urlPrefix?: string;
  maxCents?: number;
  reason?: string;
  waitSec?: number;
}

export type LeaseRequestResult =
  | { ok: true; lease: LeaseInfo }
  | { ok: false; status: number; outcome: 'invalid' | 'limited' | 'no-device' | 'denied' | 'expired' | 'cancelled' | 'error'; message: string };

export interface LeaseCheckHit {
  leaseId: string;
  approvalId: string;
  exhausted: boolean;
}

function newApprovalId(): string {
  // 16 random bytes -> 22 base64url chars (matches ID_RE /^apv_[A-Za-z0-9_-]{22}$/)
  return `apv_${b64u(crypto.getRandomValues(new Uint8Array(16)))}`;
}

function urlMatchesPrefix(urlRaw: unknown, prefix: string): boolean {
  if (typeof urlRaw !== 'string' || !urlRaw) return false;
  try {
    const u = new URL(urlRaw);
    const p = new URL(prefix);
    if (u.origin !== p.origin) return false;
    return u.href.startsWith(p.href);
  } catch {
    return false;
  }
}

/** Operations whose leases require a phone approval (laptop `desk` signing is rejected). */
const PHONE_ONLY_LEASE_OPS = new Set([
  'privacy.cards.create',
  'privacy.cards.update',
  'privacy.cards.state',
  'privacy.cards.close',
  'privacy.cards.reveal',
  'browser.fillCard',
  'browser.fillEmailCode',
  'browser.press',
]);

export const leaseRequiresPhone = (ops: readonly string[], maxCents?: number | null): boolean =>
  (maxCents !== null && maxCents !== undefined) || ops.some((op) => PHONE_ONLY_LEASE_OPS.has(op) || op.startsWith('exchange.'));

export class Leases {
  private pendingByApp = new Map<string, number>();
  private recentRequests = new Map<string, number[]>();
  private timer: Timer;
  private hadActive = false;

  constructor(
    private store: Store,
    private kinds: Map<string, Kind>,
    private approvers: Approvers,
    private approvals: Approvals,
    private opts: { onChange?: () => void; now?: () => number } = {},
  ) {
    this.timer = setInterval(() => this.tick(), 30_000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  private toInfo(r: Row): LeaseInfo {
    const app = this.store.app(r.app_id);
    const acc = this.store.account(r.account_id);
    return {
      id: r.id,
      approvalId: r.approval_id,
      appId: r.app_id,
      appName: app?.name ?? r.app_id,
      accountId: r.account_id,
      accountLabel: acc?.label ?? r.account_id,
      accountKind: acc?.kind ?? '',
      interface: r.interface,
      ops: JSON.parse(r.ops) as string[],
      maxUses: r.max_uses ?? null,
      uses: r.uses,
      urlPrefix: r.url_prefix ?? null,
      maxCents: r.max_cents ?? null,
      deviceId: r.device_id,
      deviceName: r.device_name,
      reason: r.reason ?? null,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    };
  }

  /** Active (non-revoked, unexpired, non-exhausted) leases, optionally filtered by appId. */
  list(appId?: string): LeaseInfo[] {
    const now = this.now();
    const rows = appId
      ? this.store.all(
          'SELECT * FROM lease WHERE app_id = ? AND revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR uses < max_uses) ORDER BY expires_at ASC',
          appId,
          now,
        )
      : this.store.all(
          'SELECT * FROM lease WHERE revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR uses < max_uses) ORDER BY expires_at ASC',
          now,
        );
    this.hadActive = rows.length > 0;
    return rows.map((r) => this.toInfo(r));
  }

  /** Validate target account, interface, and ops exist and are not built-in manager accounts. */
  private validateScope(accountId: string, ifaceName: string, ops: string[]): { account: Row; kind: Kind; ops: string[] } | string {
    const account = this.store.account(accountId);
    if (!account) return `no account ${accountId}`;
    const kind = this.kinds.get(account.kind);
    if (!kind) return `unknown account kind ${account.kind}`;
    if (kind.builtin) return `${account.label} is part of the manager and cannot be leased`;
    const iface = kind.ifaces.find((i) => i.name === ifaceName);
    if (!iface) return `${account.label} (${account.kind}) does not offer interface "${ifaceName}"`;
    if (!Array.isArray(ops) || ops.length < 1 || ops.length > LEASE_MAX_OPS) {
      return `ops must be 1 to ${LEASE_MAX_OPS} operation names`;
    }
    const clean = [...new Set(ops)].sort();
    for (const op of clean) {
      if (typeof op !== 'string' || !iface.ops[op]) {
        return `interface "${ifaceName}" has no operation "${op}"`;
      }
    }
    return { account, kind, ops: clean };
  }

  /**
   * Verifies a phone-signed `dither-lease-v1` approval and activates the lease atomically.
   * Rejects forged, expired, tampered, wrong-app, invalid-scope, or replayed approvals.
   */
  async activate(
    appId: string,
    signed: Partial<SignedApproval> | null | undefined,
    reason?: string | null,
  ): Promise<{ ok: true; lease: LeaseInfo } | { ok: false; status: number; error: string }> {
    const app = this.store.app(appId);
    if (!app) return { ok: false, status: 404, error: 'unknown app' };
    const now = this.now();
    const res = await verifyLeaseApproval(signed, this.approvers.approvalKeys(), { app: appId }, now);
    if (!res.ok) return { ok: false, status: 403, error: res.error };

    const scope = this.validateScope(res.lease.account, res.lease.interface, res.lease.ops);
    if (typeof scope === 'string') return { ok: false, status: 400, error: scope };
    if (leaseRequiresPhone(scope.ops, res.lease.maxCents) && res.device.kind !== 'phone') {
      return { ok: false, status: 403, error: 'this lease requires a phone approval (laptop signing is disabled for financial/card operations)' };
    }

    // Anti-replay check + atomic insert inside one transaction.
    const id = newId('lse');
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300) : null;
    try {
      this.store.db.transaction(() => {
        if (this.store.one('SELECT 1 FROM lease_used WHERE approval_id = ?', res.statement.id)) {
          throw new Error('REPLAY');
        }
        this.store.run('INSERT INTO lease_used (approval_id, expires_at) VALUES (?, ?)', res.statement.id, res.statement.expires);
        this.store.run(
          `INSERT INTO lease (id, approval_id, app_id, account_id, interface, ops, max_uses, uses, url_prefix, max_cents, device_id, device_name, reason, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          res.statement.id,
          appId,
          res.lease.account,
          res.lease.interface,
          JSON.stringify(scope.ops),
          res.lease.maxUses ?? null,
          res.lease.urlPrefix ?? null,
          res.lease.maxCents ?? null,
          res.device.id,
          res.device.name,
          cleanReason,
          now,
          res.expiresAt,
        );
      })();
    } catch (e) {
      if ((e as Error).message === 'REPLAY') {
        return { ok: false, status: 403, error: 'this signed lease approval has already been used' };
      }
      throw e;
    }

    this.hadActive = true;
    const row = this.store.one('SELECT * FROM lease WHERE id = ?', id)!;
    this.opts.onChange?.();
    return { ok: true, lease: this.toInfo(row) };
  }

  /**
   * App-initiated lease request: manager builds the canonical `dither-lease-v1` ask, pushes it to all paired approver
   * devices, waits for a signed answer, and activates the lease if approved.
   */
  async request(appId: string, raw: LeaseRequestInput, signal?: AbortSignal): Promise<LeaseRequestResult> {
    const app = this.store.app(appId);
    if (!app) return { ok: false, status: 404, outcome: 'invalid', message: 'unknown app' };

    const scope = this.validateScope(String(raw.account ?? ''), String(raw.interface ?? ''), Array.isArray(raw.ops) ? raw.ops : []);
    if (typeof scope === 'string') return { ok: false, status: 400, outcome: 'invalid', message: scope };

    const ttlSec = raw.ttlSec;
    if (!Number.isInteger(ttlSec) || ttlSec < LEASE_TTL_MIN || ttlSec > LEASE_TTL_MAX) {
      return { ok: false, status: 400, outcome: 'invalid', message: `ttlSec must be an integer between ${LEASE_TTL_MIN} and ${LEASE_TTL_MAX}` };
    }
    if (raw.maxUses !== undefined && (!Number.isInteger(raw.maxUses) || raw.maxUses < 1 || raw.maxUses > LEASE_MAX_USES)) {
      return { ok: false, status: 400, outcome: 'invalid', message: `maxUses must be an integer between 1 and ${LEASE_MAX_USES}` };
    }
    if (raw.urlPrefix !== undefined) {
      if (typeof raw.urlPrefix !== 'string' || !/^https?:\/\/[\x21-\x7e]{1,256}$/.test(raw.urlPrefix)) {
        return { ok: false, status: 400, outcome: 'invalid', message: 'urlPrefix must be an http(s) URL without whitespace' };
      }
      try {
        new URL(raw.urlPrefix);
      } catch {
        return { ok: false, status: 400, outcome: 'invalid', message: 'urlPrefix is not a valid URL' };
      }
    }
    if (raw.maxCents !== undefined && (!Number.isInteger(raw.maxCents) || raw.maxCents < 0 || raw.maxCents > 9_999_999_999)) {
      return { ok: false, status: 400, outcome: 'invalid', message: 'maxCents must be a non-negative integer' };
    }
    const waitSec = raw.waitSec === undefined ? DEFAULT_WAIT_SEC : raw.waitSec;
    if (!Number.isInteger(waitSec) || waitSec < 5 || waitSec > MAX_WAIT_SEC) {
      return { ok: false, status: 400, outcome: 'invalid', message: `waitSec must be an integer between 5 and ${MAX_WAIT_SEC}` };
    }

    if (!this.approvers.approvalKeys().length) {
      return { ok: false, status: 503, outcome: 'no-device', message: 'no paired approver device with an approval key is available' };
    }

    // Rate-limit lease asks per app to prevent phone notification spam.
    const now = this.now();
    const pending = this.pendingByApp.get(appId) ?? 0;
    if (pending >= MAX_PENDING_PER_APP) {
      return { ok: false, status: 429, outcome: 'limited', message: `at most ${MAX_PENDING_PER_APP} lease requests may wait at once` };
    }
    const recent = (this.recentRequests.get(appId) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= MAX_REQUESTS_PER_HOUR) {
      return { ok: false, status: 429, outcome: 'limited', message: `at most ${MAX_REQUESTS_PER_HOUR} lease requests per hour` };
    }
    recent.push(now);
    this.recentRequests.set(appId, recent);
    this.pendingByApp.set(appId, pending + 1);

    try {
      const payloadObj: LeasePayload = {
        app: appId,
        account: scope.account.id,
        interface: raw.interface,
        ops: scope.ops,
        ttlSec,
        ...(raw.maxUses !== undefined ? { maxUses: raw.maxUses } : {}),
        ...(raw.urlPrefix !== undefined ? { urlPrefix: raw.urlPrefix } : {}),
        ...(raw.maxCents !== undefined ? { maxCents: raw.maxCents } : {}),
      };
      const payload = leasePayload(payloadObj);
      const reason = typeof raw.reason === 'string' ? raw.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300) : '';
      const title = cleanTitle(`${app.name} → ${scope.account.label} (${raw.interface}, ${formatLeaseTtl(ttlSec)})`);
      const bodyLines = [
        `App: ${app.name} (${appId})`,
        `Account: ${scope.account.label} (${scope.account.kind}, ${scope.account.id})`,
        `Interface: ${raw.interface}`,
        `Ops: ${scope.ops.join(', ')}`,
        `Duration: ${formatLeaseTtl(ttlSec)}`,
      ];
      if (raw.maxUses !== undefined) bodyLines.push(`Max uses: ${raw.maxUses}`);
      if (raw.urlPrefix !== undefined) bodyLines.push(`URL prefix: ${raw.urlPrefix}`);
      if (raw.maxCents !== undefined) bodyLines.push(`Spend cap: $${(raw.maxCents / 100).toFixed(2)}`);
      if (reason) bodyLines.push(`Reason: ${reason}`);
      const body = bodyLines.join('\n');

      const id = newApprovalId();
      const created = this.now();
      const expires = created + waitSec * 1000;
      const ask = askText({
        id,
        kind: 'lease',
        asker: 'accounts',
        created,
        expires,
        payloadSha256: sha256hex(payload),
        displaySha256: displayHash(title, body),
      });
      const display: Display = {
        kind: 'lease',
        asker: 'accounts',
        title,
        body,
        payload,
        urgency: 'high',
        actions: [
          { id: 'approve', label: 'Approve lease', needs: 'signed' },
          { id: 'deny', label: 'Deny', needs: 'any' },
        ],
      };

      const requirePhone = leaseRequiresPhone(scope.ops, raw.maxCents);
      const outcome = await this.approvals.askAndWait(ask, display, { signal, requirePhone });
      if (outcome.kind === 'ended') {
        if (outcome.outcome === 'denied') {
          return { ok: false, status: 403, outcome: 'denied', message: outcome.message ? `denied: ${outcome.message}` : 'lease request was denied' };
        }
        return {
          ok: false,
          status: outcome.outcome === 'expired' ? 408 : 499,
          outcome: outcome.outcome,
          message: outcome.outcome === 'expired' ? 'lease request timed out waiting for approval' : 'lease request was cancelled',
        };
      }
      const ans = outcome.answer;
      if (!ans.ok) {
        return { ok: false, status: 403, outcome: 'error', message: ans.message ?? ans.reason };
      }
      if (ans.action !== 'approve' || !ans.statement || !ans.signature) {
        return { ok: false, status: 403, outcome: 'denied', message: ans.message ? `denied: ${ans.message}` : 'lease request was denied on device' };
      }
      const activated = await this.activate(appId, { statement: ans.statement, payload, signature: ans.signature }, reason);
      if (!activated.ok) {
        return { ok: false, status: activated.status, outcome: 'error', message: activated.error };
      }
      return { ok: true, lease: activated.lease };
    } finally {
      const cur = (this.pendingByApp.get(appId) ?? 1) - 1;
      if (cur <= 0) this.pendingByApp.delete(appId);
      else this.pendingByApp.set(appId, cur);
    }
  }

  /**
   * Authorizes a single call against an active lease for `(appId, accountId, ifaceName, op)` and atomically consumes
   * one use. Returns null when no active lease covers the call and its constraints.
   */
  authorize(appId: string, accountId: string, ifaceName: string, op: string, input: Record<string, unknown>): LeaseCheckHit | null {
    const now = this.now();
    const rows = this.store.all(
      `SELECT * FROM lease
       WHERE app_id = ? AND account_id = ? AND interface = ?
         AND revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR uses < max_uses)
       ORDER BY expires_at ASC`,
      appId,
      accountId,
      ifaceName,
      now,
    );
    for (const r of rows) {
      const ops = JSON.parse(r.ops) as string[];
      if (!ops.includes(op)) continue;
      if (r.url_prefix && (op === 'browser.open' || op === 'browser.go')) {
        if (!urlMatchesPrefix(input.url, r.url_prefix)) continue;
      }
      if (r.max_cents !== null && r.max_cents !== undefined && (op === 'privacy.cards.create' || op === 'privacy.cards.update')) {
        const lim = input.spendLimit;
        if (op === 'privacy.cards.create') {
          if (typeof lim !== 'number' || !Number.isInteger(lim) || lim < 0 || lim > r.max_cents) continue;
        } else if (lim !== undefined && lim !== null) {
          if (typeof lim !== 'number' || !Number.isInteger(lim) || lim < 0 || lim > r.max_cents) continue;
        }
      }
      const res = this.store.run(
        `UPDATE lease SET uses = uses + 1
         WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR uses < max_uses)`,
        r.id,
        now,
      );
      if (res.changes !== 1) continue;
      const exhausted = r.max_uses !== null && r.uses + 1 >= r.max_uses;
      if (exhausted) this.opts.onChange?.();
      return { leaseId: r.id, approvalId: r.approval_id, exhausted };
    }
    return null;
  }

  /** Highest op level currently covered by active leases for `(appId, accountId, ifaceName)`, for `accountsFor`. */
  effectiveLevel(appId: string, accountId: string, ifaceName: string, opLevel: (op: string) => Level | undefined): Level | null {
    const now = this.now();
    const rows = this.store.all<{ ops: string }>(
      `SELECT ops FROM lease
       WHERE app_id = ? AND account_id = ? AND interface = ?
         AND revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR uses < max_uses)`,
      appId,
      accountId,
      ifaceName,
      now,
    );
    let best: Level | null = null;
    for (const r of rows) {
      for (const op of JSON.parse(r.ops) as string[]) {
        const lvl = opLevel(op);
        if (lvl && (!best || levelRank(lvl) > levelRank(best))) best = lvl;
      }
    }
    return best;
  }

  /** Immediately revokes an active lease (by owner, or by the app that owns it when `byAppId` is set). */
  revoke(id: string, byAppId?: string): boolean {
    const now = this.now();
    const res = byAppId
      ? this.store.run('UPDATE lease SET revoked_at = ? WHERE id = ? AND app_id = ? AND revoked_at IS NULL', now, id, byAppId)
      : this.store.run('UPDATE lease SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now, id);
    if (res.changes > 0) {
      this.opts.onChange?.();
      return true;
    }
    return false;
  }

  /** Prunes old replay records and expired lease rows, notifying clients if active leases just expired. */
  tick() {
    const now = this.now();
    this.store.run('DELETE FROM lease_used WHERE expires_at + ? <= ?', REPLAY_KEEP_MS, now);
    this.store.run('DELETE FROM lease WHERE (revoked_at IS NOT NULL AND revoked_at + ? <= ?) OR (expires_at + ? <= ?)', LEASE_HISTORY_MS, now, LEASE_HISTORY_MS, now);
    const active = this.store.one<{ n: number }>('SELECT COUNT(*) AS n FROM lease WHERE revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR uses < max_uses)', now)?.n ?? 0;
    if (this.hadActive && active === 0) {
      this.hadActive = false;
      this.opts.onChange?.();
    } else if (active > 0) {
      this.hadActive = true;
    }
  }
}
