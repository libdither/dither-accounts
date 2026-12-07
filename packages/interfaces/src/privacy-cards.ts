/**
 * `privacy.cards`: Privacy.com virtual cards and funding sources (docs/privacy.md).
 *
 * Read operations list cards (metadata only: never PAN, CVV or expiry) and funding sources.
 * Every mutating or reveal operation requires a phone-signed `dither-card-v1` approval
 * (`approval: { statement, payload, signature }`), verified by the privacy extractor against
 * the manager's paired approver devices with single-use replay protection.
 */
import { ev, iface, op, s } from '@dither-accounts/spec';

export type PrivacyCardType = 'SINGLE_USE' | 'MERCHANT_LOCKED' | 'UNLOCKED';
export type PrivacyCardDuration = 'TRANSACTION' | 'MONTHLY' | 'ANNUALLY' | 'FOREVER';
export type PrivacyCardMode = 'api' | 'browser';

export interface PrivacyCard {
  /** Privacy card token / UUID. */
  id: string;
  memo: string;
  lastFour: string | null;
  type: string;
  state: string;
  /** Spend limit in cents (0 or null means no limit). */
  spendLimit: number | null;
  spendLimitDuration: string | null;
  hostname: string | null;
  createdAt: string | null;
  fundingId: string | null;
  fundingName: string | null;
  fundingLastFour: string | null;
}

export interface PrivacyFundingSource {
  id: string;
  type: string;
  state: string;
  nickname: string | null;
  accountName: string | null;
  lastFour: string | null;
}

export interface PrivacyCardSecret {
  cardId: string;
  pan: string;
  cvv: string;
  expMonth: string;
  expYear: string;
}

export interface SignedCardApproval {
  statement: string;
  payload: string;
  signature: string;
}

const approvalSchema = s.object({
  statement: s.string,
  payload: s.string,
  signature: s.string,
});

export const privacyCards = iface({
  name: 'privacy.cards',
  version: 1,
  describe: 'Privacy.com virtual cards and funding sources; mutations and card reveals require a signed approval.',
  levels: {
    read: 'List Privacy.com virtual cards (metadata only, never PAN/CVV) and funding sources',
    write: 'Create, update, pause, or resume Privacy.com virtual cards (each requires a signed phone approval)',
    manage: 'Close a Privacy.com card or reveal full PAN/CVV/expiry (each requires a signed phone approval)',
  },
  ops: {
    'privacy.cards.list': op(
      'read',
      'List virtual cards (metadata only: never returns PAN, CVV or expiry)',
      s.object({}),
      s.typed<{ cards: PrivacyCard[]; mode: PrivacyCardMode }>(),
    ),
    'privacy.cards.funding': op(
      'read',
      'List funding sources on this Privacy.com account',
      s.object({}),
      s.typed<{ funding: PrivacyFundingSource[]; mode: PrivacyCardMode }>(),
    ),
    'privacy.cards.create': op(
      'write',
      'Create a new virtual card (requires a phone-signed dither-card-v1 approval)',
      s.object({
        memo: s.string,
        type: s.enum('SINGLE_USE', 'MERCHANT_LOCKED', 'UNLOCKED'),
        spendLimit: s.optional(s.integer),
        spendLimitDuration: s.optional(s.enum('TRANSACTION', 'MONTHLY', 'ANNUALLY', 'FOREVER')),
        fundingToken: s.optional(s.string),
        approval: approvalSchema,
      }),
      s.typed<{ card: PrivacyCard; secret?: PrivacyCardSecret; mode: PrivacyCardMode }>(),
    ),
    'privacy.cards.update': op(
      'write',
      'Update a virtual card memo or spend limit (requires a phone-signed dither-card-v1 approval)',
      s.object({
        cardId: s.string,
        memo: s.optional(s.string),
        spendLimit: s.optional(s.integer),
        spendLimitDuration: s.optional(s.enum('TRANSACTION', 'MONTHLY', 'ANNUALLY', 'FOREVER')),
        approval: approvalSchema,
      }),
      s.typed<{ card: PrivacyCard; mode: PrivacyCardMode }>(),
    ),
    'privacy.cards.state': op(
      'write',
      'Pause or resume a virtual card (requires a phone-signed dither-card-v1 approval)',
      s.object({
        cardId: s.string,
        state: s.enum('OPEN', 'PAUSED'),
        approval: approvalSchema,
      }),
      s.typed<{ card: PrivacyCard; mode: PrivacyCardMode }>(),
    ),
    'privacy.cards.close': op(
      'manage',
      'Permanently close a virtual card (requires a phone-signed dither-card-v1 approval)',
      s.object({
        cardId: s.string,
        approval: approvalSchema,
      }),
      s.typed<{ card: PrivacyCard; mode: PrivacyCardMode }>(),
    ),
    'privacy.cards.reveal': op(
      'manage',
      'Reveal full card number, CVV and expiration for a virtual card (requires a phone-signed dither-card-v1 approval)',
      s.object({
        cardId: s.string,
        approval: approvalSchema,
      }),
      s.typed<{ secret: PrivacyCardSecret; mode: PrivacyCardMode }>(),
    ),
  },
  events: {
    hello: ev('The extractor started', s.typed<Record<string, unknown>>(), true),
    status: ev("The account's state", s.typed<Record<string, unknown>>(), true),
    'privacy.cards.changed': ev('A virtual card was created, updated, paused, resumed, or closed', s.typed<{ op: string; cardId: string; memo?: string }>()),
  },
});
