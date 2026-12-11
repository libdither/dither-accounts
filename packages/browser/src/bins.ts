/**
 * Programs the sandboxes run, found the same way everywhere. Results are resolved to their real /nix/store path,
 * because inside a bubblewrap sandbox only /nix/store is there (a /run/current-system symlink would point nowhere).
 * packages/sandbox re-exports these.
 *
 * A pinned program (the screens', the screen share's, the native sandbox's, and Chromium: `pinned: true`) comes from the repo's
 * one nixpkgs (nix/pin.json), prepared ahead of time: the manager builds them at its start (packages/manager
 * prepare.ts, `nix-build nix -A dither-bins`) into an out-link in its data directory, which is their GC root, and hands
 * the directory to its extractors as DITHER_BINS; CI and the tests run `bun scripts/prepare-bins.ts`. The servers built
 * from forks this project keeps are a second out-link (dither-bins-forks), so DITHER_BINS is a list, `:` between,
 * like PATH. In order:
 *
 *   1. its environment override (SWAY_BIN …)
 *   2. <dir>/<attr> for each of DITHER_BINS's directories, the prepared package
 *   3. PATH (unless the spec says PATH's copy is the wrong one), then known places: a machine without Nix
 *   4. none: an error at once saying how to prepare it. An extractor never runs `nix build` for one, and never waits.
 *
 * Anything else (a native app a sandbox runs: Signal Desktop, Telegram Desktop, Haveno) is found by 1 and 3 only, and
 * is an error at once when it is not there: these are the machine's own install, kept up to date with it, not pinned
 * (nix/README.md "What is not pinned"). Nothing here ever builds, so resolving never blocks an extractor's event loop.
 */
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DisplayBackend } from '@dither-accounts/spec/display';

export type Log = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown) => void;

export interface BinSpec {
  /** The executable's file name (on PATH and in the nix output's bin/). */
  name: string;
  /** Environment variable that overrides it with a path. */
  env: string;
  /** Its nixpkgs attribute (in nix/bins.json when pinned). */
  nix: string;
  candidates?: string[];
  /** False when the copy on PATH is not the one to run (NixOS's sway is wrapped in dbus-run-session). Default true. */
  path?: boolean;
  /** The directory of the nix output it is in, when not bin/ (portals live in libexec/). */
  sub?: string;
  /** From the pinned nixpkgs, prepared ahead of time (above); never built by the process that runs it. */
  pinned?: boolean;
}

/**
 * Where the prepared packages are: directories of links named by attribute (nix/overlay.nix's dither-bins, and
 * dither-bins-forks when a backend needs it), `:` between them.
 */
export const BINS_ENV = 'DITHER_BINS';

/** A pinned program that is not prepared: says how to prepare it. */
export class BinNotPrepared extends Error {}

const cache = new Map<string, string>();

/**
 * Follow symlinks only until the path is in /nix/store, keeping the last name: a multi-call program (ImageMagick's
 * import, pasta → passt, coreutils' env) acts by the name it is run as, and inside the store every link still works.
 */
const real = (p: string) => {
  let cur = p;
  for (let i = 0; i < 40 && !cur.startsWith('/nix/store/'); i++) {
    try {
      if (!lstatSync(cur).isSymbolicLink()) return realpathSync(cur);
      cur = resolve(dirname(cur), readlinkSync(cur));
    } catch {
      return p;
    }
  }
  return cur;
};

/**
 * The prepared package's program: <dir>/<attr> (a link to the package's store path), then its bin/ or sub, in the first
 * of DITHER_BINS's directories that has it.
 */
export function preparedBin(spec: BinSpec, dirs = process.env[BINS_ENV]): string | null {
  for (const dir of (dirs ?? '').split(':')) {
    if (!dir) continue;
    try {
      const pkg = realpathSync(join(dir, spec.nix));
      const bin = join(pkg, spec.sub ?? 'bin', spec.name);
      if (existsSync(bin)) return bin;
    } catch {}
  }
  return null;
}

/** A binary's real path, or throws saying how to provide it. */
export function resolveBin(spec: BinSpec, log: Log): string {
  const key = `${spec.name}\0${spec.nix}`;
  const hit = cache.get(key);
  if (hit && existsSync(hit)) return hit;
  const found = (() => {
    const fromEnv = process.env[spec.env];
    if (fromEnv && existsSync(fromEnv)) return real(fromEnv);
    if (spec.pinned) {
      const prepared = preparedBin(spec);
      if (prepared) return prepared;
    }
    const onPath = spec.path === false ? null : Bun.which(spec.name);
    if (onPath) return real(onPath);
    for (const c of spec.candidates ?? []) if (existsSync(c)) return real(c);
    if (spec.pinned) {
      const dir = process.env[BINS_ENV];
      throw new BinNotPrepared(
        `${spec.name} is not prepared: ${dir ? `${dir} has no ${spec.nix} with ${spec.sub ?? 'bin'}/${spec.name}` : `${BINS_ENV} is not set`}. ` +
          `The manager prepares the sandboxes' programs at its start (docs/browser.md "Programs"); by hand: bun scripts/prepare-bins.ts --out <dir>, then ${BINS_ENV}=<dir>, or set ${spec.env}`,
      );
    }
    throw new Error(`${spec.name} is not installed here: install it on this machine (nixpkgs' ${spec.nix}, on PATH), or set ${spec.env} to its path`);
  })();
  cache.set(key, found);
  return found;
}

/** The same, or null when it cannot be had (for what the sandbox can do without). */
export function tryBin(spec: BinSpec, log: Log): string | null {
  try {
    return resolveBin(spec, log);
  } catch (e) {
    log('info', `${spec.name} unavailable: ${(e as Error).message}`);
    return null;
  }
}

/** The display backends' programs (screen.ts), pinned. */
export const DISPLAY_BINS = {
  xvfb: { name: 'Xvfb', env: 'XVFB_BIN', nix: 'xvfb', pinned: true },
  x11vnc: { name: 'x11vnc', env: 'X11VNC_BIN', nix: 'x11vnc', pinned: true },
  xdotool: { name: 'xdotool', env: 'XDOTOOL_BIN', nix: 'xdotool', pinned: true },
  import: { name: 'import', env: 'IMPORT_BIN', nix: 'imagemagick', pinned: true },
  // sway-unwrapped: NixOS's `sway` runs it under dbus-run-session, a session bus of its own we neither want nor stop.
  sway: { name: 'sway', env: 'SWAY_BIN', nix: 'sway-unwrapped', path: false, pinned: true },
  wayvnc: { name: 'wayvnc', env: 'WAYVNC_BIN', nix: 'wayvnc', pinned: true },
  grim: { name: 'grim', env: 'GRIM_BIN', nix: 'grim', pinned: true },
  // Puts characters a US keyboard lacks on keys of their own for typing on X (screen.ts, XScreen.type).
  xmodmap: { name: 'xmodmap', env: 'XMODMAP_BIN', nix: 'xmodmap', pinned: true },
  // Minimal EWMH tiling window manager for X11 displays (~0.5 MB PSS): maintains _NET_ACTIVE_WINDOW so popup menus
  // do not auto-close on missing-WM FocusOut, tiles the main window borderless and floats dialogs (screen.ts XScreen).
  bspwm: { name: 'bspwm', env: 'BSPWM_BIN', nix: 'bspwm', pinned: true },
  // TigerVNC's Xvnc (the tigervnc backend), from nixpkgs as it ships it. Not from PATH: other Xvnc builds share the name.
  tigervnc: { name: 'Xvnc', env: 'TIGERVNC_XVNC_BIN', nix: 'tigervnc', path: false, pinned: true },
  // KasmVNC's Xvnc (the kasmvnc backend), built from the owner's fork (nix/kasmvnc.nix).
  kasmvnc: { name: 'Xkasmvnc', env: 'KASMVNC_BIN', nix: 'kasmvnc', path: false, pinned: true },
  // TigerVNC's Wayland server (the wayland-tigervnc backend), built from the owner's fork (nix/w0vncserver.nix):
  // nixpkgs' own exits without a desktop portal and crashes on a seat with no keyboard.
  w0vncserver: { name: 'w0vncserver', env: 'W0VNCSERVER_BIN', nix: 'w0vncserver', path: false, pinned: true },
} satisfies Record<string, BinSpec>;

/** The programs each backend's screen starts (input and pictures aside): without them it cannot start. */
export const BACKEND_BINS: Record<DisplayBackend, BinSpec[]> = {
  x11: [DISPLAY_BINS.xvfb, DISPLAY_BINS.x11vnc],
  tigervnc: [DISPLAY_BINS.tigervnc],
  kasmvnc: [DISPLAY_BINS.kasmvnc],
  wayland: [DISPLAY_BINS.sway, DISPLAY_BINS.wayvnc, DISPLAY_BINS.grim],
  'wayland-tigervnc': [DISPLAY_BINS.sway, DISPLAY_BINS.w0vncserver, DISPLAY_BINS.grim],
};

/** Run a program, collect its stdout; reject with its stderr when it fails. */
export function run(cmd: string[], env: Record<string, string | undefined>, what: string, timeoutMs = 60_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = Bun.spawn(cmd, { env: cleanEnv(env), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs });
    void Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => {
      if (code === 0) resolve(Buffer.from(out));
      else reject(new Error(`${what} failed: ${err.trim().slice(0, 200) || `${cmd[0]?.split('/').pop()} exited ${code}`}`));
    }, reject);
  });
}

/** Without these an environment keeps whatever display the manager's own had. */
export const withoutDisplays = (env: Record<string, string | undefined>) => {
  const e = { ...env };
  delete e.DISPLAY;
  delete e.WAYLAND_DISPLAY;
  delete e.WAYLAND_SOCKET;
  return e;
};

/** An environment for Bun.spawn: a key set to undefined is left out (so it can remove what it would inherit). */
export function cleanEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * The environment that keeps a process off the machine's session: no session or system bus (an address in `dir` that
 * is never made: left unset, libdbus and GDBus would go to $XDG_RUNTIME_DIR/bus and the system bus's well-known path),
 * no audio server (PulseAudio's and PipeWire's addresses unset), and `dir` as its runtime directory, where they would
 * look next. What a sandbox's own session gives a client (screenshare.ts clientEnv) goes over it. Every process a
 * sandbox starts gets it, the browser's (sandbox.ts spawn) and the native-app sandbox's (packages/sandbox sandbox.ts
 * spawn): its screen's servers, its bus and audio server, the wrappers its app is started through. So none of them can
 * reach the machine's session either, even one that would look for it.
 */
export function noHostSession(dir: string): Record<string, string | undefined> {
  const none = `unix:path=${join(dir, 'no-bus')}`;
  return {
    XDG_RUNTIME_DIR: dir,
    DBUS_SESSION_BUS_ADDRESS: none,
    DBUS_SYSTEM_BUS_ADDRESS: none,
    PULSE_SERVER: undefined,
    PULSE_COOKIE: undefined,
    PULSE_CLIENTCONFIG: undefined,
    PIPEWIRE_REMOTE: undefined,
    PIPEWIRE_RUNTIME_DIR: undefined,
    // GTK's accessibility bridge looks for the accessibility bus on the session bus: there is none.
    NO_AT_BRIDGE: '1',
  };
}
