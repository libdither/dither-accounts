/**
 * Approvals (docs/approver.md "Approvals"): a built-in account, kind `approver`, that offers the `approvals` interface
 * to apps (dither-chat's hub asks at `write`). It is never a process: the router answers its operations here, and its
 * events go out through Router.event like any extractor's, so grants, buffering and gaps apply unchanged.
 *
 * - approvals.ask: a request (the statement's eight asker lines and what to show), checked, then sent at once to every
 *   paired device with an approval key whose link is up, and to the others when their link's keys frame comes, until it
 *   is answered, cancelled or expires. Devices without a link are woken. Not through the passkey queue: approvals are
 *   not one at a time.
 * - A device's answer is checked before it goes on: the action is one offered, its message fits, and a signature (which
 *   an action that needs one must carry) verifies with the device's approval key over the whole statement rebuilt here.
 *   A good one becomes `approvals.answer`, is kept a day (approvals.answers), and cancels the request on every other
 *   device. A refusal (ok false) goes on too, and the request stays for the other devices.
 * - approvals.intent: the page asked the laptop to sign; forwarded to the desk devices that hold the request.
 * - Requests live in memory only, until their expiry (a restart loses them; the hub asks again). The audit (`approval`
 *   table) gets op `approve`, the asker as the account and the kind as the reason: never the title, body, payload or
 *   signed message. A denial from the page keeps its note so chat can recover it after a lost reply.
 */
import { type Action, answerText, type Ask, askText, b64u, checkRequest, type Display, displayHash, fingerprint, MAX_MESSAGE, messageHash, parsePayload, readLease, sha256hex, verifySignature } from '@dither-accounts/approval';
import { type ApprovalAnswer, type ApprovalDevice, type ApprovalEnded, type ApprovalProgress, type ApprovalWaiting, approvals } from '@dither-accounts/interfaces';
import { leaseRequiresPhone } from './leases.ts';
import type { Approvers } from './approvers.ts';
import { newToken, type Store } from './db.ts';
import { type Kind, kindOf } from './kinds.ts';
import { CallFailure, type Router } from './router.ts';
import { accountDir, type Supervisor } from './supervisor.ts';

export const APPROVER_ID = 'approver';
export const APPROVER_KIND = 'approver';
export const APPROVER_LABEL = 'Approvers';
/** Answers are kept this long for approvals.answers. */
export const KEEP_ANSWERS_MS = 86_400_000;
/** At most this many requests wait at once. */
export const MAX_HELD = 200;
/** Delay before waking an offline phone when a desk signer and dither-chat subscriber are both online (smart wake mode). */
export const DESK_WAKE_DELAY_MS = 20_000;
/** setTimeout's longest wait; a later expiry re-arms. */
const MAX_TIMER = 2 ** 31 - 1;
const WAKE_MODE_KV = 'approver_wake_mode';

export type WakeMode = 'smart' | 'always' | 'chat-only';
export const WAKE_MODES = new Set<WakeMode>(['smart', 'always', 'chat-only']);

/** The built-in kind: no directory, no entry, never started. */
export function approverKind(): Kind {
  return { ...kindOf({ kind: APPROVER_KIND, name: APPROVER_LABEL, interfaces: [approvals.name], entry: '' }, ''), builtin: true };
}

interface Held {
  onlyDesk?: string;
  id: string;
  askText: string;
  ask: Ask;
  display: Display;
  /** When true, only `phone` devices receive and may sign this request. */
  requirePhone: boolean;
  /** Devices holding it on their current link. */
  sentTo: Set<string>;
  /** Devices that refused it or said it expired: it is not sent to them again. */
  doneBy: Set<string>;
  internal: boolean;
  sent: boolean;
  timer: Timer;
  wakeTimer?: Timer;
}

const fail = (code: 'invalid' | 'limited', message: string, status?: number): never => {
  throw new CallFailure({ code, message, ...(status ? { status } : {}) });
};
const REFUSALS = new Set(['expired', 'refused', 'error']);

export type InternalApprovalOutcome =
  | { kind: 'answer'; answer: ApprovalAnswer }
  | { kind: 'ended'; outcome: 'expired' | 'cancelled' | 'denied'; message?: string | null };

// Apps may ask for a stricter device requirement, never relax the operation's own rule.
function phoneOnly(ask: Ask, display: Display): boolean {
  if (ask.kind === 'card' || ask.kind === 'fillcard' || ask.kind === 'purchase') return true;
  if (ask.kind === 'policy') {
    const payload = parsePayload(display.payload);
    if (typeof payload !== 'string' && payload.format === 'dither-fillcode-v1') return true;
  }
  if (ask.kind !== 'lease') return false;
  const payload = parsePayload(display.payload);
  if (typeof payload === 'string') return true;
  const lease = readLease(payload);
  return typeof lease === 'string' || leaseRequiresPhone(lease.ops, lease.maxCents);
}

export class Approvals {
  private held = new Map<string, Held>();
  private waiters = new Map<string, Set<(o: InternalApprovalOutcome) => void>>();
  private on = false;

  constructor(
    private store: Store,
    private router: Router,
    private sup: Supervisor,
    private approvers: Approvers,
    private opts: { dataDir: string; keepMs?: number; wakeDelayMs?: number },
  ) {}

  /** Makes the account if it is missing, answers its operations, hears the links, says it is online. */
  start() {
    const had = this.store.account(APPROVER_ID);
    if (had && had.kind !== APPROVER_KIND) {
      console.error(`[approvals] account "${APPROVER_ID}" is a ${had.kind} account: approvals are off`);
      return;
    }
    if (!had) {
      const now = Date.now();
      this.store.run(
        'INSERT INTO account (id, kind, label, config, token, dir, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
        APPROVER_ID,
        APPROVER_KIND,
        APPROVER_LABEL,
        '{}',
        newToken(),
        accountDir(this.opts.dataDir, APPROVER_ID),
        now,
        now,
      );
    } else if (!had.enabled) this.store.run('UPDATE account SET enabled = 1 WHERE id = ?', APPROVER_ID);
    this.on = true;
    this.sup.inProcess.add(APPROVER_ID);
    this.router.inProcess.set(APPROVER_ID, (op, input) => this.handle(op, input));
    this.approvers.hooks = { keys: (d) => this.keys(d), gone: (d) => this.gone(d), response: (d, m) => this.response(d, m) };
    this.router.event(APPROVER_ID, { t: 'hello', version: '1', label: APPROVER_LABEL, builtin: true });
    this.router.event(APPROVER_ID, { t: 'status', status: 'online' });
    this.sweepAnswers();
  }

  stop() {
    this.on = false;
    this.approvers.hooks = null;
    for (const h of this.held.values()) {
      clearTimeout(h.timer);
      if (h.wakeTimer) clearTimeout(h.wakeTimer);
    }
    for (const [id, set] of this.waiters) {
      for (const cb of set) cb({ kind: 'ended', outcome: 'cancelled' });
      this.waiters.delete(id);
    }
    this.held.clear();
  }

  wakeMode(): WakeMode {
    const v = this.store.getKv(WAKE_MODE_KV);
    return v && WAKE_MODES.has(v as WakeMode) ? (v as WakeMode) : 'smart';
  }

  setWakeMode(mode: WakeMode) {
    if (!WAKE_MODES.has(mode)) throw new Error(`wakeMode must be one of ${[...WAKE_MODES].join(', ')}`);
    this.store.setKv(WAKE_MODE_KV, mode);
    this.approvers.changed();
  }

  /**
   * Internal manager helper: dispatches an approval ask to eligible paired approver devices (and mirrors it to
   * subscribers like dither-chat) and resolves when answered, denied, expired, or aborted.
   */
  askAndWait(askText: string, display: Display, opts?: { signal?: AbortSignal; requirePhone?: boolean; onlyDesk?: string }): Promise<InternalApprovalOutcome> {
    if (opts?.signal?.aborted) return Promise.resolve({ kind: 'ended', outcome: 'cancelled' });
    const checked = checkRequest({ ask: askText, display });
    if (typeof checked === 'string') return Promise.reject(new CallFailure({ code: 'invalid', message: checked }));
    const id = checked.ask.id;
    const res = this.ask({ ask: askText, display, ...(opts?.requirePhone ? { requirePhone: true } : {}) }, true, opts?.onlyDesk);
    // Delivery is over the socket. Install the waiter before yielding to any device response.
    const done = new Promise<InternalApprovalOutcome>((resolve) => {
      const cb = (o: InternalApprovalOutcome) => {
        if (o.kind === 'answer' && !o.answer.ok) return; // Refusal/error from one device leaves other devices open
        cleanup();
        resolve(o);
      };
      const onAbort = () => {
        cleanup();
        this.cancel(id, 'cancelled');
        resolve({ kind: 'ended', outcome: 'cancelled' });
      };
      const cleanup = () => {
        const set = this.waiters.get(id);
        set?.delete(cb);
        if (set && !set.size) this.waiters.delete(id);
        opts?.signal?.removeEventListener('abort', onAbort);
      };
      (this.waiters.get(id) ?? this.waiters.set(id, new Set()).get(id)!).add(cb);
      if (opts?.signal?.aborted) return onAbort();
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
    });
    if (res.answered) {
      const row = this.store.one<{ answer: string }>('SELECT answer FROM approval_answer WHERE id = ?', id);
      if (row) {
        const set = this.waiters.get(id);
        this.waiters.delete(id);
        const out: InternalApprovalOutcome = { kind: 'answer', answer: JSON.parse(row.answer) as ApprovalAnswer };
        if (set) for (const cb of set) cb(out);
      }
    }
    return done;
  }

  private get keepMs() {
    return this.opts.keepMs ?? KEEP_ANSWERS_MS;
  }

  private get wakeDelayMs() {
    return this.opts.wakeDelayMs ?? DESK_WAKE_DELAY_MS;
  }

  // ---------------------------------------------------------------- operations

  async handle(op: string, input: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case 'approvals.devices':
        return { devices: this.devices() };
      case 'approvals.waiting':
        return { items: this.waiting() };
      case 'approvals.ask':
        if (['deskcheck', 'purchase', 'bitwarden'].includes((input.display as Display | undefined)?.kind ?? '')) return fail('invalid', 'manager-only request');
        return this.ask(input);
      case 'approvals.cancel':
        this.cancel(String(input.id), 'cancelled');
        return {};
      case 'approvals.deny':
        return this.deny(String(input.id), input.message);
      case 'approvals.intent':
        return this.intent(String(input.id), String(input.action), input.message);
      case 'approvals.answers': {
        this.sweepAnswers();
        const ids = (input.ids as unknown[]).filter((x): x is string => typeof x === 'string');
        if (!ids.length) return { answers: [] };
        const rows = this.store.all<{ answer: string }>(`SELECT answer FROM approval_answer WHERE id IN (${ids.map(() => '?').join(',')}) AND at > ?`, ...ids, Date.now() - this.keepMs);
        // Same synchronous snapshot as the answers. A manager restart interrupts its own
        // outstanding asks. Hub-owned requests may be resent by their owner.
        const ends = this.store.all<{ id: string; outcome: ApprovalEnded['outcome'] | 'error'; message: string | null }>(
          `SELECT id, outcome, message FROM approval WHERE op = 'approve' AND device = '' AND id IN (${ids.map(() => '?').join(',')})
           AND outcome IN ('denied','expired','cancelled','error')`, ...ids,
        );
        const ended: ApprovalEnded[] = ends.map(({ id, outcome, message }) => ({
          id, outcome: outcome === 'error' ? 'cancelled' : outcome, ...(message ? { message } : {}),
        }));
        const progress = this.store.all<ApprovalProgress>(
          `SELECT id, revision, summary, final FROM approval_progress WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids,
        ).map((p) => ({ ...p, final: !!p.final }));
        return { ...(progress.length ? { progress } : {}), answers: rows.map((r) => JSON.parse(r.answer) as ApprovalAnswer), ...(ended.length ? { ended } : {}) };
      }
    }
    throw new CallFailure({ code: 'unknown-op', message: `approvals have no operation "${op}"` });
  }

  /** Manager-only. An app cannot announce that an order succeeded. */
  progress(p: ApprovalProgress) {
    const result = this.store.run(
      `INSERT INTO approval_progress (id, revision, summary, final, at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, summary = excluded.summary, final = excluded.final, at = excluded.at
       WHERE approval_progress.revision < excluded.revision AND approval_progress.final = 0`,
      p.id, p.revision, p.summary, Number(p.final), Date.now(),
    );
    if (result.changes && this.on) this.router.event(APPROVER_ID, { t: 'approvals.progress', ...p });
  }

  /** Enrollment check only. No lease, passkey, grant or account operation consumes this kind. */
  checkDesk() {
    const held = [...this.held.values()].find((h) => h.ask.kind === 'deskcheck');
    if (held) return { id: held.id };
    if (!this.devices().some((d) => d.kind === 'desk' && d.online)) return null;
    const id = `apv_${b64u(crypto.getRandomValues(new Uint8Array(16)))}`;
    const created = Date.now();
    const kind = 'deskcheck';
    const asker = 'accounts';
    const title = 'Test laptop approval';
    const body = 'Choose Test fingerprint and touch the reader. This only checks the laptop signature. It grants no account access.';
    const ask = askText({ id, kind, asker, created, expires: created + 120_000, payloadSha256: sha256hex(''), displaySha256: displayHash(title, body) });
    this.ask({ ask, display: { kind, asker, title, body, payload: '', actions: [
      { id: 'verify', label: 'Test fingerprint', needs: 'signed' }, { id: 'deny', label: 'Deny', needs: 'any' },
    ] } }, true);
    return { id };
  }

  devices(): ApprovalDevice[] {
    return this.approvers.all().map((d) => ({ id: d.id, name: d.name, ...(d.accountsOnly ? { accountsOnly: true } : {}), kind: d.kind ?? null, approvalKey: d.approvalKey ?? null, fingerprint: d.approvalKey ? fingerprint(d.approvalKey) : null, online: this.approvers.keyedOnline(d.id) }));
  }

  waiting(): ApprovalWaiting[] {
    const out: ApprovalWaiting[] = [];
    for (const h of this.held.values()) out.push(this.waitingOf(h));
    return out;
  }

  private waitingOf(h: Held): ApprovalWaiting {
    return { id: h.id, ask: h.askText, display: h.display, expiresAt: h.ask.expires, ...(h.requirePhone ? { requirePhone: true } : {}) };
  }

  private ask(input: Record<string, unknown>, internal = false, onlyDesk?: string): { devices: number; answered?: true } {
    const checked = checkRequest({ ask: input.ask, display: input.display });
    if (typeof checked === 'string') return fail('invalid', checked);
    const { ask, display } = checked;
    if (input.expiresAt !== undefined && input.expiresAt !== ask.expires) return fail('invalid', 'expiresAt is not the ask’s expires');
    const requirePhone = phoneOnly(ask, display) || input.requirePhone === true;
    if (requirePhone && display.actions.some((a) => a.id !== 'deny' && a.needs !== 'signed'))
      return fail('invalid', 'phone approvals require signed actions');
    const text = input.ask as string;
    // Asked again (an app that lost its answer, or this manager restarted): the same request, never another.
    if (this.store.one('SELECT 1 FROM approval_answer WHERE id = ?', ask.id)) return { devices: 0, answered: true };
    const had = this.held.get(ask.id);
    if (had) {
      if (had.onlyDesk !== onlyDesk || had.internal !== internal || had.requirePhone !== requirePhone || had.askText !== text || JSON.stringify(had.display) !== JSON.stringify(display)) return fail('invalid', `${ask.id} was asked with other words`);
      for (const d of this.approvers.all()) this.deliver(had, d.id);
      return { devices: had.sentTo.size };
    }
    if (this.store.one("SELECT 1 FROM approval WHERE id = ? AND op = 'approve' AND outcome IN ('denied','cancelled','expired','ok')", ask.id))
      return fail('invalid', 'this request already ended');
    if (this.held.size >= MAX_HELD) return fail('limited', `at most ${MAX_HELD} requests wait at once`);
    const now = Date.now();
    this.store.run(
      `INSERT INTO approval (id, account, rp_id, op, device, reason, outcome, created_at) VALUES (?, ?, '', 'approve', '', ?, 'waiting', ?)
       ON CONFLICT(id) DO UPDATE SET outcome = 'waiting', message = NULL, device = '', sent_at = NULL, decided_at = NULL, created_at = excluded.created_at`,
      ask.id,
      ask.asker,
      ask.kind,
      now,
    );
    const h: Held = { internal, onlyDesk, id: ask.id, askText: text, ask, display, requirePhone, sentTo: new Set(), doneBy: new Set(), sent: false, timer: this.arm(ask.id, ask.expires) };
    this.held.set(h.id, h);
    for (const d of this.approvers.all()) {
      if (!d.approvalKey) continue;
      this.deliver(h, d.id);
    }
    if (!onlyDesk && ask.kind !== 'deskcheck') this.schedulePhoneWake(h);
    if (this.on) this.router.event(APPROVER_ID, { t: 'approvals.asked', ...this.waitingOf(h) });
    return { devices: h.sentTo.size };
  }

  /**
   * Decides whether/when to send a direct UnifiedPush wake to offline phones.
   * - `chat-only`: never send direct UnifiedPush wakes (dither-chat owns all notifications & filtering).
   * - `smart` (default): if a desk signer is online, allowed for this request, and a subscriber (dither-chat) is
   *   connected, delay waking offline phones so answering on the laptop never buzzes the phone.
   * - `always`: wake offline phones immediately.
   */
  private schedulePhoneWake(h: Held) {
    const mode = this.wakeMode();
    if (mode === 'chat-only') return;
    const hasOfflinePhone = this.approvers.all().some((d) => !!d.approvalKey && (d.kind ?? 'phone') === 'phone' && !this.approvers.online(d.id));
    if (!hasOfflinePhone) return;
    const hasDeskHeld = !h.requirePhone && [...h.sentTo].some((id) => this.approvers.device(id)?.kind === 'desk');
    const delay = mode === 'smart' && hasDeskHeld && this.router.hasOnlineSubscriber(APPROVER_ID, 'approvals') && this.wakeDelayMs > 0;
    if (delay) {
      h.wakeTimer = setTimeout(() => {
        if (this.held.get(h.id) === h) this.wakeOfflinePhones(h);
      }, this.wakeDelayMs);
    } else {
      this.wakeOfflinePhones(h);
    }
  }

  private wakeOfflinePhones(h: Held) {
    for (const d of this.approvers.all()) {
      if (!d.approvalKey || (d.kind ?? 'phone') !== 'phone') continue;
      if (!h.sentTo.has(d.id) && !h.doneBy.has(d.id) && !this.approvers.online(d.id)) this.approvers.wakeUp(d.id);
    }
  }

  private arm(id: string, expires: number): Timer {
    return setTimeout(
      () => {
        const h = this.held.get(id);
        if (!h) return;
        if (Date.now() >= h.ask.expires) this.end(h, 'expired', null);
        else h.timer = this.arm(id, expires);
      },
      Math.min(MAX_TIMER, Math.max(0, expires - Date.now())),
    );
  }

  /** To one device, when it may have it and its link is ready for it (keys checked); whether it went now. */
  private deliver(h: Held, device: string): boolean {
    const dev = this.approvers.device(device);
    if (!dev?.approvalKey || !this.approvers.keyedOnline(device)) return false;
    if (h.onlyDesk && (device !== h.onlyDesk || dev.kind !== 'desk')) return false;
    if (dev.accountsOnly && !h.internal) return false;
    if (h.requirePhone && dev.kind !== 'phone') return false;
    if (h.ask.kind === 'deskcheck' && dev.kind !== 'desk') return false;
    if (h.sentTo.has(device) || h.doneBy.has(device)) return false;
    const sent = this.approvers.send(device, { t: 'request', id: h.id, op: 'approve', ask: h.askText, display: h.display, expiresAt: h.ask.expires });
    if (!sent) return false;
    h.sentTo.add(device);
    if (!h.sent) {
      h.sent = true;
      this.store.run('UPDATE approval SET sent_at = COALESCE(sent_at, ?) WHERE id = ?', Date.now(), h.id);
    }
    return true;
  }

  /** Withdrawn by the app (or answered on the page): every device that holds it drops it. Unknown ids are fine. */
  private cancel(id: string, outcome: 'cancelled') {
    const h = this.held.get(id);
    if (h) this.end(h, outcome, null);
  }

  /** Unsigned denial from a trusted UI (e.g. dither-chat page), even when no desk signer is online. */
  private deny(id: string, message: unknown): { denied: boolean } {
    const h = this.held.get(id);
    if (!h) {
      // A lost response can be acknowledged again without changing the original decision or message.
      const prior = this.store.one<{ message: string | null }>(
        "SELECT message FROM approval WHERE id = ? AND op = 'approve' AND device = '' AND outcome = 'denied'", id,
      );
      const note = typeof message === 'string' && message.trim() ? message.trim() : null;
      return { denied: !!prior && prior.message === note };
    }
    if (message != null && (typeof message !== 'string' || message.length > MAX_MESSAGE)) return fail('invalid', `a message is at most ${MAX_MESSAGE} characters`);
    const msg = typeof message === 'string' && message.trim() ? message.trim() : null;
    this.end(h, 'denied', null, msg);
    return { denied: true };
  }

  private intent(id: string, action: string, message: unknown): { sent: number } {
    const h = this.held.get(id);
    if (!h) return fail('invalid', `no request ${id.slice(0, 40)} waits here`, 404);
    if (Date.now() >= h.ask.expires) {
      this.end(h, 'expired', null);
      return { sent: 0 };
    }
    const def = h.display.actions.find((a) => a.id === action);
    if (!def) return fail('invalid', `${action.slice(0, 40)} is not one of its actions`);
    if (h.requirePhone && def.needs === 'signed') return fail('invalid', 'this approval requires your phone (laptop signing is disabled for it)', 409);
    if (message != null && (typeof message !== 'string' || message.length > MAX_MESSAGE)) return fail('invalid', `a message is at most ${MAX_MESSAGE} characters`);
    let sent = 0;
    for (const d of h.sentTo) if (this.approvers.device(d)?.kind === 'desk' && this.approvers.send(d, { t: 'intent', id, action, message: message || null })) sent++;
    return { sent };
  }

  /** It ends: cancelled on every device holding it (but the one that answered), audited, forgotten. */
  private end(h: Held, outcome: string, by: { device: string; action: string } | null, message: string | null = null) {
    clearTimeout(h.timer);
    if (h.wakeTimer) clearTimeout(h.wakeTimer);
    this.held.delete(h.id);
    for (const d of h.sentTo) if (d !== by?.device) this.approvers.send(d, { t: 'cancel', id: h.id });
    this.store.run('UPDATE approval SET outcome = ?, message = ?, device = ?, decided_at = ? WHERE id = ?', outcome, by?.action ?? message ?? null, by?.device ?? '', Date.now(), h.id);
    this.router.count('approver', APPROVER_ID, 'approve', outcome);
    this.approvers.changed();
    if (!by && (outcome === 'expired' || outcome === 'cancelled' || outcome === 'denied')) {
      if (this.on) {
        const ev: ApprovalEnded = { id: h.id, outcome, ...(message ? { message } : {}) };
        this.router.event(APPROVER_ID, { t: 'approvals.ended', ...ev });
      }
      const set = this.waiters.get(h.id);
      if (set) {
        this.waiters.delete(h.id);
        for (const cb of set) cb({ kind: 'ended', outcome, ...(message ? { message } : {}) });
      }
    }
  }

  // ---------------------------------------------------------------- the links

  /** A device's keys checked out on a new link: what waits goes to it. */
  private keys(device: string) {
    for (const h of this.held.values()) this.deliver(h, device);
  }

  /** Its link went: it holds nothing until the next one's keys frame. */
  private gone(device: string) {
    for (const h of this.held.values()) h.sentTo.delete(device);
  }

  /** A device's answer, checked; anything that doesn't check out is dropped (and logged), and the request waits on. */
  private async response(device: string, m: Record<string, unknown>) {
    const id = String(m.id);
    const h = this.held.get(id);
    const dev = this.approvers.device(device);
    const approvalKey = dev?.approvalKey;
    const drop = (why: string) => void console.log(`[approvals] ${device} answered ${id.slice(0, 40)}: ${why}: dropped`);
    if (!h) return drop('no such request waits');
    if (!dev?.approvalKey) return drop('it has no approval key');
    if (!h.sentTo.has(device)) return drop('not held on this link');
    if (h.doneBy.has(device)) return drop('it refused it before');
    if (m.ok !== true) {
      const reason = REFUSALS.has(m.reason as string) ? (m.reason as string) : 'error';
      const message = typeof m.message === 'string' && m.message ? m.message.slice(0, 300) : undefined;
      // A check that failed, or expired, there: not sent to it again. An error (a finger that didn't match) may be tried again.
      if (reason !== 'error') {
        h.doneBy.add(device);
        h.sentTo.delete(device);
      }
      this.emit({ id, ok: false, reason, ...(message ? { message } : {}), device, deviceName: dev.name });
      return;
    }
    const action: Action | undefined = h.display.actions.find((a) => a.id === m.action);
    if (!action) return drop('an action it was not offered');
    if (h.requirePhone && dev.kind !== 'phone' && action.needs === 'signed') return drop('this request requires a phone device');
    if (m.message != null && (typeof m.message !== 'string' || m.message.length > MAX_MESSAGE)) return drop(`a message over ${MAX_MESSAGE} characters`);
    const message = (m.message as string | null | undefined) || null;
    const signature = typeof m.signature === 'string' && m.signature ? m.signature : null;
    const signedOk = typeof m.signed === 'number' && Number.isSafeInteger(m.signed) && m.signed >= 0;
    if (signature && !signedOk) return drop('a signature without its time');
    if (!signature && action.needs === 'signed') return drop(`${action.id} needs a signature`);
    const signed = signedOk ? (m.signed as number) : Date.now();
    let statement: string | null = null;
    if (signature && (signed > h.ask.expires || signed < h.ask.created - 60_000 || signed > Date.now() + 60_000)) return drop('invalid signing time');
    if (signature) {
      statement = h.askText + answerText({ action: action.id, messageSha256: messageHash(message), device, signed });
      if (signature.length > 200 || !(await verifySignature(dev.approvalKey, statement, signature))) return drop('a signature that does not check out with its approval key');
    }
    // Answered elsewhere, cancelled or expired while the signature was checked.
    if (this.held.get(id) !== h) return drop('it ended meanwhile');
    if (Date.now() >= h.ask.expires) return this.end(h, 'expired', null);
    if (!h.sentTo.has(device) || this.approvers.device(device) !== dev || dev.approvalKey !== approvalKey) return drop('device disconnected');
    const answer: ApprovalAnswer = { id, ok: true, action: action.id, message, signed, ...(signature ? { signature, statement: statement! } : {}), device, deviceName: dev.name, deviceKind: dev.kind ?? 'phone' };
    this.store.run('INSERT OR REPLACE INTO approval_answer (id, answer, at) VALUES (?, ?, ?)', id, JSON.stringify(answer), Date.now());
    this.sweepAnswers();
    this.end(h, action.id === 'deny' ? 'denied' : 'ok', { device, action: action.id });
    this.emit(answer);
  }

  private emit(a: ApprovalAnswer) {
    if (this.on) this.router.event(APPROVER_ID, { t: 'approvals.answer', ...a });
    const set = this.waiters.get(a.id);
    if (set) {
      for (const cb of [...set]) cb({ kind: 'answer', answer: a });
    }
  }

  private sweepAnswers() {
    this.store.run('DELETE FROM approval_progress WHERE final = 1 AND at <= ?', Date.now() - this.keepMs);
    this.store.run('DELETE FROM approval_answer WHERE at <= ?', Date.now() - this.keepMs);
  }
}
