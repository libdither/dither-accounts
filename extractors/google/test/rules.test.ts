/**
 * Google extension's declarativeNetRequest rules (src/extension/rules.json + manifest.json):
 * blocks heavy unused Google sidebar/chat sub_frames initiated by Gmail/Calendar so Chromium spawns fewer
 * site-isolated renderer processes, while leaving auth, API fetches, and top-level navigations untouched.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const EXT = join(import.meta.dir, '../src/extension');

describe('google extension sidebar subframe rules', () => {
  test('manifest declares declarativeNetRequest static ruleset and rules block only unused sidebar sub_frames', () => {
    const manifest = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8'));
    expect(manifest.permissions).toContain('declarativeNetRequest');
    const resources = manifest.declarative_net_request?.rule_resources ?? [];
    expect(resources).toEqual([{ id: 'sidebar_frames', enabled: true, path: 'rules.json' }]);

    const rules = JSON.parse(readFileSync(join(EXT, 'rules.json'), 'utf8'));
    expect(Array.isArray(rules)).toBe(true);
    expect(rules.length).toBe(1);
    const rule = rules[0];
    expect(rule.action).toEqual({ type: 'block' });
    expect(rule.condition.resourceTypes).toEqual(['sub_frame']);
    expect(rule.condition.initiatorDomains).toEqual(['mail.google.com', 'calendar.google.com']);
    for (const critical of ['accounts.google.com', 'mail.google.com', 'calendar.google.com', 'clients6.google.com', 'apis.google.com']) {
      expect(rule.condition.requestDomains).not.toContain(critical);
    }
    expect(rule.condition.requestDomains).toContain('chat.google.com');
    expect(rule.condition.requestDomains).toContain('ogs.google.com');
  });
});
