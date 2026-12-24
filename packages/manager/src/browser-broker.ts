/**
 * Manager-brokered browser operations. See bitwarden.ts for laptop-approved browser.fillLogin.
 *
 * 1. `browser.fillCard` (secret-blind virtual card filling):
 *    - Verifies the calling app can read the source Privacy account's card metadata, checks the target browser tab's
 *      URL, and sends a phone-signed `dither-fillcard-v1` approval naming both accounts, card memo/last-4/limit, and
 *      target URL.
 *    - Forwards the exact phone-signed `dither-fillcard-v1` approval to the Privacy extractor (`privacy.cards.reveal`,
 *      which independently verifies the phone's signature and anti-replay), types `{ pan, exp, cvv }` into the target
 *      browser via internal `browser._typeCard` (real OS keystrokes + URL TOCTOU check), and returns ONLY metadata
 *      (`lastFour`, `memo`, `filled`) to the caller. PAN, expiry and CVV never reach the agent or logs.
 *
 * 2. `browser.fillEmailCode` (secret-blind email verification code filling):
 *    - Finds the newest matching recent message in a `mail` account by metadata only (`mail.list`), inspects the target
 *      browser tab's URL, and asks paired phone approver devices to sign `dither-fillcode-v1` naming both accounts, the
 *      exact URL, message id, and sender (with a warning when the sender domain differs from the target site).
 *    - Only after verifying the phone's P-256 signature and anti-replay, fetches the message body (`mail.get`),
 *      extracts a single unambiguous verification code, and types it directly into the target browser via internal
 *      `browser._typeSecret` (real OS keystrokes + URL TOCTOU check). The code never reaches the caller or logs.
 *
 * 3. `browser.confirmPress` (visual two-phase commit):
 *    - Inspects the target button (`browser._inspectRef`), grabs an automatically redacted PNG (`browser.shot`), hashes
 *      it (`shot-sha256`), and asks paired approver devices to sign `dither-press-v1` (requiring a redacted preview).
 *    - Re-verifies URL and button label (`browser._pressVerified`, TOCTOU defense) before clicking.
 *
 * 4. `browser.waitClear` (human-in-the-loop checkpoint handoff):
 *    - Checks whether the tab currently shows a visible captcha/checkpoint (`browser._challenge`).
 *    - If so, notifies paired approver devices with a direct live-view link and waits until the challenge clears (or
 *      is cancelled/times out).
 */
import {
  askText,
  b64u,
  cleanTitle,
  type Display,
  displayHash,
  fillCardPayload,
  fillEmailCodePayload,
  formatCardLimit,
  MAX_IMAGE_BASE64,
  pressPayload,
  sha256hex,
  verifyFillCardApproval,
  verifyFillEmailCodeApproval,
  verifyPressApproval,
} from '@dither-accounts/approval';
import type {
  BrowserAfter,
  BrowserConfirmPressResult,
  BrowserFillCardResult,
  BrowserFillEmailCodeResult,
  BrowserWaitClearResult,
  Mailbox,
  MailMessage,
  MailSummary,
  PrivacyCard,
  PrivacyCardSecret,
} from '@dither-accounts/interfaces';
import { covers } from '@dither-accounts/spec';
import type { Approvals } from './approvals.ts';
import type { Approvers } from './approvers.ts';
import { BitwardenLogins } from './bitwarden.ts';
import type { Store } from './db.ts';
import type { Kind } from './kinds.ts';
import { domainMatchesHost, extractVerificationCode, registrableDomain } from './otp.ts';
import { type Call, CallFailure, PAGE_APP, type Router } from './router.ts';
import { ExtractorError, type Supervisor } from './supervisor.ts';

const DEFAULT_WAIT_SEC = 180;
const MAX_WAIT_SEC = 300;
const PRESS_WAIT_SEC = 3_600;
const EMAIL_CODE_WAIT_SEC = 600;
const DEFAULT_EMAIL_SINCE_SEC = 900;
const MAX_EMAIL_SINCE_SEC = 3_600;
const DEFAULT_POLL_MS = 1000;

function newApprovalId(): string {
  return `apv_${b64u(crypto.getRandomValues(new Uint8Array(16)))}`;
}

const cleanLine = (s: unknown, max: number) =>
  typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

const cleanAscii = (s: string, max: number) =>
  s.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function fail(code: 'denied' | 'invalid' | 'offline' | 'failed', message: string, status?: number): never {
  throw new CallFailure({ code, message, ...(status !== undefined ? { status } : {}) });
}

export class BrowserBroker {
  readonly logins: BitwardenLogins;
  constructor(
    private store: Store,
    private kinds: Map<string, Kind>,
    private sup: Supervisor,
    private router: Router,
    private approvers: Approvers,
    private approvals: Approvals,
    private opts: { publicUrl: string; pollMs?: number; now?: () => number },
  ) {
    this.logins = new BitwardenLogins(
      store, approvals,
      (account, op, input) => this.execAccount(account, op, input, 15_000),
      (account, app) => {
        const grants = store.grants(app);
        const grant = router.grantFor(app, account, 'browser', grants);
        // Account managers have separate, direct control of the live view.
        return !!grant && !grant.dryRun && covers(grant.level, 'write') && !router.manages(app, account.kind, grants);
      },
    );
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  private async execAccount<T = any>(accountId: string, op: string, input: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
    const own = this.router.inProcess.get(accountId);
    if (own) return (await own(op, input)) as T;
    try {
      return (await this.sup.command(accountId, { ...input, t: op }, timeoutMs)) as T;
    } catch (e) {
      if (e instanceof ExtractorError) {
        throw new CallFailure({ code: e.code, message: e.message, ...(e.status !== undefined ? { status: e.status } : {}) });
      }
      throw e;
    }
  }

  /** Atomically consume an approval id in `lease_used` so a brokered approval can never be replayed. */
  private consumeApproval(id: string, expires: number) {
    this.store.db.transaction(() => {
      if (this.store.one('SELECT 1 FROM lease_used WHERE approval_id = ?', id)) {
        fail('denied', 'this signed approval has already been used', 403);
      }
      this.store.run('INSERT INTO lease_used (approval_id, expires_at) VALUES (?, ?)', id, expires);
    })();
  }

  private checkCanReadPrivacy(c: Call, cardAccountId: string) {
    if (c.app.id === PAGE_APP.id) return;
    const cardAcc = this.store.account(cardAccountId);
    if (!cardAcc) fail('invalid', `no card account ${cardAccountId}`, 404);
    const grant = this.router.grantFor(c.app.id, cardAcc!, 'privacy.cards');
    if (grant) return;
    const leased = this.router.leases?.authorize(c.app.id, cardAcc!.id, 'privacy.cards', 'privacy.cards.list', {});
    if (leased) return;
    fail('denied', `${c.app.name} may not read privacy.cards on ${cardAcc!.label}`, 403);
  }

  /** Handles brokered browser ops; returns undefined for regular ops that go straight to the extractor. */
  handle(c: Call): Promise<unknown> | undefined {
    switch (c.op) {
      case 'browser.fillLogin':
        return this.fillLogin(c);
      case 'browser.fillCard':
        return this.fillCard(c);
      case 'browser.fillEmailCode':
        return this.fillEmailCode(c);
      case 'browser.confirmPress':
        return this.confirmPress(c);
      case 'browser.waitClear':
        return this.waitClear(c);
      default:
        return undefined;
    }
  }

  private async fillLogin(c: Call) {
    const { tabId } = c.input;
    if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 1 || Object.keys(c.input).length !== 1) {
      fail('invalid', 'provide only an active tabId', 400);
    }
    if (c.account.kind !== 'site' || !await this.logins.request(c.account.id, c.app.id, tabId)) {
      fail('denied', 'Login not confirmed. Check the laptop helper and the Website live view.', 403);
    }
    return { filled: true };
  }

  private async fillCard(c: Call): Promise<BrowserFillCardResult> {
    const i = c.input;
    const cardAccountId = String(i.cardAccount ?? '');
    const cardId = String(i.cardId ?? '');
    if (!cardAccountId || !cardId) fail('invalid', 'cardAccount and cardId are required', 400);

    const cardAcc = this.store.account(cardAccountId);
    if (!cardAcc) fail('invalid', `no Privacy account ${cardAccountId}`, 404);
    const cardKind = this.kinds.get(cardAcc!.kind);
    if (!cardKind?.ifaces.some((x) => x.name === 'privacy.cards')) {
      fail('invalid', `${cardAcc!.label} (${cardAcc!.kind}) does not offer privacy.cards`, 400);
    }
    this.checkCanReadPrivacy(c, cardAccountId);

    const waitSec = i.waitSec === undefined ? DEFAULT_WAIT_SEC : Number(i.waitSec);
    if (!Number.isInteger(waitSec) || waitSec < 5 || waitSec > MAX_WAIT_SEC) {
      fail('invalid', `waitSec must be an integer between 5 and ${MAX_WAIT_SEC}`, 400);
    }
    if (!this.approvers.approvalKeys().length) {
      fail('offline', 'no paired approver device with an approval key is available', 503);
    }

    // 1. Check target tab URL & source card metadata (no PAN/CVV yet).
    const tabArg = i.tabId !== undefined ? { tabId: i.tabId } : {};
    const tab = await this.execAccount<BrowserAfter>(c.account.id, 'browser._challenge', tabArg, 30_000);
    if (!tab.url || !/^https?:\/\//.test(tab.url)) {
      fail('invalid', `target tab URL "${tab.url}" is not an http(s) page`, 400);
    }
    const listRes = await this.execAccount<{ cards: PrivacyCard[] }>(cardAccountId, 'privacy.cards.list', {}, 60_000);
    const card = (listRes.cards ?? []).find((x) => x.id === cardId);
    if (!card) fail('invalid', `no card ${cardId} on ${cardAcc!.label}`, 404);
    if (card.state !== 'OPEN') fail('invalid', `card "${card.memo}" (${card.id}) is ${card.state}, not OPEN`, 409);

    // 2. Ask paired approver devices to sign `dither-fillcard-v1`.
    const lastFour = card.lastFour && /^[0-9]{4}$/.test(card.lastFour) ? card.lastFour : 'unknown';
    const payload = fillCardPayload({
      app: c.app.id === PAGE_APP.id ? 'app_page' : c.app.id,
      browserAccount: c.account.id,
      url: tab.url,
      cardAccount: cardAccountId,
      cardId,
      lastFour,
    });
    const reason = cleanLine(i.reason, 300);
    const title = cleanTitle(`Fill card ••••${lastFour} into ${c.account.label}`);
    const limitLine =
      card.spendLimit !== null && card.spendLimitDuration
        ? formatCardLimit(card.spendLimit, card.spendLimitDuration as any)
        : 'no limit';
    const bodyLines = [
      `Target: ${c.account.label} (${c.account.kind})`,
      `URL: ${tab.url}`,
      `Memo: ${card.memo || '(unnamed)'}`,
      `Card: ••••${lastFour} (${card.type})`,
      `Limit: ${limitLine}`,
      `App: ${c.app.name}`,
    ];
    if (reason) bodyLines.push(`Reason: ${reason}`);
    const body = bodyLines.join('\n');

    const id = newApprovalId();
    const created = this.now();
    const ask = askText({
      id,
      kind: 'fillcard',
      asker: 'accounts',
      created,
      expires: created + waitSec * 1000,
      payloadSha256: sha256hex(payload),
      displaySha256: displayHash(title, body),
    });
    const display: Display = {
      kind: 'fillcard',
      asker: 'accounts',
      title,
      body,
      payload,
      urgency: 'high',
      actions: [
        { id: 'approve', label: 'Fill card', needs: 'signed' },
        { id: 'deny', label: 'Deny', needs: 'any' },
      ],
    };

    const outcome = await this.approvals.askAndWait(ask, display);
    if (outcome.kind === 'ended') {
      if (outcome.outcome === 'denied') {
        fail('denied', outcome.message ? `denied: ${outcome.message}` : 'card-fill approval was denied', 403);
      }
      fail('denied', outcome.outcome === 'expired' ? 'card-fill approval timed out' : 'card-fill approval was cancelled', 408);
    }
    const ans = outcome.answer;
    if (!ans.ok || ans.action !== 'approve' || !ans.statement || !ans.signature) {
      fail('denied', ans.ok && ans.message ? `denied: ${ans.message}` : 'card-fill approval was denied on device', 403);
    }
    const signed = { statement: ans.statement, payload, signature: ans.signature };
    const allowedKeys = this.approvers.approvalKeys();
    const verified = await verifyFillCardApproval(
      signed,
      allowedKeys,
      {
        app: c.app.id === PAGE_APP.id ? 'app_page' : c.app.id,
        browserAccount: c.account.id,
        url: tab.url,
        cardAccount: cardAccountId,
        cardId,
        lastFour,
      },
      this.now(),
    );
    if (!verified.ok) fail('denied', verified.error, 403);
    this.consumeApproval(verified.statement.id, verified.statement.expires);

    // 3. Reveal card secret from Privacy extractor (which independently verifies the phone's `dither-fillcard-v1` signature!).
    const rev = await this.execAccount<{ secret: PrivacyCardSecret }>(
      cardAccountId,
      'privacy.cards.reveal',
      { cardId, approval: signed },
      60_000,
    );
    const sec = rev?.secret;
    if (!sec?.pan || !sec?.cvv || !sec?.expMonth || !sec?.expYear) {
      fail('failed', 'Privacy extractor did not return card details', 502);
    }
    const mm = sec.expMonth.padStart(2, '0');
    const yy = sec.expYear.slice(-2);
    const exp = i.expFormat === 'MM/YYYY' ? `${mm}/${sec.expYear}` : i.expFormat === 'MM/YY' ? `${mm}/${yy}` : `${mm}${yy}`;

    // 4. Send secret directly to target browser's OS-level typing (TOCTOU checks `expectedUrl`), never returning it to caller.
    const typed = await this.execAccount<BrowserAfter & { filled: ('pan' | 'exp' | 'cvv')[] }>(
      c.account.id,
      'browser._typeCard',
      {
        tabId: tab.tabId,
        expectedUrl: tab.url,
        pan: sec.pan,
        exp,
        cvv: sec.cvv,
        ...(typeof i.panRef === 'string' ? { panRef: i.panRef } : {}),
        ...(typeof i.expRef === 'string' ? { expRef: i.expRef } : {}),
        ...(typeof i.cvvRef === 'string' ? { cvvRef: i.cvvRef } : {}),
        ...(typeof i.focusRef === 'string' ? { focusRef: i.focusRef } : {}),
        ...(i.focusFrame === true ? { focusFrame: true } : {}),
      },
      60_000,
    );

    return {
      tabId: typed.tabId,
      url: typed.url,
      title: typed.title,
      cardId: card.id,
      lastFour: card.lastFour,
      memo: card.memo,
      filled: typed.filled,
      approvedBy: verified.device.name,
      challenge: typed.challenge,
    };
  }

  private async fillEmailCode(c: Call): Promise<BrowserFillEmailCodeResult> {
    const i = c.input;
    const mailAccountId = String(i.mailAccount ?? '');
    if (!mailAccountId) fail('invalid', 'mailAccount is required', 400);

    const mailAcc = this.store.account(mailAccountId);
    if (!mailAcc || !mailAcc.enabled) fail('invalid', `no enabled mail account ${mailAccountId}`, 404);
    const mailKind = this.kinds.get(mailAcc!.kind);
    if (!mailKind?.ifaces.some((x) => x.name === 'mail')) {
      fail('invalid', `${mailAcc!.label} (${mailAcc!.kind}) does not offer mail`, 400);
    }

    const ref = i.ref === undefined ? undefined : String(i.ref);
    if (ref !== undefined && !/^e\d+$/.test(ref)) fail('invalid', 'ref must be one browser.read gave (e1, e2…)', 400);
    const submitRef = i.submitRef === undefined ? undefined : String(i.submitRef);
    if (submitRef !== undefined && !/^e\d+$/.test(submitRef)) fail('invalid', 'submitRef must be one browser.read gave (e1, e2…)', 400);

    const sinceSec = i.sinceSec === undefined ? DEFAULT_EMAIL_SINCE_SEC : Number(i.sinceSec);
    if (!Number.isInteger(sinceSec) || sinceSec < 10 || sinceSec > MAX_EMAIL_SINCE_SEC) {
      fail('invalid', `sinceSec must be an integer between 10 and ${MAX_EMAIL_SINCE_SEC}`, 400);
    }
    const waitSec = i.waitSec === undefined ? EMAIL_CODE_WAIT_SEC : Number(i.waitSec);
    if (!Number.isInteger(waitSec) || waitSec < 5 || waitSec > PRESS_WAIT_SEC) {
      fail('invalid', `waitSec must be an integer between 5 and ${PRESS_WAIT_SEC}`, 400);
    }
    if (!this.approvers.approvalKeys().length) {
      fail('offline', 'no paired approver device with an approval key is available', 503);
    }

    // 1. Inspect target tab URL (and refs, if named) before touching email.
    const tabArg = i.tabId !== undefined ? { tabId: i.tabId } : {};
    const tab = await this.execAccount<BrowserAfter>(c.account.id, 'browser._challenge', tabArg, 30_000);
    if (!tab.url || !/^https?:\/\/[\x21-\x7e]{1,512}$/.test(tab.url)) {
      fail('invalid', `target tab URL "${tab.url}" is not an eligible http(s) page`, 400);
    }
    if (ref) {
      const targetEl = await this.execAccount<{ guarded: boolean }>(c.account.id, 'browser._inspectRef', { tabId: tab.tabId, ref }, 30_000);
      if (targetEl.guarded) fail('denied', 'ref points to a guarded element; refusing to click it via fillEmailCode', 403);
    }
    let submitLabel: string | null = null;
    if (submitRef) {
      const subEl = await this.execAccount<{ name: string; tag: string; guarded: boolean }>(c.account.id, 'browser._inspectRef', { tabId: tab.tabId, ref: submitRef }, 30_000);
      if (subEl.guarded) fail('denied', 'submitRef points to a guarded button; use browser.confirmPress instead', 403);
      submitLabel = cleanLine(subEl.name || subEl.tag || submitRef, 80) || submitRef;
    }

    // 2. Find the newest matching recent email by metadata only (no body fetched until phone signs).
    const mbRes = await this.execAccount<{ mailboxes: Mailbox[] }>(mailAccountId, 'mail.mailboxes', {}, 60_000);
    const mailboxes = mbRes?.mailboxes ?? [];
    const inbox = mailboxes.find((m) => m.role === 'inbox') ?? mailboxes.find((m) => m.name.toLowerCase() === 'inbox') ?? mailboxes[0];
    if (!inbox) fail('failed', `no inbox found on ${mailAcc!.label}`, 404);

    const cutoff = this.now() - sinceSec * 1000;
    const listRes = await this.execAccount<{ messages: MailSummary[] }>(
      mailAccountId,
      'mail.list',
      { mailboxId: inbox.id, limit: 30, since: cutoff },
      60_000,
    );
    const senderFilter = cleanLine(i.sender, 200).toLowerCase();
    const subjectFilter = cleanLine(i.subject, 200).toLowerCase();
    const targetDomain = registrableDomain(new URL(tab.url).hostname);

    const candidates = (listRes?.messages ?? [])
      .filter((m) => {
        const ts = m.receivedAt || m.date || 0;
        if (ts < cutoff) return false;
        const froms = m.from ?? [];
        if (senderFilter) {
          const hit = froms.some(
            (a) => (a.email ?? '').toLowerCase().includes(senderFilter) || (a.name ?? '').toLowerCase().includes(senderFilter),
          );
          if (!hit) return false;
        } else {
          if (!targetDomain) return false;
          const hit = froms.some((a) => registrableDomain(a.email ?? '') === targetDomain);
          if (!hit) return false;
        }
        if (subjectFilter && !(m.subject ?? '').toLowerCase().includes(subjectFilter)) return false;
        return typeof m.id === 'string' && /^[\x21-\x7e]{1,256}$/.test(m.id);
      })
      .sort((a, b) => (b.receivedAt || b.date || 0) - (a.receivedAt || a.date || 0));

    const match = candidates[0];
    if (!match) {
      fail('failed', `no matching recent email found in ${mailAcc!.label} within the last ${sinceSec}s`, 404);
    }

    const fromRaw = (match.from?.[0]?.email ?? '').trim().toLowerCase();
    const senderField = fromRaw && /^[\x21-\x7e]{1,254}$/.test(fromRaw) ? fromRaw : 'unknown';
    const subjectLine = cleanLine(match.subject, 200) || '(no subject)';
    const receivedAt = match.receivedAt || match.date || this.now();
    const ageSec = Math.max(0, Math.round((this.now() - receivedAt) / 1000));
    const domainMatch = fromRaw ? domainMatchesHost(fromRaw, tab.url) : false;

    // 3. Ask paired phone approver devices to sign `dither-fillcode-v1`.
    const appId = c.app.id === PAGE_APP.id ? 'app_page' : c.app.id;
    const payload = fillEmailCodePayload({
      app: appId,
      browserAccount: c.account.id,
      url: tab.url,
      mailAccount: mailAccountId,
      messageId: match.id,
      sender: senderField,
    });
    const reason = cleanLine(i.reason, 300);
    const title = cleanTitle(`Fill email code into ${c.account.label}`);
    const bodyLines = [
      `Target: ${c.account.label} (${c.account.kind})`,
      `URL: ${tab.url}`,
      `Mail: ${mailAcc!.label} (${mailAcc!.kind})`,
      `From: ${senderField}`,
      `Subject: ${subjectLine}`,
      `Received: ${ageSec}s ago`,
      `App: ${c.app.name}`,
    ];
    if (!domainMatch) bodyLines.push(`WARNING: sender domain differs from target site (${new URL(tab.url).hostname})`);
    if (submitLabel) bodyLines.push(`Submit: click "${submitLabel}"`);
    else if (i.enter === true) bodyLines.push('Submit: press Enter');
    if (reason) bodyLines.push(`Reason: ${reason}`);
    const body = bodyLines.join('\n');

    const id = newApprovalId();
    const created = this.now();
    const ask = askText({
      id,
      kind: 'policy',
      asker: 'accounts',
      created,
      expires: created + waitSec * 1000,
      payloadSha256: sha256hex(payload),
      displaySha256: displayHash(title, body),
    });
    const display: Display = {
      kind: 'policy',
      asker: 'accounts',
      title,
      body,
      payload,
      urgency: 'high',
      actions: [
        { id: 'approve', label: 'Fill code', needs: 'signed' },
        { id: 'deny', label: 'Deny', needs: 'any' },
      ],
    };

    const outcome = await this.approvals.askAndWait(ask, display);
    if (outcome.kind === 'ended') {
      if (outcome.outcome === 'denied') {
        fail('denied', outcome.message ? `denied: ${outcome.message}` : 'email-code fill was denied', 403);
      }
      fail('denied', outcome.outcome === 'expired' ? 'email-code fill timed out' : 'email-code fill was cancelled', 408);
    }
    const ans = outcome.answer;
    if (!ans.ok || ans.action !== 'approve' || !ans.statement || !ans.signature) {
      fail('denied', ans.ok && ans.message ? `denied: ${ans.message}` : 'email-code fill was denied on device', 403);
    }
    const allowedKeys = this.approvers.approvalKeys();
    const verified = await verifyFillEmailCodeApproval(
      { statement: ans.statement, payload, signature: ans.signature },
      allowedKeys,
      {
        app: appId,
        browserAccount: c.account.id,
        url: tab.url,
        mailAccount: mailAccountId,
        messageId: match.id,
        sender: senderField,
      },
      this.now(),
    );
    if (!verified.ok) fail('denied', verified.error, 403);
    this.consumeApproval(verified.statement.id, verified.statement.expires);

    // 4. Fetch the approved email body, extract one unambiguous verification code, and type it directly into the browser.
    const full = await this.execAccount<MailMessage>(mailAccountId, 'mail.get', { id: match.id }, 60_000);
    const extracted = extractVerificationCode({
      subject: full?.subject ?? match.subject ?? '',
      text: full?.text ?? null,
      html: full?.html ?? null,
    });
    if (!extracted.ok) {
      fail(
        'failed',
        extracted.reason === 'ambiguous'
          ? `multiple candidate verification codes (${extracted.count}) found in the approved email; aborting`
          : 'could not find a verification code in the approved email',
        422,
      );
    }

    const typed = await this.execAccount<BrowserAfter>(
      c.account.id,
      'browser._typeSecret',
      {
        tabId: tab.tabId,
        expectedUrl: tab.url,
        value: extracted.code,
        ...(ref ? { ref } : {}),
        ...(i.clear === true ? { clear: true } : {}),
        ...(submitRef ? { submitRef } : i.enter === true ? { enter: true } : {}),
      },
      75_000,
    );

    return {
      tabId: typed.tabId,
      url: typed.url,
      title: typed.title,
      challenge: typed.challenge,
      mailAccount: mailAccountId,
      messageId: match.id,
      from: senderField,
      subject: subjectLine,
      receivedAt,
      codeLength: extracted.code.length,
      submitted: Boolean(submitRef || i.enter === true),
      approvedBy: verified.device.name,
    };
  }

  private async confirmPress(c: Call): Promise<BrowserConfirmPressResult> {
    const i = c.input;
    const ref = String(i.ref ?? '');
    if (!/^e\d+$/.test(ref)) fail('invalid', 'ref must be one browser.read gave (e1, e2…)', 400);
    const waitSec = i.waitSec === undefined ? PRESS_WAIT_SEC : Number(i.waitSec);
    if (!Number.isInteger(waitSec) || waitSec < 5 || waitSec > PRESS_WAIT_SEC) {
      fail('invalid', `waitSec must be an integer between 5 and ${PRESS_WAIT_SEC}`, 400);
    }
    if (!this.approvers.approvalKeys().length) {
      fail('offline', 'no paired approver device with an approval key is available', 503);
    }

    const tabArg = i.tabId !== undefined ? { tabId: i.tabId } : {};
    const inspected = await this.execAccount<{ tabId: number; url: string; title: string; name: string; tag: string; guarded: boolean }>(
      c.account.id,
      'browser._inspectRef',
      { ...tabArg, ref },
      30_000,
    );
    if (!inspected.url || !/^https?:\/\//.test(inspected.url)) {
      fail('invalid', `target tab URL "${inspected.url}" is not an http(s) page`, 400);
    }
    const button = cleanAscii(inspected.name || inspected.tag || ref, 120) || ref;

    // Grab automatically redacted screenshot and bind its SHA-256 into the signed payload.
    const shot = await this.execAccount<{ tabId: number; mime: 'image/png'; base64: string; redactedCount: number }>(
      c.account.id,
      'browser.shot',
      { tabId: inspected.tabId },
      60_000,
    );
    if (!shot.base64 || shot.base64.length > MAX_IMAGE_BASE64) fail('invalid', 'Cannot show the full preview. Reduce the browser window size and request approval again.', 413);
    const pngBytes = Buffer.from(shot.base64, 'base64');
    const shotSha256 = sha256hex(pngBytes);

    const appId = c.app.id === PAGE_APP.id ? 'app_page' : c.app.id;
    const payload = pressPayload({
      app: appId,
      account: c.account.id,
      url: inspected.url,
      button,
      shotSha256,
    });
    const reason = cleanLine(i.reason, 300);
    const title = cleanTitle(`Press "${button}" on ${c.account.label}`);
    const bodyLines = [
      `Account: ${c.account.label} (${c.account.kind})`,
      `URL: ${inspected.url}`,
      `Button: ${button} (${inspected.tag})`,
      `App: ${c.app.name}`,
      `Screenshot SHA-256: ${shotSha256}`,
    ];
    if (reason) bodyLines.push(`Reason: ${reason}`);
    const body = bodyLines.join('\n');

    const id = newApprovalId();
    const created = this.now();
    const ask = askText({
      id,
      kind: 'press',
      asker: 'accounts',
      created,
      expires: created + waitSec * 1000,
      payloadSha256: sha256hex(payload),
      displaySha256: displayHash(title, body),
    });
    const display: Display = {
      kind: 'press',
      asker: 'accounts',
      title,
      body,
      payload,
      urgency: 'high',
      actions: [
        { id: 'approve', label: 'Press button', needs: 'signed' },
        { id: 'deny', label: 'Deny', needs: 'any' },
      ],
      image: { mime: 'image/png', base64: shot.base64 },
    };

    const requirePhone = i.requirePhone === true;
    const outcome = await this.approvals.askAndWait(ask, display, { requirePhone });
    if (outcome.kind === 'ended') {
      if (outcome.outcome === 'denied') {
        fail('denied', outcome.message ? `denied: ${outcome.message}` : 'button press was denied', 403);
      }
      fail('denied', outcome.outcome === 'expired' ? 'press approval timed out' : 'press approval was cancelled', 408);
    }
    const ans = outcome.answer;
    if (!ans.ok || ans.action !== 'approve' || !ans.statement || !ans.signature) {
      fail('denied', ans.ok && ans.message ? `denied: ${ans.message}` : 'button press was denied on device', 403);
    }
    const allowedKeys = requirePhone ? this.approvers.approvalKeys().filter((k) => k.kind === 'phone') : this.approvers.approvalKeys();
    const verified = await verifyPressApproval(
      { statement: ans.statement, payload, signature: ans.signature },
      allowedKeys,
      { app: appId, account: c.account.id, url: inspected.url, button, shotSha256 },
      this.now(),
    );
    if (!verified.ok) fail('denied', verified.error, 403);
    this.consumeApproval(verified.statement.id, verified.statement.expires);

    // A total or destination can change without changing the URL or the button.
    const current = await this.execAccount<{ base64: string }>(c.account.id, 'browser.shot', { tabId: inspected.tabId }, 60_000);
    if (sha256hex(Buffer.from(current.base64, 'base64')) !== shotSha256) fail('denied', 'The page changed after the preview. Review it again before pressing.', 409);
    if (this.now() >= verified.statement.expires || !this.approvers.approvalKeys().some((k) => k.id === verified.device.id && k.approvalKey === verified.device.approvalKey))
      fail('denied', 'The approval expired or the signer changed. Review the page again.', 403);
    // Re-verify URL and button label on the extractor before clicking.
    const after = await this.execAccount<BrowserAfter>(
      c.account.id,
      'browser._pressVerified',
      { tabId: inspected.tabId, ref, expectedUrl: inspected.url, expectedName: inspected.name },
      75_000,
    );
    return { ...after, button, shotSha256, approvedBy: verified.device.name };
  }

  private async waitClear(c: Call): Promise<BrowserWaitClearResult> {
    const i = c.input;
    const timeoutSec = i.timeoutSec === undefined ? DEFAULT_WAIT_SEC : Number(i.timeoutSec);
    if (!Number.isInteger(timeoutSec) || timeoutSec < 5 || timeoutSec > MAX_WAIT_SEC) {
      fail('invalid', `timeoutSec must be an integer between 5 and ${MAX_WAIT_SEC}`, 400);
    }
    const tabArg = i.tabId !== undefined ? { tabId: i.tabId } : {};
    let state = await this.execAccount<BrowserAfter>(c.account.id, 'browser._challenge', tabArg, 30_000);
    if (!state.challenge) {
      return { tabId: state.tabId, cleared: true, url: state.url, title: state.title, challenge: null };
    }

    const notify = i.notify !== false;
    let alertId: string | null = null;
    let cancelledByPhone = false;
    const ac = new AbortController();

    if (notify && this.approvers.approvalKeys().length > 0) {
      alertId = newApprovalId();
      const created = this.now();
      const reason = cleanLine(i.reason, 300);
      const title = cleanTitle(`Clear ${state.challenge} on ${c.account.label}`);
      const liveUrl = /^https?:\/\/(localhost|127\.[\d.]+|\[::1\])(:\d+)?$/.test(this.opts.publicUrl)
        ? null
        : `${this.opts.publicUrl.replace(/\/$/, '')}/#accounts/${c.account.id}`;
      const bodyLines = [
        `Account: ${c.account.label} (${c.account.kind})`,
        `Challenge: ${state.challenge}`,
        `URL: ${state.url}`,
        ...(liveUrl ? [`Live view: ${liveUrl}`] : []),
        ...(reason ? [`Reason: ${reason}`] : []),
      ];
      const body = bodyLines.join('\n');
      const ask = askText({
        id: alertId,
        kind: 'alert',
        asker: 'accounts',
        created,
        expires: created + timeoutSec * 1000,
        payloadSha256: sha256hex(''),
        displaySha256: displayHash(title, body),
      });
      const display: Display = {
        kind: 'alert',
        asker: 'accounts',
        title,
        body,
        payload: '',
        urgency: 'high',
        actions: [
          { id: 'done', label: 'Cleared', needs: 'any' },
          { id: 'deny', label: 'Cancel', needs: 'any' },
        ],
      };
      void this.approvals
        .askAndWait(ask, display, { signal: ac.signal })
        .then((o) => {
          if (o.kind === 'answer' && o.answer.ok && o.answer.action === 'deny') {
            cancelledByPhone = true;
          }
        })
        .catch(() => {});
    }

    const pollMs = this.opts.pollMs ?? DEFAULT_POLL_MS;
    const deadline = this.now() + timeoutSec * 1000;
    try {
      while (this.now() < deadline && !cancelledByPhone) {
        await Bun.sleep(Math.min(pollMs, Math.max(10, deadline - this.now())));
        if (cancelledByPhone) break;
        state = await this.execAccount<BrowserAfter>(c.account.id, 'browser._challenge', { tabId: state.tabId }, 30_000);
        if (!state.challenge) {
          return { tabId: state.tabId, cleared: true, url: state.url, title: state.title, challenge: null };
        }
      }
      return { tabId: state.tabId, cleared: false, url: state.url, title: state.title, challenge: state.challenge };
    } finally {
      if (alertId) ac.abort();
    }
  }
}
