import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { CallSelf } from '@dither-chat/protocol';

// Run the real preload against a minimal Desktop store. Advance its polls by hand.
async function desktop(callMode: 'Direct' | 'Group', isIncoming = false) {
  const conversationId = 'chat';
  const call = { conversationId, callMode, isIncoming, callState: isIncoming ? 'ringing' : 'idle' };
  const state = {
    user: { ourAci: 'self' },
    conversations: { conversationLookup: { chat: { serviceId: 'peer' } } },
    calling: { callsByConversation: { chat: call }, activeCallState: { conversationId, callMode, state: 'Active' } },
  };
  const states: CallSelf[] = [];
  const polls: (() => void)[] = [];
  const socket = {
    setEncoding() {},
    on() {},
    write(line: string) {
      const event = JSON.parse(line);
      if (event.ev === 'call' && event.state) states.push(event.state.self);
    },
  };
  const window = {
    reduxStore: { getState: () => state },
    reduxActions: { calling: { startCallingLobby() {}, startCall() {}, setOutgoingRing() {}, acceptCall() {} } },
    ConversationController: { lookupOrCreate: () => ({ id: conversationId }), get: () => ({ id: conversationId }) },
  };
  const preload = readFileSync(new URL('../src/desktop/hook/preload.cjs', import.meta.url), 'utf8');
  const ops = runInNewContext(preload + '\nwindow.__dither.OPS', {
    window,
    location: { pathname: '/background.html' },
    process: { env: { DITHER_HOOK_SOCKET: 'fake', DITHER_HOOK_LAB: '1' } },
    require: (name: string) => (name === 'node:net' ? { connect: () => socket } : null),
    MediaDevices: class {},
    setInterval: (fn: () => void) => polls.push(fn),
  });
  await ops.join({ call: 'test', target: callMode === 'Direct' ? { peer: 'peer' } : { group: 'group' } });
  return {
    states,
    poll(next: string) {
      call.callState = next;
      for (const fn of polls) fn();
    },
  };
}

test('outgoing progress reaches the device even when the roster and audio flags stay the same', async () => {
  const { states, poll } = await desktop('Direct');
  expect(states).toMatchObject([{ connected: false, outgoingState: 'calling' }]);
  poll('idle');
  poll('ringing');
  poll('ringing');
  poll('connected');
  poll('connecting'); // RingRTC reconnecting after answer
  expect(states.map((s) => [s.connected, s.outgoingState])).toEqual([
    [false, 'calling'],
    [false, 'ringing'],
    [true, undefined],
    [false, undefined],
  ]);
});

test('answering a call or joining a group never reports outgoing progress', async () => {
  for (const { states, poll } of [await desktop('Direct', true), await desktop('Group')]) {
    poll('ringing');
    expect(states.map((s) => s.outgoingState)).toEqual([undefined]);
  }
});
