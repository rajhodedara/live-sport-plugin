'use strict';
const { createHash } = require('node:crypto');
const Probe = require('./HlsQualityProbe');
const cache = new Map();
let active = 0;

// Video PES presentation timestamps use a 90 kHz clock. Reorder B frames,
// and decline to infer a rate from sparse or variable timestamps.
function frameRate(buf) {
  const pts = new Set();
  let pid;
  for (let i = 0; i + 188 <= buf.length && buf[i] === 71; i += 188) {
    if (!(buf[i+1] & 64) || !(buf[i+3] & 16)) continue;
    const p = i + 4 + ((buf[i+3] & 32) ? 1 + buf[i+4] : 0);
    if (p+14 > i+188 || buf.readUIntBE(p,3) !== 1 || (buf[p+3] & 240) !== 224 || !(buf[p+7] & 128)) continue;
    const id = buf.readUInt16BE(i+1) & 8191;
    pid ??= id;
    if (id !== pid) continue;
    pts.add(((buf[p+9] >> 1) & 7)*2**30 + (buf.readUInt16BE(p+10)>>1)*32768 + (buf.readUInt16BE(p+12)>>1));
  }
  const t = [...pts].sort((a,b)=>a-b);
  if (t.length < 6) return;
  // A partial GOP can lack its last B frames. Ignore only terminal gaps.
  const gaps = t.slice(1).map((v,i)=>v-t[i]);
  const middle = [...gaps].sort((a,b)=>a-b)[Math.floor(gaps.length/2)];
  while (gaps.length > 5 && gaps.at(-1) > middle*1.5) gaps.pop();
  const delta = (t[gaps.length]-t[0])/gaps.length;
  // Some encoders quantize PTS to milliseconds (16,17,17 ms).
  if (gaps.some(v=>Math.abs(v-delta)>91)) return;
  const rates = [60,59.94,50,30,29.97,25,24,23.976];
  const nearest = rates.sort((a,b)=>Math.abs(delta-90000/a)-Math.abs(delta-90000/b))[0];
  if (Math.abs(delta-90000/nearest) < 15) return nearest;
}

// Extract video elementary bytes before looking for SPS units. Tables, audio
// and packet headers can contain false start codes, and an SPS can cross packets.
function dimensions(buf) {
  const payload = [];
  let pid;
  for (let i=0; i+188<=buf.length && buf[i]===71; i+=188) {
    if ((buf[i+1]&128) || !(buf[i+3]&16)) continue;
    const id = buf.readUInt16BE(i+1)&8191;
    let p = i+4+((buf[i+3]&32) ? 1+buf[i+4] : 0);
    if (p >= i+188) continue;
    if (buf[i+1]&64) {
      if (p+9>i+188 || buf.readUIntBE(p,3)!==1 || (buf[p+3]&240)!==224) continue;
      pid ??= id;
      p += 9+buf[p+8];
    }
    if (pid===id && p<i+188) payload.push(buf.subarray(p,i+188));
  }
  const video = Buffer.concat(payload);
  for (let i=0; i+9<video.length; i++) {
    if (video[i] || video[i+1] || video[i+2]!==1) continue;
    const nal = video[i+3];
    if (nal!==0x67 && nal!==0x27 && nal!==0x47 && !(nal===0x42 && video[i+4]===1)) continue;
    const d = Probe.parseAnnexBResolution(video.subarray(i,i+512));
    if (d && d.height>=144 && d.height<=4320 && d.width>=176 && d.width<=8192 &&
        d.width/d.height>=0.5 && d.width/d.height<=3) return d;
  }
}

async function sample(url, headers, fetcher) {
  const signal = AbortSignal.timeout(3000);
  async function read(target, limit, range) {
    if (target.protocol !== 'https:' || target.origin !== url.origin || target.username || target.password) return;
    const res = await fetcher(target.href, {headers:range ? {...headers, Range:'bytes=0-' + (limit-1)} : headers,
      signal, timeoutMs:3000, redirect:'manual'});
    const reader = res.body?.getReader();
    if (!reader) return;
    try {
      if (res.status !== 200 && !(range && res.status === 206)) return;
      const chunks = [];
      let n = 0;
      const countBody = range && res.status === 200 && !Number(res.headers.get('content-length'));
      const ceiling = countBody ? 8*1024*1024 : limit;
      let complete = false;
      while (n < ceiling) {
        const {done,value} = await reader.read();
        if (done) { complete = true; break; }
        if (n < limit) chunks.push(value.subarray(0,limit-n));
        n += value.length;
      }
      const total = res.status === 206 ? Number(res.headers.get('content-range')?.match(/^bytes 0-\d+\/(\d+)$/i)?.[1])
        : Number(res.headers.get('content-length')) || (complete ? n : 0);
      return {bytes:Buffer.concat(chunks),total};
    } finally { await reader.cancel().catch(()=>{}); }
  }
  const text = (await read(url,65536,false))?.bytes.toString();
  if (!text?.trimStart().startsWith('#EXTM3U') || /^#EXT-X-(KEY|BYTERANGE|GAP|STREAM-INF)/m.test(text)) return;
  const parts = [...text.matchAll(/^#EXTINF:([\d.]+).*\r?\n(?:#[^\n]*\n)*([^#\s][^\r\n]*)/gm)];
  const part = parts.at(-2) || parts.at(-1);
  if (!part || !(Number(part[1]) > 0)) return;
  const data = await read(new URL(part[2],url),524288,true);
  if (!data || !Probe.looksLikeTs(data.bytes)) return;
  const dims = dimensions(data.bytes);
  const fps = frameRate(data.bytes);
  const result = {};
  if (dims) result.resolution = dims.height + 'p' + (fps ? ' ' + fps + ' fps' : '');
  if (data.total >= data.bytes.length && data.total <= 64000000)
    result.bitrate = '~' + (data.total*8/Number(part[1])/1e6).toFixed(2) + ' Mbps';
  return result;
}

async function enrich(stream, target, headers, fetcher) {
  try {
    const url = new URL(target);
    if (url.protocol !== 'https:' || !/\.m3u8$/i.test(url.pathname)) return;
    const key = createHash('sha256').update(JSON.stringify([target,headers])).digest('hex');
    let item = cache.get(key);
    if (!item || item.until < Date.now()) {
      if (active >= 4) return;
      active++;
      item = {until:Date.now()+30000};
      item.work = sample(url,headers,fetcher).then(result=>{
        if (result) item.until = Date.now()+90000;
        return result;
      }).catch(()=>{}).finally(()=>{active--;});
      if (cache.size >= 512) cache.delete(cache.keys().next().value);
      cache.set(key,item);
    }
    let timer;
    try {
      const result = await Promise.race([item.work,new Promise(resolve=>{timer=setTimeout(resolve,650);})]);
      if (result) Object.assign(stream,result);
    } finally { clearTimeout(timer); }
  } catch (_) { /* A failed optional probe must never remove a feed. */ }
}
module.exports = {enrich, frameRate, sample, dimensions};
