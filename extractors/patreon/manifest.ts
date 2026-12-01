import type { Manifest } from '@dither-accounts/manager/kinds';

/**
 * Patreon, from the patron's side: the posts of the creators you support or follow, their comments, the bell's
 * notifications, a space per creator, and your direct messages and the creators' community chats (Stream Chat), from
 * www.patreon.com signed in in a sandboxed browser (packages/browser). Reads and writes are the site's own calls, made
 * from inside its page (docs/patreon.md).
 */
export default {
  kind: 'patreon',
  name: 'Patreon',
  interfaces: ['chat'],
  entry: 'src/main.ts',
  screen: true,
  add: {
    blurb:
      "Runs patreon.com in a sandboxed browser on this machine and reads it as a patron: your creators' posts and their comments, your notifications, your messages with creators and their community chats, for dither-chat. You sign in to Patreon once in the live view.",
    next: 'Sign in to Patreon in the live view (and clear any check it shows: that is yours). It goes online once you are signed in.',
  },
  settings: [
    {
      key: 'logShapes',
      label: 'Log answer shapes',
      type: 'boolean',
      note: 'For fixing this kind: logs the first answer of each read, and the first chat event of each type, as field names and types only, never a value, to see what Patreon sends (docs/patreon.md). Off by default.',
    },
  ],
} satisfies Manifest;
