/** The laptop chooses these before contacting the manager. An item reference is a digest, never a vault search. */
import { askText, displayHash, type Display, ID_RE, sha256hex } from './statement.ts';

export interface Login {
  id: string;
  account: string;
  origin: string;
  item: string;
  signer: string;
  /** Set only by the laptop when waiting for a request from a specific registered app. */
  app?: string;
}

export interface Destination {
  tabId: number;
  publicKey: string;
  created: number;
}

export const LIFETIME = 60_000;
export const LISTEN_MS = 5 * 60_000;
export const isOrigin = (s: string) => {
  try {
    return typeof s === 'string' && s.length <= 270 && new URL(s).origin === s && s.startsWith('https://');
  } catch {
    return false;
  }
};

export function validLogin(r: Login): boolean {
  return !!r && typeof r.id === 'string' && ID_RE.test(r.id) && typeof r.account === 'string' && /^[\w-]{4,64}$/.test(r.account)
    && (r.app === undefined || (typeof r.app === 'string' && /^app_[\w-]{16}$/.test(r.app)))
    && isOrigin(r.origin) && typeof r.item === 'string' && /^[a-f0-9]{64}$/.test(r.item)
    && typeof r.signer === 'string' && /^(?:[a-f0-9]{2}:){7}[a-f0-9]{2}$/.test(r.signer);
}

/** Independently reconstructed on the laptop. The per-document public key never needs to appear in chat. */
export function loginAsk(r: Login, d: Destination) {
  if (!validLogin(r) || !Number.isSafeInteger(d.tabId) || d.tabId < 1 || !Number.isSafeInteger(d.created)
    || typeof d.publicKey !== 'string' || !/^[A-Za-z0-9+/]{392}$/.test(d.publicKey)) throw new Error('Invalid login destination');
  const kind = 'bitwarden';
  const asker = 'accounts';
  const title = 'Fill a Bitwarden login once';
  const body = [
    r.origin,
    ...(r.app ? [`Requested by app ${r.app}`] : []),
    `Account ${r.account} · tab ${d.tabId}`,
    `Item fingerprint ${r.item.slice(0, 16)} · request ${r.id.slice(4, 12)}`,
    'This site will receive your username and password. Finish signing in yourself in the live view.',
  ].join('\n');
  const payload = [
    'dither-bitwarden-v1', `account ${r.account}`, `origin ${r.origin}`, `tab ${d.tabId}`,
    ...(r.app ? [`app ${r.app}`] : []),
    `item-sha256 ${r.item}`, `signer ${r.signer}`, `document-key-sha256 ${sha256hex(d.publicKey)}`, '',
  ].join('\n');
  const display: Display = { kind, asker, title, body, payload, urgency: 'normal', actions: [
    { id: 'fill', label: 'Fill once', needs: 'signed' }, { id: 'deny', label: 'Deny', needs: 'any' },
  ] };
  const ask = askText({ kind, asker, id: r.id, created: d.created, expires: d.created + LIFETIME,
    payloadSha256: sha256hex(payload), displaySha256: displayHash(title, body) });
  return { ask, display };
}
