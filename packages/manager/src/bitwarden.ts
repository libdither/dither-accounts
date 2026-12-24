/** The laptop chooses the login. Apps can request a fill but never participate in the proof or ciphertext exchange. */
import { LIFETIME, LISTEN_MS, type Login, loginAsk, validLogin } from '../../approval/src/bitwarden.ts';
import type { Approvals } from './approvals.ts';
import type { Row, Store } from './db.ts';

type Request = { tabId: number; complete: (filled: boolean) => void };
type Listener = { app: string; expires: number; start: (request: Request | null) => void };
type Pending = { account: string; app?: string; device: string; key: string; expires: number; request?: Request };

export class BitwardenLogins {
  private waiting = new Map<string, Listener>();
  private pending = new Map<string, Pending>();
  constructor(
    private store: Store,
    private approvals: Approvals,
    private command: (account: string, op: string, input: Record<string, unknown>) => Promise<unknown>,
    private canWrite: (account: Row, app: string) => boolean,
  ) {}

  private enabled({ account, app }: Pick<Login, 'account' | 'app'>) {
    const a = this.store.account(account);
    return a?.kind === 'site' && !!a.enabled && (!app || this.canWrite(a, app));
  }

  /** The private CLI waits at most once. No queued app requests survive a missing or disconnected helper. */
  async listen(r: Login, signal: AbortSignal) {
    if (!validLogin(r) || !r.app || signal.aborted || !this.enabled(r) || this.waiting.has(r.account)) return null;
    const { account, app } = r;
    const request = await new Promise<Request | null>((resolve) => {
      // Consume synchronously. A second app call cannot join an approval already in flight.
      const start = (request: Request | null) => {
        this.waiting.delete(account);
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        resolve(request);
      };
      const stop = () => start(null);
      const timer = setTimeout(stop, LISTEN_MS).unref();
      signal.addEventListener('abort', stop, { once: true });
      this.waiting.set(account, { app, expires: Date.now() + LISTEN_MS, start });
    });
    if (!request) return signal.aborted ? null : { idle: true };
    try {
      const proof = await this.prepare(r, signal, request);
      if (!proof) request.complete(false);
      return proof;
    } catch (e) {
      request.complete(false);
      throw e;
    }
  }

  request(account: string, app: string, tabId: number): Promise<boolean> {
    const listener = this.waiting.get(account);
    if (!listener || listener.app !== app || Date.now() >= listener.expires || !this.enabled({ account, app })) return Promise.resolve(false);
    return new Promise((complete) => listener.start({ tabId, complete }));
  }

  async prepare(r: Login, signal: AbortSignal, request?: Request) {
    if (!validLogin(r) || !!r.app !== !!request || signal.aborted || !this.enabled(r) || this.store.one('SELECT 1 FROM approval WHERE id = ?', r.id)) return null;
    const desk = this.approvals.devices().find((d) => d.online && d.kind === 'desk' && d.fingerprint === r.signer);
    if (!desk?.approvalKey) return null;
    const created = Date.now();
    const expires = created + LIFETIME;
    const { tabId, publicKey } = await this.command(r.account, 'login.prepare', {
      id: r.id, origin: r.origin, expires, ...(request ? { tabId: request.tabId } : {}),
    }) as { tabId: number; publicKey: string };
    if ((request && request.tabId !== tabId) || !this.enabled(r) || Date.now() >= expires) return null;
    const destination = { tabId, publicKey, created };
    const { ask, display } = loginAsk(r, destination);
    const result = await this.approvals.askAndWait(ask, display, { signal, onlyDesk: desk.id });
    if (result.kind !== 'answer' || !result.answer.ok || result.answer.action !== 'fill' || signal.aborted || Date.now() >= expires) return null;
    const { device, statement, signature } = result.answer;
    if (desk.id !== device || !statement?.startsWith(ask) || !signature || !this.enabled(r)) return null;
    this.pending.set(r.id, { account: r.account, app: r.app, device, key: desk.approvalKey, expires, request });
    setTimeout(() => this.cancel(r.id), expires - Date.now()).unref();
    return { destination, statement, signature, approvalKey: desk.approvalKey };
  }

  cancel(id: string) {
    const p = this.pending.get(id);
    this.pending.delete(id);
    p?.request?.complete(false);
  }

  async finish({ id, wrapped, iv, ciphertext }: Record<string, string>) {
    const p = this.pending.get(id);
    if (!p) return null;
    this.pending.delete(id); // Consume even on a malformed answer, transport failure or page change.
    let filled = false;
    try {
      if (Date.now() >= p.expires || !this.enabled(p)
        || !this.approvals.devices().some((d) => d.id === p.device && d.kind === 'desk' && d.approvalKey === p.key)) return null;
      if (typeof wrapped !== 'string' || !/^[A-Za-z0-9+/]{342}==$/.test(wrapped)
        || typeof iv !== 'string' || !/^[A-Za-z0-9+/]{16}$/.test(iv)
        || typeof ciphertext !== 'string' || !/^[A-Za-z0-9+/]{24,16384}={0,2}$/.test(ciphertext)) return null;
      filled = await this.command(p.account, 'login.fill', { id, wrapped, iv, ciphertext }) === true;
      return filled ? { filled: true } : null;
    } finally {
      p.request?.complete(filled);
    }
  }
}
