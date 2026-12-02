/**
 * On-demand Unix socket proxy for sandbox helper daemons (`x11vnc` for live view, `pulseaudio` for browser audio).
 *
 * The public Unix socket exists immediately (mode 0600, in a 0700 directory) so callers and health checks see it
 * unchanged, while the underlying daemon stays stopped (0 MiB RAM, 0 SysV SHM segments) until the first client
 * connects. Startup is fast on this machine (x11vnc ~60 ms, pulseaudio ~13 ms); once the last client leaves, the
 * daemon is cleanly stopped after `idleMs`.
 */
import { chmodSync, rmSync } from 'node:fs';
import type { Socket, Subprocess, UnixSocketListener } from 'bun';
import { endProcess, prepareVncSocket } from './vnc.ts';

export interface LazySocketProxyOptions {
  /** Human-readable daemon name for logs/health (e.g. 'x11vnc', 'pulseaudio'). */
  name: string;
  /** The public Unix socket path clients connect to (made 0600). */
  publicSocket: string;
  /** The internal Unix socket path the lazily spawned daemon listens on. */
  internalSocket: string;
  /** Spawn the backend daemon on `internalSocket` and resolve once it is ready to accept connections. */
  start: (internalSocket: string) => Promise<Subprocess>;
  /** How long after the last client disconnects before stopping the backend daemon (ms). */
  idleMs: number;
  log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  /** Called when client count transitions 0 -> 1 (`true`) or backend stops on idle (`false`). */
  onActive?: (active: boolean) => void;
  /** Called when a client connects (`true`) or all clients have disconnected (`false`), immediately without waiting for `idleMs`. */
  onClients?: (hasClients: boolean) => void;
  /** Called when backend health changes (failed start or recovered). */
  onHealth?: (h: { ok: true } | { ok: false; note: string }) => void;
}

interface ClientState {
  upstream: Socket<unknown> | null;
  toUpstream: Uint8Array[];
  toClient: Uint8Array[];
  closed: boolean;
}

/**
 * Write `chunk` to a non-blocking Bun socket, queuing any unwritten tail in `queue` and pausing `reader` until `drain`
 * flushes it. Bun's `socket.write()` does not buffer short writes on its own, so dropping the tail corrupts framed
 * protocols like RFB on multi-megabyte framebuffer updates.
 */
function writeOrQueue(dst: Socket<any>, queue: Uint8Array[], reader: Socket<any> | null, chunk: Uint8Array) {
  if (chunk.length === 0) return;
  if (queue.length > 0) {
    queue.push(chunk);
    reader?.pause();
    return;
  }
  const n = dst.write(chunk);
  if (n < chunk.length) {
    queue.push(chunk.subarray(n));
    reader?.pause();
  }
}

function flushQueue(dst: Socket<any>, queue: Uint8Array[], reader: Socket<any> | null) {
  while (queue.length > 0) {
    const head = queue[0]!;
    const n = dst.write(head);
    if (n < head.length) {
      queue[0] = head.subarray(n);
      return;
    }
    queue.shift();
  }
  reader?.resume();
}

export class LazySocketProxy {
  private listener: UnixSocketListener<ClientState> | null = null;
  private clients = new Set<Socket<ClientState>>();
  private proc: Subprocess | null = null;
  private starting: Promise<void> | null = null;
  private stoppingBackend: Promise<void> | null = null;
  private idleTimer: Timer | null = null;
  private stopped = false;
  private down: string | null = null;

  constructor(private o: LazySocketProxyOptions) {}

  /** True while the underlying backend daemon process is currently running. */
  get backendRunning(): boolean {
    return !!this.proc && this.proc.exitCode === null && !this.proc.signalCode;
  }

  /** Number of currently connected clients. */
  get clientCount(): number {
    return this.clients.size;
  }

  health(): { ok: true } | { ok: false; note: string } {
    return this.down ? { ok: false, note: this.down } : { ok: true };
  }

  /** Start listening on `publicSocket` without spawning the backend yet. */
  start() {
    if (this.stopped) throw new Error(`${this.o.name} lazy proxy is stopped`);
    prepareVncSocket(this.o.publicSocket);
    const self = this;
    this.listener = Bun.listen<ClientState>({
      unix: this.o.publicSocket,
      socket: {
        open(client) {
          client.data = { upstream: null, toUpstream: [], toClient: [], closed: false };
          self.onClientOpen(client);
        },
        data(client, buf) {
          const st = client.data;
          if (!st || st.closed) return;
          const bytes = new Uint8Array(buf);
          if (st.upstream) writeOrQueue(st.upstream, st.toUpstream, client, bytes);
          else st.toUpstream.push(bytes);
        },
        drain(client) {
          const st = client.data;
          if (!st || st.closed) return;
          flushQueue(client, st.toClient, st.upstream);
        },
        close(client) {
          self.onClientClose(client);
        },
        error(client) {
          self.onClientClose(client);
        },
      },
    });
    chmodSync(this.o.publicSocket, 0o600);
  }

  private onClientOpen(client: Socket<ClientState>) {
    if (this.stopped) {
      client.end();
      return;
    }
    const wasEmpty = this.clients.size === 0;
    this.clients.add(client);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (wasEmpty) {
      this.o.onClients?.(true);
      this.o.onActive?.(true);
    }
    void this.connectUpstream(client);
  }

  private onClientClose(client: Socket<ClientState>) {
    const st = client.data;
    if (st && !st.closed) {
      st.closed = true;
      st.toUpstream = [];
      st.toClient = [];
      try {
        st.upstream?.end();
      } catch {}
      st.upstream = null;
    }
    if (!this.clients.delete(client)) return;
    if (this.clients.size === 0 && !this.stopped) {
      this.o.onClients?.(false);
      this.scheduleIdleStop();
    }
  }

  private async connectUpstream(client: Socket<ClientState>) {
    try {
      await this.ensureBackend();
    } catch (e) {
      const msg = (e as Error).message.slice(0, 200);
      this.down = `${this.o.name} did not start on demand (${msg})`;
      this.o.log('warn', this.down);
      this.o.onHealth?.(this.health());
      if (!client.data.closed) client.end();
      return;
    }
    if (this.stopped || client.data.closed) return;
    if (this.down) {
      this.down = null;
      this.o.onHealth?.(this.health());
    }
    try {
      await Bun.connect({
        unix: this.o.internalSocket,
        socket: {
          open(up) {
            const st = client.data;
            if (st.closed) {
              up.end();
              return;
            }
            st.upstream = up;
            flushQueue(up, st.toUpstream, client);
          },
          data(up, data) {
            const st = client.data;
            if (st.closed) return;
            writeOrQueue(client, st.toClient, up, new Uint8Array(data));
          },
          drain(up) {
            const st = client.data;
            if (st.closed) return;
            flushQueue(up, st.toUpstream, client);
          },
          close() {
            if (!client.data.closed) client.end();
          },
          error() {
            if (!client.data.closed) client.end();
          },
        },
      });
    } catch (e) {
      this.o.log('warn', `${this.o.name} proxy connect failed: ${(e as Error).message}`);
      if (!client.data.closed) client.end();
    }
  }

  private ensureBackend(): Promise<void> {
    if (this.backendRunning && !this.stoppingBackend) return Promise.resolve();
    this.starting ??= (async () => {
      if (this.stoppingBackend) await this.stoppingBackend;
      if (this.backendRunning) return;
      await this.startBackend();
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startBackend() {
    if (this.stopped) throw new Error(`${this.o.name} proxy stopped`);
    prepareVncSocket(this.o.internalSocket);
    const t0 = performance.now();
    const p = await this.o.start(this.o.internalSocket);
    if (this.stopped) {
      await endProcess(p);
      rmSync(this.o.internalSocket, { force: true });
      throw new Error(`${this.o.name} proxy stopped during start`);
    }
    this.proc = p;
    this.o.log('debug', `${this.o.name} started on demand in ${Math.round(performance.now() - t0)} ms`);
    void p.exited.then(() => {
      if (this.proc !== p) return;
      this.proc = null;
      rmSync(this.o.internalSocket, { force: true });
      // Close any clients still attached to the exited backend so they can reconnect cleanly.
      for (const c of [...this.clients]) {
        try {
          c.end();
        } catch {}
      }
    });
  }

  private scheduleIdleStop() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.clients.size > 0 || this.stopped) return;
      void this.stopBackend();
    }, this.o.idleMs);
  }

  private stopBackend(): Promise<void> {
    if (this.stoppingBackend) return this.stoppingBackend;
    const p = this.proc;
    this.stoppingBackend = (async () => {
      if (p) {
        this.o.log('debug', `${this.o.name} idle for ${Math.round(this.o.idleMs / 1000)} s; stopping`);
        await endProcess(p);
      }
      if (this.proc === p) this.proc = null;
      rmSync(this.o.internalSocket, { force: true });
      if (this.clients.size === 0) this.o.onActive?.(false);
    })().finally(() => {
      this.stoppingBackend = null;
    });
    return this.stoppingBackend;
  }

  /** Stop listening, disconnect clients, and end the backend daemon if running. */
  async stop() {
    this.stopped = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    try {
      this.listener?.stop(true);
    } catch {}
    this.listener = null;
    for (const c of [...this.clients]) {
      try {
        c.data.upstream?.end();
      } catch {}
      try {
        c.end();
      } catch {}
    }
    this.clients.clear();
    if (this.starting) {
      try {
        await this.starting;
      } catch {}
    }
    await this.stopBackend();
    rmSync(this.o.publicSocket, { force: true });
  }
}
