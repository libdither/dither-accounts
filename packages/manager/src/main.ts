/**
 * dither-accounts: one place for your signed-in accounts. Extractors (this repo's extractors/) hold each account's
 * session; apps (dither-chat, dither-calendar) ask for interfaces on accounts, you approve, and the manager routes
 * their calls and the accounts' events between them, keeping none of it.
 *
 *   bun packages/manager/src/main.ts [--data .data] [--port 8486] [--host 127.0.0.1] [--public-url http://localhost:8486] [--web-dist dir] [--trace 1] [--errors 1] [--launch auto]
 *     [--display-backend kasmvnc] [--prepare-bins 1] [--sleep 1] [--sleep-idle-minutes N] [--sleep-keep-alive-hours N]
 *
 * Each setting comes from its flag, else DITHER_ACCOUNTS_<FLAG>, else the [manager] table of <data>/config.toml
 * (config.example.toml lists every key), else the default above. The data directory itself comes only from the flag,
 * the environment or the default.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { installProcessHandlers } from './errors.ts';
import { backendList, DEFAULT_DISPLAY_BACKEND, parseBackend } from '@dither-accounts/spec/display';
import { createManager } from './index.ts';
import { restartJob } from './procs.ts';

const args = process.argv.slice(2);
const given = (n: string): string | undefined => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : process.env[`DITHER_ACCOUNTS_${n.toUpperCase().replace(/-/g, '_')}`];
};
const root = resolve(import.meta.dir, '../../..');
const dataDir = resolve(given('data') ?? join(root, '.data'));
if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true, mode: 0o700 });

/** <data>/config.toml's [manager] table, keys as in config.example.toml (public_url for --public-url). */
function readConfig(): Record<string, unknown> {
  const file = join(dataDir, 'config.toml');
  if (!existsSync(file)) return {};
  const parsed = Bun.TOML.parse(readFileSync(file, 'utf8')) as { manager?: Record<string, unknown> };
  return parsed.manager ?? {};
}
const config = readConfig();
const opt = (n: string, d: string): string => {
  const v = given(n) ?? config[n.replace(/-/g, '_')];
  return v === undefined || v === null ? d : String(v);
};

const port = Number(opt('port', '8486'));
const host = opt('host', '127.0.0.1');
const publicUrl = opt('public-url', `http://localhost:${port}`);
const webDist = opt('web-dist', '');
const on = (n: string) => !['0', 'false'].includes(opt(n, '1'));
// How extractors start (supervisor.ts Launch, docs/supervisor.md): auto is a systemd scope of their own when this runs
// as a systemd service, so a restart (a deploy) leaves them running and the next manager adopts them; else children.
const launch = opt('launch', 'auto');
if (!['auto', 'scope', 'detached', 'child'].includes(launch)) throw new Error(`launch must be auto, scope, detached or child, not "${launch}"`);
// The screen sandboxes draw on when an account's config names none (docs/browser.md "Display backends").
const displayBackend = parseBackend(opt('display-backend', DEFAULT_DISPLAY_BACKEND));
if (!displayBackend) throw new Error(`display_backend must be one of ${backendList()}, not "${opt('display-backend', DEFAULT_DISPLAY_BACKEND)}"`);
// prepare_bins = 0 skips building the sandboxes' programs from the pinned nixpkgs at start (prepare.ts): they are then
// found on PATH, or as DITHER_BINS names them.
const prepare = on('prepare-bins');
// Idle accounts of kinds that may sleep (docs/supervisor.md "Sleeping"): sleep = 0 keeps every one running; the idle
// time and the keep-alive are each kind's own unless set here (minutes and hours; a keep-alive of 0 is none).
const num = (n: string): number | undefined => {
  const v = opt(n, '');
  if (v === '') return undefined;
  const x = Number(v);
  if (!Number.isFinite(x) || x < 0) throw new Error(`${n.replace(/-/g, '_')} must be a number of 0 or more, not "${v}"`);
  return x;
};
const idleMin = num('sleep-idle-minutes');
const keepH = num('sleep-keep-alive-hours');
const sleep = { enabled: on('sleep'), ...(idleMin ? { idleMs: idleMin * 60_000 } : {}), ...(keepH !== undefined ? { keepAliveMs: keepH * 3_600_000 } : {}) };
// trace = 0 (DITHER_ACCOUNTS_TRACE=0) turns the trace files off (trace.ts); errors = 0 the error file (errors.ts).
const m = await createManager({ dataDir, port, hostname: host, publicUrl, ...(webDist ? { webDist: resolve(webDist) } : {}), trace: on('trace'), errors: on('errors'), launch: launch as 'auto', displayBackend, prepareBins: prepare, sleep });
// Its own uncaught exceptions and rejections into <data>/traces/errors.ndjson; it still ends as the crash would have.
if (m.errors) installProcessHandlers(m.errors);
console.log(`dither-accounts on ${m.url.replace('127.0.0.1', host)}  page=${publicUrl}  kinds=${[...m.kinds.keys()].join(',')}  data=${dataDir}  launch=${m.sup.launch}  display=${displayBackend}`);
// Why: a service whose extractors would not outlive a restart (child) says so plainly.
console.log(`launch=${m.sup.launch}: ${m.launchWhy}`);

// A restart (a deploy, `systemctl --user restart`) leaves the extractors that can outlive the manager running: the next
// one adopts them. A stop (`systemctl --user stop`, a shutdown) stops them, as does stopping one account. Under systemd,
// which it is comes from the unit's job; a `detached` launch outside systemd always leaves them (docs/supervisor.md).
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  // What systemd said goes in the line: a restart that stopped its extractors anyway shows why.
  const job = m.sup.launch === 'scope' && m.service ? restartJob(m.service) : null;
  const leave = m.sup.launch === 'detached' || !!job?.restart;
  console.log(`dither-accounts going: ${leave ? 'a restart, extractors left running for the next manager' : 'stopping its extractors'}${job ? ` (${job.why})` : ''}`);
  await m.stop({ leaveExtractors: leave });
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
