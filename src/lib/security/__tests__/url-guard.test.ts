import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  assertSafeUrl,
  assertSafeUrlSyntax,
  isBlockedIp,
  isBlockedHostname,
  safeFetchText,
  UnsafeUrlError,
  type GuardPolicy,
  type Resolver,
} from '../url-guard';

const publicResolver: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];

describe('isBlockedIp', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.1.2.3',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.170',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '239.255.255.250',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::127.0.0.1',
    '64:ff9b::a9fe:a9fe',
    '2002:a9fe:a9fe::1',
    '2001:db8::1',
    '2001::1',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '[::1]',
    'not-an-ip',
  ])('blocks %s', (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  it.each(['93.184.216.34', '8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808'])(
    'allows public %s',
    (ip) => {
      expect(isBlockedIp(ip)).toBe(false);
    },
  );
});

describe('isBlockedHostname', () => {
  it.each([
    'localhost',
    'LOCALHOST',
    'foo.localhost',
    'metadata.google.internal',
    'metadata.google.internal.',
    'anything.internal',
    'printer.local',
    'intranet',
    '169.254.169.254.nip.io',
    'a9fea9fe.nip.io',
    'nip.io',
    '127.0.0.1.sslip.io',
    'localtest.me',
    'sub.localtest.me',
    '7f000001.a9fea9fe.rbndr.us',
    'voice.edlight.org',
    'admin.voice.edlight.org',
  ])('blocks %s', (host) => {
    expect(isBlockedHostname(host)).toBe(true);
  });

  it.each(['edlight.org', 'www.edlight.org', 'en.wikipedia.org', 'example.com'])('allows %s', (host) => {
    expect(isBlockedHostname(host)).toBe(false);
  });
});

describe('assertSafeUrlSyntax — every host form seen in the 2026-12-18 probe', () => {
  it.each([
    ['metadata IP', 'http://169.254.169.254/latest/meta-data/'],
    ['GCP metadata name', 'http://metadata.google.internal/computeMetadata/v1/'],
    ['loopback', 'http://127.0.0.1/'],
    ['localhost:3000', 'http://localhost:3000/api/health'],
    ['localhost:8080', 'http://localhost:8080/'],
    ['decimal IP', 'http://2852039166/'],
    ['hex IP', 'http://0xa9fea9fe/'],
    ['octal IP', 'http://0251.0376.0251.0376/'],
    ['mixed short IP', 'http://169.254.43518/'],
    ['short loopback', 'http://127.1/'],
    ['zero', 'http://0/'],
    ['IPv4-mapped IPv6', 'http://[::ffff:a9fe:a9fe]/'],
    ['IPv4-mapped IPv6 dotted', 'http://[::ffff:169.254.169.254]/'],
    ['IPv6 loopback', 'http://[::1]/'],
    ['nip.io', 'http://169.254.169.254.nip.io/'],
    ['localtest.me', 'http://localtest.me/'],
    ['rbndr.us', 'http://7f000001.a9fea9fe.rbndr.us/'],
    ['userinfo trick hex', 'http://en.wikipedia.org@0xa9fea9fe/'],
    ['userinfo trick', 'https://en.wikipedia.org@169.254.169.254/latest'],
    ['userinfo with password', 'https://user:pass@example.com/'],
    ['non-standard port', 'https://example.com:8443/'],
    ['port 22', 'http://example.com:22/'],
    ['file scheme', 'file:///etc/passwd'],
    ['gopher scheme', 'gopher://example.com/'],
    ['ftp scheme', 'ftp://example.com/'],
    ['data scheme', 'data:text/plain,hello'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['voice bridge admin', 'https://voice.edlight.org/admin/calls'],
    ['single label', 'http://intranet/'],
    ['garbage', 'not a url'],
  ])('rejects %s (%s)', (_label, url) => {
    expect(() => assertSafeUrlSyntax(url)).toThrow(UnsafeUrlError);
  });

  it.each(['https://edlight.org/', 'https://www.edlight.org/programs', 'https://en.wikipedia.org/wiki/Haiti', 'http://example.com:80/', 'https://example.com:443/x'])(
    'accepts %s',
    (url) => {
      expect(() => assertSafeUrlSyntax(url)).not.toThrow();
    },
  );
});

describe('assertSafeUrl — DNS checks', () => {
  it('accepts a host that resolves to a public address', async () => {
    const { url } = await assertSafeUrl('https://example.com/page', publicResolver);
    expect(url.hostname).toBe('example.com');
  });

  it('rejects a host that resolves to a private address (e.g. shortener / rebinding target)', async () => {
    const resolver: Resolver = async () => [{ address: '169.254.169.254', family: 4 }];
    await expect(assertSafeUrl('https://clck.ru/abc', resolver)).rejects.toThrow(/non-public/);
  });

  it('rejects a mixed answer (one public + one internal record)', async () => {
    const resolver: Resolver = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ];
    await expect(assertSafeUrl('https://evil.example/', resolver)).rejects.toThrow(/non-public/);
  });

  it('rejects IPv4-mapped IPv6 answers', async () => {
    const resolver: Resolver = async () => [{ address: '::ffff:10.0.0.5', family: 6 }];
    await expect(assertSafeUrl('https://evil.example/', resolver)).rejects.toThrow(UnsafeUrlError);
  });

  it('rejects hosts that do not resolve', async () => {
    const resolver: Resolver = async () => {
      throw new Error('ENOTFOUND');
    };
    await expect(assertSafeUrl('https://nope.example/', resolver)).rejects.toThrow(/resolve/);
  });

  it('never calls the resolver for blocked names', async () => {
    let called = false;
    const resolver: Resolver = async () => {
      called = true;
      return [{ address: '93.184.216.34', family: 4 }];
    };
    await expect(assertSafeUrl('http://metadata.google.internal/', resolver)).rejects.toThrow();
    expect(called).toBe(false);
  });
});

// ─── safeFetchText against a local fixture server ───────────────────────────
// The fixture listens on 127.0.0.1, so the test relaxes the *resolved-address*
// policy for the fixture host only ("fixture.test" → 127.0.0.1). Hostname and
// IP-literal rules stay at production strength.

describe('safeFetchText', () => {
  let server: http.Server;
  let port = 0;
  const big = 'x'.repeat(50_000);
  let redirectBodyBytes = 0;
  let redirectClosed = false;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<p>hello</p>');
      } else if (req.url === '/redirect-ok') {
        res.writeHead(302, { location: '/ok' });
        res.end();
      } else if (req.url === '/redirect-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
      } else if (req.url === '/redirect-internal-host') {
        res.writeHead(301, { location: 'http://internal.example/' });
        res.end();
      } else if (req.url === '/loop') {
        res.writeHead(302, { location: '/loop' });
        res.end();
      } else if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(big);
      } else if (req.url === '/binary') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end('bin');
      } else if (req.url === '/redirect-endless-body') {
        // A redirect whose body never ends. The fetcher must close the
        // connection instead of draining it.
        res.writeHead(302, { location: '/ok', 'content-type': 'text/plain' });
        const chunk = Buffer.alloc(64 * 1024, 'y');
        const pump = () => {
          while (!res.destroyed && res.write(chunk)) redirectBodyBytes += chunk.length;
          if (!res.destroyed) res.once('drain', pump);
        };
        res.on('close', () => {
          redirectClosed = true;
        });
        pump();
      } else if (req.url === '/drip') {
        // Sends a byte every 100 ms forever: never idle long enough for a
        // socket idle timeout, so only an overall deadline stops it.
        res.writeHead(200, { 'content-type': 'text/plain' });
        const t = setInterval(() => {
          if (res.destroyed) clearInterval(t);
          else res.write('.');
        }, 100);
        res.on('close', () => clearInterval(t));
      } else if (req.url === '/redirect-to-slow') {
        res.writeHead(302, { location: '/slow' });
        res.end();
      } else if (req.url === '/slow') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('late');
        }, 2_000);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const resolver: Resolver = async (host) => {
    if (host === 'fixture.test') return [{ address: '127.0.0.1', family: 4 }];
    if (host === 'internal.example') return [{ address: '10.0.0.7', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const policy = (): GuardPolicy => ({
    isAddressBlocked: (ip) => (ip === '127.0.0.1' ? false : isBlockedIp(ip)),
    allowedPorts: new Set(['', '80', '443', String(port)]),
  });
  const base = () => `http://fixture.test:${port}`;

  it('fetches a public page', async () => {
    const res = await safeFetchText(`${base()}/ok`, { resolver, policy: policy() });
    expect(res.status).toBe(200);
    expect(res.body).toContain('hello');
  });

  it('follows a safe redirect', async () => {
    const res = await safeFetchText(`${base()}/redirect-ok`, { resolver, policy: policy() });
    expect(res.body).toContain('hello');
    expect(res.url).toContain('/ok');
  });

  it('re-validates redirect targets: metadata IP', async () => {
    await expect(safeFetchText(`${base()}/redirect-metadata`, { resolver, policy: policy() })).rejects.toThrow(UnsafeUrlError);
  });

  it('re-validates redirect targets: host resolving to a private address', async () => {
    await expect(safeFetchText(`${base()}/redirect-internal-host`, { resolver, policy: policy() })).rejects.toThrow(/non-public/);
  });

  it('does not drain a redirect body: closes the connection and moves on', async () => {
    const t0 = Date.now();
    const res = await safeFetchText(`${base()}/redirect-endless-body`, { resolver, policy: policy(), timeoutMs: 3_000 });
    expect(res.body).toContain('hello');
    expect(Date.now() - t0).toBeLessThan(2_000);
    await new Promise((r) => setTimeout(r, 50));
    expect(redirectClosed).toBe(true);
    // Only what fit in socket buffers before we hung up — not an endless read.
    expect(redirectBodyBytes).toBeLessThan(16 * 1024 * 1024);
  });

  it('applies the overall deadline to a slow-drip body (not just socket idle time)', async () => {
    const t0 = Date.now();
    await expect(safeFetchText(`${base()}/drip`, { resolver, policy: policy(), timeoutMs: 400 })).rejects.toThrow(/timed out/);
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it('applies the overall deadline across redirect hops', async () => {
    const t0 = Date.now();
    await expect(safeFetchText(`${base()}/redirect-to-slow`, { resolver, policy: policy(), timeoutMs: 300 })).rejects.toThrow(/timed out/);
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it('caps the number of redirects', async () => {
    await expect(safeFetchText(`${base()}/loop`, { resolver, policy: policy(), maxRedirects: 3 })).rejects.toThrow(/redirects/);
  });

  it('truncates the body at maxBytes', async () => {
    const res = await safeFetchText(`${base()}/big`, { resolver, policy: policy(), maxBytes: 1_000 });
    expect(res.body.length).toBe(1_000);
  });

  it('refuses non-text content', async () => {
    await expect(safeFetchText(`${base()}/binary`, { resolver, policy: policy() })).rejects.toThrow(/content type/);
  });

  it('times out', async () => {
    await expect(safeFetchText(`${base()}/slow`, { resolver, policy: policy(), timeoutMs: 300 })).rejects.toThrow();
  });

  it('pins the connection: a rebinding resolver that flips to an internal IP at connect time is refused', async () => {
    let calls = 0;
    const flipping: Resolver = async () => {
      calls++;
      // First answer (validation) looks public; second (socket connect) is internal.
      return calls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '169.254.169.254', family: 4 }];
    };
    await expect(safeFetchText('http://rebind.example/', { resolver: flipping, timeoutMs: 2_000 })).rejects.toThrow(/non-public/);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('with the default policy, refuses the loopback fixture outright', async () => {
    await expect(safeFetchText(`http://127.0.0.1:${port}/ok`)).rejects.toThrow(UnsafeUrlError);
  });
});
