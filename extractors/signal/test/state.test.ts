import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterState } from '../src/state.ts';

let dir: string;
let legacy: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'signal-state-'));
  legacy = join(dir, 'state.json');
  path = join(dir, 'state.sqlite');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const timer = { id: 'a:1', conversation: 'dm:b:a', ts: 1, ttl: 60, files: ['photo'] };
const snapshot = JSON.stringify({
  v: 1,
  dms: ['a'],
  index: [['a:1', { c: 'dm:b:a', t: 'hello', f: ['photo'] }]],
  unread: { 'dm:b:a': [['a', 1]] },
  expiring: [timer, { ...timer, id: 'a:2', ts: 2, started: 5 }],
  groups: {},
  stories: true,
  storyFiles: [['story', 42]],
});

test('import commits before removing JSON and never replays stale state after a restart', () => {
  writeFileSync(legacy, snapshot);
  const state = new AdapterState(dir);
  expect(existsSync(legacy)).toBe(false);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(state.heard.get('a')).toBe(1);
  expect(state.takeUnread('dm:b:a', 1)).toEqual([['a', 1]]);
  expect(state.forget('a:1')).toEqual(['photo']);
  state.expiring.delete('a:1');
  state.close();

  // Simulate interruption between committing the database and unlinking the old file.
  writeFileSync(legacy, snapshot);
  const next = new AdapterState(dir);
  expect(next.textOf('a:1')).toBeUndefined();
  expect(next.unread.size).toBe(0);
  expect([...next.expiring.values()]).toEqual([{ ...timer, id: 'a:2', ts: 2, started: 5 }]);
  expect(next.stories).toBe(true);
  expect(next.storyFiles).toEqual([['story', 42]]);
  expect(next.heard.get('a')).toBe(1);
  next.clear();
  next.close();
  const cleared = new AdapterState(dir);
  expect(cleared.expiring.size).toBe(0);
  expect(cleared.heard.size).toBe(0);
  cleared.close();
});

test('a failed import leaves JSON available for recovery', () => {
  writeFileSync(legacy, '{');
  expect(() => new AdapterState(dir)).toThrow('Invalid Signal state.json');
  expect(readFileSync(legacy, 'utf8')).toBe('{');
  writeFileSync(legacy, snapshot);
  const state = new AdapterState(dir);
  expect(state.textOf('a:1')).toBe('hello');
  state.close();
});

test('a timer update only touches that row, and a failed transaction keeps all pending changes', () => {
  writeFileSync(legacy, snapshot);
  const state = new AdapterState(dir);
  const db = new Database(path);
  db.exec(`
    CREATE TABLE changes (section TEXT, name TEXT);
    CREATE TRIGGER changed AFTER UPDATE ON entries BEGIN INSERT INTO changes VALUES(new.section, new.name); END;
    CREATE TRIGGER removed AFTER DELETE ON entries BEGIN INSERT INTO changes VALUES(old.section, old.name); END;
    CREATE TRIGGER added AFTER INSERT ON entries BEGIN INSERT INTO changes VALUES(new.section, new.name); END;
    CREATE TRIGGER fail BEFORE UPDATE ON entries WHEN new.section='expiring' BEGIN SELECT raise(ABORT, 'blocked'); END;
  `);
  state.expiring.set(timer.id, { ...timer, started: 8 });
  state.seenAt = 12;
  expect(() => state.flush()).toThrow('blocked');
  expect(db.query('SELECT * FROM changes').all()).toEqual([]);
  db.exec('DROP TRIGGER fail');
  state.flush();
  state.flush();
  state.close();
  expect(db.query('SELECT * FROM changes ORDER BY section').all()).toEqual([
    { section: 'expiring', name: 'a:1' },
    { section: 'meta', name: 'seenAt' },
  ]);
  db.close();
  const restored = new AdapterState(dir);
  expect(restored.expiring.get(timer.id)?.started).toBe(8);
  expect(restored.seenAt).toBe(12);
  restored.close();
});

test('remembering a message again moves it to the back of the eviction queue across restarts', () => {
  const state = new AdapterState(dir);
  for (let i = 0; i < 5000; i++) state.remember(String(i), 'group:a', 'hello');
  state.flush();
  state.remember('0', 'group:a', 'edited');
  state.close();
  const next = new AdapterState(dir);
  next.remember('new', 'group:a', 'new');
  next.close();
  const saved = new AdapterState(dir);
  expect(saved.textOf('0')).toBe('edited');
  expect(saved.textOf('1')).toBeUndefined();
  expect(saved.textOf('new')).toBe('new');
  saved.close();
});
