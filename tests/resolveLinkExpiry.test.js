'use strict';

const StreamResolveCache = require('../src/services/StreamResolveCache');

function link(seconds) {
  return { url: `https://cdn.fixture.test/feed.m3u8?exp=${Date.now() / 1000 + seconds}` };
}

describe('resolve cache link expiry', () => {
  const key = 'scorezone:fixture:feed';
  let cache;
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-11-27T02:00:00Z') });
    cache = new StreamResolveCache({ sharedResolver: { available: () => false } });
  });
  afterEach(() => jest.useRealTimers());

  test('caps short-lived links even after adaptive extension', async () => {
    const row = link(10);
    expect(await cache.getOrCreate(key, async () => [row])).toEqual([row]);
    expect(cache.entries.get(key).expiresAt).toBeLessThan(Date.now() + 10000);
    cache.noteSuccess(key);
    expect(cache.entries.get(key).expiresAt).toBeLessThan(Date.now() + 10000);
  });

  test('drops expired links without discarding valid siblings', async () => {
    const valid = { url: 'https://cdn.fixture.test/other.m3u8' };
    expect(await cache.getOrCreate(key, async () => [link(-1), valid])).toEqual([valid]);
  });

  test('rejects a shared positive containing only expired links', () => {
    expect(cache._adoptRemote(key, {
      status: 'ok', expiresAt: Date.now() + 60000, streams: [link(0)]
    })).toBe(false);
  });
});
