'use strict';

jest.mock('../src/services/ProviderOutbound', () => ({ safeFetch: jest.fn() }));
const { safeFetch } = require('../src/services/ProviderOutbound');
const CdnLiveProvider = require('../src/providers/CdnLiveProvider');
const StreamSports99Provider = require('../src/providers/StreamSports99Provider');
const PitSportProvider = require('../src/providers/PitSportProvider');

const options = { circuitBreaker: { wrap: (_name, fire) => ({ fire }), wrapSync: (_name, fire) => ({ fire }) } };
const feeds = ['one', 'two', 'three', 'four'].map(id => `https://feed.fixture.test/embed/${id}`);

test.each(['cdnlive', 'streamsports99', 'pitsport'])('%s resolves feeds concurrently in source order', async source => {
  const releases = [];
  const work = (...args) => new Promise(resolve => releases.push(() => resolve(source === 'cdnlive'
    ? [{ externalUrl: args[0] }] : { ok: false, status: 404 })));
  let provider;
  if (source === 'pitsport') {
    provider = new PitSportProvider(options);
    jest.spyOn(provider, 'proxyFetch').mockResolvedValueOnce({ ok: true, json: async () => ({
      data: { videos: feeds.map(embedUrl => ({ embedUrl })) }
    }) }).mockImplementation(work);
  } else {
    provider = source === 'cdnlive' ? new CdnLiveProvider(options) : new StreamSports99Provider(options);
    provider.fetchMain = { fire: async () => ({ 'cdn-live-tv': { Soccer: [{ gameID: 'fixture', channels: feeds.map(url => ({ url })) }] } }) };
    if (source === 'cdnlive') jest.spyOn(provider, 'resolvePlayer').mockImplementation(work);
    else safeFetch.mockImplementation(work);
  }
  const result = provider.resolveStream('fixture', 'football', 'Fixture');
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  const initialLanes = releases.length;
  for (let i = 0; i < feeds.length; i++) {
    releases.splice(0).reverse().forEach(release => release());
    await flush();
  }
  const rows = await result;
  expect(initialLanes).toBeGreaterThanOrEqual(2);
  expect(initialLanes).toBeLessThanOrEqual(3);
  expect(rows.map(row => source === 'pitsport'
    ? new URL(row.externalUrl, 'https://addon.fixture.test').searchParams.get('url') : row.externalUrl)).toEqual(feeds);
});
