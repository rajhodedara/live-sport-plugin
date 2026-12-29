'use strict';

jest.mock('../src/container', () => ({ resolve: jest.fn() }));
const container = require('../src/container');
const { handleStream } = require('../src/streams');

const url = 'https://cdn.fixture.test/same.mp4';
const feed = (headers, metadata = {}) => ({
  url, title: 'Fixture', _source: 'scorezone', ...metadata,
  behaviorHints: { proxyHeaders: { request: headers } }
});

test('preserves different request headers and enriches equivalent copies', async () => {
  const request = { Origin: 'https://first.fixture.test', Referer: 'https://first.fixture.test/watch' };
  const rows = [feed(request),
    feed({ referer: request.Referer, origin: request.Origin }, { channelName: 'Sky Sports Main Event' }),
    feed({ ...request, Origin: 'https://other.fixture.test' })];
  const match = { id: 'fixture', title: 'Fixture', category: 'football', sources: [{ source: 'scorezone', id: '1' }] };
  container.resolve.mockImplementation(name => ({
    cacheService: { findMatch: () => match },
    streamResolveCache: { getOrCreate: async () => rows },
    streamScorer: { calculateScore: () => 1 }
  })[name]);
  const response = await handleStream('tv', 'nuvio_sport_fixture');
  const media = response.streams.filter(row => row.url === url);
  expect(media).toHaveLength(2);
  expect(media.some(row => row.channelName === 'Sky Sports Main Event')).toBe(true);
});

test('keeps different DRM requests separate without changing publication policy', () => {
  const { dedupeByPlaybackIdentity } = require('../src/streams');
  const first = { url, drm: { licenseUrl: 'https://license.fixture.test', type: 'fixture' } };
  const second = { url, drm: { type: 'fixture', licenseUrl: 'https://license.fixture.test' }, channelName: 'Fixture TV' };
  const third = { url, drm: { type: 'other' } };
  expect(dedupeByPlaybackIdentity([first, second, third])).toEqual([{
    ...first, channelName: 'Fixture TV'
  }, third]);
});

test('specialized quality deduplication preserves separate Vavoo header contexts', () => {
  const { deduplicateResolutions } = require('../src/streams');
  const channel = { _source: 'vavoo', channelName: 'TNT Sports 1', title: 'TNT Sports 1 1080p' };
  const rows = [feed({ Origin: 'https://first.fixture.test' }, channel),
    feed({ Origin: 'https://second.fixture.test' }, channel)];
  expect(deduplicateResolutions(rows)).toHaveLength(2);
});
