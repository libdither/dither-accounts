# Patreon: the `patreon` kind

`extractors/patreon` holds one Patreon account from the **patron's side**: the posts of the creators you support or
follow (the Home feed `following`), any post whole with its **comments and replies**, the bell's **notifications** as
one read-only conversation, **one space per creator** you are a member of (paid or free), your **direct messages** with
creators and the creators' **community chats** (Stream Chat, as the site's own Messages page), with their threads, and
anyone's profile. When asked, it likes a post and takes the like back, votes on a comment, comments on a post and
answers a comment, deletes a comment of yours, and in the chats sends, edits, deletes and reacts. It answers the `chat`
interface (docs/chat.md).

Patreon has no API for patrons. The kind runs www.patreon.com in a sandboxed browser (packages/browser: Xvfb, Chromium
with our extension, x11vnc for the live view, as for Substack and Partiful), and every call is one the site's own pages
make, from inside its page with its session.

## Adding it, and what you do

On the accounts page, **Add → Patreon**, then open the live view and sign in to Patreon as you would anywhere (email
code, password, Google: Patreon's own pages). Any check the site shows (Cloudflare's "Just a moment…", a reCAPTCHA) is
yours: nothing here answers one. The account goes online once the page knows who is signed in.

For dither-chat to see it, its hub must be allowed the kind: a hub that knows the kind `patreon` asks for `accounts`
(manage) on it when it starts, and the request waits on the accounts page until you approve it (docs/manager.md).

## What www.patreon.com is (read from its bundles as of December 2026, signed out)

A Next.js app over Patreon's own JSON:API at `/api` on the same origin. Every call the page's helper makes carries
`json-api-version=1.0` and `json-api-use-default-includes=false`, the header `Accept: application/vnd.api+json` (and
`Content-Type: application/vnd.api+json` with a body), and on every write `X-CSRF-Signature` with the value of the
page's `<meta name="csrf-token">`. Lists page by cursor: `meta.pagination.cursors.next`, or `page[cursor]` in
`links.next`. Direct messages and community chats are **Stream Chat** (stream-chat-js 9.31.0), signed with a token
from `POST /api/stream-chat/user-token`, which the page also keeps in the cookie `stream_user_token`.

Where each call was read: the quoted fragment, and the chunk and character offset in the build read (chunk names change
with every deploy; find the code again by the string):

| What | Where it was read |
| --- | --- |
| `/api` base, the JSON:API params and headers | the page's request helper: `t.append("json-api-version",…)`, `t.append("json-api-use-default-includes","false")` (`3p0zqq28kt4uj.js@21488`; the base `0xtixktcovp_p.js@24429`) |
| The CSRF header | `document.querySelector('meta[name="csrf-token"]')` and `["get","options"].includes(e.toLowerCase())?{}:{"X-CSRF-Signature":…}` (`3p0zqq28kt4uj.js@25553`, `@25982`) |
| A check for people | error `code: 115` with `challengeMetadata`, then the page's reCAPTCHA Enterprise and a retry with `x-patreon-api-challenge` (`117upl2owmch2.js@22649`, `0q90zjy7udomp.js@23121`) |
| Comments | `` `/posts/${t}/conversations` ``, the sort map (`vote_sum`, `created`), `pageSize:…??10`, and the header `Conversation-Capabilities` (`1dqppm9i82q0d.js@56837`, `@52523`, `@52710`) |
| Replies of a comment | `` `/posts/${t}/conversations/${n}` `` (`1dqppm9i82q0d.js`, near `@52710`) |
| Writing, voting, deleting a comment | the comment chunk's `POST /comments` (`relationships.post`, `.parent`), `/comments/<id>/votes` with `let n=t?"0":"1"`, and `method:"DELETE"…/comments/${t}` (`1dqppm9i82q0d.js@57892`, `@57963`, `@60001`) |
| A post's like | `POST` and `DELETE` on `/posts/<id>/likes` (`0hsprs-y3743e.js@7014`) |
| The bell's count | `pathname:()=>"/badges"` and `` `member:${r}:notif-feed` `` (`07oo4cmkvkdum.js`) |
| The notification item | the notification preview tool's schema (`title, body, targetUrl, subjects[{name, profileUrl, profileImageUrl}], intentType, seen, read…`) (`1a7kuoo7s4lo0.js@6151`); `GET /api/notifications` itself only from a signed-out probe (401) |
| Memberships | `current_user` with `include=active_memberships.campaign` and `fields[member]=is_free_member,…,patron_status` (`1k70yl9ro68-h.js@34401`) |
| Following (`/api/stream`) | not in the bundles (the site's own home is the ranked launcher feed, server-rendered): the flat list other clients read, e.g. [gallery-dl's home extractor](https://github.com/mikf/gallery-dl/blob/ceeb5bc6a402d3528ec58014ac379e0acfa95f1b/gallery_dl/extractor/patreon.py); a signed-out probe answers 200 |
| The chat token | the two token routes and `"stream_user_token"` with `JSON.stringify(e)` into the cookie (`1i_yrwcz5meet.js@15478`) |
| Stream's key and client | `getInstance(…,{timeout:6e3})`, `let e="9.31.0"`, the production key in the module that chooses it (`2uivhq19i-l2h.js@265265`, `@248081`; `07oo4cmkvkdum.js@19858`) |
| Chat types, the chats list | the channel type enum (`dm_creator_to_fan`, `community_chat_lounge`, …) and the queryChannels filter `{$and:[{type:{$in:…}},{members:{$in:[…]}},{last_message_at:{$exists:true}}]}` (`1i_yrwcz5meet.js@13682`, `08-e7hc38t46j.js@25696`) |
| Sending, threads | `sendMessage({text, parent_id})` (`0wu7kvrpjp9b0.js@33112`); replies read with the SDK's own `getReplies` |
| Reactions | `sendReaction(messageId,{type},{enforce_unique:true})`, `deleteReaction`; the quick set 👍 ❤️ 💯 🔥 (`2mrwrfxyz5hw1.js@7252`) |
| The socket | `` `${this.client.wsBaseURL}/connect?${s}` ``; the page connects `{id, invisible:false}` (`2uivhq19i-l2h.js@164743`; `1i_yrwcz5meet.js`) |
| The read mark (never made here) | `t.markRead()` when a channel with unread messages is opened (`2vh2v-ci6a8se.js@149424`) |

### The calls this kind makes

| What | Call | Params |
| --- | --- | --- |
| Who you are | `GET /api/current_user` | `fields[user]=full_name,image_url,url,vanity` |
| Your creators | `GET /api/current_user` | `include=active_memberships.campaign,active_memberships.campaign.creator`, member and campaign fields |
| Following | `GET /api/stream` | `filter[is_following]=true`, `sort=-published_at`, `page[cursor]`, the post `include` (campaign, user, images, media, attachments_media, audio, poll choices and your vote, access rules and their tiers) and `fields` |
| A post | `GET /api/posts/<id>` | the same `include` and `fields` |
| Its comments | `GET /api/posts/<id>/conversations` | `sort=-created`, `page[size]=10`, `page[cursor]`, the comment include, header `Conversation-Capabilities: single_thread_conversation,media_comments` |
| More replies | `GET /api/posts/<id>/conversations/<item>` | `sort=created`, `page[size]=10` |
| The bell's list | `GET /api/notifications` | `page[size]=20`, `page[cursor]` |
| The bell's count | `GET /api/badges` | |
| A person | `GET /api/user/<id>` | `fields[user]` with `about` |
| A creator's page | `GET /api/campaigns/<id>` | `include=creator,rewards` |
| Like, unlike a post | `POST`, `DELETE /api/posts/<id>/likes` | no body |
| Vote on a comment | `POST /api/comments/<id>/votes` | `{data: {type: 'comment-vote', attributes: {vote: '1' or '0'}, relationships: {comment}}}` |
| Comment, reply | `POST /api/comments` | `{data: {type: 'comment', attributes: {body}, relationships: {post, parent?}}}` |
| Delete your comment | `DELETE /api/comments/<id>` | a 404 counts as deleted |
| Chat token | `POST /api/stream-chat/user-token`, unless the page's cookie holds one with two minutes left | `{}` |
| The chats | Stream `POST /channels` | the filter above for both types, newest first, `state: true`, `watch` once the socket is open, `presence: false`, 30 a page, 25 messages each |
| A chat | Stream `POST /channels/<type>/<id>/query` | `{state: true, watch: false, presence: false, messages: {limit, id_lt?}}` |
| A thread | Stream `GET /messages/<parent>/replies` | `limit`, `id_lt` |
| Send | Stream `POST /channels/<type>/<id>/message` | `{message: {text, parent_id?}}` |
| Edit | Stream `POST /messages/<id>` | `{message: {id, text}}` |
| Delete | Stream `DELETE /messages/<id>` | your own only |
| React | Stream `POST /messages/<id>/reaction`, `DELETE /messages/<id>/reaction/<type>` | `{reaction: {type}, enforce_unique: true}` |
| The socket | `wss://chat.stream-io-api.com/connect` | `json={user_id, user_details: {id, invisible: true}, client_request_id}`, the key, the token as `authorization`, `stream-auth-type=jwt`, a `health.check` every 25 s |

Pictures (`fetchMedia`) come only from Patreon's CDNs (patreonusercontent.com, `c<N>.patreon.com`), Patreon's own
`/file` links (with its cookies, as a download link), and Stream's CDN.

### Never called

- Stream's read, unread and delivered marks (`/read`, `/unread`, `markRead`), joining or leaving a chat
  (`channel_action/join`, `/leave`), and anything that makes you visible: the socket connects with `invisible: true`
  and asks for no presence. The hook refuses any Stream path that marks or joins before it is sent.
- Anything that marks the bell's notifications seen. Nothing in the bundles marks them, but reading the list might
  (below).
- The home launcher feed's feedback (`launcher_feed/v1/submit_feedback`), poll votes, unfollowing, pledges, sign-in
  and every account setting.
- On a check for people (error 115, a reCAPTCHA, Cloudflare's challenge page), nothing: it stops and asks you.

## How it maps

Ids are the contract with dither-chat:

- **People** `user:<id>` (Patreon's user id), handle the vanity; Patreon itself is `patreon`. A creator writing in a
  chat as their campaign (Stream user `campaign-<id>`) is filed as the campaign's creator once the memberships named
  them, else as `campaign:<id>`.
- **Creators → spaces** `campaign:<id>` (community, the creator's name, picture and summary). A lapsed membership is no
  space.
- **Posts** keep Patreon's id; `url` the post's page, `author` the creator, `place` the creator's space, `title`, `text`
  (the body's first words, or the teaser on a locked post), `article` (the whole body as Markdown, on a post's thread
  only), pictures as `media` (a video as its poster; Patreon's own video plays as HLS, so it opens on Patreon), files
  (attachments, audio) as `files`, an embed as `card`, a poll as `poll` (results only: no voting from here), likes and
  comments as `counts`, your like as `viewer.liked`.
- **A locked post** (not for your tier) has `locked`: Patreon's words ("Join Gold to unlock", "For members at $5 a month
  or more", "For paid members"), the least a month that unlocks it, and where. Its body is never read.
- **Comments** are posts `c-<id>` with `replyTo` (the post, or the comment they answer) and `root` (the post); a vote is
  `like`, your vote `viewer.liked`. A deleted or hidden comment keeps its place, `unavailable`.
- **Notifications** (`feed`, read-only): one message `notif:<id>` each, from whoever it names (their user id in the
  subject's profile link), else from `patreon`; Patreon's own words as the body. `reply` (a reply to your comment) is a
  text message that mentions you, `like` (a like on your comment) and `other` (a new post, and the rest) system
  messages. Where the answer includes the comments, `extra.feed.post` is your comment and `theirs` their reply.
- **Chats**: the Stream cid is the conversation. `dm_creator_to_fan:<campaign>-<you>` is direct, the creator and you;
  `community_chat_lounge:<id>` is a channel in the creator's space. A message keeps Stream's id; one with replies is a
  thread root, and its thread is the conversation `<cid>|<message id>` (shape `thread`). Reactions are the emoji;
  Patreon keeps one each (`enforce_unique`), so a new one of yours also takes the old one off.
- **Profiles**: name, picture, handle, about; for a creator, the creator page's summary and the tiers as text in `bio`
  ("Tiers: Silver ($3 a month), Gold ($5 a month).").

## Pace and what it never does

Reads go one at a time, 1.5 to 4 s apart; writes 1.2 to 2.1 s apart. The periodic read (your memberships every six
hours, the bell, the chats) runs every 4 to 8 minutes; between reads the chat socket brings new messages, edits,
deletes and reactions as they happen. A 429 stops every read for 10 minutes, doubling to an hour, and says so in the
status.

Reading the bell's list may itself clear the bell (unconfirmed). So until that is known, each read of the list looks at
the bell's count before and after: when a count above nothing drops to nothing, the list is not read again (kept in
the state file), and the status says so; the count is still looked at.

With the socket open the chats are listed with `watch: true` (as the Messages page lists them) so their changes come
over it. That registers the socket as watching those channels on Stream's side, which marks nothing read and shows
nobody you are there (the user is invisible), but is a trace a channel's watcher count could show.

## Status

Layers: display, browser, extension, signed in, chats, notifications. Signed out: attention `login`. A check for people
on the page or in an answer: attention `captcha`, with the live view, until it is cleared there. A 429:
`rate_limited` until the wait ends.

## Settings

- `logShapes`: for fixing this kind, the first answer of each read is logged as its field names and types only, never
  a value (keys that look like ids as `<id>`, JSON:API resource types kept), to see what Patreon sends.

## Tests

- extractors/patreon/test/map.test.ts: the mapping, from invented fixtures (extractors/patreon/test/fixtures.ts): posts
  open, locked and with polls and files, paging, comments and replies, notifications, the bell, profiles, the chats
  and their threads, the status.
- test/patreon-hook.test.ts: hook.js in Bun against test/fake-patreon.ts: each call as the page makes it (params,
  headers, the CSRF header on writes, the chat token), the checks on what it is asked, the socket invisible, a check for
  people, and none of the never-called list.
- test/patreon-browser.test.ts: the extractor in a real manager and Chromium against the fake, signed out then signed
  in: spaces, notifications, chats and threads, a live message, Following and paging, a post's thread, every write, a
  profile, error 115, and the never-called list. Skipped without Xvfb, Chromium and x11vnc.

## Not yet seen on a signed-in account

Read from the bundles and from what other tools use, not yet from a live answer: the bell's list (`/api/notifications`:
its parameters, paging and item shape; the reads are tolerant and `logShapes` shows it), whether reading it marks it
seen (watched as above), and `/api/stream` as the Following timeline (the site's own home is a ranked launcher feed;
this flat list is what other clients use). Poll voting (`POST /api/polls/<id>/responses`) is not offered.
