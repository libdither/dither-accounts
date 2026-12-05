import type { Manifest } from '@dither-accounts/manager/kinds';

/**
 * Cloudflare Dashboard in a sandboxed browser (packages/browser, extension only; docs/cloudflare.md): you sign in in
 * the live view (with email and password, or with a GitHub account already here through the sign-in relay,
 * docs/signin-relay.md), and apps or agents you approve inspect and configure zones and tunnels through the `browser`
 * interface.
 */
export default {
  kind: 'cloudflare',
  name: 'Cloudflare',
  interfaces: ['browser'],
  entry: 'src/main.ts',
  // Cloudflare's "Continue with GitHub" (or Google) sends the answer back to one of these origins.
  signIn: {
    sites: [
      'https://dash.cloudflare.com',
      'https://one.dash.cloudflare.com',
      'https://sso.cloudflare.com',
      'https://api.cloudflare.com',
      'https://oidc.iam.cfapi.net',
    ],
  },
  screen: true,
  add: {
    blurb:
      'Runs Cloudflare Dashboard in a sandboxed browser on this machine. Sign in in the live view or with a GitHub account already here through the sign-in relay, and apps or agents you approve can inspect and configure zones and tunnels through the browser interface.',
    next: 'Open its live view and sign in to Cloudflare (or pick a GitHub account here under Sign in with). Once the dashboard loads, the account is online and ready for apps with a browser grant.',
  },
  // Used on demand: asleep in between (docs/supervisor.md "Sleeping"), woken twice a day so the session stays warm.
  sleep: { idleMinutes: 30, keepAliveHours: 12 },
} satisfies Manifest;
