const crypto = require('crypto');

const DEFAULT_WORKER_SIG_TTL_SEC = 6 * 3600;

/**
 * Build the canonical newline-delimited payload covered by the worker HMAC.
 * Must stay identical to the verification helper in `cloudflare-worker/index.js`.
 */
function buildWorkerSignaturePayload(urlObj, exp) {
  const sp = urlObj.searchParams;
  return [
    String(exp),
    sp.get('url') || '',
    sp.get('action') || '',
    sp.get('playerUrl') || '',
    sp.get('referer') || '',
    sp.get('origin') || '',
  ].join('\n');
}

/**
 * Sign a Cloudflare Worker proxy URL with `exp` and `sig` query parameters.
 * Returns `rawUrl` unchanged when no secret is configured so local/test runs
 * without `CF_PROXY_SECRET` continue to work.
 */
function signWorkerUrl(rawUrl, options = {}) {
  const secret = options.secret !== undefined ? options.secret : process.env.CF_PROXY_SECRET;
  if (!secret) return rawUrl;

  const ttlSec = Number.isFinite(options.ttlSec) && options.ttlSec > 0
    ? Math.floor(options.ttlSec)
    : DEFAULT_WORKER_SIG_TTL_SEC;
  const nowSec = Number.isFinite(options.nowSec)
    ? Math.floor(options.nowSec)
    : Math.floor(Date.now() / 1000);
  const exp = nowSec + ttlSec;

  const u = new URL(rawUrl);
  u.searchParams.set('exp', String(exp));
  const payload = buildWorkerSignaturePayload(u, exp);
  const sig = crypto.createHmac('sha256', String(secret)).update(payload).digest('hex');
  u.searchParams.set('sig', sig);
  return u.toString();
}

module.exports = {
  DEFAULT_WORKER_SIG_TTL_SEC,
  buildWorkerSignaturePayload,
  signWorkerUrl,
};
