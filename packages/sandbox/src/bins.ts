/**
 * Programs the native-app sandbox runs, found by packages/browser's resolveBin (bins.ts there): an environment
 * override, then the prepared copy from the repo's pinned nixpkgs (DITHER_BINS), then PATH and known places, resolved
 * to their real /nix/store path. All of them are pinned (nix/bins.json): never built while a sandbox starts.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type BinSpec, DISPLAY_BINS, type Log, resolveBin, tryBin } from '@dither-accounts/browser/bins';

export { type BinSpec, type Log, resolveBin, tryBin };

export const BINS = {
  xvfb: DISPLAY_BINS.xvfb,
  x11vnc: DISPLAY_BINS.x11vnc,
  bwrap: { name: 'bwrap', env: 'BWRAP_BIN', nix: 'bubblewrap', pinned: true },
  pasta: { name: 'pasta', env: 'PASTA_BIN', nix: 'passt', pinned: true },
  dbusDaemon: { name: 'dbus-daemon', env: 'DBUS_DAEMON_BIN', nix: 'dbus', candidates: ['/run/current-system/sw/bin/dbus-daemon'], pinned: true },
  xdotool: DISPLAY_BINS.xdotool,
  pulseaudio: { name: 'pulseaudio', env: 'PULSEAUDIO_BIN', nix: 'pulseaudio', pinned: true },
  pipewire: { name: 'pipewire', env: 'PIPEWIRE_BIN', nix: 'pipewire', pinned: true },
  wireplumber: { name: 'wireplumber', env: 'WIREPLUMBER_BIN', nix: 'wireplumber', pinned: true },
  sh: { name: 'sh', env: 'SANDBOX_SH_BIN', nix: 'bash', candidates: ['/bin/sh'], pinned: true },
  env: { name: 'env', env: 'SANDBOX_COREUTILS_ENV', nix: 'coreutils', candidates: ['/usr/bin/env'], pinned: true },
  /** X apps on the wayland backend: an Xwayland of the app's own, inside its sandbox (AppSandboxOptions.x11App). */
  satellite: { name: 'xwayland-satellite', env: 'XWAYLAND_SATELLITE_BIN', nix: 'xwayland-satellite', pinned: true },
} satisfies Record<string, BinSpec>;

export interface SandboxBins {
  bwrap: string;
  dbusDaemon: string;
  /** dbus-send from the same package as dbus-daemon: what the shims call. */
  dbusSend: string;
  sh: string;
  /** coreutils' bin directory: the sandbox's PATH after the shims. */
  coreutils: string;
  pasta: string | null;
  /** Only when the sandbox has audio devices (AppSandboxOptions.audio): PipeWire + pipewire-pulse + WirePlumber. */
  pipewire: string | null;
  pipewirePulse: string | null;
  pwMetadata: string | null;
  wireplumber: string | null;
}

/** What every native-app sandbox runs besides its screen (screen.ts resolves the display backend's own programs). */
export function sandboxBins(log: Log, want: { pasta: boolean; audio?: boolean; pulseaudio?: boolean }): SandboxBins {
  const dbusDaemon = resolveBin(BINS.dbusDaemon, log);
  const dbusSend = join(dirname(dbusDaemon), 'dbus-send');
  if (!existsSync(dbusSend)) throw new Error(`${dirname(dbusDaemon)} has dbus-daemon but no dbus-send`);
  const sh = resolveBin(BINS.sh, log);
  const env = resolveBin(BINS.env, log);
  for (const [name, p] of Object.entries({ 'dbus-daemon': dbusDaemon, sh, env })) {
    if (!p.startsWith('/nix/store/')) throw new Error(`${name} is ${p}, outside /nix/store, so the sandbox cannot run it`);
  }
  const wantAudio = !!(want.audio ?? want.pulseaudio);
  let pipewire: string | null = null;
  let pipewirePulse: string | null = null;
  let pwMetadata: string | null = null;
  let wireplumber: string | null = null;
  if (wantAudio) {
    pipewire = resolveBin(BINS.pipewire, log);
    const pwDir = dirname(pipewire);
    pipewirePulse = join(pwDir, 'pipewire-pulse');
    pwMetadata = join(pwDir, 'pw-metadata');
    for (const [name, p] of [
      ['pipewire-pulse', pipewirePulse],
      ['pw-metadata', pwMetadata],
    ] as const) {
      if (!existsSync(p)) throw new Error(`${pwDir} has pipewire but no ${name}`);
    }
    wireplumber = resolveBin(BINS.wireplumber, log);
  }
  return {
    bwrap: resolveBin(BINS.bwrap, log),
    dbusDaemon,
    dbusSend,
    sh,
    coreutils: dirname(env),
    pasta: want.pasta ? tryBin(BINS.pasta, log) : null,
    pipewire,
    pipewirePulse,
    pwMetadata,
    wireplumber,
  };
}
