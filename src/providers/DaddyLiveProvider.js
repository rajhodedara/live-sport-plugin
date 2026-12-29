const BaseProvider = require('./BaseProvider');
const MatchEntity = require('../domain/MatchEntity');
const StreamEntity = require('../domain/StreamEntity');
const { parseTimezone } = require('../timezone');
const { extract: extractChain } = require('../services/EmbedExtractorChain');
const { getChannelLogo } = require('../services/ChannelLogoService');
const ChannelCountryService = require('../services/ChannelCountryService');
const ChannelIdentityService = require('../services/ChannelIdentityService');
const { BASE_URL } = require('../config');
const cheerio = require('cheerio');
const os = require('os');
const { BREAKER_TIMEOUT_MS } = require('../services/CircuitBreakerService');
const { createHash } = require('node:crypto');
const { checkDaddyLiveMedia } = require('../services/DaddyLiveMediaCheck');
const FolderProbeBreaker = require('../services/FolderProbeBreaker');

/**
 * Verified DaddyLive channel id -> HDM1 (wideiptv.top) slug map.
 *
 * For these channels the folder page is not needed to learn the slug: the
 * player page `wideiptv.top/player/<slug>` (~10 KB) carries the stream URL, and
 * the folder page costs ~685 KB per uncached resolution. Every entry was
 * validated offline (strict digit and country rules, playable MPEG-TS). Ids
 * whose slug is ambiguous (274, 362) are intentionally absent. A mapped
 * channel that fails on this route still falls back to the folder probes.
 * DADDYLIVE_HDM1_FASTPATH=0 disables it.
 */
let HDM1_SLUGS = {};
try { HDM1_SLUGS = require('../data/hdm1_slugs.json'); } catch (_) { HDM1_SLUGS = {}; }
const HDM1_SLUG_RE = /^[A-Za-z0-9]{1,64}$/;
const { inconclusiveErrorReason, markInconclusiveStreams } = require('../services/StreamResolutionOutcome');

const { extractPlayerPhpRefs } = require('./DaddyLivePlayerRef');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
const MEDIA_CHECK_BUDGET_MS = 1200;

function throwIfStopped(control = {}) {
  control.signal?.throwIfAborted();
  control.mediaController?.signal.throwIfAborted();
}

function discoverySignal(control = {}) {
  return AbortSignal.any([
    AbortSignal.timeout(6000),
    ...(control.signal ? [control.signal] : []),
    ...(control.mediaController ? [control.mediaController.signal] : [])
  ]);
}

function hardResolutionFailure(error) {
  if (inconclusiveErrorReason(error)) return false;
  try {
    const seen = new Set();
    for (let item = error; item && typeof item === 'object'; item = item.cause) {
      if (seen.has(item) || seen.size >= 8) return true;
      seen.add(item);
      if (item.code === 'ERR_OUTBOUND_BLOCKED' || item.isFatal === true) return true;
    }
    return false;
  } catch (_) { return true; }
}

function preserveResolutionFailure(error, control) {
  control.signal?.throwIfAborted();
  if (hardResolutionFailure(error)) throw error;
  throwIfStopped(control);
  if (inconclusiveErrorReason(error)) throw error;
}

async function boundedDiscovery(run, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    }), new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}

function discoveryRequest(provider, url, options, control) {
  const signal = discoverySignal(control);
  return boundedDiscovery(() => provider.proxyFetch(url, { ...options, signal }), signal);
}

function discoveryText(response, control) {
  return boundedDiscovery(
    () => typeof response.text === 'function' ? response.text() : response.text,
    discoverySignal(control)
  );
}

// A channel broadcasts many events, and one event can have many channels. Its
// first feed therefore cannot identify the fixture. Retain that old ID as a
// lookup alias, but key new cards on the explicit event/squad/kickoff metadata.
function fixtureId({ title, category, date, league, team1, team2 }) {
  const text = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const identity = [title, category, String(date), league, team1?.name, team2?.name].map(text);
  return `dlv_event_${createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24)}`;
}

function explicitTitleDate(title, time, currentYear) {
  const dayFirst = title.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?:,?\s+(\d{4}))?\b/i);
  const monthFirst = dayFirst ? null : title.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/i);
  const found = dayFirst || monthFirst;
  if (!found) return null;
  const day = Number(dayFirst ? found[1] : found[2]);
  const monthText = dayFirst ? found[2] : found[1];
  const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(monthText.slice(0, 3).toLowerCase());
  const year = found[3] ? Number(found[3]) : currentYear;
  const clock = String(time || '00:00').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!clock) return { valid: false };
  const timestamp = Date.UTC(year, month, day, Number(clock[1]), Number(clock[2]));
  const date = new Date(timestamp);
  // Date.UTC normalizes February 30 into March; an explicit bad date must not
  // become either that other day or the enclosing schedule's date.
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return { valid: false };
  return { valid: true, timestamp };
}

function decodeHtmlEntities(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .trim();
}

function extractTokenExpiry(url) {
  if (!url) return 0;
  try {
    const u = new URL(url);
    const e = u.searchParams.get('e') || u.searchParams.get('exp') || u.searchParams.get('expires');
    if (e && /^\d+$/.test(e)) {
      const num = parseInt(e, 10);
      return num < 1e11 ? num * 1000 : num;
    }
    const token = u.searchParams.get('token');
    if (token) {
      const b64 = token.split('.')[0];
      try {
        const decoded = Buffer.from(b64, 'base64').toString('utf8');
        const parts = decoded.split('|');
        if (parts.length >= 3 && /^\d+$/.test(parts[parts.length - 1])) {
          const num = parseInt(parts[parts.length - 1], 10);
          return num < 1e11 ? num * 1000 : num;
        }
      } catch (_) {}
    }
  } catch (_) {}
  return 0;
}

/**
 * Normalize a manifest URL that was lifted out of an inline JSON string.
 *
 * Some players (play.matchli.st -> hls.hockey.do) embed the URL inside a JSON
 * blob, so the query separator arrives JS-escaped as "\\u0026". A naive
 * character-class regex stops at the backslash, producing a URL that keeps only
 * the first query parameter and silently loses "e" and "sig" - the upstream CDN
 * then answers 403 Forbidden. Unescaping restores a URL that returns a live
 * playlist. Applied to every extracted candidate so no path regresses.
 */
function _cleanManifestUrl(url) {
  if (!url || typeof url !== 'string') return url;
  return url
    .replace(/\\u0026/gi, '&')   // JSON-escaped ampersand
    .replace(/\\\//g, '/')       // JSON-escaped forward slash
    .replace(/&amp;/gi, '&')      // HTML entity
    .replace(/[\\"']+$/, '');     // trailing JSON/quote leftovers
}

const CLOAKED_STREAM_PATTERN = /(?:cowedd\d*[a-z0-9]*|wedd\d+[a-z0-9]*|tiktokcdn|tiktokx-origin|\.png(?:$|\?))/i;

function isCloakedStream(url) {
  if (!url || typeof url !== 'string') return false;
  return CLOAKED_STREAM_PATTERN.test(url);
}

function isTikTokCloakedStream(url) {
  if (!url || typeof url !== 'string') return false;
  return isCloakedStream(url);
}

/**
 * Embed hosts that can no longer serve a manifest.
 *
 * `ksohls.ru` hosted the "premiumtv/daddyhd" player skin - the HD variant of the
 * same player that now runs on dembed.st. It answered 410 for the `/player`
 * folder's iframes and the domain has since been dropped from DNS (NXDOMAIN),
 * so every probe is a guaranteed miss: one ~650 KB folder page (the iframe sits
 * at byte ~649 000 of 682 000, so the whole padding is downloaded) plus a doomed
 * DNS/TLS cycle per uncached channel.
 *
 * Only the HOST is skipped, never the folder: `player` must stay first because
 * it is the only route to the plain-TS supplier (wideiptv.top -> cdn.hdm1.net),
 * which costs the addon no bandwidth at all.
 *
 * Extend with DADDYLIVE_DEAD_EMBED_HOSTS="host1,host2".
 */
const DEAD_EMBED_HOSTS = new Set(
  String(process.env.DADDYLIVE_DEAD_EMBED_HOSTS || 'ksohls.ru,www.ksohls.ru')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);

function isDeadEmbedHost(urlOrHost) {
  if (!urlOrHost || typeof urlOrHost !== 'string') return false;
  let host = urlOrHost;
  if (/^https?:\/\//i.test(urlOrHost)) {
    try { host = new URL(urlOrHost).hostname; } catch (_) { return false; }
  }
  return DEAD_EMBED_HOSTS.has(String(host).toLowerCase());
}

/**
 * Timeout (ms) for a DaddyLive SCHEDULE / CHANNEL fetch - the SYNC path only.
 *
 * These fetches used a hard 6000ms across both mirror domains. On a loaded host
 * that aborts intermittently, and because MatchAggregator writes the match cache
 * whenever ANY provider succeeded, a single abort used to drop every DaddyLive
 * row from the cache (measured on production: 132 dlv entries at 01:30 -> 0 at
 * 01:34, while /health still reported learnedTtls.daddylive at its max).
 *
 * The budget scales with load, because load is exactly what makes these slow:
 * the catalog re-sync is traffic-driven (CronService.ensureFresh), so the busiest
 * moment is the moment a fixed 6s is least realistic. The default derives from
 * os.loadavg()[0] (1-minute average) on Linux; platforms that report 0 there
 * (Windows, some containers) keep the 6000ms floor, so behaviour there is
 * unchanged. This pairs with the MatchAggregator carry-forward fix: that one
 * protects the cache when a sync is missed, this one reduces how often it
 * happens.
 *
 * Env:
 *   DADDYLIVE_SYNC_TIMEOUT_MS  fixed budget in ms (highest priority)
 *   SYNC_TIMEOUT_MAX_MS        upper clamp (default 25000)
 */
function resolveSyncTimeoutMs() {
  const fixed = parseInt(process.env.DADDYLIVE_SYNC_TIMEOUT_MS, 10);
  if (Number.isFinite(fixed) && fixed > 0) return Math.min(fixed, 30000);

  // 12000 is the value these fetches used before f15846b lowered them to
  // 6000. Restored rather than replaced: the original budget was known-good,
  // and 6000 is what made DaddyLive fail first under load.
  const baseMs = Math.max(1, parseInt(process.env.SYNC_TIMEOUT_BASE_MS, 10) || 12000);
  // The circuit breaker aborts a wrapped call at BREAKER_TIMEOUT_MS, so an
  // inner timeout at or above it is silently truncated - the configured
  // ceiling would be unreachable and the breaker, not this setting, would
  // decide the real budget. Keep a safety margin below it so the inner abort
  // always wins and the breaker stays a genuine last resort.
  const BREAKER_SAFETY_MARGIN_MS = 2000;
  const breakerCeiling = Math.max(1000, BREAKER_TIMEOUT_MS - BREAKER_SAFETY_MARGIN_MS);
  const configured = parseInt(process.env.SYNC_TIMEOUT_MAX_MS, 10) || 25000;
  const maxMs = Math.min(configured, breakerCeiling);

  let load = 0;
  try {
    const la = os.loadavg();
    load = Array.isArray(la) && Number.isFinite(la[0]) ? la[0] : 0;
  } catch (_) { load = 0; }

  // Add headroom as load rises, because load is exactly what makes these slow.
  // The floor stays at the restored baseline, so an idle box is never worse
  // off than the pre-regression behaviour.
  const scaled = Math.round(baseMs + Math.max(0, load) * 2000);
  return Math.min(30000, Math.max(baseMs, Math.min(scaled, maxMs)));
}

class DaddyLiveProvider extends BaseProvider {
  static isEventStream(name) {
    if (!name || typeof name !== 'string') return false;
    const clean = name.trim();
    return /^event\s*[-_]?\s*(sd\s*[-_]?\s*)?stream/i.test(clean) ||
           /^event\s*[-_]?\s*sd\b/i.test(clean) ||
           /\bevent\s*(sd\s*)?stream\b/i.test(clean);
  }

  static isCloakedStream(url) {
    return isCloakedStream(url);
  }

  constructor(opts = {}) {
    super(opts);
    this.name = 'DaddyLive';
    // Stable source key, so MatchAggregator can associate this instance with
    // the 'daddylive' source without guessing from the display name.
    this.sourceName = 'daddylive';
    // Did the SCHEDULE fetch succeed on the last getMatches() run?
    // Must be tri-state: null = never run, true = ok, false = failed.
    // This matters because this provider always returns 24/7 channel rows
    // even when the schedule fails, so 'did it return anything' is not a
    // usable health signal - fixtures and channels fail independently.
    this.lastScheduleOk = null;
    this.baseDomains = ['https://thedaddy.li'];
    // `player` stays FIRST: it is the only folder that can reach the plain-TS
    // supplier (wideiptv.top -> cdn.hdm1.net), whose segments are served as
    // video/MP2T straight to the player, so it costs the addon no bandwidth.
    // Its other target (ksohls.ru) is dead and is skipped per host below.
    this.folders = ['player', 'cast', 'plus', 'casting'];
    this._decoded = new Map(); // sourceId -> { streams, expiresAt }
    // Stops re-downloading the ~650 KB folder page of a folder that has missed
    // for every recent channel. DADDYLIVE_FOLDER_BREAKER=0 disables it.
    this.hdm1Slugs = process.env.DADDYLIVE_HDM1_FASTPATH === '0' ? {} : HDM1_SLUGS;
    this.folderBreaker = process.env.DADDYLIVE_FOLDER_BREAKER === '0'
      ? null
      : new FolderProbeBreaker({
        failureThreshold: Number(process.env.DADDYLIVE_FOLDER_MISS_THRESHOLD) || 15,
        openMs: Number(process.env.DADDYLIVE_FOLDER_OPEN_MS) || 180000,
        quietMs: Number(process.env.DADDYLIVE_FOLDER_QUIET_MS) || 900000
      });

    // Self-healing domain knowledge. The container injects `iframeDomainRegistry`
    // by proxy name; loading lazily otherwise keeps unit tests that construct the
    // provider with only a circuit breaker working. Always optional - a miss must
    // never block resolution.
    this.domainRegistry = opts.iframeDomainRegistry || null;
    if (!this.domainRegistry) {
      try {
        const IframeDomainRegistry = require('../services/IframeDomainRegistry');
        this.domainRegistry = new IframeDomainRegistry();
      } catch (_) {
        this.domainRegistry = null;
      }
    }

    const cbTimeout = parseInt(process.env.DADDYLIVE_CB_TIMEOUT_MS, 10) || 30000;
    const dlCbOptions = {
      timeout: cbTimeout,
      resetTimeout: 30000,
      volumeThreshold: 5,
      errorThresholdPercentage: 75
    };

    this.fetchSchedule = this.circuitBreaker.wrapSync(`${this.name}_fetchSchedule`, async () => {
      let lastErr = null;

      // Pass 2: Scrape live homepage HTML (contains current real-time schedule)
      for (const base of this.baseDomains) {
        try {
          const homeBudgetMs = resolveSyncTimeoutMs();
          const homeRes = await this.proxyFetch(`${base}/`, {
            headers: {
              'User-Agent': UA,
              'Referer': `${base}/`
            },
            signal: AbortSignal.timeout(homeBudgetMs),
            timeoutMs: homeBudgetMs,
            maxBodyBytes: 8 * 1024 * 1024,
            diagnosticOwner: 'catalog',
            attempts: 1
          });
          if (homeRes && homeRes.bodyTruncated) throw new Error('DaddyLive schedule exceeds its 8 MiB limit');
          if (homeRes && homeRes.ok) {
            const homeHtml = typeof homeRes.text === 'function' ? await homeRes.text() : homeRes.text;
            const sizeBytes = typeof homeHtml === 'string' ? Buffer.byteLength(homeHtml, 'utf8') : 0;
            if (sizeBytes > 5 * 1024 * 1024) console.warn(`[${this.name}] Schedule exceeds 5 MiB`, JSON.stringify({ sizeBytes }));
            const parsed = this.parseScheduleHtml(homeHtml);
            if (parsed) return parsed;
          }
        } catch (e) {
          lastErr = e;
        }
      }

      throw lastErr || new Error('All DaddyLive schedule endpoints failed');
    }, dlCbOptions);

    this.fetchChannels = this.circuitBreaker.wrapSync(`${this.name}_fetchChannels`, async () => {
      let lastErr = null;
      for (const base of this.baseDomains) {
        try {
          const url = `${base}/24-7-channels.php`;
          const budgetMs = resolveSyncTimeoutMs();
          const res = await this.proxyFetch(url, {
            headers: {
              'User-Agent': UA,
              'Referer': `${base}/`
            },
            signal: AbortSignal.timeout(budgetMs),
            timeoutMs: budgetMs,
            diagnosticOwner: 'catalog',
            attempts: 1
          });
          if (res.ok) {
            if (typeof res.text === 'function') {
              return await res.text();
            } else if (typeof res.text === 'string') {
              return res.text;
            }
          }
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr || new Error('All DaddyLive 24-7 channels endpoints failed');
    }, dlCbOptions);
  }

  clearCache(sourceId) {
    if (sourceId) {
      this._decoded.delete(String(sourceId));
    } else {
      this._decoded.clear();
    }
  }

  /**
   * Decodes DaddyLive / DLHD obfuscated _econfig payload.
   *
   * Algorithm:
   * 1. Base64 decode raw string.
   * 2. Split decoded string into 4 equal segments (ceil(len / 4)).
   * 3. For each segment, remove the decoy canary char at index 3 (slice(0, 3) + slice(4)).
   * 4. Base64 decode each segment into reordered index [2, 0, 3, 1].
   * 5. Join reordered segments and Base64 decode to JSON object.
   */
  decodeEconfig(rawEconfig) {
    if (!rawEconfig || typeof rawEconfig !== 'string') return null;
    try {
      const order = [2, 0, 3, 1];
      const partsCount = 4;
      const decodedB64 = Buffer.from(rawEconfig, 'base64').toString('utf-8');
      const len = decodedB64.length;
      if (len < partsCount) return null;

      const partLen = Math.ceil(len / partsCount);
      const parts = [];
      let offset = 0;
      for (let i = 0; i < partsCount; i++) {
        parts.push(decodedB64.substr(offset, partLen));
        offset += partLen;
      }

      const orderedParts = [];
      for (let i = 0; i < order.length; i++) {
        let str = String(parts[i]);
        str = str.slice(0, 3) + str.slice(4);
        orderedParts[order[i]] = Buffer.from(str, 'base64').toString('utf-8');
      }

      const combined = orderedParts.join('');
      const finalJsonStr = Buffer.from(combined, 'base64').toString('utf-8');
      return JSON.parse(finalJsonStr);
    } catch (_) {
      return null;
    }
  }

  /**
   * Maximum number of embed->embed hops to follow before giving up.
   *
   * The audit of live DaddyLive traffic found the chain is no longer always one
   * hop deep: streame.center serves a wrapper whose only content is another
   * iframe that finally holds the manifest, so a single-level fallback stopped
   * one hop too early. Two hops covers every chain observed.
   */
  static MAX_EMBED_DEPTH = 2;

  /**
   * Resolve a manifest from an already-fetched embed page.
   *
   * Domains observed in the live audit do NOT all share one structure, so
   * several strategies are tried in cost order:
   *   1. _econfig            - assetrage.net, *.dynproclaim.net (existing decoder)
   *   2. extractor chain     - packed / obfuscated embeds
   *   3. direct .m3u8 regex  - plain players
   *   4. JSON player hop     - vertex.st: the page calls api/player.php?id=N,
   *                            which answers {"url":"https://play.matchli.st/..."}
   *   5. nested iframe       - streame.center / w1.sportsonlinee.click, recursive
   *
   * @returns {{url: string, referer: string}|null} referer is the page the
   *          manifest was served from, so the caller can set Referer correctly.
   */
  async _resolveFromHtml(html, pageUrl, depth = 0, control = {}) {
    throwIfStopped(control);
    if (!html || typeof html !== 'string') return null;

    // 1. DaddyLive _econfig
    const econfigMatch = html.match(/_econfig\s*=\s*['"]([^'"]+)['"]/);
    if (econfigMatch && econfigMatch[1]) {
      const conf = this.decodeEconfig(econfigMatch[1]);
      if (conf) {
        const u = conf.stream_url || conf.stream_url_nop2p || null;
        if (u && !isTikTokCloakedStream(u)) return { url: _cleanManifestUrl(u), referer: pageUrl, strategy: 'econfig' };
      }
    }

    // 2. Extractor chain
    const chainResult = extractChain(html, 'daddylive');
    if (chainResult && chainResult.url && !isTikTokCloakedStream(chainResult.url)) return { url: _cleanManifestUrl(chainResult.url), referer: pageUrl, strategy: 'chain' };

    // 3. Plain regex for a direct HLS playlist.
    //    The char class deliberately ALLOWS backslashes: when the URL sits inside
    //    an inline JSON blob the separators arrive as "\\u0026", and excluding
    //    backslash would truncate the URL at the first one - keeping only the
    //    first query param and dropping "e"/"sig", which the CDN rejects with
    //    403. _cleanManifestUrl unescapes afterwards.
    const directMatch = html.match(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/i);
    const escapedMatch = html.match(/(https?:\\\/\\\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/i);
    const configMatch = html.match(/streamUrl:\s*["']([^"']+)["']/i);
    
    if (configMatch && configMatch[1] && !isTikTokCloakedStream(configMatch[1])) {
      return { url: _cleanManifestUrl(configMatch[1]), referer: pageUrl, strategy: 'config' };
    }
    if (directMatch && directMatch[1] && !isTikTokCloakedStream(directMatch[1])) {
      return { url: _cleanManifestUrl(directMatch[1]), referer: pageUrl, strategy: 'direct' };
    }
    if (escapedMatch && escapedMatch[1] && !isTikTokCloakedStream(escapedMatch[1])) {
      return { url: _cleanManifestUrl(escapedMatch[1]), referer: pageUrl, strategy: 'escaped' };
    }

    if (depth >= DaddyLiveProvider.MAX_EMBED_DEPTH) return null;

    // 4. JSON player hop (vertex.st style). The page requests a php/api endpoint
    //    that answers with {"url": "<real embed>"} instead of an iframe.
    //
    //    NOTE: the page embeds a TEMPLATE ("api/player.php?id=" + safeId) as well
    //    as the resolved call loadPlayerChannel(91). Matching the template yields
    //    an EMPTY id, so the numeric id is recovered first and preferred.
    const idFromCall = html.match(/loadPlayerChannel\(\s*(\d+)\s*\)/);
    const idFromAttr = html.match(/data-channel-id=["']?(\d+)/i);
    let idFromQuery = null;
    try { idFromQuery = new URL(pageUrl).searchParams.get('id'); } catch (_) {}
    const channelId = (idFromCall && idFromCall[1]) || (idFromAttr && idFromAttr[1]) || idFromQuery || null;

    let phpUrl = null;
    {
      // Bounded extraction (see DaddyLivePlayerRef): includes() alone still left a
      // quadratic scan for pages that mention player.php after a long quote-free run.
      const { concrete, endpointRef } = extractPlayerPhpRefs(html);
      if (concrete) {
        try { phpUrl = new URL(concrete, pageUrl).toString(); } catch (_) { phpUrl = null; }
      } else if (channelId && endpointRef) {
        try { phpUrl = new URL(endpointRef, pageUrl).toString(); } catch (_) { phpUrl = null; }
      }
    }

    if (phpUrl) {
      const sep = phpUrl.includes('?') ? '&' : '?';
      const callUrl = /[?&]id=/.test(phpUrl) ? phpUrl : phpUrl + sep + 'id=' + channelId;
      try {
        const pr = await discoveryRequest(this, callUrl, {
          headers: { 'User-Agent': UA, 'Referer': pageUrl, 'Accept': 'application/json,text/plain,*/*' },
        }, control);
        if (pr.ok) {
          const body = await discoveryText(pr, control);
          let target = null;
          try {
            const j = JSON.parse(body);
            if (j) target = j.url || j.stream_url || j.stream_url_nop2p || j.embed || j.link || null;
          } catch (_) {
            const m = body.match(/(https?:\/\/[^\s"'<>\\]+)/i);
            if (m) target = m[1];
          }
          if (target) {
            const nested = await this._resolveFromUrl(target, pageUrl, depth + 1, control);
            if (nested) {
              // This page needed the JSON hop; remember that about THIS host so a
              // newly-rotated wrapper is recognised next time.
              this._learnHostStrategy(pageUrl, 'json-hop', 'wrapper');
              return nested;
            }
          }
        }
      } catch (error) { preserveResolutionFailure(error, control); }
    }

    // 5. Nested iframe (recursive, bounded).
    //    Rank ALL iframe candidates through the domain registry rather than
    //    blindly taking the first: on pages that offer several frames this tries
    //    the known embed host before unknown/platform noise.
    const allIframes = [...html.matchAll(/<iframe[^>]+src=["']?([^"'\s>]+)["']?/gi)].map((m) => m[1]);
    if (allIframes.length) {
      const abs = allIframes.map((raw) => {
        if (raw.startsWith('//')) return 'https:' + raw;
        if (raw.startsWith('/')) { try { return new URL(raw, pageUrl).toString(); } catch (_) { return raw; } }
        return raw;
      }).filter((u) => !isDeadEmbedHost(u));

      let ordered = abs;
      if (this.domainRegistry) {
        try {
          const hosts = abs.map((u) => { try { return new URL(u).hostname; } catch (_) { return ''; } });
          const ranked = this.domainRegistry.rankCandidates(hosts);
          if (ranked.length) {
            ordered = ranked
              .map((h) => abs.find((u) => { try { return new URL(u).hostname === h; } catch (_) { return false; } }))
              .filter(Boolean)
              .concat(abs.filter((u) => { try { return !ranked.includes(new URL(u).hostname); } catch (_) { return true; } }));
          }
        } catch (_) { ordered = abs; }
      }

      for (const nestedUrl of ordered.slice(0, 3)) {
        const nested = await this._resolveFromUrl(nestedUrl, pageUrl, depth + 1, control);
        if (nested) {
          this._learnHostStrategy(pageUrl, 'nested', 'wrapper');
          return nested;
        }
      }
    }

    return null;
  }

  /**
   * Fetch an embed URL and resolve a manifest from it. Kept separate from
   * _resolveFromHtml so the JSON hop and the nested-iframe hop recurse through a
   * single code path with one shared depth counter.
   */
  async _resolveFromUrl(embedUrl, referer, depth = 0, control = {}) {
    throwIfStopped(control);
    if (!embedUrl || !/^https?:/i.test(embedUrl)) return null;
    try {
      const res = await discoveryRequest(this, embedUrl, {
        headers: {
          'User-Agent': UA,
          'Referer': referer,
          'Sec-Fetch-Dest': 'iframe',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'cross-site',
          'Accept': 'text/html,application/xhtml+xml,application/json,*/*;q=0.8'
        },
      }, control);
      if (!res.ok) return null;
      const html = await discoveryText(res, control);
      const result = await this._resolveFromHtml(html, embedUrl, depth, control);

      // Self-healing: when THIS page supplied the manifest directly, the strategy
      // that worked is a fact about THIS host - remember it. Recursive strategies
      // (json-hop / nested) are learned on the deeper host by the recursive call.
      if (result && this.domainRegistry && ['econfig', 'chain', 'direct', 'config', 'escaped'].includes(result.strategy)) {
        this._learnHostStrategy(embedUrl, result.strategy, 'embed');
      }

      return result;
    } catch (error) {
      preserveResolutionFailure(error, control);
      return null;
    }
  }

  /**
   * Referer the registry holds for the host of a resolved manifest URL, or null
   * when the registry knows nothing about that host.
   *
   * Resolution must not depend on this: it exists to correct the Referer when
   * the iframe that happened to serve the manifest is not from a family the
   * segment CDN allows, so every failure mode returns null and the caller keeps
   * the iframe-derived Referer.
   */
  _terminalRefererFor(urlOrHost) {
    if (!this.domainRegistry || !urlOrHost) return null;
    try {
      const host = /^https?:\/\//i.test(urlOrHost) ? new URL(urlOrHost).hostname : urlOrHost;
      return this.domainRegistry.terminalRefererFor(host) || null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Stream entity for a decoded manifest. The proxy URL and the behaviour hints
   * must carry the SAME Referer/Origin pair, because the segment CDN sees the
   * one from the proxy URL on the manifest request and the one from the hints on
   * every segment request — they have to agree to stay on its allow-list.
   */
  _buildManifestStream(m3u8Url, referer, sourceId, channelName, src = {}) {
    let origin = '';
    try {
      origin = new URL(referer).origin;
    } catch (_) {
      origin = String(referer || '').replace(/\/$/, '');
    }

    return new StreamEntity({
      name: 'DaddyLive',
      channelName,
      canonicalChannel: src.canonicalChannel,
      country: src.countryName || src.country,
      countryCode: src.countryCode,
      language: src.language,
      title: channelName ? `DaddyLive (${channelName})` : `DaddyLive Stream ${sourceId}`,
      url: `${BASE_URL}/api/manifest?url=${encodeURIComponent(m3u8Url)}&referer=${encodeURIComponent(referer)}&origin=${encodeURIComponent(origin)}&hlsua=${encodeURIComponent(UA)}`,
      behaviorHints: {
        notWebReady: false,
        proxyHeaders: {
          request: {
            'Referer': referer,
            'Origin': origin,
            'User-Agent': UA
          }
        }
      },
      resolution: 'HD'
    });
  }

  /**
   * Record a host->strategy observation in the domain registry. Wrapped so a
   * registry problem (or a missing one) can never affect resolution.
   */
  _learnHostStrategy(urlOrHost, strategy, role) {
    if (!this.domainRegistry || !strategy) return;
    try {
      const host = /^https?:\/\//i.test(urlOrHost) ? new URL(urlOrHost).hostname : urlOrHost;
      this.domainRegistry.learn(host, strategy, { role });
    } catch (_) {}
  }

  /**
   * Parses live schedule directly from DaddyLive homepage HTML.
   * Extracts real daily fixtures, leagues, teams, times, and broadcast channel IDs.
   */
  parseScheduleHtml(html) {
    if (!html || typeof html !== 'string') return null;
    try {
      const $ = cheerio.load(html);
      const result = {};

      $('.schedule__day').each((_, dayElem) => {
        const dayHeader = $(dayElem).find('.schedule__dayTitle').first().text().trim();
        if (!dayHeader) return;

        result[dayHeader] = {};

        $(dayElem).find('.schedule__category').each((_, catElem) => {
          const rawCat = $(catElem).find('.card__meta').first().text().trim();
          if (!rawCat || rawCat.toLowerCase().includes('big brother')) return;
          const cleanCat = decodeHtmlEntities(rawCat)
            .replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/gu, '')
            .replace(/\s+/g, ' ')
            .trim();

          const events = [];
          $(catElem).find('.schedule__event').each((_, evElem) => {
            const time = $(evElem).find('.schedule__time').text().trim();
            const rawTitle = $(evElem).find('.schedule__eventTitle').text().trim();
            if (!rawTitle) return;

            const channels = [];
            $(evElem).find('.schedule__channels a').each((_, a) => {
              const idMatch = ($(a).attr('href') || '').match(/id=(\d+)/);
              if (idMatch && idMatch[1] !== '00') {
                const chName = $(a).text().trim() || $(a).attr('title') || `Channel ${idMatch[1]}`;
                if (DaddyLiveProvider.isEventStream(chName)) return;
                channels.push({
                  channel_id: idMatch[1],
                  channel_name: chName
                });
              }
            });

            if (channels.length > 0) {
              events.push({
                time,
                event: decodeHtmlEntities(rawTitle)
                  .replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/gu, '')
                  .replace(/\s+/g, ' ')
                  .trim(),
                channels
              });
            }
          });

          if (events.length > 0) {
            result[dayHeader][cleanCat] = events;
          }
        });
      });

      return Object.keys(result).length > 0 ? result : null;
    } catch (_) {
      return null;
    }
  }

  async getMatches() {
    const matches = [];
    try {
      const data = await this.fetchSchedule.fire();
      // A null schedule (timeout, or the circuit breaker's null fallback) must
      // NOT abort the whole method: the 24/7 channel block further down is a
      // separate fetch and the two fail independently. Early-returning here
      // meant one schedule blip also discarded every 24/7 channel row
      // (measured: ~879 channel matches lost alongside the fixtures).
      this.lastScheduleOk = !!data && typeof data === 'object';
      const scheduleOk = !!data && typeof data === 'object';
      if (!scheduleOk) {
        console.warn(`[${this.name}] Schedule unavailable this sync; continuing to 24/7 channels.`);
      }

      const now = Date.now();

      for (const dayHeader of Object.keys(scheduleOk ? data : {})) {
        // Parse date header (e.g. "Friday 18th Sep 2026 - Schedule Time UK GMT")
        // Do not require a well-formed ordinal: upstream ships typos such as
        // "Wednesday 28h Oct 2026" and headers with no suffix at all. When this
        // match failed, dayStr became '' for the whole block and every kickoff
        // fell through to the time-only branch below, publishing the overnight
        // slate one day late.
        const dateMatch = dayHeader.match(/(\d{1,2})\s*[a-z]{0,3}\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})/i);
        const currentYear = new Date().getUTCFullYear();
        const year = dateMatch && dateMatch[3] ? parseInt(dateMatch[3], 10) : currentYear;
        const dayStr = dateMatch ? `${dateMatch[1]} ${dateMatch[2]} ${year}` : '';

        const categories = data[dayHeader];
        if (!categories || typeof categories !== 'object') continue;

        for (const rawCat of Object.keys(categories)) {
          const events = categories[rawCat];
          if (!Array.isArray(events)) continue;

          // Strip HTML, emojis, and decode entities from category
          const cleanCat = decodeHtmlEntities(rawCat.replace(/<[^>]+>/g, ''))
            .replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/gu, '')
            .replace(/\s+/g, ' ')
            .trim();
          let normalizedCategory = this.normalizeCategory(cleanCat);

          for (const ev of events) {
            if (!ev || !ev.event) continue;

            // Collect channels
            const channels = [...(ev.channels || []), ...(ev.channels2 || [])];
            const sources = [];
            const seenCh = new Set();
            for (const ch of channels) {
              if (ch && ch.channel_id) {
                const chId = String(ch.channel_id).trim();
                if (!seenCh.has(chId)) {
                  seenCh.add(chId);
                  const chName = decodeHtmlEntities(ch.channel_name || '').trim();
                  if (DaddyLiveProvider.isEventStream(chName)) continue;
                  const countryInfo = ChannelCountryService.detectChannelCountry(chName);
                  sources.push({
                    source: 'daddylive',
                    id: chId,
                    channelName: chName || `Channel ${chId}`,
                    country: countryInfo ? countryInfo.name : undefined,
                    countryName: countryInfo ? countryInfo.country : undefined,
                    countryFlag: countryInfo ? countryInfo.flag : undefined,
                    language: countryInfo ? countryInfo.language : undefined
                  });
                }
              }
            }

            // Skip events with no available stream channels
            if (sources.length === 0) continue;

            // Split "League : Team1 vs Team2" and decode entities
            const rawEvent = decodeHtmlEntities(ev.event)
              .replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/gu, '')
              .replace(/\s+/g, ' ')
              .trim();
            let league = '';
            let title = rawEvent;
            const colonIdx = rawEvent.indexOf(' : ');
            if (colonIdx !== -1) {
              league = rawEvent.slice(0, colonIdx).trim();
              title = rawEvent.slice(colonIdx + 3).trim();
            }

            // Refine category if generic or if league/title/channels indicate specific sport
            let eventCategory = normalizedCategory;
            const channelNames = sources.map(s => s.channelName || '').join(' ');
            const fullContext = `${cleanCat} ${league} ${title} ${channelNames}`.toLowerCase();
            if (fullContext.includes('college') || fullContext.includes('ncaa')) {
              eventCategory = 'college';
            } else if (eventCategory === 'other' || !eventCategory || cleanCat.toLowerCase().includes('upcoming')) {
              eventCategory = this.normalizeCategory(`${cleanCat} ${league} ${title} ${channelNames}`);
            }

            // Filter out well-known stale dummy fixtures left on DaddyLive's test channels
            const titleCheck = `${league} ${title}`.toLowerCase();
            if (titleCheck.includes('kings xi punjab')) continue;
            const curMonth = new Date().getUTCMonth();
            if ((titleCheck.includes('indian premier league') || titleCheck.includes('ipl')) && (curMonth > 5 && curMonth < 11)) continue;

            // Parse kickoff timestamp (UK GMT / UTC)
            let matchTime = null;
            // If category is "Upcoming Events" or raw title specifies an explicit future date, extract it
            if (cleanCat.toLowerCase().includes('upcoming') || /\b20\d{2}\b/.test(rawEvent)) {
              const explicit = explicitTitleDate(rawEvent, ev.time, currentYear);
              if (explicit && !explicit.valid) continue;
              if (explicit) matchTime = explicit.timestamp;
            }

            if (!matchTime && dayStr && ev.time) {
              const dateStr = `${dayStr} ${ev.time}:00 UTC`;
              const parsed = Date.parse(dateStr);
              if (!Number.isNaN(parsed) && parsed > 0) {
                // Times before 06:00 on a daily schedule are late-night events that rolled over midnight
                if (ev.time < '06:00') {
                  matchTime = parsed + (24 * 3600 * 1000);
                } else {
                  matchTime = parsed;
                }
              }
            }
            if (!matchTime && ev.time) {
              // No usable day header, so there is no block date to roll a late
              // kickoff into: parseTimezone already resolves the wall clock
              // relative to today, and adding a day on top of it moved the whole
              // overnight slate 24 h into the future.
              matchTime = parseTimezone(ev.time, 'UTC');
            }
            if (!matchTime) {
              continue; // Do not guess unparseable times
            }

            // Duration check to omit finished matches
            const DADDYLIVE_DURATIONS_MS = {
              cricket: 8 * 60 * 60 * 1000,
              mma: 6 * 60 * 60 * 1000,
              fighting: 6 * 60 * 60 * 1000,
              boxing: 5 * 60 * 60 * 1000,
              motorsport: 4 * 60 * 60 * 1000,
              american_football: 4 * 60 * 60 * 1000,
              baseball: 3.5 * 60 * 60 * 1000,
              basketball: 3 * 60 * 60 * 1000,
              tennis: 4 * 60 * 60 * 1000,
              golf: 6 * 60 * 60 * 1000,
              football: 2.5 * 60 * 60 * 1000,
              rugby: 2.5 * 60 * 60 * 1000,
              hockey: 3 * 60 * 60 * 1000,
              darts: 4 * 60 * 60 * 1000
            };
            const maxDuration = DADDYLIVE_DURATIONS_MS[eventCategory] || (3 * 60 * 60 * 1000);

            // If the match has fully ended (past kickoff + maxDuration), skip it
            if (now > matchTime + maxDuration) {
              continue;
            }

            // Let addon core determine live status via isMatchLive clock evaluation
            const status = now < matchTime ? 'upcoming' : '';

            // Extract team1 and team2
            let team1 = null;
            let team2 = null;
            const parts = title.split(/\s(?:vs?\.?|@|[-–—])\s/i);
            if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
              team1 = { name: parts[0].trim() };
              team2 = { name: parts[1].trim() };
            }

            const firstId = sources[0].id;
            const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '');

            let eventLogo = null;
            for (const s of sources) {
              if (s.channelName) {
                const l = getChannelLogo(s.channelName);
                if (l) { eventLogo = l; break; }
              }
            }

            matches.push(new MatchEntity({
              id: fixtureId({ title, category: eventCategory, date: matchTime, league, team1, team2 }),
              aliasIds: [`dlv_${firstId}_${slug}`],
              title,
              category: eventCategory,
              status,
              date: String(matchTime),
              league,
              team1,
              team2,
              logo: eventLogo || undefined,
              thumbnail_url: eventLogo || undefined,
              sources
            }));
          }
        }
      }
    } catch (err) {
      this.lastScheduleOk = false;
      console.error(`[${this.name}] Failed to get matches:`, err.message);
    }

    // Ingest 24/7 Sports Networks & TV Channels (e.g. Fox Sports 1 USA, ESPN, Sky Sports)
    try {
      const channelsHtml = await this.fetchChannels.fire();
      if (channelsHtml && typeof channelsHtml === 'string') {
        const re = /href=["'](?:\/)?watch\.php\?id=(\d+)["'][\s\S]*?<div class="card__title">([^<]+)<\/div>/gi;
        const matches247 = [...channelsHtml.matchAll(re)];
        const seen247 = new Set();

        for (const m of matches247) {
          const chId = m[1].trim();
          const rawName = decodeHtmlEntities(m[2]).trim();
          if (!chId || !rawName || seen247.has(chId)) continue;
          if (rawName.startsWith('18+') || rawName.includes('18+')) continue;
          seen247.add(chId);

          const ident = ChannelIdentityService.parseChannel(rawName);
          const canonicalTitle = ident.canonicalTitle;
          const identityKey = ident.identityKey;
          const channelNumber = ident.channelNumber;
          const slug = canonicalTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          const legacySlug = ident.legacyCanonicalTitle?.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          const logoUrl = getChannelLogo(canonicalTitle) || getChannelLogo(rawName);

          const entity = new MatchEntity({
            id: `dlv_ch_${chId}_${slug}`,
            ...(legacySlug && legacySlug !== slug ? { aliasIds: [`dlv_ch_${chId}_${legacySlug}`] } : {}),
            title: canonicalTitle,
            baseTitle: canonicalTitle,
            category: 'networks',
            date: '0',
            popular: '1',
            league: ident.country || 'Live TV',
            logo: logoUrl || undefined,
            thumbnail_url: logoUrl || undefined,
            sources: [{
              source: 'daddylive',
              id: chId,
              channelName: rawName,
              canonicalChannel: canonicalTitle,
              country: ident.country || '',
              countryCode: ident.countryCode || '',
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
          matches.push(entity);
        }
      }
    } catch (err) {
      console.error(`[${this.name}] Failed to get 24-7 channels:`, err.message);
    }

    return matches;
  }

  _hdm1SlugFor(sourceId) {
    const slug = this.hdm1Slugs && this.hdm1Slugs[String(sourceId)];
    return typeof slug === 'string' && HDM1_SLUG_RE.test(slug) ? slug : null;
  }

  _recordFolderVerdict(key, folder, verdict) {
    const b = this.folderBreaker;
    if (!b || !key) return;
    if (verdict === 'hit') {
      if (b.recordHit(key)) console.warn(`[${this.name}] Folder probe resumed`, JSON.stringify({ folder }));
    } else if (verdict === 'miss') {
      if (b.recordMiss(key)) {
        console.warn(`[${this.name}] Folder probe paused after repeated misses`, JSON.stringify({ folder, pauseMs: b.openMs }));
      }
    } else {
      b.recordInconclusive(key);
    }
  }

  async resolveStream(sourceId, matchCategory, matchTitle, src = {}, opts = {}) {
    const control = { signal: opts?.signal };
    try {
      throwIfStopped(control);
      return await this._resolveStreamWithMediaCheck(sourceId, matchCategory, matchTitle, src, control);
    } finally {
      clearTimeout(control.mediaTimer);
      control.mediaController?.abort();
    }
  }

  async _resolveStreamWithMediaCheck(sourceId, matchCategory, matchTitle, src, control) {
    const sId = String(sourceId);
    if (src && (src.forceRefresh || src.skipCache)) {
      this._decoded.delete(sId);
    }

    const cached = this._decoded.get(sId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.streams;
    }

    const streams = [];
    const channelName = decodeHtmlEntities(src.channelName || '');
    let foundDirect = false;
    let retryReason = null;
    // The folder probes are NOT interchangeable: for one channel they reach six
    // different iframe hosts, and only some of those families are on the segment
    // CDN's Referer allow-list. After a media check succeeds, a registered
    // terminal host is accepted; an unknown one remains a bounded fallback.
    //
    // Stop at the first checked candidate. Definitive media misses can reach
    // later folders within one shared 1200ms validation phase. An inconclusive
    // result stops the scan and keeps the web fallback briefly retryable.
    let fallbackStream = null;

    // Verified-slug route first (one small page instead of a ~685 KB folder
    // page); the folders remain the fallback for anything it cannot resolve.
    const directSlug = this._hdm1SlugFor(sId);
    const probes = [];
    if (directSlug) probes.push({ direct: directSlug });
    for (const f of this.folders) probes.push({ folder: f });
    let directTried = false;

    // Probe folders across mirror domains
    for (const base of this.baseDomains) {
      if (foundDirect || fallbackStream || retryReason) break;

      for (const probe of probes) {
        const isDirect = Boolean(probe.direct);
        if (isDirect && directTried) continue;
        const folder = probe.folder;
        // Stop at the first manifest rather than hunting the rest of the matrix
        // for a registry-known terminal host (see the bound explained above).
        if (foundDirect || fallbackStream || retryReason) break;

        const playerUrl = isDirect
          ? `https://wideiptv.top/daddy.php?stream=${probe.direct}`
          : `${base}/${folder}/stream-${sourceId}.php`;
        const breakerKey = isDirect ? null : `${base}|${folder}`;
        if (breakerKey && this.folderBreaker && this.folderBreaker.shouldSkip(breakerKey)) continue;
        let folderVerdict = null; // 'hit' | 'miss' | null (no verdict: error, abort, HTTP failure)
        try {
          throwIfStopped(control);
          let html;
          if (isDirect) {
            directTried = true;
            html = `<iframe src="https://wideiptv.top/player/${probe.direct}"></iframe>`;
          } else {
            const res = await discoveryRequest(this, playerUrl, {
              headers: {
                'User-Agent': UA,
                'Referer': `${base}/`,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
              },
            }, control);

            if (!res.ok) continue;

            html = await discoveryText(res, control);
          }
          throwIfStopped(control);
          const allIframeMatches = [...html.matchAll(/<iframe[^>]+src=["']?([^"'\s>]+)["']?/gi)].map((m) => m[1]);
          if (!allIframeMatches.length) { folderVerdict = 'miss'; continue; }

          let candidateUrls = allIframeMatches.map((raw) => {
            if (raw.startsWith('//')) return 'https:' + raw;
            if (raw.startsWith('/')) { try { return new URL(raw, playerUrl).toString(); } catch (_) { return raw; } }
            return raw;
          })
            .filter((u) => !/daddyliveplayer\.st/i.test(u))
            // Known-dead embed hosts are dropped before any request is made, so
            // a retired player costs neither a download nor a DNS/TLS attempt.
            .filter((u) => !isDeadEmbedHost(u));

          // If domainRegistry is available, rank candidate iframes so registered hosts (e.g. wideiptv.top) are probed first
          if (this.domainRegistry && candidateUrls.length > 1) {
            try {
              const hosts = candidateUrls.map((u) => { try { return new URL(u).hostname; } catch (_) { return ''; } });
              const ranked = this.domainRegistry.rankCandidates(hosts);
              if (ranked.length) {
                candidateUrls = ranked
                  .map((h) => candidateUrls.find((u) => { try { return new URL(u).hostname === h; } catch (_) { return false; } }))
                  .filter(Boolean)
                  .concat(candidateUrls.filter((u) => { try { return !ranked.includes(new URL(u).hostname); } catch (_) { return true; } }));
              }
            } catch (_) {}
          }

          for (const iframeUrl of candidateUrls.slice(0, 3)) {
            try {
              let embedOrigin = '';
              try {
                embedOrigin = new URL(iframeUrl).origin;
              } catch (_) {
                embedOrigin = base;
              }
              let embedReferer = `${embedOrigin}/`;

              // Fetch the embed page
              const embedRes = await discoveryRequest(this, iframeUrl, {
                headers: {
                  'User-Agent': UA,
                  'Referer': playerUrl,
                  'Sec-Fetch-Dest': 'iframe',
                  'Sec-Fetch-Mode': 'navigate',
                  'Sec-Fetch-Site': 'cross-site',
                  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
                },
              }, control);

              if (!embedRes || !embedRes.ok) continue;

              const embedHtml = await discoveryText(embedRes, control);
              throwIfStopped(control);
              let m3u8Url = null;

              // Resolve via the shared helper: _econfig -> chain -> direct m3u8
              // -> JSON player hop -> nested iframe (recursive, up to 2 levels).
              const resolved = await this._resolveFromHtml(embedHtml, iframeUrl, 0, control);
              if (resolved && resolved.url && !isTikTokCloakedStream(resolved.url)) {
                m3u8Url = resolved.url;
                try {
                  embedOrigin = new URL(resolved.referer || iframeUrl).origin;
                } catch (_) {
                  embedOrigin = base;
                }
                embedReferer = `${embedOrigin}/`;
              }

              if (m3u8Url) {
                const registryReferer = this._terminalRefererFor(m3u8Url);
                const referer = registryReferer || embedReferer;
                if (!control.mediaController) {
                  // One validation phase for all candidate checks. Later folder
                  // and nested-page requests share its remaining budget too.
                  control.mediaController = new AbortController();
                  control.mediaDeadline = performance.now() + MEDIA_CHECK_BUDGET_MS;
                  control.mediaTimer = setTimeout(() => control.mediaController.abort(
                    new DOMException('DaddyLive media check deadline', 'TimeoutError')
                  ), MEDIA_CHECK_BUDGET_MS);
                }
                throwIfStopped(control);
                const checked = await checkDaddyLiveMedia(m3u8Url, {
                  referer,
                  origin: new URL(referer).origin,
                  userAgent: UA,
                  signal: discoverySignal(control),
                  timeoutMs: Math.max(1, Math.ceil(control.mediaDeadline - performance.now()))
                });
                throwIfStopped(control);
                if (checked.status === 'rejected') continue;
                if (checked.status !== 'ok') {
                  retryReason = checked.reason || 'unavailable';
                  break;
                }
                const candidate = this._buildManifestStream(
                  m3u8Url,
                  referer,
                  sourceId,
                  channelName,
                  src
                );

                if (registryReferer) {
                  streams.push(candidate);
                  foundDirect = true;
                  break;
                }
                if (!fallbackStream) fallbackStream = candidate;
              }
            } catch (error) {
              control.signal?.throwIfAborted();
              if (hardResolutionFailure(error)) throw error;
              const reason = inconclusiveErrorReason(error);
              if (reason) { retryReason = reason; break; }
              // A single iframe failure must not skip the other candidates.
              continue;
            }
          }
          folderVerdict = (foundDirect || fallbackStream) ? 'hit' : (retryReason ? null : 'miss');
        } catch (error) {
          control.signal?.throwIfAborted();
          if (hardResolutionFailure(error)) throw error;
          const reason = inconclusiveErrorReason(error);
          if (reason) { retryReason = reason; break; }
          // Continue trying next folder/domain
        } finally {
          this._recordFolderVerdict(breakerKey, folder, folderVerdict);
        }
      }
    }

    if (!foundDirect && fallbackStream) streams.push(fallbackStream);

    // Web player fallback if no usable direct stream was found.
    if (streams.length === 0) {
      const fallbackUrl = `${this.baseDomains[0]}/stream/stream-${sourceId}.php`;
      const label = channelName ? `DaddyLive (${channelName}) (Web Player)` : `DaddyLive Stream ${sourceId} (Web Player)`;
      streams.push(new StreamEntity({
        name: 'DaddyLive',
        channelName,
        canonicalChannel: src.canonicalChannel,
        country: src.countryName || src.country,
        countryCode: src.countryCode,
        language: src.language,
        title: label,
        externalUrl: `/watch?url=${encodeURIComponent(fallbackUrl)}&title=${encodeURIComponent(matchTitle || 'DaddyLive Stream')}`,
        resolution: 'HD'
      }));
    }

    // Cache streams with TTL bounded by token expiry or default 2.5 minutes
    const firstDirect = streams.find(s => s.url && (s.url.includes('/api/manifest?') || s.url.startsWith('http')));
    let tokenExp = 0;
    if (firstDirect) {
      try {
        let target = firstDirect.url;
        if (target.includes('/api/manifest?')) {
          const uObj = new URL('http://localhost' + target);
          target = uObj.searchParams.get('url') || target;
        }
        tokenExp = extractTokenExpiry(target);
      } catch (_) {}
    }
    const retryableWeb = retryReason && !streams.some(row => row && row.url);
    if (retryableWeb) markInconclusiveStreams(streams, retryReason);
    control.signal?.throwIfAborted();
    const defaultTtl = retryableWeb ? 2000 : 150 * 1000;
    const expiresAt = tokenExp && tokenExp > Date.now()
      ? Math.min(tokenExp - 45000, Date.now() + defaultTtl)
      : Date.now() + defaultTtl;

    if (this._decoded.size >= 500) {
      this._decoded.delete(this._decoded.keys().next().value);
    }
    this._decoded.set(sId, {
      streams,
      expiresAt
    });

    return streams;
  }
}

module.exports = DaddyLiveProvider;
