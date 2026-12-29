import type { AboutKey } from './about.ts';

/** Evidence carried by one system message. References are native at the adapter, hub IDs in a view.
 * Never put permissions, safety digits, invite links, or a copy of the target message here. */
export interface SystemFact<Id = string> {
  v: 1;
  items: SystemItem<Id>[];
}

export type SystemItem<Id = string> = { actor?: Id } & (
  | { kind: 'safety'; event: 'changed' | 'verified' | 'cleared'; peer: Id }
  | { kind: 'session'; event: 'unreadable' | 'reset' }
  | { kind: 'setting'; field: AboutKey; seconds?: number }
  | { kind: 'pin'; event: 'pinned' | 'unpinned'; message?: Id }
  | { kind: 'pollEnded'; message?: Id }
  | { kind: 'membership'; event: 'joined' | 'left' | 'added' | 'removed' | 'invited' | 'promoted' | 'demoted'; subjects: Id[] | number }
  | { kind: 'thread'; thread: Id }
  | { kind: 'migration'; conversation: Id; direction: 'from' | 'to' }
  | { kind: 'group'; section: 'info' | 'invite' | 'members' | 'permissions' }
  | { kind: 'serverNotice' }
  | { kind: 'contact'; person: Id }
);

/** The named-member limit applies to a whole notice, including compound changes.
 * Never show a truncated list as the complete list. */
export function systemFact(items: SystemItem[]): SystemFact {
  let left = 64;
  return { v: 1, items: items.map((item): SystemItem => {
    if (item.kind !== 'membership' || !Array.isArray(item.subjects)) return item;
    const n = item.subjects.length;
    if (!n) return { kind: 'group', section: 'members' };
    if (n > left) return { ...item, subjects: n };
    left -= n;
    return item;
  }) };
}
