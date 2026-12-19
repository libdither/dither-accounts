import { describe, expect, test } from 'bun:test';
import { domainMatchesHost, extractVerificationCode, htmlToPlainText, registrableDomain } from '../src/otp.ts';

describe('registrableDomain and domainMatchesHost', () => {
  test('normalizes subdomains, emails, and multi-label public suffixes', () => {
    expect(registrableDomain('accounts.acme.example')).toBe('acme.example');
    expect(registrableDomain('noreply@mail.acme.example')).toBe('acme.example');
    expect(registrableDomain('auth@login.bank.co.uk')).toBe('bank.co.uk');
    expect(domainMatchesHost('security@acme.example', 'https://accounts.acme.example/verify')).toBe(true);
    expect(domainMatchesHost('security@other.example', 'https://accounts.acme.example/verify')).toBe(false);
  });
});

describe('extractVerificationCode', () => {
  test('extracts explicitly labeled numeric and grouped codes in English and German', () => {
    expect(
      extractVerificationCode({
        subject: 'Your verification code',
        text: 'Hello Ann,\n\nYour verification code is: 482910\n\nIt expires in 10 minutes.\nPostal code: 91710',
        html: null,
      }),
    ).toEqual({ ok: true, code: '482910' });

    expect(
      extractVerificationCode({
        subject: 'Sign in to ACME',
        text: 'Use one-time code 482 910 to finish signing in.',
        html: null,
      }),
    ).toEqual({ ok: true, code: '482910' });

    expect(
      extractVerificationCode({
        subject: 'Sicherheitscode',
        text: 'Ihr Bestätigungscode ist 731-904.',
        html: null,
      }),
    ).toEqual({ ok: true, code: '731904' });
  });

  test('deduplicates the same code appearing in both subject and body', () => {
    expect(
      extractVerificationCode({
        subject: '482910 is your login code',
        text: 'Enter login code 482910 on the sign-in screen.',
        html: null,
      }),
    ).toEqual({ ok: true, code: '482910' });
  });

  test('extracts standalone code lines and HTML-only emails while ignoring URLs and years', () => {
    expect(
      extractVerificationCode({
        subject: 'Confirm your sign-in',
        text: null,
        html: '<html><head><style>.box{color:#123456}</style></head><body><p>Enter this code on <a href="https://accounts.acme.example/v/998877">our page</a>:</p><div><b>654321</b></div><p>&copy; 2026 ACME Inc.</p></body></html>',
      }),
    ).toEqual({ ok: true, code: '654321' });

    expect(
      extractVerificationCode({
        subject: 'Verify login',
        text: 'Enter the code below:\n\nA7K9P2\n\nValid for 15 minutes.',
        html: null,
      }),
    ).toEqual({ ok: true, code: 'A7K9P2' });
  });

  test('ignores postal/zip/error codes and rejects ambiguous or missing codes', () => {
    expect(
      extractVerificationCode({
        subject: 'Receipt from ACME',
        text: 'Order #123456\nPostal code: 91710\nZip code: 94107\nError code: 500123\nCopyright 2026',
        html: null,
      }),
    ).toEqual({ ok: false, reason: 'none', count: 0 });

    expect(
      extractVerificationCode({
        subject: 'Two codes',
        text: 'Verification code: 111222\nSecurity code: 333444',
        html: null,
      }),
    ).toEqual({ ok: false, reason: 'ambiguous', count: 2 });
  });

  test('htmlToPlainText strips style/script tags and decodes entities', () => {
    const plain = htmlToPlainText('<style>body{color:#123456}</style><p>Code:&nbsp;<b>908172</b></p><script>var x=999999;</script>');
    expect(plain).toContain('908172');
    expect(plain).not.toContain('123456');
    expect(plain).not.toContain('999999');
  });
});
