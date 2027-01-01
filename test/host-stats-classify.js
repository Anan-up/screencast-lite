/* 发送端的传输统计、设备列表和链路模式应保持一致。
 *
 * 构造方式（白盒）：p2p-relay 需要 TURN 环境才能自然出现，headless 下
 * 无法构造。但 getPeers() 是 host 的公开方法（返回内部 peers Map），
 * 直接注入两个假 entry 即可精确控制 mode。用后即删，不污染其他用例。
 *
 * 依赖：puppeteer-core（开发依赖）。
 */
let puppeteer;
try { puppeteer = require('puppeteer-core'); }
catch {
  console.log('  \u26a0 SKIP: 未安装 puppeteer-core（开发依赖）');
  process.exit(0);
}
const CHROME = process.env.CHROME_PATH || '/usr/bin/chromium';
const BASE = process.env.BASE_URL || 'http://localhost:8080';

let pass = 0, fail = 0;
function ok(n, c, e) { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (e ? '  ' + e : '')); } }

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const page = await browser.newPage();
  await page.goto(`${BASE}/cast?debug=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__host, { timeout: 15000 });

  const r = await page.evaluate(() => {
    const peers = window.__host.getPeers();
    const before = window.__host.stats.total;
    peers.set('T1', { mode: 'p2p-relay', pc: null, relayActive: false });   // TURN 中转的 P2P
    peers.set('T2', { mode: 'p2p-host', pc: null, relayActive: false });    // 直连 P2P
    peers.set('T3', { mode: 'relay', pc: null, relayActive: true });        // 服务器中继
    const s = window.__host.stats;                                          // getter，实时求值
    peers.delete('T1'); peers.delete('T2'); peers.delete('T3');
    return { before, s };
  });

  ok('注入前 peers 为空（无串扰）', r.before === 0, 'total=' + r.before);
  ok('p2p-relay 归入 relay 计数', r.s.relay === 2, `relay=${r.s.relay}（期望 2：p2p-relay + relay）`);
  ok('p2p-host 归入 p2p 计数', r.s.p2p === 1, `p2p=${r.s.p2p}`);
  ok('total 恒等于 peers.size', r.s.total === 3, `total=${r.s.total}`);

  const ui = await page.evaluate(() => {
    const host = window.__host;
    const signal = window.__signal;
    // 只驱动真实 UI 事件处理器，避免 WebRTC 协商异步改写本用例的链路模式。
    host.addViewer = () => {};
    const mode = () => document.querySelector('#modeTag').textContent;
    const list = document.querySelector('#viewerList');
    const rows = () => [...list.querySelectorAll('.viewer-row')];
    const meta = row => row.querySelector('.mono').textContent;
    const join = viewerId => signal.emit('viewer-joined', { viewerId, ip: '192.168.1.3' });
    const leave = viewerId => signal.emit('viewer-left', { viewerId });
    const status = payload => signal.emit('viewer-status', { viewerId: 'A', ...payload });
    join('A');
    const connecting = mode();
    host.emit('peer-connected', { viewerId: 'A', mode: 'p2p-pending' });
    const pending = mode();
    host.emit('peer-connected', { viewerId: 'A', mode: 'p2p-host' });
    join('B');
    host.emit('peer-connected', { viewerId: 'B', mode: 'p2p-relay' });
    const mixed = mode();
    const [a, b] = rows();
    const observer = new MutationObserver(() => {});
    observer.observe(list, { childList: true, subtree: true, attributes: true, characterData: true });
    status({ res: '1920×1080', fps: 30, rtt: 0 });
    const changes = observer.takeRecords();
    const localized = changes.length > 0 && changes.every(c => a.contains(c.target));
    const metrics = meta(rows()[0]);
    status({ res: '1920×1080', fps: 30, rtt: 0, framesDecoded: 900 });
    const idle = observer.takeRecords().length === 0;
    observer.disconnect();
    const stable = rows()[0] === a && rows()[1] === b;
    status({ res: '<b>HD</b>', fps: {}, rtt: -10 });
    const plain = meta(rows()[0]) === '<b>HD</b>' && !list.querySelector('b');
    status({ res: [], fps: null, rtt: null });
    const fallback = meta(rows()[0]);
    leave('A');
    const remaining = { tag: mode(), name: rows()[0].querySelector('.name').textContent };
    status({ viewerId: 'B', fps: 30 });
    host.emit('peer-mode', { viewerId: 'B', mode: 'relay' });
    status({ viewerId: 'B', fps: 12 });
    const relay = { tag: mode(), metrics: meta(rows()[0]) };
    host.emit('peer-mode', { viewerId: 'B', mode: 'failed' });
    const failed = mode();
    join('B');
    const rejoined = { tag: mode(), count: rows().length };
    leave('B');
    status({ fps: 5 });
    const empty = mode(), count = rows().length;
    join('C');
    host.emit('peer-connected', { viewerId: 'C', mode: 'p2p-host' });
    window.__forceStarted();
    const btn = document.querySelector('#btnNewCode');
    btn.disabled = false;
    btn.click();
    const reset = { tag: mode(), count: rows().length, placeholder: !!list.querySelector('.empty-row') };
    return { connecting, pending, mixed, stable, localized, idle, metrics, plain, fallback,
      remaining, relay, failed, rejoined, empty, count, reset };
  });
  ok('接入及路径确认期间不预判为直连', ui.connecting === '协商中' && ui.pending === '直连确认中');
  ok('直连和 TURN 并存时显示混合链路', ui.mixed === '混合链路', ui.mixed);
  ok('状态上报只更新对应设备，保留所有行节点', ui.stable && ui.localized);
  ok('可见指标未变时不写 DOM', ui.idle);
  ok('显示分辨率、帧率和零延迟', ui.metrics === '1920×1080 · 30fps · 0ms', ui.metrics);
  ok('设备数据只作为文本显示，忽略异常数值', ui.plain);
  ok('缺少有效指标时回退到设备地址', ui.fallback === '192.168.1.3', ui.fallback);
  ok('离开后重排编号并正确显示余下的中转链路',
    ui.remaining.name === '大屏 1' && ui.remaining.tag === 'TURN 中转', JSON.stringify(ui.remaining));
  ok('切服务器中转后清掉旧指标，忽略迟到的 P2P 上报',
    ui.relay.tag === '服务器中转' && ui.relay.metrics === '192.168.1.3', JSON.stringify(ui.relay));
  ok('中转失败不会误标为直连', ui.failed === '链路异常', ui.failed);
  ok('原设备重新协商时复用一行', ui.rejoined.tag === '协商中' && ui.rejoined.count === 1);
  ok('最后设备离开后恢复待接入，迟到上报不新增行', ui.empty === '待接入' && ui.count === 0);
  ok('换码恢复空设备列表和链路标签',
    ui.reset.tag === '待接入' && ui.reset.count === 0 && ui.reset.placeholder, JSON.stringify(ui.reset));

  console.log(`\n通过 ${pass}/${pass + fail}`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error('测试异常：', e); process.exit(1); });
