/**
 * Invented Patreon answers, shaped by hand after the calls docs/patreon.md lists (JSON:API, snake_case on the wire) and
 * Stream Chat's REST answers. Nobody here is real: Quinn is you (a patron), Ann and Ben are creators, Cal another
 * patron.
 */
export const ME = { id: '70000001', name: 'Quinn Doe', vanity: 'quinn' };
export const ANN = { id: '70000002', name: 'Ann Lee', vanity: 'annlee' };
export const BEN = { id: '70000003', name: 'Ben Ortiz', vanity: 'benortiz' };
export const CAL = { id: '70000004', name: 'Cal Park', vanity: 'calpark' };
export const ANN_CAMPAIGN = { id: '80000001', name: 'Ann Makes Pots', vanity: 'annmakespots' };
export const BEN_CAMPAIGN = { id: '80000002', name: 'Ben Draws', vanity: 'bendraws' };
export const CSRF = 'fake-csrf-signature-1';
export const STREAM_KEY = 'ezwwjrd7jqah';
export const DM_ID = `${ANN_CAMPAIGN.id}-${ME.id}`;
export const DM_CID = `dm_creator_to_fan:${DM_ID}`;
export const LOUNGE_ID = 'lounge-annmakespots-1';
export const LOUNGE_CID = `community_chat_lounge:${LOUNGE_ID}`;

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** A chat token as Patreon hands it out: a JWT naming your Stream user (your Patreon user id). */
export const streamToken = (user = ME.id) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ user_id: user })}.fake-signature`;

const iso = (ms: number) => new Date(ms).toISOString();
export const pic = (origin: string, name: string) => `${origin}/__fake/media/${name}.png`;

export function userRes(u: { id: string; name: string; vanity: string }, origin: string, extra: Record<string, unknown> = {}) {
  return { id: u.id, type: 'user', attributes: { full_name: u.name, image_url: pic(origin, `u${u.id}`), url: `https://www.patreon.com/${u.vanity}`, vanity: u.vanity, ...extra } };
}
export function campaignRes(c: { id: string; name: string; vanity: string }, creator: string, origin: string) {
  return {
    id: c.id,
    type: 'campaign',
    attributes: { name: c.name, url: `https://www.patreon.com/${c.vanity}`, vanity: c.vanity, avatar_photo_image_urls: { default: pic(origin, `c${c.id}`) }, summary: `<p>Welcome to ${c.name}.</p>` },
    relationships: { creator: { data: { id: creator, type: 'user' } } },
  };
}

export interface World {
  now: number;
  self: unknown;
  memberships: unknown;
  stream: Record<string, unknown>;
  posts: Record<string, unknown>;
  conversations: Record<string, unknown>;
  replies: Record<string, unknown>;
  notifications: unknown;
  badges: (count: number) => unknown;
  users: Record<string, unknown>;
  campaigns: Record<string, unknown>;
  channels: any[];
  threadReplies: Record<string, any[]>;
}

export function world(now: number, origin: string): World {
  const users = { [ME.id]: userRes(ME, origin), [ANN.id]: userRes(ANN, origin), [BEN.id]: userRes(BEN, origin), [CAL.id]: userRes(CAL, origin) };
  const campaigns = { [ANN_CAMPAIGN.id]: campaignRes(ANN_CAMPAIGN, ANN.id, origin), [BEN_CAMPAIGN.id]: campaignRes(BEN_CAMPAIGN, BEN.id, origin) };
  const ref = (type: string, id: string) => ({ data: { id, type } });
  const refs = (type: string, ids: string[]) => ({ data: ids.map((id) => ({ id, type })) });

  // ------------------------------------------------------------------ posts
  const open = {
    id: '90000001',
    type: 'post',
    attributes: {
      title: 'Glazing day',
      content: '<p>Today we <strong>glazed</strong> the big bowls.</p><figure><img src="' + pic(origin, 'glaze') + '" alt="Bowls"></figure><p>More soon.</p>',
      teaser_text: null,
      post_type: 'image_file',
      published_at: iso(now - 3 * 3600_000),
      edited_at: iso(now - 3 * 3600_000),
      url: 'https://www.patreon.com/posts/glazing-day-90000001',
      current_user_can_view: true,
      current_user_can_comment: true,
      current_user_has_liked: false,
      like_count: 12,
      comment_count: 4,
      image: { large_url: pic(origin, 'glaze-cover') },
    },
    relationships: {
      campaign: ref('campaign', ANN_CAMPAIGN.id),
      user: ref('user', ANN.id),
      images: refs('media', ['95000001']),
      attachments_media: refs('media', ['95000002']),
    },
  };
  const locked = {
    id: '90000002',
    type: 'post',
    attributes: {
      title: 'Kiln secrets',
      content: null,
      teaser_text: 'How I fire at cone 6, step by step.',
      post_type: 'text_only',
      published_at: iso(now - 5 * 3600_000),
      url: 'https://www.patreon.com/posts/kiln-secrets-90000002',
      current_user_can_view: false,
      current_user_has_liked: false,
      like_count: 30,
      comment_count: 2,
      min_cents_pledged_to_view: 500,
      is_paid: false,
    },
    relationships: { campaign: ref('campaign', ANN_CAMPAIGN.id), user: ref('user', ANN.id), access_rules: refs('access-rule', ['96000001']) },
  };
  const poll = {
    id: '90000003',
    type: 'post',
    attributes: {
      title: 'What next?',
      content: '<p>Vote for the next sketch.</p>',
      post_type: 'poll',
      published_at: iso(now - 8 * 3600_000),
      url: 'https://www.patreon.com/posts/what-next-90000003',
      current_user_can_view: true,
      current_user_has_liked: true,
      like_count: 4,
      comment_count: 0,
    },
    relationships: { campaign: ref('campaign', BEN_CAMPAIGN.id), user: ref('user', BEN.id), poll: ref('poll', '97000001') },
  };
  const audio = {
    id: '90000004',
    type: 'post',
    attributes: {
      title: 'Studio sounds',
      content: '<p>Ten minutes of the wheel.</p>',
      post_type: 'audio_file',
      published_at: iso(now - 30 * 3600_000),
      url: 'https://www.patreon.com/posts/studio-sounds-90000004',
      current_user_can_view: true,
      current_user_has_liked: false,
      like_count: 2,
      comment_count: 0,
      post_file: { name: 'wheel.mp3', url: pic(origin, 'wheel-audio'), duration: 600 },
    },
    relationships: { campaign: ref('campaign', ANN_CAMPAIGN.id), user: ref('user', ANN.id) },
  };
  const media = [
    { id: '95000001', type: 'media', attributes: { image_urls: { default: pic(origin, 'glaze'), thumbnail: pic(origin, 'glaze-small') }, file_name: 'glaze.png', mimetype: 'image/png', metadata: { dimensions: { w: 1200, h: 800 } } } },
    { id: '95000002', type: 'media', attributes: { download_url: pic(origin, 'glaze-notes'), file_name: 'glaze-notes.pdf', mimetype: 'application/pdf', size_bytes: 52000 } },
  ];
  const tierRule = [
    { id: '96000001', type: 'access-rule', attributes: { access_rule_type: 'tier', amount_cents: 500 }, relationships: { tier: ref('reward', '98000001') } },
    { id: '98000001', type: 'reward', attributes: { title: 'Gold', amount_cents: 500, currency: 'USD' } },
  ];
  const pollRes = [
    { id: '97000001', type: 'poll', attributes: { question_text: 'Next sketch?', num_responses: 9, closes_at: iso(now + 86_400_000), question_type: 'single' }, relationships: { choices: refs('poll_choice', ['97100001', '97100002']), current_user_responses: refs('poll_response', ['97200001']) } },
    { id: '97100001', type: 'poll_choice', attributes: { text_content: 'A dragon', position: 0, num_responses: 6 } },
    { id: '97100002', type: 'poll_choice', attributes: { text_content: 'A ship', position: 1, num_responses: 3 } },
    { id: '97200001', type: 'poll_response', attributes: {}, relationships: { choice: ref('poll_choice', '97100001') } },
  ];
  const included = [...Object.values(campaigns), users[ANN.id], users[BEN.id], ...media, ...tierRule, ...pollRes];
  const stream = {
    first: { data: [open, locked, poll], included, meta: { pagination: { cursors: { next: '03:page-two' } } }, links: { next: 'https://www.patreon.com/api/stream?page%5Bcursor%5D=03%3Apage-two' } },
    '03:page-two': { data: [audio], included, meta: { pagination: { cursors: { next: null } } } },
  };
  const posts = { [open.id]: { data: open, included }, [locked.id]: { data: locked, included }, [poll.id]: { data: poll, included }, [audio.id]: { data: audio, included } };

  // --------------------------------------------------------------- comments
  const comment = (id: string, by: string, body: string, minsAgo: number, extra: Record<string, unknown> = {}, parent?: string) => ({
    id,
    type: 'comment',
    attributes: { body, created: iso(now - minsAgo * 60_000), vote_sum: 1, reply_count: 0, current_user_vote: 0, deleted_at: null, visibility_state: 'visible', ...extra },
    relationships: { commenter: ref('user', by), ...(parent ? { parent: ref('comment', parent) } : {}) },
  });
  const c1 = comment('91000001', CAL.id, 'Lovely glaze!', 90, { reply_count: 2, vote_sum: 3 });
  const c2 = comment('91000002', ANN.id, 'Thank you!', 80, {}, '91000001');
  const c3 = comment('91000003', ME.id, 'Agreed, the blue is great.', 70, { current_user_vote: 1 }, '91000001');
  const conv = (id: string, c: any, loaded: string[] = [], total = 0) => ({
    id,
    type: 'conversation-item',
    attributes: { item_type: 'comment', reply_pagination: { next_cursor: null, total_reply_count: total } },
    relationships: { conversation_comment: ref('conversation-comment', `cc-${c.id}`), loaded_replies: refs('conversation-item', loaded) },
  });
  const cc = (c: any) => ({ id: `cc-${c.id}`, type: 'conversation-comment', attributes: { style: 'default' }, relationships: { comment: ref('comment', c.id) } });
  const gone = { id: '91000004', type: 'conversation-item', attributes: { item_type: 'unavailable_comment' }, relationships: { conversation_unavailable_comment: ref('conversation-unavailable-comment', 'u-91000004') } };
  const goneRes = { id: 'u-91000004', type: 'conversation-unavailable-comment', attributes: { unavailable_reason: 'deleted', comment_id: '91000004' } };
  const conversations = {
    [open.id]: {
      data: [conv('91000001', c1, ['91000002'], 2), gone],
      included: [conv('91000002', c2), cc(c1), cc(c2), c1, c2, goneRes, users[CAL.id], users[ANN.id]],
      meta: { pagination: { cursors: { next: null } } },
    },
  };
  const replies = {
    '91000001': { data: [conv('91000002', c2), conv('91000003', c3)], included: [cc(c2), cc(c3), c2, c3, users[ANN.id], users[ME.id]], meta: { pagination: { cursors: { next: null } } } },
  };

  // ---------------------------------------------------------- notifications
  const subject = (u: { id: string; name: string }) => ({ name: u.name, profile_url: `https://www.patreon.com/user?u=${u.id}`, profile_image_url: pic(origin, `u${u.id}`) });
  const notifications = {
    data: [
      { id: 'n-1001', type: 'notif', attributes: { intent_type: 'creator_comment_reply', title: null, body: `**${ANN.name}** replied to your comment`, target_url: 'https://www.patreon.com/posts/glazing-day-90000001', subjects: [subject(ANN)], created_at: iso(now - 50 * 60_000), seen: false } },
      { id: 'n-1002', type: 'notif', attributes: { intent_type: 'creator_like', body: `${ANN.name} liked your comment`, subjects: [subject(ANN)], created_at: iso(now - 40 * 60_000) } },
      { id: 'n-1003', type: 'notif', attributes: { intent_type: 'new_post', title: BEN_CAMPAIGN.name, body: 'posted What next?', target_url: 'https://www.patreon.com/posts/what-next-90000003', created_at: iso(now - 8 * 3600_000) } },
      { id: 'n-1004', type: 'notif', attributes: { intent_type: 'mystery', created_at: iso(now - 9 * 3600_000) } },
    ],
    meta: { pagination: { cursors: { next: null } } },
  };
  const badges = (count: number) => ({ data: [{ id: `member:${ME.id}:notif-feed`, type: 'badge', attributes: { badge_value: count } }, { id: `member:${ME.id}:total`, type: 'badge', attributes: { badge_value: count + 1 } }] });

  // ------------------------------------------------------------ memberships
  const memberships = {
    data: { ...users[ME.id], relationships: { active_memberships: refs('member', ['m-1', 'm-2']) } },
    included: [
      { id: 'm-1', type: 'member', attributes: { is_free_member: false, patron_status: 'active_patron' }, relationships: { campaign: ref('campaign', ANN_CAMPAIGN.id) } },
      { id: 'm-2', type: 'member', attributes: { is_free_member: true }, relationships: { campaign: ref('campaign', BEN_CAMPAIGN.id) } },
      ...Object.values(campaigns),
      users[ANN.id],
      users[BEN.id],
    ],
  };

  // ----------------------------------------------------------------- Stream
  const su = (id: string, name: string) => ({ id, name, image: pic(origin, `s${id}`) });
  const msg = (id: string, user: any, text: string, minsAgo: number, extra: Record<string, unknown> = {}) => ({ id, text, type: 'regular', user, created_at: iso(now - minsAgo * 60_000), latest_reactions: [], reply_count: 0, ...extra });
  const annStream = su(`campaign-${ANN_CAMPAIGN.id}`, ANN_CAMPAIGN.name);
  const meStream = su(ME.id, ME.name);
  const calStream = su(CAL.id, CAL.name);
  const channels = [
    {
      channel: { id: DM_ID, type: 'dm_creator_to_fan', cid: DM_CID, last_message_at: iso(now - 20 * 60_000), campaign_id: ANN_CAMPAIGN.id },
      members: [{ user: annStream }, { user: meStream }],
      messages: [msg('dm-0001', annStream, 'Thanks for joining the studio!', 30, { latest_reactions: [{ type: '❤️', user: meStream, created_at: iso(now - 25 * 60_000) }] }), msg('dm-0002', meStream, 'Happy to be here', 20)],
      read: [{ user: meStream, last_read: iso(now - 60 * 60_000), unread_messages: 1 }],
    },
    {
      channel: { id: LOUNGE_ID, type: 'community_chat_lounge', cid: LOUNGE_CID, name: 'Studio chat', campaign_id: ANN_CAMPAIGN.id, last_message_at: iso(now - 10 * 60_000) },
      members: [{ user: meStream }, { user: calStream }],
      messages: [msg('lg-0001', calStream, 'Kiln day!', 15, { reply_count: 2 }), msg('lg-0002', su(ANN.id, ANN.name), 'Doors open at 10', 10, { latest_reactions: [{ type: '👍', user: calStream }] })],
    },
  ];
  const threadReplies = {
    'lg-0001': [msg('lg-0101', su(ANN.id, ANN.name), 'Bring gloves', 14, { parent_id: 'lg-0001' }), msg('lg-0102', calStream, 'Will do', 13, { parent_id: 'lg-0001' })],
  };

  return {
    now,
    self: { data: users[ME.id] },
    memberships,
    stream,
    posts,
    conversations,
    replies,
    notifications,
    badges,
    users: Object.fromEntries(Object.entries(users).map(([k, v]) => [k, { data: { ...v, attributes: { ...v.attributes, about: `<p>About ${v.attributes.full_name}.</p>` } } }])),
    campaigns: Object.fromEntries(
      Object.entries(campaigns).map(([k, v]) => [
        k,
        { data: { ...v, relationships: { ...v.relationships, rewards: refs('reward', [`${k}01`, `${k}02`]) } }, included: [users[(v.relationships.creator.data as any).id], { id: `${k}01`, type: 'reward', attributes: { title: 'Silver', amount_cents: 300, currency: 'USD' } }, { id: `${k}02`, type: 'reward', attributes: { title: 'Gold', amount_cents: 500, currency: 'USD' } }] },
      ]),
    ),
    channels,
    threadReplies,
  };
}
