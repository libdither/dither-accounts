/**
 * Verification code extraction and domain matching for manager-brokered `browser.fillEmailCode`.
 *
 * Pure functions, no I/O or logging. The extracted code is never logged or returned to calling apps.
 */

const TWO_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.nz',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.br',
  'com.mx',
  'co.in',
  'com.sg',
  'com.hk',
  'co.za',
  'co.kr',
  'com.tw',
  'co.il',
]);

/** Extracts a normalized registrable domain (e.g. `accounts.example.com` -> `example.com`). */
export function registrableDomain(hostOrEmail: string): string | null {
  let host = hostOrEmail.trim().toLowerCase();
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  host = host.replace(/\.$/, '');
  if (!host || !/^[a-z0-9.-]+$/.test(host)) return null;
  if (/^\d+(?:\.\d+){3}$/.test(host)) return host;
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  if (TWO_LABEL_PUBLIC_SUFFIXES.has(last2) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return last2;
}

export function domainMatchesHost(senderEmail: string, targetUrl: string): boolean {
  try {
    const targetDomain = registrableDomain(new URL(targetUrl).hostname);
    const senderDomain = registrableDomain(senderEmail);
    if (!targetDomain || !senderDomain) return false;
    return targetDomain === senderDomain;
  } catch {
    return false;
  }
}

/** Converts HTML to plain text when no text part is available. */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '\n')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '\n')
    .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/td|\/th)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return code >= 32 && code <= 126 ? String.fromCharCode(code) : ' ';
    })
    .replace(/\r\n?/g, '\n');
}

function scrubNoise(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ');
}

function normalizeCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  // Purely numeric with optional space/dash grouping (e.g. "123 456", "123-456", "482910")
  if (/^\d{3,4}[ -]\d{3,4}$/.test(trimmed)) {
    const digits = trimmed.replace(/[ -]/g, '');
    return digits.length >= 4 && digits.length <= 10 ? digits : null;
  }
  if (/^\d{4,10}$/.test(trimmed)) {
    return trimmed;
  }
  // Uppercase alphanumeric code (6-8 chars, must contain at least one digit and one uppercase letter)
  if (/^[A-Z0-9]{6,8}$/.test(trimmed) && /[0-9]/.test(trimmed) && /[A-Z]/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

const YEAR_RE = /^(?:19\d{2}|20\d{2})$/;

// Tier 1a: specific 2FA / verification keywords (English and German).
const SPECIFIC_LABELED_RE =
  /(?:\b(?:verification|security|confirmation|login|sign[- ]?in|auth(?:entication)?|one[- ]?time|access|2fa|mfa|otp|pass|tan|best(?:ä|a)tigungs|sicherheits|verifizierungs|anmelde)[- ]*code|\b(?:passcode|verification\s+pin|security\s+pin|one[- ]?time\s+password|otp|tan)\b)[^A-Za-z0-9\n]{0,12}(?:is|ist)?[^A-Za-z0-9]{0,16}(\d{3,4}[ -]\d{3,4}|\d{4,10}|[A-Z0-9]{6,8})(?![A-Za-z0-9])/gi;

const CODE_BEFORE_KEYWORD_RE =
  /(?<![A-Za-z0-9])(\d{3,4}[ -]\d{3,4}|\d{5,10}|[A-Z0-9]{6,8})\s+(?:is|ist)\s+(?:your|the|ihr|dein)\s+(?:verification|security|confirmation|login|sign[- ]?in|one[- ]?time|access|2fa|mfa|otp|best(?:ä|a)tigungs|sicherheits|verifizierungs)?\s*(?:code|passcode|pin|otp|tan)\b/gi;

// Tier 1b: generic "code: 123456" excluding postal/zip/error/swift/promo/etc. codes in footers.
const GENERIC_CODE_RE =
  /(?<!\b(?:postal|zip|area|country|sort|swift|bic|vat|tax|promo|coupon|discount|referral|order|reference|error|status|http|color|hex|qr|bar|source|exit)\s)\bcode\b[^A-Za-z0-9\n]{0,12}(?:is|ist)?[^A-Za-z0-9]{0,16}(\d{3,4}[ -]\d{3,4}|\d{4,10}|[A-Z0-9]{6,8})(?![A-Za-z0-9])/gi;

const STANDALONE_LINE_RE = /^(\d{3,4}[ -]\d{3,4}|\d{5,8}|[A-Z0-9]{6,8})$/;

const SUBJECT_DIGITS_RE = /(?<![A-Za-z0-9#])(\d{3,4}[ -]\d{3,4}|\d{6,8})(?![A-Za-z0-9])/g;

export type OtpExtractResult =
  | { ok: true; code: string }
  | { ok: false; reason: 'none' | 'ambiguous'; count: number };

function collectRegex(text: string, re: RegExp, excludeYears: boolean): Set<string> {
  const out = new Set<string>();
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const norm = normalizeCandidate(m[1] ?? '');
    if (!norm) continue;
    if (excludeYears && YEAR_RE.test(norm)) continue;
    out.add(norm);
  }
  return out;
}

/**
 * Extracts a single unambiguous verification code from an email's subject/body.
 * Returns `{ ok: false, reason: 'none' | 'ambiguous' }` rather than guessing when uncertain.
 */
export function extractVerificationCode(input: { subject: string; text: string | null; html: string | null }): OtpExtractResult {
  const rawBody = input.text && input.text.trim() ? input.text : input.html ? htmlToPlainText(input.html) : '';
  const cleanSubject = scrubNoise(input.subject ?? '');
  const cleanBody = scrubNoise(rawBody);
  const combined = `${cleanSubject}\n\n${cleanBody}`;

  // Tier 1a: specific verification/security/OTP keywords in subject or body.
  const tier1a = new Set<string>([
    ...collectRegex(combined, SPECIFIC_LABELED_RE, false),
    ...collectRegex(combined, CODE_BEFORE_KEYWORD_RE, false),
  ]);
  if (tier1a.size === 1) return { ok: true, code: [...tier1a][0]! };
  if (tier1a.size > 1) return { ok: false, reason: 'ambiguous', count: tier1a.size };

  // Tier 1b: generic "code: ..." (excluding postal/zip/error/etc. codes).
  const tier1b = collectRegex(combined, GENERIC_CODE_RE, true);
  if (tier1b.size === 1) return { ok: true, code: [...tier1b][0]! };
  if (tier1b.size > 1) return { ok: false, reason: 'ambiguous', count: tier1b.size };

  // Tier 2: standalone code on its own line in the body (5-8 digits or 6-8 uppercase alnum with a digit).
  const tier2 = new Set<string>();
  for (const rawLine of cleanBody.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.length > 16) continue;
    const m = STANDALONE_LINE_RE.exec(line);
    if (!m) continue;
    const norm = normalizeCandidate(m[1]!);
    if (!norm || YEAR_RE.test(norm)) continue;
    tier2.add(norm);
  }
  if (tier2.size === 1) return { ok: true, code: [...tier2][0]! };
  if (tier2.size > 1) return { ok: false, reason: 'ambiguous', count: tier2.size };

  // Tier 3: standalone 6-8 digit code in the subject.
  const tier3 = collectRegex(cleanSubject, SUBJECT_DIGITS_RE, true);
  if (tier3.size === 1) return { ok: true, code: [...tier3][0]! };
  if (tier3.size > 1) return { ok: false, reason: 'ambiguous', count: tier3.size };

  return { ok: false, reason: 'none', count: 0 };
}
