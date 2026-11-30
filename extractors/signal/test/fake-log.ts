import { existsSync, readFileSync } from 'node:fs';

/**
 * The fake signal-cli's log (fake-rpc.jsonl) as its records. The fake is another process and may be appending while
 * this reads: only whole lines count, so a record still being written is seen at the next look, not parsed in half.
 */
export function fakeLog(file: string): any[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  return text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}
