/**
 * Owner-run, once, on the laptop. Bundle with bun build --target=bun. See docs/bitwarden.md.
 * stdin is a fresh bw unlock --raw session. Only bw receives it. No subprocess output is forwarded.
 */
import { b64u, fingerprint, parseStatement, sha256hex, verifySignature } from '@dither-accounts/approval';
import { type Destination, LIFETIME, type Login, loginAsk, validLogin } from '../packages/approval/src/bitwarden.ts';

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
  const [account, origin, uuid, signer, separator, ...transport] = process.argv.slice(2);
  const id = 'apv_' + b64u(crypto.getRandomValues(new Uint8Array(16)));
  const r = { id, account, origin, item: sha256hex(uuid ?? ''), signer };
  if (!validLogin(r) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(uuid)
    || separator !== '--' || !transport.length || process.stdin.isTTY || process.env.BW_SESSION) {
    console.error('Usage with a fresh unlock session on stdin: bitwarden-login ACCOUNT HTTPS_ORIGIN ITEM_UUID APPROVAL_FINGERPRINT -- COMMAND [ARGS...]');
    return false;
  }
  const session = (await Bun.stdin.text()).trim();
  if (!session || /\s/.test(session)) return false;
  const bw = (args: string[]) => Bun.spawnSync(['bw', ...args, '--nointeraction'], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env: { ...process.env, BW_SESSION: session }, timeout: 15_000,
  });
  // A locally chosen command, normally ssh -T to the manager's CLI. No argument comes from the network.
  const send = (request: object) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(BW_|BITWARDEN)/i.test(name)));
    const p = Bun.spawnSync(transport, { env, stdin: Buffer.from(JSON.stringify(request)), stdout: 'pipe', stderr: 'ignore', timeout: 80_000 });
    if (!p.success) throw new Error('Transport failed');
    return JSON.parse(p.stdout.toString());
  };
  let locked = false;
  try {
    console.error(`In Accounts, check ${origin}, account ${account}, item ${r.item.slice(0, 16)}, request ${id.slice(4, 12)} before touching the reader.`);
    const proof: Proof = send({ op: 'prepare', ...r });
    if (!await approved(r, proof)) return false;
    const expires = proof.destination.created + LIFETIME;
    if (Date.now() >= expires) return false;
    const result = bw(['get', 'item', uuid]);
    if (!result.success) return false;
    const login = credentials(JSON.parse(result.stdout.toString()), uuid, origin);
    const envelope = await seal(id, proof.destination.publicKey, login);
    locked = bw(['lock']).success;
    return locked && Date.now() < expires && send({ op: 'finish', ...envelope }).filled === true;
  } finally {
    if (!locked && !bw(['lock']).success) console.error('Could not confirm vault lock. Run bw lock on the laptop.');
  }
}

if (import.meta.main) {
  // Neither exceptions nor child diagnostics are safe to print, even on malformed vault output.
  const ok = await main().catch(() => false);
  console.error(ok ? 'Filled. Finish in the live view, then close the tab.' : 'Fill not confirmed. Check the live view and run bw lock.');
  process.exitCode = ok ? 0 : 1;
}
