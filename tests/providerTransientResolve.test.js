'use strict';

jest.mock('../src/container', () => ({ resolve: jest.fn() }));
const container = require('../src/container');
const { mintVerifiedSources } = require('../src/streams');
const SportsBiteProvider = require('../src/providers/SportsBiteProvider');
const RoxieStreamsProvider = require('../src/providers/RoxieStreamsProvider');
const CircuitBreakerService = require('../src/services/CircuitBreakerService');
const StreamResolveCache = require('../src/services/StreamResolveCache');

beforeEach(() => jest.useFakeTimers());
let breaker;
afterEach(() => {
  for (const entry of breaker?.breakers.values() || []) entry.shutdown();
  jest.useRealTimers();
});

test.each([
  ['sportsbite', 429, 'deferred', true],
  ['roxiestreams', 502, 'deferred', true],
  ['sportsbite', 'ETIMEDOUT', 'deferred', true],
  ['roxiestreams', 'ERR_OUTBOUND_CAPACITY', 'deferred', false],
  ['sportsbite', 404, 'failed', false],
  ['roxiestreams', 404, 'failed', false]
])('%s %s is %s (retry: %s)', async (source, failure, status, retry) => {
  breaker = new CircuitBreakerService();
  const provider = source === 'sportsbite' ? new SportsBiteProvider() : new RoxieStreamsProvider({ circuitBreaker: breaker });
  const fetch = jest.spyOn(provider, 'proxyFetch').mockImplementation(async () => {
    if (typeof failure === 'number') return { ok: false, status: failure };
    throw Object.assign(new Error(failure), { code: failure });
  });
  if (source === 'roxiestreams') jest.spyOn(provider, '_getActiveDomain').mockResolvedValue('fixture.test');
  container.resolve.mockImplementation(name => ({ sportsBiteProvider: provider, roxiestreamsProvider: provider,
    streamScorer: { calculateScore: () => 1 } })[name]);
  const cache = new StreamResolveCache({ sharedResolver: { available: () => false } });
  const src = { source, id: '/fixture', embedUrl: 'https://sportsbite.org/selfhost/embed/fixture' };
  const key = `${source}:match:fixture`;
  const result = cache.getOrCreate(key, () => mintVerifiedSources(src, { id: 'match' }, {}, key));
  await jest.advanceTimersByTimeAsync(1600);
  expect(await result).toEqual([]);
  expect(cache.entries.get(key).status).toBe(status);
  expect(fetch.mock.calls.length > 1).toBe(retry);
});
