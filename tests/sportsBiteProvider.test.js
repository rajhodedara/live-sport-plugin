'use strict';

process.env.NODE_ENV = 'test';

const SportsBiteProvider = require('../src/providers/SportsBiteProvider');
const MatchEntity = require('../src/domain/MatchEntity');
const StreamEntity = require('../src/domain/StreamEntity');

describe('SportsBiteProvider - Catalog Ingestion', () => {
  let provider;

  beforeEach(() => {
    provider = new SportsBiteProvider();
  });

  test('parses matches from ForestGump API and excludes non-selfhost steganography streams', async () => {
    const mockApiResponse = {
      days: [
        {
          date: '2026-11-21',
          events: [
            {
              id: 'ev-1',
              title: 'Athletic Club vs. Espanyol',
              sport: 'football',
              start_time: '2026-11-21T20:00:00.000Z',
              streams: [
                {
                  id: 'fg-sh-1',
                  name: 'Athletic Club vs Espanyol HD',
                  label: 'Sky Sports Football',
                  manifest_url: 'https://sportsbite.org/selfhost/embed/s-7da574195115de0a65f9',
                  source: 'selfhost',
                  status: 'online',
                  quality: 'HD',
                  language: 'English'
                },
                {
                  id: 'fg-beta247-1',
                  name: 'ESPN DEPORTES',
                  manifest_url: 'https://sportsbite.org/247-embed/embed/espndeportes?emb=101',
                  source: 'tv',
                  status: 'online'
                }
              ]
            }
          ]
        }
      ]
    };

    jest.spyOn(provider, 'proxyFetch').mockResolvedValueOnce({
      ok: true,
      json: async () => mockApiResponse
    });

    const matches = await provider.getMatches();

    expect(matches).toHaveLength(1);
    const match = matches[0];
    expect(match).toBeInstanceOf(MatchEntity);
    expect(match.id).toMatch(/^sb_/);
    expect(match.title).toBe('Athletic Club vs. Espanyol');
    expect(match.category).toBe('football');
    expect(match.team1).toEqual({ name: 'Athletic Club' });
    expect(match.team2).toEqual({ name: 'Espanyol' });

    // Only selfhost stream must be retained; 247-embed steganography dropped
    expect(match.sources).toHaveLength(1);
    expect(match.sources[0].channelName).toBe('Sky Sports Football');
    expect(match.sources[0].source).toBe('sportsbite');
    expect(match.sources[0].id).toBe('s-7da574195115de0a65f9');
    expect(match.sources[0].embedUrl).toBe('https://sportsbite.org/selfhost/embed/s-7da574195115de0a65f9');
  });

  test('handles empty or error response gracefully without throwing', async () => {
    jest.spyOn(provider, 'proxyFetch').mockRejectedValueOnce(new Error('Network timeout'));
    const matches = await provider.getMatches();
    expect(matches).toEqual([]);
  });
});

describe('SportsBiteProvider - Stream Resolution', () => {
  let provider;

  beforeEach(() => {
    provider = new SportsBiteProvider();
  });

  test('resolves selfhost embed into direct Cloudflare R2 manifest proxy stream', async () => {
    const embedHtml = `
      <html>
        <script>
          var source = window.atob("L3NlbGZob3N0L3BsYXkvcy03ZGE1NzQxOTUxMTVkZTBhNjVmOQ==");
        </script>
      </html>
    `;

    jest.spyOn(provider, 'proxyFetch').mockResolvedValueOnce({
      ok: true,
      text: async () => embedHtml
    });

    const streams = await provider.resolveStream('s-7da574195115de0a65f9', 'football', 'Athletic Club vs. Espanyol', {
      source: 'sportsbite',
      id: 's-7da574195115de0a65f9',
      embedUrl: 'https://sportsbite.org/selfhost/embed/s-7da574195115de0a65f9',
      channelName: 'Feed 1',
      resolution: '1080p'
    });

    expect(streams).toHaveLength(1);
    const s = streams[0];
    expect(s).toBeInstanceOf(StreamEntity);
    expect(s.name).toBe('SportsBite');
    expect(s.resolution).toBe('1080p');
    expect(s.url).toContain('/api/manifest?url=');
    expect(s.url).toContain(encodeURIComponent('https://sportsbite.org/selfhost/cdn/s-7da574195115de0a65f9.m3u8?cdn=1'));
    expect(s.url).toContain(encodeURIComponent('https://sportsbite.org/selfhost/embed/s-7da574195115de0a65f9'));
  });

  test.each([
    ['Away vs Home · NFL Game Pass on DAZN', 'NFL Game Pass on DAZN'],
    ['TSN 1', 'TSN 1'], ['Away vs Home · HD', undefined],
    ['USA | NBA 09: Away at Home', undefined], ['Stream 1', undefined]
  ])('uses the current player source and preserves only useful channel names: %s', async (name, expected) => {
    const path = '/k/mock_token-1';
    jest.spyOn(provider, 'proxyFetch').mockResolvedValueOnce({
      ok: true, text: async () => `atob("AAAA"); var source = window.atob("${Buffer.from(path).toString('base64')}");`
    });
    const [stream] = await provider.resolveStream('test', 'football', 'Away vs Home', {
      embedUrl: 'https://sportsbite.org/selfhost/embed/test', channelName: name
    });
    expect(new URL(stream.url).searchParams.get('url')).toBe('https://sportsbite.org' + path);
    expect(stream.channelName).toBe(expected);
    expect(stream.resolution).toBe('Auto');
  });

  test.each(['//example.org/x', '/k/../other', '/k/key?redirect=x', '/unknown'])('rejects unexpected source %s', async path => {
    jest.spyOn(provider, 'proxyFetch').mockResolvedValueOnce({
      ok: true, text: async () => `source=atob('${Buffer.from(path).toString('base64')}')`
    });
    expect(await provider.resolveStream('test', 'football', 'Game', {
      embedUrl: 'https://sportsbite.org/selfhost/embed/test'
    })).toEqual([]);
  });

  test('rejects steganography or invalid embed without throwing', async () => {
    const streams = await provider.resolveStream('s-invalid', 'football', 'Match', {
      embedUrl: 'https://sportsbite.org/247-embed/embed/invalid'
    });
    expect(streams).toEqual([]);
  });
});
