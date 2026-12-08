const { webcrypto } = require('crypto');
const { buildWorkerSignaturePayload, signWorkerUrl } = require('../src/services/WorkerAuth');

async function verifyWithWebCrypto(signedUrl, secret, nowSec) {
  const u = new URL(signedUrl);
  const expStr = u.searchParams.get('exp');
  const sig = u.searchParams.get('sig');
  if (!expStr || !sig || !/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/i.test(sig)) {
    return false;
  }
  const exp = Number(expStr);
  if (exp < nowSec) return false;

  const enc = new TextEncoder();
  const key = await webcrypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const payload = buildWorkerSignaturePayload(u, exp);
  const buf = await webcrypto.subtle.sign('HMAC', key, enc.encode(payload));
  const expected = Buffer.from(buf).toString('hex');
  return sig.toLowerCase() === expected;
}

describe('WorkerAuth', () => {
  const ORIG_SECRET = process.env.CF_PROXY_SECRET;

  afterEach(() => {
    if (ORIG_SECRET === undefined) delete process.env.CF_PROXY_SECRET;
    else process.env.CF_PROXY_SECRET = ORIG_SECRET;
  });

  test('returns rawUrl unchanged when no secret is configured', () => {
    delete process.env.CF_PROXY_SECRET;
    const raw = 'https://nuvio-proxy2.rajodedara360.workers.dev/?url=https%3A%2F%2Fcdn.example.com%2Fa.ts';
    expect(signWorkerUrl(raw)).toBe(raw);
  });

  test('signs url with exp and sig verifiable by WebCrypto', async () => {
    const secret = 'test-shared-secret-32-bytes-minimum';
    const nowSec = 1700000000;
    const raw = 'https://nuvio-proxy2.rajodedara360.workers.dev/seg.ts?url=https%3A%2F%2Fcdn.example.com%2Fseg.image&referer=https%3A%2F%2Fembed.example%2F&origin=https%3A%2F%2Fembed.example';

    const signed = signWorkerUrl(raw, { secret, nowSec, ttlSec: 3600 });
    const parsed = new URL(signed);
    expect(parsed.searchParams.get('exp')).toBe(String(nowSec + 3600));
    expect(parsed.searchParams.get('sig')).toMatch(/^[0-9a-f]{64}$/);

    await expect(verifyWithWebCrypto(signed, secret, nowSec + 10)).resolves.toBe(true);
    await expect(verifyWithWebCrypto(signed, secret, nowSec + 3601)).resolves.toBe(false);
    await expect(verifyWithWebCrypto(signed, 'wrong-secret', nowSec + 10)).resolves.toBe(false);
  });

  test('rejects tampering with url, referer, origin, action, playerUrl, or exp', async () => {
    const secret = 'test-shared-secret-32-bytes-minimum';
    const nowSec = 1700000000;
    const raw = 'https://nuvio-proxy2.rajodedara360.workers.dev/?action=cdnlive&playerUrl=https%3A%2F%2Fcdnlive.tv%2Fp1&referer=https%3A%2F%2Fcdnlive.tv%2F&origin=https%3A%2F%2Fcdnlive.tv';

    const signed = signWorkerUrl(raw, { secret, nowSec, ttlSec: 3600 });
    await expect(verifyWithWebCrypto(signed, secret, nowSec)).resolves.toBe(true);

    for (const [param, val] of [
      ['url', 'https://pp-auth.efginternational.com/'],
      ['action', 'embed'],
      ['playerUrl', 'https://evil.example/'],
      ['referer', 'https://evil.example/'],
      ['origin', 'https://evil.example'],
      ['exp', String(nowSec + 999999)],
    ]) {
      const tampered = new URL(signed);
      tampered.searchParams.set(param, val);
      await expect(verifyWithWebCrypto(tampered.toString(), secret, nowSec)).resolves.toBe(false);
    }
  });

  test('HlsRewriteService signs worker segment URLs when CF_PROXY_SECRET is set', async () => {
    const secret = 'hls-worker-secret';
    process.env.CF_PROXY_SECRET = secret;
    const prevMode = process.env.TIKTOK_SEGMENT_MODE;
    process.env.TIKTOK_SEGMENT_MODE = 'proxy';

    try {
      jest.resetModules();
      const { rewriteHlsUri } = require('../src/services/HlsRewriteService');
      const out = rewriteHlsUri(
        'https://p16-sign.tiktokcdn-us.com/live/seg01.image',
        'https://p16-sign.tiktokcdn-us.com/live/index.m3u8',
        { referer: 'https://embed.st/', origin: 'https://embed.st' }
      );
      const u = new URL(out);
      expect(u.pathname).toBe('/seg.ts');
      expect(u.searchParams.get('sig')).toMatch(/^[0-9a-f]{64}$/);
      await expect(verifyWithWebCrypto(out, secret, Math.floor(Date.now() / 1000))).resolves.toBe(true);
    } finally {
      if (prevMode === undefined) delete process.env.TIKTOK_SEGMENT_MODE;
      else process.env.TIKTOK_SEGMENT_MODE = prevMode;
      jest.resetModules();
    }
  });
});
