/**
 * Calls from here, through Signal Desktop (desktop.ts), in dither-chat's bridge format (its docs/calls.md, "Video
 * (bridge mode)"): the hub's `call` and `declineCall` commands become the hook's ops, and the hook's news becomes `call`
 * and `callState` events. Only while the account's `calls` setting is on and Desktop is linked and running.
 *
 * Conversations are the signal kind's own ids (`dm:<self>:<peer>`, `group:<id>`); the hook names them by ACI or group
 * id. 1:1 rings are already said by calls.ts from what signal-cli receives; group rings, which signal-cli does not show,
 * come from Desktop.
 */
import type * as P from '@dither-chat/protocol';
import { callLine } from '@dither-chat/protocol';
import { directConversation, msgId, parseConversation } from '../mapping.ts';
import type { CallsHost, HookCallHistory, HookEvent, HookTarget } from './desktop.ts';

type Log = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown) => void;

/** What a linked, running Desktop adds to the account's capabilities. */
export const CALL_CAPABILITIES: P.Capability[] = ['calls', 'declineCall', 'ringCalls', 'callVideo'];

export interface CallsOptions {
  host: CallsHost;
  /** This account's ACI (lowercase), once known. */
  self: () => string | null;
  emit: (ev: P.AdapterEvent) => void;
  log: Log;
  /** This account is the primary device (signal-cli registered the number), so it links Desktop itself. */
  isPrimary: () => boolean;
  /** signal-cli's addDevice: link a device by the code it shows. */
  addDevice: (uri: string) => Promise<void>;
  /** A call through Desktop in a chat ended (left, hung up, or Desktop gone), at `at`. */
  left?: (conversation: string, at: number) => void;
  /** Whether signal-cli already recorded this 1:1 call id (avoid duplicates when Desktop syncs it too). */
  knownCall?: (callId: string) => boolean;
  /** Whether an incoming 1:1 call is currently ringing in this conversation. */
  ringingIn?: (conversation: string) => boolean;
  /** Update a call signal-cli already heard when Desktop's synced history learns how/when it ended. */
  finishKnownCall?: (callId: string, o: { outcome: P.CallOutcome; endedAt?: number; video?: boolean }) => void;
}

interface OutgoingCall {
  conversation: string;
  peer: string;
  startedAt: number;
  answeredAt?: number;
  video: boolean;
  message: P.MessageFact;
}

/** How long after starting a call from dither-chat Desktop's callHistory entry still matches it. */
const OUTGOING_DEDUP_MS = 30_000;

export class DesktopCalls {
  /** The call the device is in, by the hub's call id: its conversation. */
  private calls = new Map<string, string>();
  /** Outgoing 1:1 calls placed through Desktop from dither-chat, keyed by hub call id. */
  private outgoing = new Map<string, OutgoingCall>();
  /** Recent outgoing 1:1 calls placed from dither-chat so Desktop's callHistory does not emit a second line. */
  private recentOutgoing: { conversation: string; startedAt: number; callId?: string }[] = [];
  /** Synced 1:1 call messages emitted from Desktop's callHistory, keyed by Signal callId (newest 50). */
  private historyMessages = new Map<string, P.MessageFact>();
  private linkingUrl: string | null = null;
  /** Group rings heard, by ring id: when each started. */
  private rings = new Map<string, number>();

  constructor(private o: CallsOptions) {}

  /** Whether Desktop is in a call in this chat now. */
  inCall(conversation: string): boolean {
    for (const c of this.calls.values()) if (c === conversation) return true;
    return false;
  }

  private done(call: string) {
    const conversation = this.calls.get(call);
    if (conversation === undefined) return;
    this.calls.delete(call);
    if (this.calls.size === 0) this.o.host.setCallActive?.(false);
    const oc = this.outgoing.get(call);
    if (oc) {
      this.outgoing.delete(call);
      const now = Date.now();
      const endedAt = Math.max(now, oc.answeredAt ?? oc.startedAt);
      const outcome: P.CallOutcome = oc.answeredAt !== undefined ? 'answered' : 'cancelled';
      const body = callLine({ state: 'ended', outcome, video: oc.video, outgoing: true, startedAt: oc.startedAt, answeredAt: oc.answeredAt, endedAt });
      this.o.emit({
        t: 'callState',
        call: {
          nativeId: `desktop:${call}`,
          conversation: oc.conversation,
          caller: oc.message.author,
          startedAt: oc.startedAt,
          state: 'ended',
          outgoing: true,
          ...(oc.video ? { video: true } : {}),
          ...(oc.answeredAt !== undefined ? { answeredAt: oc.answeredAt } : {}),
          outcome,
          endedAt,
          message: oc.message.nativeId,
        },
      });
      this.o.emit({ t: 'message', message: { ...oc.message, body }, live: true });
    }
    this.o.left?.(conversation, Date.now());
  }

  capabilities(): P.Capability[] {
    return this.o.host.ready ? CALL_CAPABILITIES : [];
  }

  conversationOf(t: HookTarget): string | null {
    const self = this.o.self();
    if (!self) return null;
    if ('group' in t) return `group:${t.group}`;
    return `dm:${self}:${t.peer.toLowerCase()}`;
  }

  targetOf(conversation: string): HookTarget {
    const self = this.o.self();
    const t = self ? parseConversation(conversation, self) : null;
    if (!t || t.kind === 'self') throw new Error('Calls go to a person or a group on this account');
    return t.kind === 'group' ? { group: t.groupId } : { peer: t.peer };
  }

  /** Desktop changed (linked, link code, hook): a primary links it at once with its own code. */
  async onAppChange() {
    const app = this.o.host.app;
    if (!app || app.signedIn || !app.linkUrl || !this.o.isPrimary() || app.linkUrl === this.linkingUrl) return;
    this.linkingUrl = app.linkUrl;
    this.o.log('info', 'linking Signal Desktop to this account (its primary device)');
    try {
      await this.o.addDevice(app.linkUrl);
    } catch (e) {
      this.o.log('warn', `linking Signal Desktop failed: ${(e as Error).message}`);
      this.linkingUrl = null;
    }
  }

  async command(cmd: P.AdapterCommand): Promise<unknown> {
    if (!this.o.host.ready) throw new Error('Calls on this Signal account are not set up: turn on its calls setting and link Signal Desktop');
    await this.o.host.wake?.('call');
    if (cmd.t === 'declineCall') {
      await this.o.host.request('decline', { target: this.targetOf(cmd.conversation) });
      return {};
    }
    if (cmd.t !== 'call') throw new Error(`not a call command: ${cmd.t}`);
    switch (cmd.op) {
      case 'join': {
        if (cmd.mode !== 'bridge') throw new Error('Signal calls go through bridge mode');
        const target = this.targetOf(cmd.conversation);
        const wasRinging = !!this.o.ringingIn?.(cmd.conversation);
        this.calls.set(cmd.call, cmd.conversation);
        this.o.host.setCallActive?.(true);
        let res: { ok?: boolean; answered?: boolean } | undefined;
        try {
          res = await this.o.host.request<{ ok?: boolean; answered?: boolean }>('join', { call: cmd.call, target, ring: !!cmd.ring, muted: !!cmd.muted, deafened: !!cmd.deafened }, 40_000);
        } catch (e) {
          this.done(cmd.call);
          throw e;
        }
        // Outgoing 1:1 call placed through dither-chat: signal-cli never sees outgoing offers, so log it here.
        if (!res?.answered && !wasRinging && 'peer' in target) {
          const self = this.o.self();
          if (self) {
            const startedAt = Date.now();
            const peer = target.peer.toLowerCase();
            const message: P.MessageFact = {
              nativeId: msgId(self, startedAt),
              conversation: cmd.conversation,
              author: self,
              ts: startedAt,
              kind: 'call',
              body: callLine({ state: 'ringing', outgoing: true, startedAt }),
            };
            this.outgoing.set(cmd.call, { conversation: cmd.conversation, peer, startedAt, video: false, message });
            this.recentOutgoing.push({ conversation: cmd.conversation, startedAt });
            if (this.recentOutgoing.length > 20) this.recentOutgoing.shift();
            this.o.emit({ t: 'conversation', conversation: directConversation(self, peer) });
            this.o.emit({ t: 'message', message, live: true });
            this.o.emit({
              t: 'callState',
              call: { nativeId: `desktop:${cmd.call}`, conversation: cmd.conversation, caller: self, startedAt, state: 'ringing', outgoing: true, message: message.nativeId },
            });
          }
        }
        return {};
      }
      case 'signal':
        return this.o.host.request('signal', { call: cmd.call, data: cmd.data });
      case 'leave':
        this.done(cmd.call);
        return this.o.host.request('leave', { call: cmd.call });
      case 'mute':
        return this.o.host.request('mute', { call: cmd.call, muted: cmd.muted, deafened: cmd.deafened });
      case 'video':
        return this.o.host.request('video', { call: cmd.call, camera: cmd.camera, screen: cmd.screen, screenAudio: !!cmd.screenAudio });
      case 'note':
        return { ignored: true };
      default:
        throw new Error(`Signal calls do not have ${cmd.op}`);
    }
  }

  /** Desktop went away (its window crashed or reloaded): every call through it is over, for the device too. */
  endAll(reason: string) {
    for (const call of [...this.calls.keys()]) {
      this.done(call);
      this.o.emit({ t: 'call', call, ended: reason });
    }
  }

  /** The hook's news as adapter events. */
  onHook(ev: HookEvent) {
    if (ev.ev === 'call') {
      if (ev.signal !== undefined) this.o.emit({ t: 'call', call: ev.call, signal: ev.signal });
      if (ev.state) {
        const conversation = this.calls.get(ev.call) ?? this.conversationOf(ev.state.target);
        if (!conversation) return;
        const { target: _t, ...rest } = ev.state;
        const oc = this.outgoing.get(ev.call);
        if (oc) {
          if (rest.self.camera || rest.participants.some((p) => p.video)) oc.video = true;
          if (rest.self.connected && oc.answeredAt === undefined) {
            oc.answeredAt = Date.now();
            this.o.emit({
              t: 'callState',
              call: {
                nativeId: `desktop:${ev.call}`,
                conversation: oc.conversation,
                caller: oc.message.author,
                startedAt: oc.startedAt,
                state: 'ongoing',
                outgoing: true,
                ...(oc.video ? { video: true } : {}),
                answeredAt: oc.answeredAt,
                message: oc.message.nativeId,
              },
            });
          }
        }
        this.o.emit({ t: 'call', call: ev.call, state: { conversation, ...rest } });
      }
      if (ev.ended !== undefined) {
        this.done(ev.call);
        this.o.emit({ t: 'call', call: ev.call, ended: ev.ended });
      }
      return;
    }
    if (ev.ev === 'history') {
      this.onHistory(ev.call);
      return;
    }
    if (ev.ev === 'ring') {
      const conversation = this.conversationOf(ev.target);
      if (!conversation) return;
      if (ev.state === 'ringing') this.rings.set(ev.ring, ev.at);
      const startedAt = this.rings.get(ev.ring) ?? ev.at;
      if (ev.state === 'ended') this.rings.delete(ev.ring);
      // Answered here: the call goes on (the hub has it as this device's call); else it stopped ringing unanswered.
      const fact: P.CallFact = {
        nativeId: `ring:${ev.ring}`,
        conversation,
        ...(ev.caller ? { caller: ev.caller.toLowerCase() } : {}),
        startedAt,
        ...(ev.state === 'ringing' ? { state: 'ringing', ringsSelf: true } : ev.joined ? { state: 'ongoing', answeredAt: ev.at } : { state: 'ended', outcome: 'missed', endedAt: ev.at }),
        ...(ev.video ? { video: true } : {}),
      };
      this.o.emit({ t: 'callState', call: fact });
    }
  }

  /**
   * One 1:1 call history update from Signal Desktop (e.g. an outgoing call placed on the phone, or a phone-side hangup
   * that signal-cli never receives). Deduplicates against signal-cli's CallBook and calls started from dither-chat.
   */
  private onHistory(h: HookCallHistory) {
    if (h.mode !== 'Direct' || !('peer' in h.target)) return;
    const self = this.o.self();
    if (!self) return;
    const peer = h.target.peer.toLowerCase();
    const conversation = this.conversationOf(h.target);
    if (!conversation) return;
    const video = h.type === 'Video';
    const outgoing = h.direction === 'Outgoing';
    let state: P.CallFact['state'];
    let outcome: P.CallOutcome | undefined;
    switch (h.status) {
      case 'Pending':
        state = 'ringing';
        break;
      case 'Accepted':
        if (h.endedTimestamp !== null) {
          state = 'ended';
          outcome = 'answered';
        } else {
          state = 'ongoing';
        }
        break;
      case 'Declined':
        state = 'ended';
        outcome = 'declined';
        break;
      case 'Missed':
      case 'MissedNotificationProfile':
        state = 'ended';
        outcome = outgoing ? 'cancelled' : 'missed';
        break;
      default:
        return;
    }
    if (this.o.knownCall?.(h.callId)) {
      if (state === 'ended' && outcome) {
        this.o.finishKnownCall?.(h.callId, { outcome, ...(h.endedTimestamp !== null ? { endedAt: h.endedTimestamp } : {}), video });
      }
      return;
    }
    if (outgoing) {
      const mine = this.recentOutgoing.find((r) => r.callId === h.callId || (!r.callId && r.conversation === conversation && Math.abs(r.startedAt - h.timestamp) <= OUTGOING_DEDUP_MS));
      if (mine) {
        mine.callId = h.callId;
        return;
      }
    }
    const author = outgoing ? self : peer;
    const existing = this.historyMessages.get(h.callId);
    const endedAt = h.endedTimestamp !== null ? Math.max(h.endedTimestamp, h.timestamp) : undefined;
    const body = callLine({ state, outcome, video, outgoing, startedAt: h.timestamp, endedAt });
    const message: P.MessageFact = existing ? { ...existing, body } : { nativeId: msgId(author, h.timestamp), conversation, author, ts: h.timestamp, kind: 'call', body };
    if (!existing) {
      this.historyMessages.set(h.callId, message);
      if (this.historyMessages.size > 50) this.historyMessages.delete(this.historyMessages.keys().next().value!);
      this.o.emit({ t: 'conversation', conversation: directConversation(self, peer) });
    }
    this.o.emit({ t: 'message', message, live: true });
    this.o.emit({
      t: 'callState',
      call: {
        nativeId: h.callId,
        conversation,
        caller: author,
        startedAt: h.timestamp,
        state,
        ...(outgoing ? { outgoing: true } : {}),
        ...(video ? { video: true } : {}),
        ...(outcome ? { outcome } : {}),
        ...(endedAt !== undefined ? { endedAt } : {}),
        message: message.nativeId,
      },
    });
  }
}
