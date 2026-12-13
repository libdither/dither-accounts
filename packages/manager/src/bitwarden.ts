/** Two CLI-only calls. The manager routes a signed challenge and an encrypted answer, never a vault session. */
import { LIFETIME, type Login, loginAsk, validLogin } from '../../approval/src/bitwarden.ts';
import type { Approvals } from './approvals.ts';
import type { Store } from './db.ts';

type Pending = { account: string; device: string; key: string; expires: number };

export class BitwardenLogins {
  private pending = new Map<string, Pending>();
  constructor(
    private store: Store,
    private approvals: Approvals,
    private command: (account: string, op: string, input: Record<string, unknown>) => Promise<unknown>,
  ) {}

  private enabled(id: string) {
    const a = this.store.account(id);
    return a?.kind === 'site' && !!a.enabled;
  }

  async prepare(r: Login, signal: AbortSignal) {
    if (!validLogin(r) || !this.enabled(r.account) || this.store.one('SELECT 1 FROM approval WHERE id = ?', r.id)) return null;
    const desk = this.approvals.devices().find((d) => d.online && d.kind === 'desk' && d.fingerprint === r.signer);
    if (!desk?.approvalKey) return null;
    const created = Date.now();
    const expires = created + LIFETIME;
    const { tabId, publicKey } = await this.command(r.account, 'login.prepare', { id: r.id, origin: r.origin, expires }) as { tabId: number; publicKey: string };
    const destination = { tabId, publicKey, created };
    const { ask, display } = loginAsk(r, destination);
    const result = await this.approvals.askAndWait(ask, display, { signal, onlyDesk: desk.id });
    if (result.kind !== 'answer' || !result.answer.ok || result.answer.action !== 'fill' || signal.aborted || Date.now() >= expires) return null;
    const { device, statement, signature } = result.answer;
    if (desk.id !== device || !statement?.startsWith(ask) || !signature || !this.enabled(r.account)) return null;
    this.pending.set(r.id, { account: r.account, device, key: desk.approvalKey, expires });
    setTimeout(() => this.pending.delete(r.id), expires - Date.now()).unref();
    return { destination, statement, signature, approvalKey: desk.approvalKey };
  }

  async finish({ id, wrapped, iv, ciphertext }: Record<string, string>) {
    const p = this.pending.get(id);
    if (!p) return null;
    this.pending.delete(id); // Consume even on a malformed answer, transport failure or page change.
    if (Date.now() >= p.expires || !this.enabled(p.account)
      || !this.approvals.devices().some((d) => d.id === p.device && d.kind === 'desk' && d.approvalKey === p.key)) return null;
    if (typeof wrapped !== 'string' || !/^[A-Za-z0-9+/]{342}==$/.test(wrapped)
      || typeof iv !== 'string' || !/^[A-Za-z0-9+/]{16}$/.test(iv)
      || typeof ciphertext !== 'string' || !/^[A-Za-z0-9+/]{24,16384}={0,2}$/.test(ciphertext)) return null;
    const filled = await this.command(p.account, 'login.fill', { id, wrapped, iv, ciphertext });
    return filled === true ? { filled: true } : null;
  }
}
