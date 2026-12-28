'use strict';

const BaseProvider = require('./BaseProvider');
const MatchEntity = require('../domain/MatchEntity');
const StreamEntity = require('../domain/StreamEntity');
const { extractTeamsFromTitle } = require('../services/TeamNameExtractor');
const { BASE_URL } = require('../config');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// A fixture, provider slot or quality tag is not a broadcaster. Some feeds
// put the network after a middle dot, others use a separate label.
function broadcaster(name, label, event) {
  for (const value of [name, label]) {
    if (typeof value !== 'string') continue;
    const text = value.split('·').pop().trim();
    if (!text || text.length > 80 || /[|<>\r\n]|:\/\/|\b(?:vs\.?|at|v)\s/i.test(text)) continue;
    if (text.toLowerCase() === event.trim().toLowerCase()) continue;
    if (/^(?:[fsu]?hd|sd|4k|\d+p\d*|auto|live|(?:feed|stream|server|channel)\s*#?\d*)$/i.test(text)) continue;
    if (/\p{L}/u.test(text)) return text;
  }
}

class SportsBiteProvider extends BaseProvider {
  constructor(opts = {}) {
    super(opts);
    this.name = 'SportsBite';
  }

  async getMatches() {
    const matches = [];
    try {
      const res = await this.proxyFetch('https://sportsbite.org/api/forestgump/matches', {
        headers: {
          'User-Agent': UA,
          'Referer': 'https://sportsbite.org/',
          'Origin': 'https://sportsbite.org',
          'Accept': 'application/json'
        },
        timeout: 10000
      });

      if (!res.ok) return matches;
      const data = typeof res.json === 'function' ? await res.json() : JSON.parse(res.text);
      if (!data || !Array.isArray(data.days)) return matches;

      for (const day of data.days) {
        if (!day || !Array.isArray(day.events)) continue;

        for (const ev of day.events) {
          if (!ev || typeof ev.title !== 'string' || !ev.title.trim()) continue;

          const sources = [];
          if (Array.isArray(ev.streams)) {
            for (const st of ev.streams) {
              if (!st || !st.manifest_url) continue;
              // Invariant: Exclude steganography feeds (e.g. 247-embed, tv, ibyteimg)
              // Only retain clean self-hosted feeds
              if (st.source !== 'selfhost' || !st.manifest_url.includes('/selfhost/embed/')) {
                continue;
              }

              const idMatch = st.manifest_url.match(/\/selfhost\/embed\/([^?#]+)/);
              const streamId = idMatch ? idMatch[1] : (st.id || '');

              sources.push({
                source: 'sportsbite',
                id: streamId,
                channelName: broadcaster(st.name, st.label, ev.title),
                embedUrl: st.manifest_url,
                resolution: st.quality || undefined,
                language: st.language || undefined
              });
            }
          }

          if (sources.length === 0) continue;

          let team1 = null;
          let team2 = null;
          const extracted = extractTeamsFromTitle(ev.title);
          if (extracted) {
            team1 = { name: extracted[0] };
            team2 = { name: extracted[1] };
          }

          const rawDate = ev.start_time || ev.starts_at || day.date;
          let dateStr = '0';
          if (rawDate) {
            const parsedMs = typeof rawDate === 'number' ? (rawDate > 1e11 ? rawDate : rawDate * 1000) : Date.parse(rawDate);
            if (!Number.isNaN(parsedMs)) dateStr = String(parsedMs);
          }

          const evId = ev.id ? String(ev.id).replace(/[^a-zA-Z0-9_-]/g, '') : Math.random().toString(36).slice(2, 10);
          const slug = ev.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '');

          matches.push(new MatchEntity({
            id: `sb_${evId}_${slug}`,
            title: ev.title,
            baseTitle: ev.title,
            category: this.normalizeCategory(ev.sport || 'football'),
            date: dateStr,
            status: dateStr !== '0' && Number(dateStr) > Date.now() ? 'upcoming' : 'live',
            team1,
            team2,
            sources
          }));
        }
      }
    } catch (err) {
      // Guarded egress / timeout / offline: log and return empty matches gracefully
    }

    return matches;
  }

  async resolveStream(sourceId, matchCategory, matchTitle, src = {}) {
    const streams = [];
    src = src && typeof src === 'object' ? src : {};
    const embedUrl = typeof src.embedUrl === 'string' ? src.embedUrl : '';

    // Enforce selfhost embed contract (drop steganography or invalid formats)
    const match = embedUrl.match(/^https:\/\/sportsbite\.org\/selfhost\/embed\/([\w-]+)(?:\?[^#\s]*)?$/);
    if (!match) return streams;
    const channelSlug = match[1];

    try {
      const res = await this.proxyFetch(embedUrl, {
        headers: {
          'User-Agent': UA,
          'Referer': 'https://sportsbite.org/',
          'Origin': 'https://sportsbite.org'
        },
        timeout: 8000
      });

      if (!res.ok) return streams;
      const html = typeof res.text === 'function' ? await res.text() : String(res.text || '');

      // Current players load an opaque, extensionless playlist. Rebuilding
      // this as a legacy CDN slug yields HTTP 410. Accept only known paths.
      const source = html.match(/\bsource\s*=\s*(?:window\.)?atob\(\s*["']([A-Za-z0-9+/=_-]+)["']\s*\)/i);
      const path = source ? Buffer.from(source[1], 'base64').toString('utf8') : '';
      let variantUrl;
      if (/^\/k\/[\w-]+$/.test(path)) {
        variantUrl = new URL(path, 'https://sportsbite.org').href;
      } else {
        const legacy = path.match(/^\/?selfhost\/(?:play|embed)\/([\w-]+)$/);
        if (source && !legacy) return streams;
        variantUrl = `https://sportsbite.org/selfhost/cdn/${legacy ? legacy[1] : channelSlug}.m3u8?cdn=1`;
      }

      const proxyUrl = `${BASE_URL}/api/manifest?url=${encodeURIComponent(variantUrl)}&referer=${encodeURIComponent(embedUrl)}&origin=${encodeURIComponent('https://sportsbite.org')}`;

      const channelName = broadcaster(src.channelName, null, matchTitle || '');
      const titlePart = channelName ? ` - ${channelName}` : '';
      const langPart = src.language ? ` [${src.language.toUpperCase()}]` : '';

      streams.push(new StreamEntity({
        name: 'SportsBite',
        channelName,
        title: `SportsBite${langPart}${titlePart} (${matchTitle || channelSlug})`,
        url: proxyUrl,
        quality: src.resolution || 'Auto',
        resolution: src.resolution || 'Auto',
        behaviorHints: {
          notWebReady: false
        }
      }));
    } catch (err) {
      // Guarded failure: return empty array
    }

    return streams;
  }
}

module.exports = SportsBiteProvider;
