/**
 * Cgroup v2 memory reclaim and freeze helpers for user-owned systemd scopes (Linux).
 *
 * Inside a delegated user scope (such as `systemd-run --user --scope`), the user owns `cgroup.freeze`,
 * `cgroup.events`, `memory.current`, `memory.swap.current`, and `memory.reclaim`. These helpers let:
 * - `dither-accounts` manually push an idle extractor's RAM pages into swap/zram (`reclaimCgroup`);
 * - `SignalDesktop` freeze its Electron sub-scope and reclaim its RAM on idle standby, then thaw it in <1 ms on a call
 *   or incoming ring (`freezeCgroup` / `thawCgroup`).
 *
 * Non-Linux hosts or scopes without writable cgroup v2 controls degrade cleanly (`cgroupWritable` returns false).
 */
import { accessSync, constants, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface CgroupMemory {
  ram: number;
  swap: number;
}

export interface ReclaimResult {
  beforeRam: number;
  afterRam: number;
  beforeSwap: number;
  afterSwap: number;
  reclaimed: number;
}

const CGROUP_ROOT = '/sys/fs/cgroup';

/** Absolute cgroup v2 directory path for a PID, or null if unreadable / not cgroup v2. */
export function cgroupOfPid(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cgroup`, 'utf8');
    for (const line of raw.split('\n')) {
      const m = line.match(/^0::(.+)$/);
      if (m && m[1]) return join(CGROUP_ROOT, m[1].replace(/^\/+/, ''));
    }
  } catch {
    /* process gone or non-Linux */
  }
  return null;
}

/** True when `file` inside `cgroupDir` exists and is writable by this user. */
export function cgroupFileWritable(cgroupDir: string, file: string): boolean {
  try {
    accessSync(join(cgroupDir, file), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when both `cgroup.freeze` and `memory.reclaim` are writable in this cgroup. */
export function cgroupWritable(cgroupDir: string): boolean {
  return cgroupFileWritable(cgroupDir, 'cgroup.freeze') && cgroupFileWritable(cgroupDir, 'memory.reclaim');
}

function readBytes(cgroupDir: string, file: string): number {
  try {
    const v = Number(readFileSync(join(cgroupDir, file), 'utf8').trim());
    return Number.isFinite(v) && v >= 0 ? v : 0;
  } catch {
    return 0;
  }
}

export function readCgroupMemory(cgroupDir: string): CgroupMemory {
  return {
    ram: readBytes(cgroupDir, 'memory.current'),
    swap: readBytes(cgroupDir, 'memory.swap.current'),
  };
}

/**
 * Ask the kernel to reclaim `bytes` (default: current RAM usage) from `cgroupDir` into swap/zram.
 *
 * Linux's `memory.reclaim` returns EAGAIN when it reclaimed less than requested (e.g. pinned kernel/page-table memory
 * cannot be swapped); that is normal partial success, not an error.
 */
export function reclaimCgroup(cgroupDir: string, bytes?: number): ReclaimResult {
  const before = readCgroupMemory(cgroupDir);
  const target = bytes !== undefined ? Math.max(0, Math.floor(bytes)) : before.ram;
  if (target > 0) {
    const path = join(cgroupDir, 'memory.reclaim');
    try {
      writeFileSync(path, String(target));
    } catch (e: any) {
      // EAGAIN means the kernel reclaimed as much as it could before hitting unreclaimable pages.
      if (e?.code !== 'EAGAIN') throw e;
    }
  }
  const after = readCgroupMemory(cgroupDir);
  return {
    beforeRam: before.ram,
    afterRam: after.ram,
    beforeSwap: before.swap,
    afterSwap: after.swap,
    reclaimed: Math.max(0, before.ram - after.ram),
  };
}

function isFrozen(cgroupDir: string): boolean {
  try {
    return /^frozen 1$/m.test(readFileSync(join(cgroupDir, 'cgroup.events'), 'utf8'));
  } catch {
    return false;
  }
}

/** Freeze all processes in `cgroupDir` (`cgroup.freeze = 1`) and wait for `frozen 1` (typically <1 ms). */
export async function freezeCgroup(cgroupDir: string, timeoutMs = 2000): Promise<void> {
  writeFileSync(join(cgroupDir, 'cgroup.freeze'), '1');
  const end = Date.now() + timeoutMs;
  while (!isFrozen(cgroupDir)) {
    if (Date.now() > end) throw new Error(`cgroup ${cgroupDir} did not freeze within ${timeoutMs} ms`);
    await Bun.sleep(5);
  }
}

/** Thaw all processes in `cgroupDir` (`cgroup.freeze = 0`) and wait for `frozen 0` (typically <1 ms). */
export async function thawCgroup(cgroupDir: string, timeoutMs = 2000): Promise<void> {
  writeFileSync(join(cgroupDir, 'cgroup.freeze'), '0');
  const end = Date.now() + timeoutMs;
  while (isFrozen(cgroupDir)) {
    if (Date.now() > end) throw new Error(`cgroup ${cgroupDir} did not thaw within ${timeoutMs} ms`);
    await Bun.sleep(5);
  }
}
