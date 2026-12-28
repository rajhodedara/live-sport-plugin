const { sample, frameRate } = require('../src/services/LiveSample');
const url = new URL('https://example.org/live.m3u8');
test('same origin only, no keys or partial media', async () => {
  for (const line of ['https://example.net/x.ts','#EXT-X-KEY:METHOD=AES-128\nx.ts','#EXT-X-BYTERANGE:40\nx.ts']) {
    const fetcher = jest.fn(async()=>new Response('#EXTM3U\n#EXTINF:2,\n'+line));
    expect(await sample(url,{},fetcher)).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
});
test('video timestamps establish fps, not bitrate', async () => {
  const buf = Buffer.alloc(188*8);
  for (let i=0;i<8;i++) {
    const p = 188*i;
    buf.set([71,64,1,16,0,0,1,224,0,0,128,128,5,33,0,1],p);
    buf.writeUInt16BE(i*1800*2+1,p+16);
  }
  expect(frameRate(buf)).toBe(50);
  expect(frameRate(buf.subarray(0,188*3))).toBeUndefined();
  const fetcher = jest.fn().mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:4,\nx.ts'))
    .mockResolvedValueOnce(new Response(buf,{status:206,headers:{'Content-Range':'bytes 0-1503/4000000'}}));
  expect(await sample(url,{},fetcher)).toEqual({bitrate:'~8.00 Mbps'});
});

test('counts complete chunked segments without buffering the full object', async () => {
  const buf = Buffer.alloc(1000000);
  buf[0] = buf[188] = buf[376] = 71;
  const fetcher = jest.fn().mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:2,\nx.ts'))
    .mockResolvedValueOnce(new Response(buf));
  expect(await sample(url,{},fetcher)).toEqual({bitrate:'~4.00 Mbps'});
});

test('reassembles a split video SPS and ignores identical bytes outside the video PID', () => {
  const {dimensions} = require('../src/services/LiveSample');
  // Synthetic 720p60 color bars encoded with libx264.
  const sps = Buffer.from('00000167640020acd9405005bb0110000003001000000780f1831960','hex');
  const buf = Buffer.alloc(188*3,255);
  buf.set([71,64,0,16],0);
  sps.copy(buf,20);
  expect(dimensions(buf)).toBeUndefined();
  buf.set([71,65,0,16,0,0,1,224,0,0,128,0,0],188);
  sps.copy(buf,376-7,0,7);
  buf.set([71,1,0,17],376);
  sps.copy(buf,380,7);
  expect(dimensions(buf)).toMatchObject({width:1280,height:720});
});
