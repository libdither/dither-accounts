/**
 * Owner-run on the laptop. Bundle with bun build --target=bun. See docs/bitwarden.md.
 * Only bw receives the fresh session. No subprocess output is forwarded.
 */
import { b64u, fingerprint, parseStatement, sha256hex, verifySignature } from '@dither-accounts/approval';
import { type Destination, LIFETIME, LISTEN_MS, type Login, loginAsk, validLogin } from '../packages/approval/src/bitwarden.ts';

type Proof = { destination: Destination; approvalKey: string; statement: string; signature: string };

export async function approved(r: Login, proof: Proof, now = Date.now()) {
  try {
    const { destination, approvalKey, statement, signature } = proof;
    const { ask } = loginAsk(r, destination);
    const parsed = parseStatement(statement);
    return typeof parsed !== 'string' && statement.startsWith(ask) && parsed.action === 'fill'
      && parsed.created <= now + 5000 && parsed.expires > now && parsed.signed <= now + 5000
      && parsed.signed >= parsed.created - 5000 && parsed.signed < parsed.expires
      && fingerprint(approvalKey) === r.signer && await verifySignature(approvalKey, statement, signature);
  } catch {
    return false;
  }
}

/** Never search by URL or name. Refuse trash, reprompts, hidden passwords and special URI matching policies. */
export function credentials(item: any, uuid: string, origin: string) {
  const allowed = item?.type === 1 && item.id === uuid && !item.deletedDate && !item.reprompt && item.viewPassword !== false
    && Array.isArray(item.login?.uris) && item.login.uris.some((entry: any) => {
      try {
        if (typeof entry?.uri !== 'string' || ![null, undefined, 0, 1].includes(entry.match)) return false;
        const u = new URL(entry.uri);
        return u.protocol === 'https:' && !u.username && !u.password && u.origin === origin;
      } catch {
        return false;
      }
    });
  const { username, password } = item?.login ?? {};
  if (!allowed || ![username, password].every((s) => typeof s === 'string' && s && !/[\r\n]/.test(s))) throw new Error('Ineligible login');
  return { username, password };
}

export async function seal(id: string, publicKey: string, login: ReturnType<typeof credentials>) {
  const label = Buffer.from(id);
  const rsa = await crypto.subtle.importKey('spki', Buffer.from(publicKey, 'base64'), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const wrapped = await crypto.subtle.encrypt({ name: 'RSA-OAEP', label }, rsa, raw);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: label }, aes, Buffer.from(JSON.stringify(login)));
  return { id, wrapped: Buffer.from(wrapped).toString('base64'), iv: Buffer.from(iv).toString('base64'), ciphertext: Buffer.from(ciphertext).toString('base64') };
}

async function main() {
  const [account, origin, uuid, signer, ...args] = process.argv.slice(2);
  const serve = args[0] === '--serve';
  const waiting = serve || args[0] === '--for-app';
  const [separator, ...transport] = args.slice(serve ? 3 : waiting ? 2 : 0);
  const fresh = (): Login => ({
    id: 'apv_' + b64u(crypto.getRandomValues(new Uint8Array(16))),
    account, origin, item: sha256hex(uuid ?? ''), signer, app: waiting ? args[1] : undefined,
  });
  let r = fresh();
  if (!validLogin(r) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(uuid)
    || separator !== '--' || !transport.length || process.env.BW_SESSION || (serve ? !args[2]?.startsWith('/') : process.stdin.isTTY)) {
    console.error('Usage: bitwarden-login ACCOUNT HTTPS_ORIGIN ITEM_UUID APPROVAL_FINGERPRINT [--for-app APP_ID | --serve APP_ID /path/to/session-program] -- COMMAND [ARGS...]');
    return false;
  }
  // Both executables are fixed on the laptop. No argument or environment variable comes from the network.
  const send = (request: object, timeout = 80_000) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(BW_|BITWARDEN)/i.test(name)));
    const p = Bun.spawnSync(transport, { env, stdin: Buffer.from(JSON.stringify(request)), stdout: 'pipe', stderr: 'ignore', timeout });
    if (!p.success) throw new Error('Transport failed');
    return JSON.parse(p.stdout.toString());
  };
  const once = async (login: Login) => {
    const { id } = login;
    let session = serve ? '' : (await Bun.stdin.text()).trim();
    let locked = serve;
    let pending = false;
    const bw = (args: string[]) => Bun.spawnSync(['bw', ...args, '--nointeraction'], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env: { ...process.env, BW_SESSION: session }, timeout: 15_000,
    });
    try {
      if (!serve && (!session || /\s/.test(session))) return false;
      if (waiting) console.error(`Waiting for app ${login.app}. Check the app and active tab in Accounts.`);
      console.error(`Check ${origin}, account ${account}, item ${login.item.slice(0, 16)}, request ${id.slice(4, 12)} before touching the reader.`);
      const proof = waiting ? send({ op: 'listen', ...login }, LISTEN_MS + 80_000) : send({ op: 'prepare', ...login });
      if (waiting && proof?.idle === true) return 'idle';
      pending = waiting;
      if (!await approved(login, proof)) return false;
      const expires = proof.destination.created + LIFETIME;
      if (Date.now() >= expires) return false;
      if (serve) {
        // A private, owner-configured program emits a fresh CLI session only after a verified approval.
        const timeout = Math.min(30_000, expires - Date.now());
        if (timeout <= 0) return false;
        locked = false;
        const p = Bun.spawnSync([args[2]], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout });
        session = p.stdout.toString().trim();
        if (!p.success || !session || /\s/.test(session) || Date.now() >= expires) return false;
      }
      const result = bw(['get', 'item', uuid]);
      if (!result.success) return false;
      const fields = credentials(JSON.parse(result.stdout.toString()), uuid, origin);
      const envelope = await seal(id, proof.destination.publicKey, fields);
      locked = bw(['lock']).success;
      if (!locked || Date.now() >= expires) return false;
      pending = false;
      return send({ op: 'finish', ...envelope }).filled === true;
    } finally {
      if (!locked && !bw(['lock']).success) console.error('Could not confirm vault lock. Run bw lock on the laptop.');
      if (pending) send({ op: 'cancel', id }, 5000);
    }
  };
  for (;;) {
    const outcome = await once(r);
    if (!serve || !outcome) return outcome === true;
    if (outcome === true) console.error('Filled. Finish in the live view, then close the tab.');
    r = fresh();
  }
}

if (import.meta.main) {
  // Neither exceptions nor child diagnostics are safe to print, even on malformed vault output.
  const ok = await main().catch(() => false);
  console.error(ok ? 'Filled. Finish in the live view, then close the tab.' : 'Fill not confirmed. Check the live view and run bw lock.');
  process.exitCode = ok ? 0 : 1;
}
