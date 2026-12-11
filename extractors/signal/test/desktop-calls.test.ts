/**
 * Calls through Signal Desktop (src/desktop/calls.ts), against the fake signal-cli and a stub Desktop: off unless the
 * account's `calls` setting is on; the call capabilities only while Desktop is linked and its hook is in (and the hub is
 * told again when that changes); the hub's call commands become the hook's ops with the signal kind's conversations as
 * ACIs and group ids; the hook's news becomes `call` events and, for group rings, `callState` facts; a primary links
 * Desktop with its own code.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdapterEvent, Capability } from '@dither-chat/protocol';
import { type AdapterHost, CAPABILITIES, SignalAdapter } from '../src/adapter.ts';
import { type CallsHost, type DesktopApp, type DesktopOptions, type HookEvent, SignalDesktop } from '../src/desktop/desktop.ts';
import { fakeLog } from './fake-log.ts';

const FAKE = join(import.meta.dir, 'fake-signal-cli.ts');
const SELF = '5f2c7a8e-1111-4aaa-8bbb-000000000001';
const ALICE = 'a11ce000-2222-4ccc-9ddd-000000000002';
const GID = 'Cl1mb1ngCrew+Gr0up0000000000000000000000000=';
const CALL_CAPS: Capability[] = ['calls', 'declineCall', 'ringCalls', 'callVideo'];

/** A Desktop that is whatever the test says, and remembers what it was asked. */
class StubDesktop implements CallsHost {
  app: DesktopApp | null = null;
  hookIn = false;
  asked: { op: string; body: Record<string, unknown> }[] = [];
  wakes: string[] = [];
  callActiveLog: boolean[] = [];
  started = 0;
  stopped = 0;
  constructor(public o: DesktopOptions) {}
  get ready() {
    return this.hookIn && !!this.app?.signedIn;
  }
  async wake(why = 'call') {
    this.wakes.push(why);
  }
  setCallActive(active: boolean) {
    this.callActiveLog.push(active);
  }
  async start() {
    this.started++;
  }
  async stop() {
    this.stopped++;
  }
  async request<T>(op: string, body: Record<string, unknown> = {}): Promise<T> {
    this.asked.push({ op, body });
    return { ok: true } as T;
  }
  liveView() {
    return { vncSocket: '/run/test/vnc.sock', width: 1280, height: 800 };
  }
  layer() {
    return this.ready ? { name: 'calls', state: 'ok' as const, note: 'through Signal Desktop' } : { name: 'calls', state: 'waiting' as const, note: 'test' };
  }
  details() {
    return { 'calls body': this.ready ? 'Signal Desktop, linked' : 'Signal Desktop, not linked' };
  }
  /** Desktop changes: linked or not, a link code, its hook in. */
  set(app: DesktopApp | null, hookIn = this.hookIn) {
    this.app = app;
    this.hookIn = hookIn;
    this.o.onChange();
  }
  hear(ev: HookEvent) {
    this.o.onEvent(ev);
  }
}

interface World {
  dir: string;
  adapter: SignalAdapter;
  events: AdapterEvent[];
  logs: string[];
  desk: StubDesktop | null;
  made: number;
}

async function world(config: Record<string, unknown>, primary = false): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'dither-sig-calls-'));
  const w: World = { dir, events: [], logs: [], desk: null, made: 0, adapter: null as unknown as SignalAdapter };
  let secret: Record<string, any> = {};
  const host: AdapterHost = {
    emit: (ev) => w.events.push(ev),
    log: (level, msg) => w.logs.push(`[${level}] ${msg}`),
    accountDir: dir,
    config,
    secret: () => secret,
    saveSecret: (v) => {
      secret = v as Record<string, any>;
    },
  };
  // The adapter takes its environment for signal-cli when it is made: set only for that, so no other test file sees it.
  if (primary) process.env.FAKE_PRIMARY = '1';
  w.adapter = new SignalAdapter(host, {
    signalCli: async () => [process.execPath, FAKE],
    linkRotateMs: 600,
    restartBackoffMs: [100, 200, 400],
    resnapshotMs: [0],
    resnapshotEveryMs: 3_600_000,
    expirySweepMs: 3_600_000,
    daemonReadyTimeoutMs: 10_000,
    daemonHealthEveryMs: 0,
    desktop: (o) => {
      w.made++;
      w.desk = new StubDesktop(o);
      return w.desk;
    },
  });
  delete process.env.FAKE_PRIMARY;
  await w.adapter.start();
  // Link the fake signal-cli, so the account knows itself.
  await until(w, 'a QR code', () => w.events.some((e) => e.t === 'status' && e.attention?.qr));
  writeFileSync(join(dir, 'signal-cli', 'fake-scan'), '');
  await until(w, 'online', () => w.events.some((e) => e.t === 'status' && e.status === 'online'));
  return w;
}

async function until<T>(w: World, what: string, fn: () => T | undefined | null | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${w.logs.slice(-15).join('\n')}`);
    await Bun.sleep(20);
  }
}
let pushes = 0;
/** signal-cli hears an envelope (the fake's fake-push folder). */
const push = (w: World, envelope: Record<string, unknown>) => {
  const tmp = join(w.dir, `push-${pushes}.tmp`);
  writeFileSync(tmp, JSON.stringify({ account: '+15550100', envelope: { sourceNumber: null, ...envelope } }));
  renameSync(tmp, join(w.dir, 'signal-cli', 'fake-push', `${String(pushes++).padStart(4, '0')}.json`));
};
const hellos = (w: World) => w.events.filter((e): e is Extract<AdapterEvent, { t: 'hello' }> => e.t === 'hello');
const cmd = (w: World, c: any) => w.adapter.command({ id: String(Math.random()), ...c });
const rpc = (w: World, method: string) => fakeLog(join(w.dir, 'signal-cli', 'fake-rpc.jsonl')).filter((r) => r.t === 'rpc' && r.method === method);
async function done(w: World) {
  await w.adapter.shutdown();
  rmSync(w.dir, { recursive: true, force: true });
}

describe('calls setting off (the default)', () => {
  let w: World;
  beforeAll(async () => {
    w = await world({});
  });
  afterAll(() => done(w));

  test('no Desktop, no call capabilities, and call commands are refused', async () => {
    expect(w.made).toBe(0);
    expect(hellos(w).every((h) => h.capabilities.join(',') === CAPABILITIES.join(','))).toBe(true);
    await expect(cmd(w, { t: 'call', call: 'c1', op: 'join', conversation: `dm:${SELF}:${ALICE}`, mode: 'bridge' })).rejects.toThrow(/off/);
    await expect(cmd(w, { t: 'declineCall', conversation: `dm:${SELF}:${ALICE}`, call: '1' })).rejects.toThrow(/off/);
    const st = w.events.filter((e): e is Extract<AdapterEvent, { t: 'status' }> => e.t === 'status').at(-1)!;
    expect(st.layers?.map((l) => l.name)).not.toContain('calls');
    expect(st.liveView).toBeUndefined();
  });
});

describe('calls setting on, a linked account (a phone is the primary)', () => {
  let w: World;
  beforeAll(async () => {
    w = await world({ calls: true });
  });
  afterAll(() => done(w));

  test('Desktop starts with the adapter; the calls layer and its live view are in the status', () => {
    expect(w.made).toBe(1);
    expect(w.desk!.started).toBe(1);
    const st = w.events.filter((e): e is Extract<AdapterEvent, { t: 'status' }> => e.t === 'status').at(-1)!;
    expect(st.layers?.at(-1)).toMatchObject({ name: 'calls', state: 'waiting' });
    expect(st.liveView).toEqual({ vncSocket: '/run/test/vnc.sock', width: 1280, height: 800 });
  });

  test('not linked yet: no call capabilities, and a linked device never links Desktop itself (the phone scans it)', async () => {
    w.desk!.set({ ready: true, signedIn: false, linkUrl: 'sgnl://linkdevice?uuid=AAA&pub_key=BBB' }, true);
    await Bun.sleep(100);
    expect(hellos(w).at(-1)!.capabilities).toEqual(CAPABILITIES);
    expect(rpc(w, 'addDevice')).toEqual([]);
  });

  test('linked and its hook in: the hub is told the call capabilities at once', async () => {
    const before = hellos(w).length;
    w.desk!.set({ ready: true, signedIn: true, aci: SELF });
    const h = await until(w, 'a new hello', () => hellos(w).length > before && hellos(w).at(-1));
    expect(h.capabilities).toEqual([...CAPABILITIES, ...CALL_CAPS]);
  });

  test("a join becomes the hook's join, with the conversation as an ACI; a group's as its id", async () => {
    await cmd(w, { t: 'call', call: 'c1', op: 'join', conversation: `dm:${SELF}:${ALICE}`, mode: 'bridge', ring: true });
    expect(w.desk!.asked.at(-1)).toEqual({ op: 'join', body: { call: 'c1', target: { peer: ALICE }, ring: true, muted: false, deafened: false } });
    await cmd(w, { t: 'call', call: 'c2', op: 'join', conversation: `group:${GID}`, mode: 'bridge', muted: true });
    expect(w.desk!.asked.at(-1)!.body).toMatchObject({ call: 'c2', target: { group: GID }, ring: false, muted: true });
    await expect(cmd(w, { t: 'call', call: 'c3', op: 'join', conversation: `dm:${SELF}:${ALICE}`, mode: 'direct' })).rejects.toThrow(/bridge/);
    await expect(cmd(w, { t: 'call', call: 'c3', op: 'join', conversation: `dm:${SELF}:${SELF}`, mode: 'bridge' })).rejects.toThrow(/person or a group/);
  });

  test('signal, mute, video and leave pass through; decline names the conversation', async () => {
    await cmd(w, { t: 'call', call: 'c1', op: 'signal', data: { type: 'offer', sdp: 'v=0' } });
    await cmd(w, { t: 'call', call: 'c1', op: 'mute', muted: true, deafened: false });
    await cmd(w, { t: 'call', call: 'c1', op: 'video', camera: true, screen: false });
    await cmd(w, { t: 'call', call: 'c1', op: 'leave' });
    await cmd(w, { t: 'declineCall', conversation: `dm:${SELF}:${ALICE}`, call: '77' });
    expect(w.desk!.asked.slice(-5)).toEqual([
      { op: 'signal', body: { call: 'c1', data: { type: 'offer', sdp: 'v=0' } } },
      { op: 'mute', body: { call: 'c1', muted: true, deafened: false } },
      { op: 'video', body: { call: 'c1', camera: true, screen: false, screenAudio: false } },
      { op: 'leave', body: { call: 'c1' } },
      { op: 'decline', body: { target: { peer: ALICE } } },
    ]);
  });

  test("the hook's news: signalling, the call's state in the signal kind's ids, and its end", () => {
    const mark = w.events.length;
    w.desk!.hear({ ev: 'call', call: 'c2', signal: { type: 'answer', sdp: 'v=0' } });
    w.desk!.hear({
      ev: 'call',
      call: 'c2',
      state: {
        target: { group: GID },
        participants: [{ id: ALICE, muted: false, deafened: false, speaking: true, video: true }],
        video: [{ slot: '4', who: ALICE, source: 'camera' }],
        self: { connected: true, muted: true, deafened: false, camera: false, streaming: false },
      },
    });
    w.desk!.hear({ ev: 'call', call: 'c2', ended: 'left' });
    expect(w.events.slice(mark)).toEqual([
      { t: 'call', call: 'c2', signal: { type: 'answer', sdp: 'v=0' } },
      {
        t: 'call',
        call: 'c2',
        state: {
          conversation: `group:${GID}`,
          participants: [{ id: ALICE, muted: false, deafened: false, speaking: true, video: true }],
          video: [{ slot: '4', who: ALICE, source: 'camera' }],
          self: { connected: true, muted: true, deafened: false, camera: false, streaming: false },
        },
      },
      { t: 'call', call: 'c2', ended: 'left' },
    ]);
  });

  test('a group ring is a callState fact from its start; answered here it goes on, else it was missed', () => {
    const mark = w.events.length;
    const T0 = 1_793_330_000_000;
    w.desk!.hear({ ev: 'ring', state: 'ringing', ring: '42', target: { group: GID }, caller: ALICE.toUpperCase(), video: false, at: T0 });
    w.desk!.hear({ ev: 'ring', state: 'ended', ring: '42', target: { group: GID }, caller: ALICE, video: false, joined: false, at: T0 + 20_000 });
    w.desk!.hear({ ev: 'ring', state: 'ringing', ring: '43', target: { group: GID }, caller: ALICE, video: false, at: T0 + 60_000 });
    w.desk!.hear({ ev: 'ring', state: 'ended', ring: '43', target: { group: GID }, caller: ALICE, video: false, joined: true, at: T0 + 65_000 });
    expect(w.events.slice(mark)).toEqual([
      { t: 'callState', call: { nativeId: 'ring:42', conversation: `group:${GID}`, caller: ALICE, startedAt: T0, state: 'ringing', ringsSelf: true } },
      { t: 'callState', call: { nativeId: 'ring:42', conversation: `group:${GID}`, caller: ALICE, startedAt: T0, state: 'ended', outcome: 'missed', endedAt: T0 + 20_000 } },
      { t: 'callState', call: { nativeId: 'ring:43', conversation: `group:${GID}`, caller: ALICE, startedAt: T0 + 60_000, state: 'ringing', ringsSelf: true } },
      { t: 'callState', call: { nativeId: 'ring:43', conversation: `group:${GID}`, caller: ALICE, startedAt: T0 + 60_000, state: 'ongoing', answeredAt: T0 + 65_000 } },
    ]);
  });

  test('a call answered here: "accepted on another device" is Desktop, so it goes on, and ends answered when Desktop leaves', async () => {
    const T0 = Date.now();
    const facts = () => w.events.filter((e): e is Extract<AdapterEvent, { t: 'callState' }> => e.t === 'callState' && e.call.nativeId === '501').map((e) => e.call);
    push(w, { sourceUuid: ALICE, timestamp: T0, callMessage: { offerMessage: { id: 501, type: 'AUDIO_CALL' } } });
    await until(w, 'the ring', () => facts().some((f) => f.state === 'ringing'));
    await cmd(w, { t: 'call', call: 'c6', op: 'join', conversation: `dm:${SELF}:${ALICE}`, mode: 'bridge' });
    push(w, { sourceUuid: ALICE, timestamp: T0 + 3_000, callMessage: { hangupMessage: { id: 501, type: 'ACCEPTED', deviceId: 2 } } });
    const going = await until(w, 'the call going on', () => facts().find((f) => f.state !== 'ringing'));
    expect(going).toMatchObject({ state: 'ongoing', answeredAt: T0 + 3_000 });
    await cmd(w, { t: 'call', call: 'c6', op: 'leave' });
    const over = facts().at(-1)!;
    expect(over).toMatchObject({ state: 'ended', outcome: 'answered', answeredAt: T0 + 3_000 });
    expect(over.endedAt).toBeGreaterThanOrEqual(T0 + 3_000);
  });

  test('an outgoing 1:1 call from dither-chat emits a call line and callState, updated on connect and end', async () => {
    const mark = w.events.length;
    await cmd(w, { t: 'call', call: 'c-out', op: 'join', conversation: `dm:${SELF}:${ALICE}`, mode: 'bridge', ring: true });
    const started = w.events.slice(mark);
    const startMsg = started.find((e): e is Extract<AdapterEvent, { t: 'message' }> => e.t === 'message' && e.message.kind === 'call');
    expect(startMsg?.message).toMatchObject({ conversation: `dm:${SELF}:${ALICE}`, author: SELF, kind: 'call', body: '📞 Calling…' });
    expect(started.find((e): e is Extract<AdapterEvent, { t: 'callState' }> => e.t === 'callState')).toMatchObject({
      call: { nativeId: 'desktop:c-out', conversation: `dm:${SELF}:${ALICE}`, caller: SELF, state: 'ringing', outgoing: true },
    });
    // Connected with video: ongoing callState, then leave ends it as answered video call on the same message id.
    const mid = w.events.length;
    w.desk!.hear({
      ev: 'call',
      call: 'c-out',
      state: {
        target: { peer: ALICE },
        participants: [{ id: ALICE, muted: false, deafened: false, speaking: false, video: true }],
        video: [],
        self: { connected: true, muted: false, deafened: false, camera: true, streaming: false },
      },
    });
    expect(w.events.slice(mid).find((e): e is Extract<AdapterEvent, { t: 'callState' }> => e.t === 'callState')).toMatchObject({
      call: { nativeId: 'desktop:c-out', state: 'ongoing', outgoing: true, video: true },
    });
    const endMark = w.events.length;
    await cmd(w, { t: 'call', call: 'c-out', op: 'leave' });
    const ended = w.events.slice(endMark);
    expect(ended.find((e): e is Extract<AdapterEvent, { t: 'callState' }> => e.t === 'callState')).toMatchObject({
      call: { nativeId: 'desktop:c-out', state: 'ended', outgoing: true, video: true, outcome: 'answered' },
    });
    const endMsg = ended.find((e): e is Extract<AdapterEvent, { t: 'message' }> => e.t === 'message' && e.message.kind === 'call');
    expect(endMsg?.message.nativeId).toBe(startMsg!.message.nativeId);
    expect(endMsg?.message.body).toMatch(/^📞 Video call, /);
    // Synced callHistory for that same outgoing call is deduped.
    const dupMark = w.events.length;
    w.desk!.hear({
      ev: 'history',
      call: { callId: '9901', target: { peer: ALICE }, mode: 'Direct', type: 'Video', direction: 'Outgoing', status: 'Accepted', timestamp: startMsg!.message.ts + 500, endedTimestamp: startMsg!.message.ts + 20_000 },
    });
    expect(w.events.slice(dupMark)).toEqual([]);
  });

  test('synced callHistory from phone emits outgoing calls and updates phone-answered incoming calls without duplicating', async () => {
    const T1 = 1_793_400_000_000;
    const mark = w.events.length;
    // Outgoing call placed from your phone: Accepted then ended 5 minutes later.
    w.desk!.hear({
      ev: 'history',
      call: { callId: '7701', target: { peer: ALICE }, mode: 'Direct', type: 'Audio', direction: 'Outgoing', status: 'Accepted', timestamp: T1, endedTimestamp: null },
    });
    w.desk!.hear({
      ev: 'history',
      call: { callId: '7701', target: { peer: ALICE }, mode: 'Direct', type: 'Audio', direction: 'Outgoing', status: 'Accepted', timestamp: T1, endedTimestamp: T1 + 5 * 60_000 },
    });
    const outMsgs = w.events.slice(mark).filter((e): e is Extract<AdapterEvent, { t: 'message' }> => e.t === 'message' && e.message.kind === 'call');
    expect(outMsgs.map((e) => e.message.body)).toEqual(['📞 Call going on', '📞 Call, 5 min']);
    expect(outMsgs[0].message.nativeId).toBe(outMsgs[1].message.nativeId);
    expect(outMsgs[0].message.author).toBe(SELF);
    const outStates = w.events.slice(mark).filter((e): e is Extract<AdapterEvent, { t: 'callState' }> => e.t === 'callState' && e.call.nativeId === '7701');
    expect(outStates.map((e) => e.call)).toMatchObject([
      { state: 'ongoing', outgoing: true },
      { state: 'ended', outgoing: true, outcome: 'answered', endedAt: T1 + 5 * 60_000 },
    ]);

    // Incoming call already heard by signal-cli and answered on phone: Desktop history updates duration without a second message.
    const T2 = T1 + 10 * 60_000;
    push(w, { sourceUuid: ALICE, timestamp: T2, callMessage: { offerMessage: { id: 7702, type: 'AUDIO_CALL' } } });
    await until(w, 'offer 7702', () => w.events.some((e) => e.t === 'callState' && e.call.nativeId === '7702'));
    push(w, { sourceUuid: ALICE, timestamp: T2 + 2_000, callMessage: { hangupMessage: { id: 7702, type: 'ACCEPTED', deviceId: 1 } } });
    await until(w, 'elsewhere 7702', () => w.events.some((e) => e.t === 'callState' && e.call.nativeId === '7702' && e.call.outcome === 'elsewhere'));
    const hMark = w.events.length;
    w.desk!.hear({
      ev: 'history',
      call: { callId: '7702', target: { peer: ALICE }, mode: 'Direct', type: 'Audio', direction: 'Incoming', status: 'Accepted', timestamp: T2, endedTimestamp: T2 + 2_000 + 4 * 60_000 },
    });
    const hMsgs = w.events.slice(hMark).filter((e): e is Extract<AdapterEvent, { t: 'message' }> => e.t === 'message' && e.message.kind === 'call');
    expect(hMsgs.length).toBe(1);
    expect(hMsgs[0].message.nativeId).toBe(`${ALICE}:${T2}`);
    expect(hMsgs[0].message.body).toBe('📞 Call, 4 min');
  });

  test('its hook gone: a call through it is over for the device, and the call capabilities go with it', async () => {
    await cmd(w, { t: 'call', call: 'c5', op: 'join', conversation: `dm:${SELF}:${ALICE}`, mode: 'bridge' });
    const before = hellos(w).length;
    const mark = w.events.length;
    w.desk!.set(w.desk!.app, false);
    expect(w.events.slice(mark).filter((e) => e.t === 'call')).toEqual([{ t: 'call', call: 'c5', ended: 'Signal Desktop stopped' }]);
    const h = await until(w, 'a new hello', () => hellos(w).length > before && hellos(w).at(-1));
    expect(h.capabilities).toEqual(CAPABILITIES);
    await expect(cmd(w, { t: 'call', call: 'c9', op: 'join', conversation: `dm:${SELF}:${ALICE}`, mode: 'bridge' })).rejects.toThrow(/not set up/);
  });

  test('Desktop stops with the adapter', async () => {
    await w.adapter.shutdown();
    expect(w.desk!.stopped).toBe(1);
  });
});

describe('calls setting on, the primary device (signal-cli registered the number)', () => {
  let w: World;
  beforeAll(async () => {
    w = await world({ calls: true }, true);
  });
  afterAll(() => done(w));

  test('Desktop showing its code is linked with signal-cli addDevice, once per code', async () => {
    w.desk!.set({ ready: true, signedIn: false, linkUrl: 'sgnl://linkdevice?uuid=AAA&pub_key=BBB' }, true);
    await until(w, 'addDevice', () => rpc(w, 'addDevice').length === 1);
    expect(rpc(w, 'addDevice')[0].params).toEqual({ uri: 'sgnl://linkdevice?uuid=AAA&pub_key=BBB' });
    w.desk!.set({ ready: true, signedIn: false, linkUrl: 'sgnl://linkdevice?uuid=AAA&pub_key=BBB' }, true);
    await Bun.sleep(100);
    expect(rpc(w, 'addDevice').length).toBe(1);
    // Nothing of the code reaches the log.
    expect(w.logs.join('\n')).not.toMatch(/AAA|BBB/);
  });
});

describe('a calls-only account (the call lab): Signal Desktop alone, no signal-cli', () => {
  const events: AdapterEvent[] = [];
  let dir: string;
  let adapter: SignalAdapter;
  let desk: StubDesktop;
  const w = () => ({ dir, adapter, events, logs: [], desk, made: 1 }) as World;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dither-sig-callsonly-'));
    const host: AdapterHost = { emit: (ev) => events.push(ev), log: () => {}, accountDir: dir, config: { callsOnly: true, peers: [ALICE.toUpperCase(), 'not-an-aci'] }, secret: () => ({}), saveSecret: () => {} };
    adapter = new SignalAdapter(host, {
      signalCli: async () => {
        throw new Error('a calls-only account runs no signal-cli');
      },
      desktop: (o) => {
        desk = new StubDesktop(o);
        desk.request = (async (op: string, body: Record<string, unknown> = {}) => {
          desk.asked.push({ op, body });
          return op === 'names' ? { [ALICE]: 'Ann Lee' } : { ok: true };
        }) as CallsHost['request'];
        return desk;
      },
    });
    await adapter.start();
  });
  afterAll(async () => {
    await adapter.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  test('it offers calls only, and asks for the link with Desktop’s code', async () => {
    expect(events[0]).toMatchObject({ t: 'hello', capabilities: ['callStates'] });
    expect(desk.started).toBe(1);
    desk.set({ ready: true, signedIn: false, linkUrl: 'sgnl://linkdevice?uuid=AAA&pub_key=BBB' }, true);
    const st = await until(w(), 'the link code', () => events.find((e) => e.t === 'status' && e.attention?.qr));
    expect(st).toMatchObject({ status: 'attention', attention: { kind: 'link_device', qr: 'sgnl://linkdevice?uuid=AAA&pub_key=BBB' }, layers: [{ name: 'calls', state: 'waiting' }] });
  });

  test('linked: online as itself, with a 1:1 for each listed peer and nothing else, and the call capabilities', async () => {
    const mark = events.length;
    desk.set({ ready: true, signedIn: true, aci: SELF.toUpperCase() });
    await until(w(), 'online', () => events.slice(mark).find((e) => e.t === 'status' && e.status === 'online'));
    const out = events.slice(mark).filter((e) => e.t !== 'status');
    expect(out).toEqual([
      { t: 'hello', network: 'signal', version: expect.any(String), capabilities: ['callStates', ...CALL_CAPS] },
      { t: 'identity', identity: { nativeId: ALICE, displayName: 'Ann Lee', contact: true } },
      { t: 'conversation', conversation: { nativeId: `dm:${SELF}:${ALICE}`, shape: 'direct', participants: [SELF, ALICE], encrypted: true } },
    ]);
    expect(desk.asked.find((a) => a.op === 'names')!.body).toEqual({ peers: [ALICE] });
    await cmd(w(), { t: 'call', call: 'c1', op: 'join', conversation: `dm:${SELF}:${ALICE}`, mode: 'bridge' });
    expect(desk.asked.at(-1)).toMatchObject({ op: 'join', body: { target: { peer: ALICE } } });
  });

  test('on a reconnect to the hub it says its peers again', () => {
    const mark = events.length;
    adapter.onHubConnect();
    expect(events.slice(mark).filter((e) => e.t === 'conversation').length).toBe(1);
  });

  test('calls wake Desktop before requests, track callActive, and incoming 1:1 rings pre-thaw Desktop', async () => {
    const w2 = await world({ calls: true });
    try {
      w2.desk!.set({ ready: true, signedIn: true, aci: SELF }, true);
      w2.desk!.wakes = [];
      w2.desk!.callActiveLog = [];

      // Incoming 1:1 call offer from signal-cli pre-thaws Signal Desktop immediately.
      w2.adapter.received({
        envelope: {
          sourceUuid: ALICE,
          timestamp: Date.now(),
          callMessage: { offerMessage: { id: 999001, type: 'AUDIO_CALL' } },
        },
      });
      expect(w2.desk!.wakes).toContain('incoming call');

      // Outgoing/answer join wakes Desktop and marks callActive true until leave.
      await cmd(w2, { t: 'call', call: 'c-wake', op: 'join', conversation: `dm:${SELF}:${ALICE}`, mode: 'bridge' });
      expect(w2.desk!.wakes).toContain('call');
      expect(w2.desk!.callActiveLog).toContain(true);

      await cmd(w2, { t: 'call', call: 'c-wake', op: 'leave', conversation: `dm:${SELF}:${ALICE}` });
      expect(w2.desk!.callActiveLog.at(-1)).toBe(false);
    } finally {
      await done(w2);
    }
  });

  test('SignalDesktop keeps freezing off by default and opts in via config or DITHER_SIGNAL_FREEZE', () => {
    const prev = process.env.DITHER_SIGNAL_FREEZE;
    const make = (freezeIdleMs?: number) =>
      new SignalDesktop({ accountDir: dir, log: () => {}, onEvent: () => {}, onChange: () => {}, ...(freezeIdleMs !== undefined ? { freezeIdleMs } : {}) }) as unknown as {
        freezeIdleMs: number;
      };
    try {
      delete process.env.DITHER_SIGNAL_FREEZE;
      expect(make().freezeIdleMs).toBe(0);
      expect(make(90_000).freezeIdleMs).toBe(90_000);
      process.env.DITHER_SIGNAL_FREEZE = '1';
      expect(make().freezeIdleMs).toBe(120_000);
      process.env.DITHER_SIGNAL_FREEZE = '45';
      expect(make().freezeIdleMs).toBe(45_000);
      process.env.DITHER_SIGNAL_FREEZE = '0';
      expect(make().freezeIdleMs).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.DITHER_SIGNAL_FREEZE;
      else process.env.DITHER_SIGNAL_FREEZE = prev;
    }
  });
});
