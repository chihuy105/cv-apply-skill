import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyLinkedInPage, hasSessionCookie } from '../scripts/lib/linkedin-guard.mjs';

test('classifyLinkedInPage table', () => {
  const cases = [
    [{ url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn', sessionCookie: true }, 'ok'],
    [{ url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn', sessionCookie: false }, 'unknown'],
    [{ url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn' }, 'unknown'],
    [{ url: 'https://www.linkedin.com/jobs/search/?keywords=flutter', title: 'Flutter Jobs | LinkedIn', sessionCookie: true }, 'ok'],
    [{ url: 'https://www.linkedin.com/login?session_redirect=x', title: 'LinkedIn Login, Sign in | LinkedIn', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/uas/login', title: '', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/authwall?trk=x', title: 'Sign Up | LinkedIn', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/signup/cold-join', title: '', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/feed/', title: 'Sign In | LinkedIn', sessionCookie: true }, 'signed-out'],
    [{ url: 'https://www.linkedin.com/regional/x', title: 'Regional | LinkedIn', sessionCookie: true }, 'ok'],
    [{ url: 'https://www.linkedin.com/checkpoint/challenge/AgF', title: 'Security Verification | LinkedIn', sessionCookie: true }, 'checkpoint'],
    [{ url: 'https://www.linkedin.com/checkpoint/lg/login-submit', title: '', sessionCookie: true }, 'checkpoint'],
    [{ url: 'https://www.linkedin.com/feed/', title: "Let's do a quick security check", sessionCookie: true }, 'captcha'],
    [{ url: 'https://www.linkedin.com/feed/', title: "Verify you're human", sessionCookie: true }, 'captcha'],
    [{ url: 'https://www.google.com/', title: 'Google', sessionCookie: true }, 'off-site'],
    [{ url: 'https://notlinkedin.com/feed/', title: 'x', sessionCookie: true }, 'off-site'],
    [{ url: 'http://www.linkedin.com/feed/', title: 'Feed | LinkedIn', sessionCookie: true }, 'off-site'],
    [{ url: 'not a url', title: '', sessionCookie: true }, 'unknown'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(classifyLinkedInPage(input).state, expected, JSON.stringify(input));
  }
});

test('hasSessionCookie detects valid li_at cookies across payload shapes', () => {
  assert.equal(hasSessionCookie([{ name: 'li_at', value: 'v', domain: '.www.linkedin.com' }]), true);
  assert.equal(
    hasSessionCookie({
      success: true,
      data: {
        cookies: [
          { name: 'JSESSIONID', value: 'a', domain: '.linkedin.com' },
          { name: 'li_at', value: 'v', domain: '.linkedin.com' },
        ],
      },
    }),
    true,
  );
  assert.equal(hasSessionCookie({ warnings: [], cookies: [{ name: 'li_at', value: 'v' }] }), true);
  assert.equal(hasSessionCookie([{ name: 'li_at', value: '', domain: '.linkedin.com' }]), false);
  assert.equal(hasSessionCookie([{ name: 'li_at', value: 'v', domain: '.evil.com' }]), false);
  assert.equal(hasSessionCookie([{ name: 'other', value: 'v', domain: '.linkedin.com' }]), false);
  assert.equal(hasSessionCookie([]), false);
  assert.equal(hasSessionCookie({}), false);
  assert.equal(hasSessionCookie(null), false);
  assert.equal(hasSessionCookie('text'), false);
});
