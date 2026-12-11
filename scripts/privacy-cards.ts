/**
 * Privacy.com virtual cards from the command line, through the manager's `privacy.cards` interface (docs/privacy.md).
 *
 *   bun scripts/privacy-cards.ts list
 *   bun scripts/privacy-cards.ts funding
 *   bun scripts/privacy-cards.ts create --memo "Acme Storage" --type MERCHANT_LOCKED --limit 5.00 --duration MONTHLY [--funding <id>] [--reason "..."]
 *   bun scripts/privacy-cards.ts update <cardId> [--memo "..."] [--limit 10.00 --duration MONTHLY] [--reason "..."]
 *   bun scripts/privacy-cards.ts pause <cardId> [--reason "..."]
 *   bun scripts/privacy-cards.ts resume <cardId> [--reason "..."]
 *   bun scripts/privacy-cards.ts close <cardId> [--reason "..."]
 *   bun scripts/privacy-cards.ts reveal <cardId> [--reason "..."]
 *   bun scripts/privacy-cards.ts status
 *
 *   --account <id>        which Privacy account, when the grant reaches more than one
 *   --cents <n>           exact spend limit in integer cents (alternative to --limit <dollars>)
 *   --wait <sec>          seconds to wait for phone approval (default 300)
 *   --approval-file <f>   use an already-signed dither-ask JSON result file instead of running dither-ask
 *   --json                print the interface's answer as JSON
 *   --url <url>           the manager (else $DITHER_ACCOUNTS_URL, else http://127.0.0.1:8486)
 *
 * Registers itself as app "privacy-cards-cli" on first run (token in ~/.config/dither-accounts/privacy-cards-cli.json,
 * mode 0600; override with $DITHER_PRIVACY_CARDS_CLI_FILE). Read commands need a `read` grant; create/update/pause/resume
 * need `write`; close/reveal need `manage`. Every mutating or reveal command requests a phone-signed `dither-card-v1`
 * approval via `dither-ask card` before calling the manager.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AccountsClient, type AccountView, CallFailed, register, self } from '@dither-accounts/client';
import {
  type PrivacyCard,
  type PrivacyCardDuration,
  type PrivacyCardType,
  type PrivacyFundingSource,
  privacyCards,
  type SignedCardApproval,
} from '@dither-accounts/interfaces';

const argv = process.argv.slice(2);
const VALUE_FLAGS = ['account', 'url', 'memo', 'type', 'limit', 'cents', 'duration', 'funding', 'reason', 'wait', 'approval-file'];
const opt = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flag = (n: string) => argv.includes(`--${n}`);
const pos = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.includes(argv[i - 1]!.slice(2)) && argv[i - 1]!.startsWith('--')));
const [cmd, ...args] = pos;
const url = (opt('url') ?? process.env.DITHER_ACCOUNTS_URL ?? 'http://127.0.0.1:8486').replace(/\/$/, '');
const credFile = process.env.DITHER_PRIVACY_CARDS_CLI_FILE ?? join(homedir(), '.config/dither-accounts/privacy-cards-cli.json');
const json = flag('json');

function die(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}
function usage(): never {
  die(
    readFileSync(import.meta.path, 'utf8')
      .split('\n')
      .slice(1, 24)
      .map((l) => l.replace(/^ \* ?/, ''))
      .join('\n'),
  );
}

interface Creds {
  url: string;
  app: string;
  token: string;
}

async function creds(): Promise<Creds> {
  if (existsSync(credFile)) {
    const c = JSON.parse(readFileSync(credFile, 'utf8')) as Creds;
    if (c.url === url) return c;
  }
  const reg = await register(url, {
    name: 'privacy-cards-cli',
    describe: 'Privacy.com virtual cards from the command line (scripts/privacy-cards.ts); mutations require phone approval',
    requests: [{ interface: 'privacy.cards', level: 'write' }],
  });
  const c = { url, app: reg.app, token: reg.token };
  mkdirSync(dirname(credFile), { recursive: true, mode: 0o700 });
  writeFileSync(credFile, JSON.stringify(c, null, 2), { mode: 0o600 });
  chmodSync(credFile, 0o600);
  console.error(`registered as app ${reg.app}; the request for privacy.cards (write) waits on the manager's page: ${reg.requests.map((r) => r.id).join(', ')}`);
  return c;
}

async function pending(c: Creds): Promise<string> {
  const me = await self(url, c.app, c.token);
  const waits = (me.requests ?? []).filter((r: any) => r.interface === 'privacy.cards' && r.state === 'pending');
  if (waits.length) return `the privacy.cards request waits on the manager's page (Apps), or: bun packages/manager/src/cli.ts approve ${waits[0].id}`;
  return 'no grant reaches a Privacy.com account yet (approve the privacy.cards request on the manager page)';
}

async function connect(c: Creds): Promise<{ client: AccountsClient; accounts: AccountView[] }> {
  let got: AccountView[] | null = null;
  const client = new AccountsClient({ url, app: c.app, token: c.token, timeoutMs: 120_000, onAccounts: (a) => (got = a) });
  const end = Date.now() + 8000;
  while (!(client.connected && got) && Date.now() < end) await Bun.sleep(50);
  if (!client.connected || !got) {
    client.close();
    die(`the manager at ${url} did not let this tool in (is it running? a stale ${credFile}?)`);
  }
  return { client, accounts: got! };
}

function pick(accounts: AccountView[]): AccountView | null {
  const reach = accounts.filter((a) => a.grants['privacy.cards'] && a.interfaces.includes('privacy.cards'));
  const want = opt('account');
  if (want) return reach.find((a) => a.id === want || a.label === want) ?? die(`no Privacy account "${want}" this tool may use: ${reach.map((a) => `${a.id} (${a.label})`).join(', ') || 'none'}`);
  if (reach.length > 1) die(`more than one Privacy account; pick one with --account: ${reach.map((a) => `${a.id} (${a.label})`).join(', ')}`);
  return reach[0] ?? null;
}

function parseLimit(): { spendLimit?: number; spendLimitDuration?: PrivacyCardDuration } {
  const dollars = opt('limit');
  const centsRaw = opt('cents');
  const durRaw = opt('duration')?.toUpperCase();
  if (dollars !== undefined && centsRaw !== undefined) die('pass --limit or --cents, not both');
  let spendLimit: number | undefined;
  if (dollars !== undefined) {
    const n = Number(dollars);
    if (!Number.isFinite(n) || n < 0) die(`invalid --limit "${dollars}"`);
    spendLimit = Math.round(n * 100);
  } else if (centsRaw !== undefined) {
    if (!/^(0|[1-9][0-9]{0,9})$/.test(centsRaw)) die(`invalid --cents "${centsRaw}"`);
    spendLimit = Number(centsRaw);
  }
  if ((spendLimit !== undefined) !== (durRaw !== undefined)) die('--limit/--cents and --duration must be given together');
  if (durRaw !== undefined && !['TRANSACTION', 'MONTHLY', 'ANNUALLY', 'FOREVER'].includes(durRaw)) {
    die(`invalid --duration "${durRaw}" (expected TRANSACTION, MONTHLY, ANNUALLY, or FOREVER)`);
  }
  return spendLimit !== undefined ? { spendLimit, spendLimitDuration: durRaw as PrivacyCardDuration } : {};
}

function findDitherAsk(): string[] {
  if (process.env.DITHER_ASK_BIN) return [process.env.DITHER_ASK_BIN];
  const deployed = join(homedir(), '.local/share/dither-deploy/chat/current/packages/approvals/src/cli.ts');
  if (existsSync(deployed)) return ['bun', deployed];
  const which = Bun.which('dither-ask');
  if (which) return [which];
  die('cannot find dither-ask (set $DITHER_ASK_BIN or pass --approval-file <json>)');
}

async function getApproval(p: {
  account: string;
  op: 'create' | 'update' | 'pause' | 'resume' | 'close' | 'reveal';
  cardId?: string;
  memo?: string;
  type?: PrivacyCardType;
  spendLimit?: number;
  spendLimitDuration?: PrivacyCardDuration;
  fundingToken?: string;
}): Promise<SignedCardApproval> {
  const file = opt('approval-file');
  if (file) {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<SignedCardApproval>;
    if (!parsed.statement || !parsed.payload || !parsed.signature) die(`${file} must contain { statement, payload, signature }`);
    return { statement: parsed.statement, payload: parsed.payload, signature: parsed.signature };
  }
  const askCmd = findDitherAsk();
  const waitSec = opt('wait') ?? '300';
  const askArgs = [...askCmd, 'card', '--account', p.account, '--op', p.op, '--wait', waitSec];
  if (!process.env.DITHER_ASK_URL) askArgs.push('--url', 'http://127.0.0.1:8460');
  const cardTokenFile = join(homedir(), '.config/dither-ask/card-token');
  if (!process.env.DITHER_ASK_TOKEN_FILE && existsSync(cardTokenFile)) {
    askArgs.push('--token-file', cardTokenFile);
  }
  if (p.cardId) askArgs.push('--card-id', p.cardId);
  if (p.memo) askArgs.push('--memo', p.memo);
  if (p.type) askArgs.push('--type', p.type);
  if (p.spendLimit !== undefined) askArgs.push('--limit', (p.spendLimit / 100).toFixed(2).replace(/\.00$/, ''));
  if (p.spendLimitDuration) askArgs.push('--duration', p.spendLimitDuration);
  if (p.fundingToken) askArgs.push('--funding', p.fundingToken);
  const reason = opt('reason');
  if (reason) askArgs.push('--reason', reason);

  console.error(`requesting phone approval for privacy.cards.${p.op} (waiting up to ${waitSec}s)…`);
  const proc = Bun.spawn(askArgs, { stdout: 'pipe', stderr: 'inherit' });
  const stdout = await new Response(proc.stdout).text();
  const code = await proc.exited;
  let result: Record<string, unknown> = {};
  try {
    result = JSON.parse(stdout.trim());
  } catch {}
  if (code !== 0 || result.action !== 'approve' || typeof result.statement !== 'string' || typeof result.payload !== 'string' || typeof result.signature !== 'string') {
    const why = typeof result.message === 'string' && result.message ? `: ${result.message}` : typeof result.action === 'string' ? ` (${result.action})` : '';
    die(`approval was not granted${why}`, code || 2);
  }
  return { statement: result.statement, payload: result.payload, signature: result.signature };
}

const fmtLimit = (c: PrivacyCard) => (c.spendLimit ? `$${(c.spendLimit / 100).toFixed(2)}/${(c.spendLimitDuration ?? '').toLowerCase()}` : 'no limit');
const cardRow = (c: PrivacyCard) =>
  `${c.id.padEnd(36)} ${c.state.padEnd(7)} ${(c.lastFour ? `••••${c.lastFour}` : '--------').padEnd(9)} ${c.type.padEnd(15)} ${fmtLimit(c).padEnd(18)} ${c.memo}`;
const fundRow = (f: PrivacyFundingSource) =>
  `${f.id.padEnd(36)} ${f.state.padEnd(8)} ${f.type.padEnd(20)} ${(f.lastFour ? `••••${f.lastFour}` : '').padEnd(9)} ${f.nickname ?? f.accountName ?? ''}`;

async function main() {
  if (!cmd || cmd === 'help' || flag('help')) usage();
  const c = await creds();
  if (cmd === 'status') {
    const me = await self(url, c.app, c.token);
    if (json) return console.log(JSON.stringify(me, null, 2));
    console.log(`app ${me.id ?? c.app} (${me.name}) on ${url}`);
    for (const g of me.grants ?? []) console.log(`  grant   ${JSON.stringify(g.accounts)}  ${g.interface} (${g.level})`);
    for (const r of me.requests ?? []) console.log(`  request ${r.id}  ${r.interface} (${r.level}) — ${r.state}`);
    return;
  }

  const { client, accounts } = await connect(c);
  try {
    const acc = pick(accounts);
    if (!acc) die(await pending(c), 2);

    if (cmd === 'list') {
      const r = await client.call(privacyCards, acc.id, 'privacy.cards.list', {});
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`mode: ${r.mode} (${r.cards.length} card${r.cards.length === 1 ? '' : 's'})`);
      for (const card of r.cards) console.log(cardRow(card));
      return;
    }

    if (cmd === 'funding') {
      const r = await client.call(privacyCards, acc.id, 'privacy.cards.funding', {});
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`mode: ${r.mode} (${r.funding.length} funding source${r.funding.length === 1 ? '' : 's'})`);
      for (const f of r.funding) console.log(fundRow(f));
      return;
    }

    if (cmd === 'create') {
      const memo = opt('memo');
      const type = opt('type')?.toUpperCase() as PrivacyCardType | undefined;
      if (!memo || !type || !['SINGLE_USE', 'MERCHANT_LOCKED', 'UNLOCKED'].includes(type)) {
        die('create requires --memo <text> and --type <SINGLE_USE|MERCHANT_LOCKED|UNLOCKED>');
      }
      const { spendLimit, spendLimitDuration } = parseLimit();
      const fundingToken = opt('funding');
      const approval = await getApproval({ account: acc.id, op: 'create', memo, type, spendLimit, spendLimitDuration, fundingToken });
      const r = await client.call(privacyCards, acc.id, 'privacy.cards.create', { memo, type, spendLimit, spendLimitDuration, fundingToken, approval });
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`created (${r.mode}): ${cardRow(r.card)}`);
      if (r.secret) console.log(`  PAN: ${r.secret.pan}  EXP: ${r.secret.expMonth}/${r.secret.expYear}  CVV: ${r.secret.cvv}`);
      return;
    }

    if (cmd === 'update') {
      const [cardId] = args;
      if (!cardId) die('update requires <cardId>');
      const memo = opt('memo');
      const { spendLimit, spendLimitDuration } = parseLimit();
      if (memo === undefined && spendLimit === undefined) die('update requires --memo and/or --limit/--cents + --duration');
      const approval = await getApproval({ account: acc.id, op: 'update', cardId, memo, spendLimit, spendLimitDuration });
      const r = await client.call(privacyCards, acc.id, 'privacy.cards.update', { cardId, memo, spendLimit, spendLimitDuration, approval });
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`updated (${r.mode}): ${cardRow(r.card)}`);
      return;
    }

    if (cmd === 'pause' || cmd === 'resume') {
      const [cardId] = args;
      if (!cardId) die(`${cmd} requires <cardId>`);
      const approval = await getApproval({ account: acc.id, op: cmd, cardId });
      const r = await client.call(privacyCards, acc.id, 'privacy.cards.state', { cardId, state: cmd === 'pause' ? 'PAUSED' : 'OPEN', approval });
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`${cmd}d (${r.mode}): ${cardRow(r.card)}`);
      return;
    }

    if (cmd === 'close') {
      const [cardId] = args;
      if (!cardId) die('close requires <cardId>');
      const approval = await getApproval({ account: acc.id, op: 'close', cardId });
      const r = await client.call(privacyCards, acc.id, 'privacy.cards.close', { cardId, approval });
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`closed (${r.mode}): ${cardRow(r.card)}`);
      return;
    }

    if (cmd === 'reveal') {
      const [cardId] = args;
      if (!cardId) die('reveal requires <cardId>');
      const approval = await getApproval({ account: acc.id, op: 'reveal', cardId });
      const r = await client.call(privacyCards, acc.id, 'privacy.cards.reveal', { cardId, approval });
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`card ${r.secret.cardId} (${r.mode}):`);
      console.log(`  PAN: ${r.secret.pan}  EXP: ${r.secret.expMonth}/${r.secret.expYear}  CVV: ${r.secret.cvv}`);
      return;
    }

    usage();
  } catch (e) {
    if (e instanceof CallFailed) die(`failed (${e.code}): ${e.message}`, e.code === 'forbidden' ? 2 : 1);
    die((e as Error).message);
  } finally {
    client.close();
  }
}

await main();
