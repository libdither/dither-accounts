import type { Manifest } from '@dither-accounts/manager/kinds';

/**
 * Privacy.com in a sandboxed browser (packages/browser, extension only) whose extension carries its own passkey for
 * privacy.com: you sign in once in the live view and add a passkey in Privacy's settings; the key is made and kept by
 * this account (docs/privacy.md). Its `statements` are dither-finance's pcom.py pull, signing itself in with the passkey.
 */
export default {
  kind: 'privacy',
  name: 'Privacy.com',
  interfaces: ['privacy.session', 'privacy.cards', 'statements'],
  entry: 'src/main.ts',
  screen: true,
  passkeys: true,
  add: {
    blurb:
      "Runs Privacy.com's web app in a sandboxed browser on this machine, with its own passkey for privacy.com: you sign in once in the live view and add a passkey in Privacy's settings, and this account keeps the key (never shown to apps). Its transactions go to dither-finance as statements, and virtual cards can be listed and managed with phone-signed approvals (using the browser session on Personal, or an optional official API key on Plus/Pro).",
    fields: [
      {
        key: 'apiKey',
        label: 'Developer API key (optional, Plus/Pro)',
        placeholder: 'from app.privacy.com → Settings → API (leave blank on Personal)',
        secret: true,
        optional: true,
        hint: 'optional: leave blank on the free Personal tier to use the sandboxed browser session instead',
      },
    ],
    next: "Open its live view and sign in to Privacy as on your desktop. Then, in Privacy's Account → Settings → Security, add a passkey: this browser answers the prompt itself. Last, sign out and back in with the passkey to check it.",
  },
  // Asleep between pulls (docs/supervisor.md "Sleeping"). No keep-alive: Privacy's sessions last minutes, and each
  // pull signs in with the passkey.
  sleep: { idleMinutes: 20 },
} satisfies Manifest;
