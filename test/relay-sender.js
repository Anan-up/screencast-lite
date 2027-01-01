// 无浏览器测试：真实传输模块配合受控时钟、编码器和连接状态。
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Blob } = require('buffer');

let now = 100000;
const recorders = [];
class Recorder {
  static isTypeSupported() { return true; }
  constructor(stream, { mimeType }) { this.mimeType = mimeType; }
  start() { this.state = 'recording'; recorders.push(this); }
  stop() { this.state = 'inactive'; }
  emit(data) { this.ondataavailable({ data: new Blob([data]) }); }
}
class Peer {
  constructor() { this.connectionState = 'connected'; }
  async createOffer() { return {}; }
  async setLocalDescription() {}
  close() { this.connectionState = 'closed'; }
}
const context = vm.createContext({
  window: { MediaRecorder: Recorder }, MediaRecorder: Recorder, RTCPeerConnection: Peer,
  Blob, location: { search: '?debug=1' }, URLSearchParams, Date: { now: () => now },
  console, setTimeout, clearTimeout,
});
for (const file of ['core.js', 'host.js']) {
  const src = fs.readFileSync(path.join(__dirname, '../public/js', file), 'utf8');
  vm.runInContext(src, context, { filename: file });
}
const messages = [], frames = [];
const host = context.window.Cast.createHostTransport({
  send: m => messages.push(m), sendBinary: data => frames.push(data),
});
host.setStream({ getTracks: () => [], getVideoTracks: () => [{ readyState: 'live' }] });

(async () => {
  const ids = Array.from({ length: 8 }, (_, n) => String(n + 1).padStart(8, '0'));
  const first = ids[0];
  const report = (ms, framesDecoded = 10) => {
    now += ms;
    host.onViewerStatus({ viewerId: first, framesDecoded });
  };
  await host.addViewer(first);
  report(0);
  report(20000);
  assert.equal(host.peerLiveness(first).stalledSince, 0);
  for (let i = 0; i < 7; i++) report(2000);
  report(2000, null);
  report(2000);
  assert.equal(host.peerLiveness(first).stalledSince, 0);
  for (let i = 0; i < 7; i++) report(2000);
  assert.equal(host.stats.relay, 0);
  report(1000);
  assert.equal(host.stats.relay, 1);
  console.log('  ✓ 离散上报、空读数不累计，连续停滞满 15 秒才降级');

  for (const id of ids.slice(1)) {
    await host.addViewer(id);
    const pc = host.getPeers().get(id).pc;
    pc.connectionState = 'failed';
    pc.onconnectionstatechange();
  }
  assert.equal(recorders.length, 1);
  const bytes = Buffer.alloc(37500, 42);
  recorders[0].emit(bytes);
  assert.equal(frames.length, 8);
  const legacySize = frames.reduce((sum, f) => sum + f.size, 0);
  for (const id of ids) assert.equal(await frames.shift().slice(0, 8).text(), id);
  host.setRelayGroup(true);
  recorders[0].emit(bytes);
  assert.equal(frames.length, 1);
  const shared = frames.shift();
  const header = '@relay:8' + ids.join('');
  assert.equal(shared.size, header.length + bytes.length);
  assert.equal(await shared.slice(0, header.length).text(), header);
  console.log('  ✓ 8 台共用 1 个编码器，同片上行由', legacySize, '降至', shared.size, '字节');

  const burst = Buffer.alloc(1200 * 1024, 33);
  burst.fill(86, 1024 * 1024);
  recorders[0].emit(burst);
  assert.equal(frames.length, 2);
  const parts = [];
  for (const packet of frames.splice(0)) {
    assert(packet.size <= 1024 * 1024);
    assert.equal(await packet.slice(0, header.length).text(), header);
    parts.push(Buffer.from(await packet.slice(header.length).arrayBuffer()));
  }
  assert.deepEqual(Buffer.concat(parts), burst);
  console.log('  ✓ 大分片限长拆分且逐字节还原');

  recorders[0].onerror();
  assert.equal(host.stats.failed, 8);
  assert.deepEqual(messages.filter(m => m.type === 'relay-failed').map(m => m.viewerId), ids);
  host.reset();
  await host.addViewer(first);
  const pc = host.getPeers().get(first).pc;
  pc.connectionState = 'failed';
  pc.onconnectionstatechange();
  recorders[0].onerror();
  recorders[0].emit(bytes);
  assert.equal(frames.length, 0);
  recorders[1].emit(bytes);
  assert.equal(frames.length, 1);
  assert.equal(host.stats.relay, 1);
  console.log('  ✓ 编码器异常通知所有中继端，旧回调不影响恢复后的会话');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => host.destroy());
