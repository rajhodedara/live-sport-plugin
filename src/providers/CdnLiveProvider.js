const BaseProvider = require('./BaseProvider');
const MatchEntity = require('../domain/MatchEntity');
const StreamEntity = require('../domain/StreamEntity');
const { mapWithConcurrency } = require('../services/BoundedMap');
const ChannelIdentityService = require('../services/ChannelIdentityService');
const { parseTimezone } = require('../timezone');

const CHANNEL_PREFIX = 'ch:';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36';

const CHANNEL_LIST_URLS = [
  'https://api.cdnlivetv.tv/api/v1/channels/?user=cdnlivetv&plan=free',
  'https://api.cdnlivetv.is/api/v1/channels/?user=cdnlivetv&plan=free'
];

const EVENT_LIST_URLS = [
  'https://api.cdnlivetv.tv/api/v1/events/sports/?user=cdnlivetv&plan=free',
  'https://api.cdnlivetv.is/api/v1/events/sports/?user=streamsports99&plan=vip'
];

const REGION_CODES = {
  us: 'US',
  gb: 'UK',
  uk: 'UK',
  ca: 'CA',
  au: 'AU',
  de: 'DE',
  es: 'ES',
  fr: 'FR',
  it: 'IT',
  nl: 'NL',
  br: 'BR',
  ar: 'AR',
  mx: 'MX',
  pt: 'PT',
  pl: 'PL',
  ro: 'RO',
  gr: 'GR',
  cy: 'CY',
  ae: 'AE',
  sa: 'SA',
  in: 'IN',
  pk: 'PK',
  nz: 'NZ',
  za: 'ZA'
};

function regionFromCode(code) {
  if (!code) return '';
  const c = String(code).trim().toLowerCase();
  return REGION_CODES[c] || c.toUpperCase();
}

function tokenExpiry(url) {
  const m = /[?&]token=([^&]+)/.exec(String(url || ''));
  if (!m) return 0;
  try {
    const parts = Buffer.from(decodeURIComponent(m[1]).replace(/-/g, '+').replace(/_/g, '/'), 'base64')
      .toString('utf8').split(':');
    const ts = parseInt(parts[1], 10);
    return !isNaN(ts) && ts > 0 ? ts : 0;
  } catch (e) {
    return 0;
  }
}

class CdnLiveProvider extends BaseProvider {
  constructor(opts) {
    super(opts);
    this.name = 'CDNLiveTV';
    this.apiUrl = 'https://api.cdnlivetv.tv/api/v1/events/sports/?user=cdnlivetv&plan=free';
    this._decoded = new Map(); // playerUrl -> { url, expiresAt }
    
    this.fetchMain = this.circuitBreaker.wrapSync(`${this.name}_fetchMain`, async () => {
      let lastErr = null;
      for (const url of EVENT_LIST_URLS) {
        try {
          const headers = { 'User-Agent': UA };
          const res = await this.proxyFetch(url, { headers, signal: AbortSignal.timeout(20000) });
          if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
          return await res.json();
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr || new Error('no sports events host answered');
    });

    this.fetchChannels = this.circuitBreaker.wrapSync(`${this.name}_channels`, async () => {
      let lastErr = null;
      for (const url of CHANNEL_LIST_URLS) {
        try {
          const res = await this.proxyFetch(url, {
            headers: { 'User-Agent': UA },
            signal: AbortSignal.timeout(20000)
          });
          if (!res.ok) throw new Error(`channel list responded ${res.status}`);
          return await res.json();
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr || new Error('no channel list host answered');
    });
  }

  _detectResolution(name) {
    if (!name) return 'HD';
    const n = String(name).toUpperCase();
    if (n.includes('4K') || n.includes('UHD')) return '4K';
    if (n.includes('FHD') || n.includes('1080')) return 'FHD';
    if (n.includes('HD') || n.includes('720')) return 'HD';
    if (n.includes('SD') || n.includes('480')) return 'SD';
    return 'HD';
  }

  _parseEventTitle(item) {
    if (!item) return '';
    let title = (typeof item.name === 'string' && item.name.trim()) || (typeof item.event === 'string' && item.event.trim());
    if (!title) {
      const home = (item.homeTeam || '').trim();
      const away = (item.awayTeam || '').trim();
      if (home && away) title = `${home} vs ${away}`;
      else title = home || away || '';
    }
    return title === 'vs' ? '' : title;
  }

  async getMatches() {
    const [events, channels] = await Promise.all([
      this.getEventMatches(),
      this.getChannelMatches()
    ]);
    return [...events, ...channels];
  }

  /**
   * Fetches 24/7 sports networks and channels from CDNLive.
   * Only includes channels marked 'online'.
   */
  async getChannelMatches() {
    try {
      const data = await this.fetchChannels.fire();
      const list = data && Array.isArray(data.channels) ? data.channels : [];
      const nameOf = (c) => String((c && c.name) || '').trim().toLowerCase();

      // Only online channels with valid URLs
      const online = list.filter(c =>
        c && c.name && typeof c.url === 'string' && /^https?:\/\//i.test(c.url) && c.status === 'online'
      );

      // Add US ESPN if absent in listing
      const usListed = new Set(list.filter(c => c && c.code === 'us').map(nameOf));
      if (!usListed.has('espn')) {
        online.push({
          name: 'ESPN',
          code: 'us',
          url: 'https://cdnlivetv.tv/api/v1/channels/player/?name=ESPN&code=us&user=cdnlivetv&plan=free',
          image: '',
          status: 'online'
        });
      }

      // Deduplicate by name and country code
      const seen = new Set();
      const picked = [];
      for (const c of online) {
        const key = `${nameOf(c)}|${String(c.code || '').toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        picked.push(c);
      }

      return picked.map(c => {
        const title = String(c.name).trim();
        const region = regionFromCode(c.code);
        const ident = ChannelIdentityService.parseChannel(title, {
          group: region,
          country: region
        });
        const canonicalTitle = ident.canonicalTitle;
        const identityKey = ident.identityKey;
        const channelNumber = ident.channelNumber;
        const slug = canonicalTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const legacySlug = ident.legacyCanonicalTitle?.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

        const entity = new MatchEntity({
          id: `cdn_ch_${c.code || 'xx'}_${slug}`,
          ...(legacySlug && legacySlug !== slug ? { aliasIds: [`cdn_ch_${c.code || 'xx'}_${legacySlug}`] } : {}),
          title: canonicalTitle,
          region: region || undefined,
          baseTitle: canonicalTitle,
          category: 'networks',
          date: '0',
          popular: '1',
          league: ident.country || region || 'Live TV',
          sources: [{
            source: 'cdnlive',
            id: CHANNEL_PREFIX + c.url,
            channelName: title,
            canonicalChannel: canonicalTitle,
            country: ident.country || region || '',
            countryCode: ident.countryCode || (c.code ? String(c.code).toUpperCase() : ''),
            countryFlag: ident.countryFlag || '',
            language: ident.language || '',
            resolution: ident.resolution || '',
            isBackup: ident.isBackup || false,
            isTimeshift: ident.isTimeshift || false,
            type: 'channel'
          }]
        });
        entity.channelIdentityKey = identityKey;
        entity.channelNumber = channelNumber;
        entity.canonicalTitle = canonicalTitle;
        return entity;
      });
    } catch (err) {
      console.error(`[${this.name}] Failed to get channels:`, err.message);
      return [];
    }
  }

  async getEventMatches() {
    const matches = [];
    try {
      const data = await this.fetchMain.fire();
      const sportsData = data?.['cdn-live-tv'] || {};
      
      const sportMapping = {
        'Soccer': 'football',
        'Football': 'football',
        'Basketball': 'basketball',
        'NBA': 'basketball',
        'NFL': 'american_football',
        'NCAA': 'american_football',
        'Baseball': 'baseball',
        'MLB': 'baseball',
        'Hockey': 'hockey',
        'NHL': 'hockey',
        'Motorsport': 'motorsport',
        'Tennis': 'tennis',
        'Golf': 'golf',
        'UFC': 'mma',
        'WWE': 'mma',
        'MMA': 'mma',
        'Cricket': 'cricket',
        'Darts': 'darts',
        'Rugby': 'rugby'
      };

      for (const [sportKey, category] of Object.entries(sportMapping)) {
        const events = sportsData[sportKey];
        if (!Array.isArray(events)) continue;
        for (const item of events) {
          if (!item || !Array.isArray(item.channels) || item.channels.length === 0) continue;
          if (item.name != null && typeof item.name !== 'string') continue;
          
          let title = this._parseEventTitle(item);
          if (!title) continue;
          
          const matchId = item.gameID || `${item.homeTeam || ''}-vs-${item.awayTeam || ''}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || title.toLowerCase().replace(/[^a-z0-9-]/g, '-');
          
          let status = 'upcoming';
          if (item.status === 'live' || item.status === 'in') status = 'live';

          const rawStart = item.start ? String(item.start).trim() : '';
          const parsedStart = rawStart ? parseTimezone(rawStart, 'UTC') : null;
          const isDateOnly = Boolean(rawStart) && /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(rawStart);
          const kickoffVerified = Boolean(parsedStart && parsedStart > 0 && !isDateOnly && /\d{1,2}:\d{2}|^\d+$/.test(rawStart));
          const matchTime = parsedStart || Date.now();

          matches.push(new MatchEntity({
            id: `cdn_${matchId}`,
            title: title,
            category: category,
            status: status,
            timestamp: matchTime,
            kickoffVerified,
            sources: [{ source: 'cdnlive', id: matchId }]
          }));
        }
      }
    } catch (err) {
      console.error(`[${this.name}] Failed to get matches:`, err.message);
    }
    return matches;
  }

  /**
   * Decodes the signed M3U8 URL from a CDNLive player page.
   * Caches the decoded URL until token expiry to minimize latency and requests.
   */
  async _verifyManifest(m3u8Url, signal) {
    if (!m3u8Url || typeof m3u8Url !== 'string') return false;
    try {
      const { safeFetch } = require('../services/ProviderOutbound');
      const res = await safeFetch(m3u8Url, {
        headers: {
          'Origin': 'https://cdnlivetv.tv',
          'Referer': 'https://cdnlivetv.tv/',
          'User-Agent': UA
        },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3500)]) : AbortSignal.timeout(3500)
      });
      if (!res.ok) return false;
      const text = await res.text();
      return text.includes('#EXT');
    } catch (_) {
      return false;
    }
  }

  async decodePlayer(playerUrl, signal) {
    const cached = this._decoded.get(playerUrl);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.url;
    }

    try {
      const { safeFetch } = require('../services/ProviderOutbound');

      // Primary URL and automatic mirror fallback (.tv <-> .is)
      const urlsToTry = [playerUrl];
      if (playerUrl.includes('cdnlivetv.tv')) {
        urlsToTry.push(playerUrl.replace('cdnlivetv.tv', 'cdnlivetv.is'));
      } else if (playerUrl.includes('cdnlivetv.is')) {
        urlsToTry.push(playerUrl.replace('cdnlivetv.is', 'cdnlivetv.tv'));
      }

      let m3u8Url = '';

      for (const url of urlsToTry) {
        if (signal?.aborted) break;
        try {
          const origin = new URL(url).origin;
          const fetchOpts = {
            headersTimeout: 10000,
            bodyTimeout: 10000,
            headers: {
              'User-Agent': UA,
              'Referer': `${origin}/`
            },
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000)
          };
          
          let playerRes = await safeFetch(url, fetchOpts);

          if (playerRes.status === 429 || playerRes.status === 403) {
            const { workerPool } = require('../services/HlsRewriteService');
            const { signWorkerUrl } = require('../services/WorkerAuth');
            const tried = new Set();
            for (let attempt = 0; attempt < 3 && !signal?.aborted; attempt++) {
              const a = workerPool.pick(null, { exclude: tried });
              if (!a || a.tier === 'paid') break;
              tried.add(a.url);

              const edgeUrl = signWorkerUrl(`${a.url}/?action=cdnlive&playerUrl=${encodeURIComponent(url)}`);
              playerRes = await safeFetch(edgeUrl, {
                headersTimeout: 10000,
                bodyTimeout: 10000,
                signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000)
              });
              if (playerRes.ok) break;
            }
          }

          if (!playerRes.ok) continue;

          const textResponse = await playerRes.text();
          
          try {
            const edgeData = JSON.parse(textResponse);
            if (edgeData && edgeData.m3u8) {
              m3u8Url = edgeData.m3u8;
              break;
            }
          } catch(e) {}
          
          const html = textResponse;

          // Strategy 1: Direct atob concatenation (e.g. var X = atob("...") + atob("..."))
          const atobConcatRegex = /var\s+[a-zA-Z0-9_]+\s*=\s*(atob\([^;]+;)/;
          const atobConcatMatch = html.match(atobConcatRegex);
          if (atobConcatMatch) {
            const partsRegex = /atob\s*\(\s*["']([^"']+)["']\s*\)/g;
            let pMatch;
            while ((pMatch = partsRegex.exec(atobConcatMatch[1])) !== null) {
              let b64 = pMatch[1].replace(/-/g, '+').replace(/_/g, '/');
              while (b64.length % 4) b64 += '=';
              try {
                m3u8Url += Buffer.from(b64, 'base64').toString('utf8');
              } catch (_) {}
            }
          }

          // Strategy 2: Decoder function with base64 variable lookups
          if (!m3u8Url) {
            const decoderMatch = html.match(/function\s+([a-zA-Z0-9_]+)\s*\([a-zA-Z0-9_]+\)\s*\{[\s\S]*?atob/);
            if (decoderMatch) {
              const decoderName = decoderMatch[1];
              const concatRegex = new RegExp(`var\\s+([a-zA-Z0-9_]+)\\s*=\\s*${decoderName}\\([^;]+;`);
              const concatMatch = html.match(concatRegex);
              if (concatMatch) {
                const varRegex = new RegExp(`${decoderName}\\(([a-zA-Z0-9_]+)\\)`, 'g');
                const vars = [];
                let match;
                while ((match = varRegex.exec(concatMatch[0])) !== null) {
                  vars.push(match[1]);
                }

                for (const v of vars) {
                  const valMatch = html.match(new RegExp(`var\\s+${v}\\s*=\\s*['"]([^'"]+)['"]`));
                  if (valMatch && valMatch[1]) {
                    let b64 = valMatch[1].replace(/-/g, '+').replace(/_/g, '/');
                    while (b64.length % 4) b64 += '=';
                    try {
                      m3u8Url += Buffer.from(b64, 'base64').toString('utf8');
                    } catch (_) {}
                  }
                }
              }
            }
          }

          // Strategy 3: Plain text .m3u8 URL in page
          if (!m3u8Url) {
            const m3u8Match = html.match(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/i);
            if (m3u8Match && m3u8Match[1]) {
              m3u8Url = m3u8Match[1];
            }
          }

          if (m3u8Url && m3u8Url.includes('.m3u8')) {
              break;
          }
        } catch (_) {}
      }

      if (m3u8Url) {
        const isValid = await this._verifyManifest(m3u8Url, signal);
        if (!isValid) {
          return '';
        }
        const exp = tokenExpiry(m3u8Url);
        const ttlMs = 3 * 60 * 60 * 1000;
        const expiresAt = exp ? Math.min(exp - 60000, Date.now() + ttlMs) : Date.now() + ttlMs;
        if (this._decoded.size >= 500) {
          this._decoded.delete(this._decoded.keys().next().value);
        }
        if (expiresAt > Date.now()) {
          this._decoded.set(playerUrl, { url: m3u8Url, expiresAt });
        }
        return m3u8Url;
      }
    } catch (err) {
      console.warn(`[${this.name}] Failed to decode player ${playerUrl}:`, err.message);
    }
    return '';
  }

  /**
   * Resolves a CDNLive player URL into a direct StreamEntity with proxyHeaders.
   * Zero server relay: player plays direct from CDN.
   */
  async resolvePlayer(playerUrl, name, signal) {
    const streams = [];
    const m3u8Url = signal?.aborted ? null : await this.decodePlayer(playerUrl, signal);
    if (m3u8Url) {
      streams.push(new StreamEntity({
        name: 'CDNLiveTV',
        title: `CDNLiveTV (${name})`,
        url: m3u8Url,
        behaviorHints: {
          notWebReady: false,
          proxyHeaders: {
            request: {
              'Origin': 'https://cdnlivetv.tv',
              'Referer': 'https://cdnlivetv.tv/',
              'User-Agent': UA
            }
          }
        },
        resolution: this._detectResolution(name)
      }));
    }

    // Always provide web player fallback so both direct stream and webstream are available
    const webFallback = new StreamEntity({
      name: 'CDNLiveTV',
      title: `CDNLiveTV (${name}) (Web Player)`,
      externalUrl: playerUrl,
      resolution: this._detectResolution(name)
    });
    webFallback._cdnWeb = true;
    streams.push(webFallback);

    return streams;
  }

  async resolveStream(sourceId, matchCategory, matchTitle) {
    // 24/7 Channel
    if (typeof sourceId === 'string' && sourceId.startsWith(CHANNEL_PREFIX)) {
      const playerUrl = sourceId.slice(CHANNEL_PREFIX.length);
      return this.resolvePlayer(playerUrl, matchTitle || 'Live Channel');
    }

    // Live Event
    const streams = [];
    try {
      const data = await this.fetchMain.fire();
      const sportsData = data?.['cdn-live-tv'] || {};
      
      let item = null;
      for (const [key, events] of Object.entries(sportsData)) {
        if (Array.isArray(events)) {
          item = events.find(e => e && (
            (e.gameID === sourceId) ||
            (`${e.homeTeam}-vs-${e.awayTeam}`.toLowerCase().replace(/[^a-z0-9-]/g, '-') === sourceId)
          ));
          if (item) break;
        }
      }

      if (item && item.channels && Array.isArray(item.channels)) {
        const signal = AbortSignal.timeout(10000);
        const feeds = await mapWithConcurrency(item.channels, 3, async (ch, idx) => {
          if (!ch || typeof ch.url !== 'string' || !ch.url) return [];
          try {
            return await this.resolvePlayer(ch.url, ch.channel_name || `CDNLive Stream ${idx + 1}`, signal);
          } catch (err) {
            console.warn(`[${this.name}] Failed to resolve channel ${idx + 1}:`, err.message);
            return [];
          }
        });
        return feeds.flat();
      }
    } catch (err) {
      console.error(`[${this.name}] resolveStream failed for ${sourceId}:`, err.message);
    }
    return streams;
  }
}

module.exports = CdnLiveProvider;
