import type { Manifest } from '@dither-accounts/manager/kinds';

/**
 * Cloudflare Dashboard in a sandboxed browser (packages/browser, extension only; docs/cloudflare.md): you sign in by
 * hand in the live view (with email and password or GitHub), and apps or agents you approve inspect and configure
 * zones and tunnels through the `browser` interface.
 */
export default {
  kind: 'cloudflare',
  name: 'Cloudflare',
  interfaces: ['browser'],
  entry: 'src/main.ts',
  screen: true,
  add: {
    blurb:
      'Runs Cloudflare Dashboard in a sandboxed browser on this machine. You sign in in the live view (with email and password or GitHub), and apps or agents you approve can inspect and configure zones and tunnels through the browser interface.',
    next: 'Open its live view and sign in to Cloudflare (including via GitHub). Once the dashboard loads, the account is online and ready for apps with a browser grant.',
  },
  // Used on demand: asleep in between (docs/supervisor.md "Sleeping"), woken twice a day so the session stays warm.
  sleep: { idleMinutes: 30, keepAliveHours: 12 },
} satisfies Manifest;
