'use strict';
const { createSharedOutboundFetch } = require('../src/services/SharedOutboundFetch');
const { providerRequestHeaders } = require('../src/services/ProviderRequestHeaders');
const { isSportsbiteTarget, selectGuardedEgress } = require('../src/services/GuardedEgressPolicy');
const result = status => ({ ok: status === 200, status, text: async () => 'fixture' });
const originalWarp = process.env.WARP_PROXY_URL;
afterEach(() => {
  if (originalWarp === undefined) delete process.env.WARP_PROXY_URL;
  else process.env.WARP_PROXY_URL = originalWarp;
});

test('keeps provider hints and the same headers for the alternate guarded fingerprint', async () => {
  const nativeFetch = jest.fn(async () => result(403)), fallbackFetch = jest.fn(async () => result(200));
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch });
  const response = await fetch('https://dembed.st/player', { headers: { Authorization: 'fixture' }, maxBodyBytes: 128 });
  expect(response.status).toBe(200);
  const opts = nativeFetch.mock.calls[0][1];
  expect(opts.headers).toMatchObject({ Authorization: 'fixture', Referer: 'https://dlive.sx/',
    'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'cross-site' });
  expect(fallbackFetch.mock.calls[0][1].headers).toEqual(opts.headers);
  expect(fallbackFetch.mock.calls[0][1].maxBodyBytes).toBe(128);
});

test('proxy 403 and proxy failures cannot escape via the direct fallback', async () => {
  process.env.WARP_PROXY_URL = 'socks5://127.0.0.1:40000';
  const nativeFetch = jest.fn(async () => result(403)), fallbackFetch = jest.fn();
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch });
  expect((await fetch('https://messi.damitv.st/live', { headers: { Referer: 'https://custom.example/' } })).status).toBe(403);
  expect(nativeFetch.mock.calls[0][1]).toMatchObject({ profile: 'vanilla', proxyUrl: process.env.WARP_PROXY_URL,
    headers: { Referer: 'https://custom.example/' } });
  nativeFetch.mockRejectedValueOnce(new Error('Proxy handshake failed'));
  await expect(fetch('https://messi.damitv.st/live', { attempts: 1 })).rejects.toThrow('Proxy handshake failed');
  expect(fallbackFetch).not.toHaveBeenCalled();
});

test('does not retry or fall back on ERR_OUTBOUND_BLOCKED', async () => {
  const failure = Object.assign(new Error('Controlled denial'), { code: 'ERR_OUTBOUND_BLOCKED' });
  const nativeFetch = jest.fn(async () => { throw failure; }), fallbackFetch = jest.fn(), delay = jest.fn();
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch, delay });
  await expect(fetch('https://cdn.example.org/metadata')).rejects.toMatchObject({ code: 'ERR_OUTBOUND_BLOCKED' });
  expect(nativeFetch).toHaveBeenCalledTimes(1); expect(fallbackFetch).not.toHaveBeenCalled(); expect(delay).not.toHaveBeenCalled();
});

test.each(['ERR_NATIVE_POOL_BUSY', 'ERR_OUTBOUND_CAPACITY'])('falls back to Undici on capacity error on direct egress (%s)', async code => {
  const failure = Object.assign(new Error('Capacity reached'), { code });
  const nativeFetch = jest.fn(async () => { throw failure; }), fallbackFetch = jest.fn(async () => result(200)), delay = jest.fn();
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch, delay });
  const response = await fetch('https://cdn.example.org/metadata');
  expect(response.status).toBe(200);
  expect(nativeFetch).toHaveBeenCalledTimes(1);
  expect(fallbackFetch).toHaveBeenCalledTimes(1);
  expect(delay).not.toHaveBeenCalled();
});

test('does not fall back to direct egress on proxy capacity error', async () => {
  process.env.WARP_PROXY_URL = 'socks5://127.0.0.1:40000';
  const failure = Object.assign(new Error('Native pool busy'), { code: 'ERR_NATIVE_POOL_BUSY' });
  const nativeFetch = jest.fn(async () => { throw failure; }), fallbackFetch = jest.fn(), delay = jest.fn();
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch, delay });
  await expect(fetch('https://messi.damitv.st/live')).rejects.toMatchObject({ code: 'ERR_OUTBOUND_CAPACITY' });
  expect(fallbackFetch).not.toHaveBeenCalled();
});

test('a fallback redirect guard rejection wins over the original native 403', async () => {
  const failure = Object.assign(new Error('Blocked redirect'), { code: 'ERR_OUTBOUND_BLOCKED' });
  const fetch = createSharedOutboundFetch({ nativeFetch: async () => result(403), fallbackFetch: async () => { throw failure; } });
  await expect(fetch('https://cdn.example.org/metadata')).rejects.toBe(failure);
});

test('transient attempts share the remaining deadline and preserve provider credentials', async () => {
  const nativeFetch = jest.fn().mockRejectedValueOnce(new Error('Connection reset')).mockResolvedValue(result(200));
  const delay = jest.fn(async () => new Promise(resolve => setTimeout(resolve, 20)));
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch: jest.fn(), delay });
  await fetch('https://cdn.example.org/metadata', { timeoutMs: 3000, headers: { Cookie: 'fixture' } });
  expect(nativeFetch).toHaveBeenCalledTimes(2);
  expect(nativeFetch.mock.calls[1][1].timeoutMs).toBeLessThan(nativeFetch.mock.calls[0][1].timeoutMs);
  expect(nativeFetch.mock.calls[1][1].headers.Cookie).toBe('fixture');
  expect(delay).toHaveBeenCalledTimes(1);
});

test.each(['ERR_NATIVE_UNAVAILABLE', 'TLS'])('deterministic %s failure selects guarded fallback without backoff', async code => {
  const nativeFetch = jest.fn(async () => { throw Object.assign(new Error(code === 'TLS' ? 'UnknownIssuer certificate' : 'Unavailable'), { code }); });
  const fallbackFetch = jest.fn(async () => result(200)), delay = jest.fn();
  await createSharedOutboundFetch({ nativeFetch, fallbackFetch, delay })('https://cdn.example.org/metadata');
  expect(nativeFetch).toHaveBeenCalledTimes(1); expect(fallbackFetch).toHaveBeenCalledTimes(1); expect(delay).not.toHaveBeenCalled();
});

test('provider defaults do not modify the caller object or replace an accepted UA/Referer', () => {
  const headers = { 'User-Agent': 'Accepted UA', Referer: 'https://custom.example/', Authorization: 'fixture' };
  const copy = { ...headers };
  expect(providerRequestHeaders('https://messi.damitv.st/live', headers)).toEqual(headers);
  expect(headers).toEqual(copy);
});

test('default metadata truncation fails closed while explicit prefix sampling remains available', async () => {
  const nativeFetch = jest.fn(async () => ({ ...result(200), bodyTruncated: true }));
  const fallbackFetch = jest.fn();
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch });
  await expect(fetch('https://cdn.example.org/metadata')).rejects.toMatchObject({ code: 'ERR_OUTBOUND_BODY_LIMIT' });
  expect(fallbackFetch).not.toHaveBeenCalled();
  expect((await fetch('https://cdn.example.org/sample', { maxBodyBytes: 64 })).bodyTruncated).toBe(true);
});

test('Undici-only metadata preserves its transport fingerprint and manual redirect choice', async () => {
  const nativeFetch = jest.fn(), fallbackFetch = jest.fn(async () => result(302));
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch });
  expect((await fetch('https://cdn.example.org/metadata', { transport: 'undici', redirect: 'manual' })).status).toBe(302);
  expect(nativeFetch).not.toHaveBeenCalled();
  expect(fallbackFetch.mock.calls[0][1].redirect).toBe('manual');
});

test('normalizes flat header lists for both guarded transports', async () => {
  const nativeFetch = jest.fn(async () => result(403));
  const fallbackFetch = jest.fn(async () => result(200));
  await createSharedOutboundFetch({ nativeFetch, fallbackFetch })('https://cdn.example.org/', { headers: ['Authorization', 'Bearer fixture', 'X-Test', 'ok'] });
  expect(new Headers(nativeFetch.mock.calls[0][1].headers).get('authorization')).toBe('Bearer fixture');
  expect(new Headers(fallbackFetch.mock.calls[0][1].headers).get('x-test')).toBe('ok');
});

test('DamiTV with WARP uses native vanilla profile and does not fall back to Undici', async () => {
  const previous = process.env.WARP_PROXY_URL;
  process.env.WARP_PROXY_URL = 'socks5://127.0.0.1:40000';
  const nativeFetch = jest.fn(async () => result(503));
  const fallbackFetch = jest.fn();
  try {
    const response = await createSharedOutboundFetch({ nativeFetch, fallbackFetch })('https://damitv.st/');
    expect(response.status).toBe(503);
    expect(nativeFetch.mock.calls[0][1]).toMatchObject({ profile: 'vanilla', proxyUrl: 'socks5://127.0.0.1:40000' });
    expect(fallbackFetch).not.toHaveBeenCalled();
  } finally {
    if (previous === undefined) delete process.env.WARP_PROXY_URL; else process.env.WARP_PROXY_URL = previous;
  }
});

test('SportsBite routes through WARP_PROXY_URL when configured and honors explicit null override', async () => {
  process.env.WARP_PROXY_URL = 'socks5://127.0.0.1:40000';
  const nativeFetch = jest.fn(async () => result(200));
  const fallbackFetch = jest.fn();
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch });
  await fetch('https://sportsbite.org/api/forestgump/matches');
  expect(nativeFetch.mock.calls[0][1]).toMatchObject({ profile: 'vanilla', proxyUrl: 'socks5://127.0.0.1:40000' });
  await fetch('https://sportsbite.org/api/forestgump/matches', { proxyUrl: null });
  expect(nativeFetch.mock.calls[1][1]).toMatchObject({ profile: 'chrome', proxyUrl: null });
  expect(fallbackFetch).not.toHaveBeenCalled();
});

test('routes sportsbite.org and subdomains through WARP_PROXY_URL when configured', () => {
  process.env.WARP_PROXY_URL = 'socks5://127.0.0.1:40000';
  expect(isSportsbiteTarget('https://sportsbite.org/api/forestgump/matches')).toBe(true);
  expect(isSportsbiteTarget('https://cdn.sportsbite.org/selfhost/embed/s-1')).toBe(true);
  expect(isSportsbiteTarget('https://notsportsbite.org/')).toBe(false);
  expect(isSportsbiteTarget('https://sportsbite.org.evil.com/')).toBe(false);

  expect(selectGuardedEgress('https://sportsbite.org/api/forestgump/matches')).toEqual({
    proxyUrl: 'socks5://127.0.0.1:40000',
    profile: 'vanilla'
  });
});

test('sportsbite.org ignores DAMITV_PROXY_URL, uses chrome when WARP_PROXY_URL is unset, and honors explicit proxyUrl: null', () => {
  delete process.env.WARP_PROXY_URL;
  const prevDamitv = process.env.DAMITV_PROXY_URL;
  process.env.DAMITV_PROXY_URL = 'socks5://127.0.0.1:40001';
  try {
    expect(selectGuardedEgress('https://sportsbite.org/api/forestgump/matches')).toEqual({
      proxyUrl: null,
      profile: 'chrome'
    });
    process.env.WARP_PROXY_URL = 'socks5://127.0.0.1:40000';
    expect(selectGuardedEgress('https://sportsbite.org/api/forestgump/matches', { proxyUrl: null })).toEqual({
      proxyUrl: null,
      profile: 'chrome'
    });
  } finally {
    if (prevDamitv === undefined) delete process.env.DAMITV_PROXY_URL;
    else process.env.DAMITV_PROXY_URL = prevDamitv;
  }
});

test('sportsbite.org proxy 403 does not escape via direct fallback', async () => {
  process.env.WARP_PROXY_URL = 'socks5://127.0.0.1:40000';
  const nativeFetch = jest.fn(async () => result(403));
  const fallbackFetch = jest.fn();
  const fetch = createSharedOutboundFetch({ nativeFetch, fallbackFetch });
  expect((await fetch('https://sportsbite.org/api/forestgump/matches')).status).toBe(403);
  expect(nativeFetch.mock.calls[0][1]).toMatchObject({
    profile: 'vanilla',
    proxyUrl: 'socks5://127.0.0.1:40000'
  });
  expect(fallbackFetch).not.toHaveBeenCalled();
});

