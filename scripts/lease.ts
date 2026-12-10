/**
 * Request, list, or revoke temporary phone-approved capability leases (`dither-lease-v1`, docs/approver.md)
 * for an app registered with the manager.
 *
 *   bun scripts/lease.ts request --app-file ~/.config/dither-accounts/browser-cli.json \
 *     --account <accountId> --interface browser --ops browser.open,browser.read,browser.shot \
 *     --ttl 15m [--max-uses 20] [--url-prefix https://dash.cloudflare.com/] [--max-cents 500] \
 *     [--reason "..."] [--wait 180]
 *   bun scripts/lease.ts list --app-file <cred.json>
 *   bun scripts/lease.ts revoke <leaseId> --app-file <cred.json>
 *
 *   --url <url>    override manager URL (else credential file's url, else $DITHER_ACCOUNTS_URL, else http://127.0.0.1:8486)
 *   --json         print JSON response
 */
import { existsSync, readFileSync } from 'node:fs';
import { requestLease, revokeLease, self } from '@dither-accounts/client';

const argv = process.argv.slice(2);
const VALUE_FLAGS = ['app-file', 'url', 'account', 'interface', 'ops', 'ttl', 'max-uses', 'url-prefix', 'max-cents', 'reason', 'wait'];
const opt = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flag = (n: string) => argv.includes(`--${n}`);
const pos = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1]!.startsWith('--') && VALUE_FLAGS.includes(argv[i - 1]!.slice(2))));
const [cmd, ...args] = pos;
const json = flag('json');

function die(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}

function parseTtl(raw: string): number {
  const m = /^(\d+)(s|m|h)?$/i.exec(raw.trim());
  if (!m) die(`invalid --ttl "${raw}" (use e.g. 60s, 15m, 1h)`);
  const n = Number(m[1]);
  const u = (m[2] ?? 's').toLowerCase();
  return u === 'h' ? n * 3600 : u === 'm' ? n * 60 : n;
}

function loadCreds(): { url: string; app: string; token: string } {
  const file = opt('app-file');
  if (!file) die('--app-file <path-to-app-creds.json> is required');
  if (!existsSync(file)) die(`credential file not found: ${file}`);
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { url?: string; app?: string; token?: string };
  if (!parsed.app || !parsed.token) die(`${file} must contain { app, token }`);
  const url = (opt('url') ?? parsed.url ?? process.env.DITHER_ACCOUNTS_URL ?? 'http://127.0.0.1:8486').replace(/\/$/, '');
  return { url, app: parsed.app, token: parsed.token };
}

async function main() {
  if (!cmd || cmd === 'help' || flag('help')) {
    console.log(readFileSync(import.meta.path, 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^ \* ?/, '')).join('\n'));
    return;
  }
  const c = loadCreds();
  if (cmd === 'list') {
    const me = await self(c.url, c.app, c.token);
    const leases = me.leases ?? [];
    if (json) return console.log(JSON.stringify(leases, null, 2));
    if (!leases.length) return console.log('no active temporary leases');
    for (const l of leases) {
      const left = Math.max(0, Math.round((l.expiresAt - Date.now()) / 1000));
      const uses = l.maxUses !== null ? `${l.uses}/${l.maxUses} uses` : `${l.uses} uses`;
      console.log(`${l.id}  ${l.accountId} (${l.interface})  [${l.ops.join(',')}]  ${uses}  ${left}s left  by ${l.deviceName}`);
    }
    return;
  }
  if (cmd === 'revoke') {
    const id = args[0];
    if (!id) die('revoke requires <leaseId>');
    const ok = await revokeLease(c.url, c.app, c.token, id);
    if (!ok) die(`could not revoke lease ${id}`);
    if (json) console.log(JSON.stringify({ ok: true, id }));
    else console.log(`revoked ${id}`);
    return;
  }
  if (cmd === 'request') {
    const account = opt('account');
    const iface = opt('interface');
    const opsRaw = opt('ops');
    const ttlRaw = opt('ttl') ?? '15m';
    if (!account || !iface || !opsRaw) die('request requires --account <id> --interface <name> --ops <op1,op2,...>');
    const ops = opsRaw.split(',').map((s) => s.trim()).filter(Boolean);
    const ttlSec = parseTtl(ttlRaw);
    const maxUses = opt('max-uses') !== undefined ? Number.parseInt(opt('max-uses')!, 10) : undefined;
    const maxCents = opt('max-cents') !== undefined ? Number.parseInt(opt('max-cents')!, 10) : undefined;
    const waitSec = opt('wait') !== undefined ? Number.parseInt(opt('wait')!, 10) : undefined;
    const urlPrefix = opt('url-prefix');
    const reason = opt('reason');
    console.error(`requesting phone-approved lease on ${account} (${iface}: ${ops.join(', ')}) for ${ttlSec}s…`);
    const res = await requestLease(c.url, c.app, c.token, {
      account,
      interface: iface,
      ops,
      ttlSec,
      ...(maxUses !== undefined ? { maxUses } : {}),
      ...(urlPrefix !== undefined ? { urlPrefix } : {}),
      ...(maxCents !== undefined ? { maxCents } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(waitSec !== undefined ? { waitSec } : {}),
    });
    if (json) console.log(JSON.stringify(res, null, 2));
    if (!res.ok) die(`lease denied/failed (${res.outcome ?? res.status}): ${res.error}`, 2);
    if (!json) {
      const l = res.lease;
      console.log(`lease ${l.id} active until ${new Date(l.expiresAt).toISOString()} (approved on ${l.deviceName})`);
    }
    return;
  }
  die(`unknown command "${cmd}"`);
}

await main();
