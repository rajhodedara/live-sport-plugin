'use strict';

jest.mock('../src/container', () => ({ resolve: jest.fn() }));
jest.mock('../src/services/ProviderOutbound', () => ({ safeFetch: jest.fn(), streamingFetch: jest.fn() }));
const container = require('../src/container');
const { safeFetch } = require('../src/services/ProviderOutbound');
const { mintVerifiedSources } = require('../src/streams');
const StreamResolveCache = require('../src/services/StreamResolveCache');

const source = { source: 'timstreams', id: 'fixture' };
const key = 'timstreams:match:fixture';
const row = { url: 'https://cdn.fixture.test/feed.m3u8', title: 'Fixture feed' };
let cache;
beforeEach(() => {
  cache = new StreamResolveCache({ sharedResolver: { available: () => false } });
  const provider = { resolveStream: jest.fn(async () => [{ ...row }]) };
  container.resolve.mockImplementation(name => ({ streamResolveCache: cache, timStreamsProvider: provider,
    streamScorer: { calculateScore: () => 1 } })[name]);
  safeFetch.mockReset();
  safeFetch.mockResolvedValue({ status: 200, text: async () => '#EXTM3U\n#EXTINF:5,\nclip.ts\n#EXT-X-ENDLIST\n' });
});

function mint(status, options = {}) {
  return cache.getOrCreate(key, () => mintVerifiedSources(source, { id: 'match', status, category: 'football' }, null, key,
    { skipSpeedProbe: true, ...options }));
}

test('an ended HLS feed is rejected for a known live event', async () => {
  expect(await mint('live')).toEqual([]);
  expect(safeFetch).toHaveBeenCalledTimes(1);
});

test('an ended HLS replay is still valid', async () => {
  expect(await mint('replay')).toMatchObject([row]);
});

test('a budget-exhausted row is an unverified backup with a short cache lifetime', async () => {
  expect(await mint('live', { deadlineAt: Date.now() })).toMatchObject([{ ...row, isBackup: true, _verificationPending: true }]);
  expect(safeFetch).not.toHaveBeenCalled();
  expect(cache.entries.get(key).expiresAt - Date.now()).toBeLessThanOrEqual(2000);
  cache.noteSuccess(key);
  expect(cache.entries.get(key).expiresAt - Date.now()).toBeLessThanOrEqual(2000);
});

test('a DASH manifest for a live event is not held to HLS rules', async () => {
  const dash = { ...row, url: 'https://addon.fixture.test/api/manifest.mpd?url=https%3A%2F%2Fcdn.fixture.test%2Flive.mpd' };
  container.resolve('timStreamsProvider').resolveStream.mockResolvedValue([dash]);
  safeFetch.mockResolvedValue({ status: 200, text: async () => '<?xml version="1.0"?><MPD type="dynamic"></MPD>' });
  expect(await mint('live')).toMatchObject([dash]);
});
