import { describe, it, expect } from 'vitest';
import {
  ANON_COOKIE_NAME,
  getOrIssueAnonVisitor,
  isAnonVisitorId,
  issueAnonVisitor,
  readAnonVisitorId,
  verifyAnonCookieValue,
  withAnonCookie,
} from '../anon-identity';

const base = () => new Request('https://sandra.example/api/chat');

function cookieValue(setCookie: string): string {
  return setCookie.split(';')[0]!.slice(ANON_COOKIE_NAME.length + 1);
}

describe('anonymous visitor cookie', () => {
  it('issues an anon:-namespaced id in a signed, httpOnly, Secure cookie', () => {
    const v = issueAnonVisitor(base());
    expect(isAnonVisitorId(v.visitorId)).toBe(true);
    expect(v.setCookie).toContain('HttpOnly');
    expect(v.setCookie).toContain('SameSite=Lax');
    expect(v.setCookie).toContain('Secure');
    expect(v.setCookie).toContain('Path=/');
  });

  it('round-trips: the cookie verifies back to the same visitor id', () => {
    const v = issueAnonVisitor(base());
    const req = new Request('https://sandra.example/api/chat', { headers: { Cookie: `other=1; ${v.setCookie!.split(';')[0]}` } });
    expect(readAnonVisitorId(req)).toBe(v.visitorId);
    expect(getOrIssueAnonVisitor(req)).toEqual({ visitorId: v.visitorId, setCookie: null });
  });

  it('rejects a tampered id or signature', () => {
    const value = cookieValue(issueAnonVisitor(base()).setCookie!);
    const [rand, sig] = value.split('.');
    const flipped = rand!.slice(0, -1) + (rand!.endsWith('A') ? 'B' : 'A');
    expect(verifyAnonCookieValue(`${flipped}.${sig}`)).toBeNull();
    expect(verifyAnonCookieValue(`${rand}.${sig!.slice(0, -1)}x`)).toBeNull();
    expect(verifyAnonCookieValue(`${rand}`)).toBeNull();
    expect(verifyAnonCookieValue('')).toBeNull();
    expect(verifyAnonCookieValue('user_123.abc')).toBeNull();
  });

  it('a request with no / bad cookie gets a fresh id', () => {
    const v = getOrIssueAnonVisitor(new Request('https://x/', { headers: { Cookie: `${ANON_COOKIE_NAME}=junk.junk` } }));
    expect(v.setCookie).toMatch(new RegExp(`^${ANON_COOKIE_NAME}=`));
  });

  it('only accepts well-formed anon: ids', () => {
    expect(isAnonVisitorId('anon:short')).toBe(false);
    expect(isAnonVisitorId('web:3f0e0c4e-8d7a-4b1e-9a51-0c2f9b7f4a11')).toBe(false);
    expect(isAnonVisitorId('cmvictimuser000000000001')).toBe(false);
  });

  it('withAnonCookie appends Set-Cookie only for newly issued ids', () => {
    const fresh = issueAnonVisitor(base());
    expect(withAnonCookie(new Response('x'), fresh).headers.get('set-cookie')).toBe(fresh.setCookie);
    expect(withAnonCookie(new Response('x'), { visitorId: fresh.visitorId, setCookie: null }).headers.get('set-cookie')).toBeNull();
  });
});
