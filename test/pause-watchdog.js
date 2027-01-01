/* 暂停推送不得被看门狗误判为"静默中断"而切中继（P1 回归）
 *
 * 缺陷回顾（host.js makePc 的看门狗 + cast.html togglePause）：
 *   暂停的实现是 `track.enabled = false`，视频轨停发新帧 → 接收端
 *   framesDecoded 停止增长。而 view.html 的 viewer-status 是**独立于暂停**的
 *   定时上报（PC 仍 connected），所以 onViewerStatus 里的 `L.lastReport = now`
 *   持续刷新，看门狗不会走 `REPORT_STALE_MS` 那道豁免。
 *   于是 15 秒后必然命中：
 *     if (Date.now() - L.stalledSince > 15000) enableRelay(...)
 *   → 把这条大屏**不可逆地**切到服务器中继（enableRelay 没有回退路径）。
 *   用户只是暂停了一会儿，却永久损失 P2P 直连（多一跳延迟 + 服务器带宽）。
 *
 * 修复：host 增加 setPaused()，togglePause 同步调用；看门狗在
 *   pausedByUser 时跳过本轮并清掉 stalledSince 累计起点。
 *
 * 本用例为什么必须起**真 host + 真 viewer**：
 *   看门狗有两道前置守卫，任一不满足就根本走不到被测分支：
 *     1) `entry.pc.connectionState !== 'connected'` → reset 并 return
 *     2) `L.lastDecoded < 0`（接收端从未上报）→ return
 *   在无对端的单页环境里，pc 永远到不了 connected，且 onViewerStatus 里
 *   `p2pActive` 为假（mode 已被超时降级成 relay）导致 liveness 压根不写入。
 *   所以必须用 canvas 伪流建一条真实 P2P（headless 下可行）。
 *
 * 在同一条已收到解码报告的真实连接上，先暂停再恢复。
 * 两次都用 forceStall 模拟持续 20 秒的相同帧计数，验证只有恢复后降级。
 *
 * 依赖：puppeteer-core（开发依赖）。未安装时 SKIP 并以 0 退出。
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: CHROME, headless: 'new', protocolTimeout: 120000,
      args: ['--no-sandbox', '--disable-setuid-sandbox',
             '--autoplay-policy=no-user-gesture-required'],
    });
  } catch (e) { console.log('SKIP: 无法启动浏览器（' + e.message + '）'); process.exit(0); }

  const castPage = await browser.newPage();
  const viewPage = await browser.newPage();
  const errs = [];
  castPage.on('pageerror', (e) => errs.push('cast: ' + e));
  viewPage.on('pageerror', (e) => errs.push('view: ' + e));

  await castPage.goto(`${BASE}/cast?debug=1`, { waitUntil: 'domcontentloaded' });
  await castPage.waitForFunction(() => !!window.__host && window.__signal.state === 1, { timeout: 15000 });

  const code = await castPage.evaluate(async () => {
    const cv = document.createElement('canvas');
    cv.width = 320; cv.height = 240;
    const ctx = cv.getContext('2d');
    let n = 0;
    setInterval(() => { ctx.fillStyle = (n++ % 2) ? '#222' : '#ddd'; ctx.fillRect(0, 0, 320, 240); }, 60);
    window.__host.setStream(cv.captureStream(15));
    const m = await new Promise((res) => {
      const t = setTimeout(() => res(null), 5000);
      window.__signal.on('created', (msg) => { clearTimeout(t); res(msg); });
      window.__signal.send({ type: 'create' });
    });
    return m && m.code;
  });
  if (!code) { console.log('SKIP: 未能建房'); await browser.close(); process.exit(0); }
  console.log('   已建房，房间码 =', code);

  await viewPage.goto(`${BASE}/view?r=${code}&debug=1`, { waitUntil: 'domcontentloaded' });
  await viewPage.waitForFunction(() => !!window.__vx, { timeout: 15000 });
  await viewPage.waitForFunction(() => window.__joined, { timeout: 15000 });

  // 等真 P2P 建起来（host 侧看到 connected + 收到过至少一次 status 上报）
  const ready = await castPage.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const ids = window.__host.peerIds || [];
    const id = ids[ids.length - 1];
    if (!id) return { ok: false, reason: 'no peer' };
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      const st = window.__host.peerState(id);
      const L = window.__host.peerLiveness(id);
      if (st === 'connected' && L && L.lastDecoded >= 0) {
        return { ok: true, id, st, L, mode: window.__host.peerModes[id] };
      }
      await wait(200);
    }
    return {
      ok: false, id,
      st: window.__host.peerState(id),
      L: window.__host.peerLiveness(id),
      mode: window.__host.peerModes[id],
    };
  });
  console.log('   建连结果 =', JSON.stringify(ready));

  if (!ready.ok) {
    console.log('  \u26a0 SKIP: headless 下未能建立可用的 P2P（' +
      JSON.stringify({ st: ready.st, L: ready.L, mode: ready.mode }) +
      '），用例无法覆盖目标分支 —— 不计失败');
    await browser.close();
    console.log(`\n通过 ${pass}/${pass + fail}（已跳过）`);
    process.exit(0);
  }
  ok('真 P2P 已建立且接收端有上报（看门狗两道前置守卫均满足）', true);

  const result = await castPage.evaluate(id => {
    const host = window.__host;
    host.setPaused(true);
    const checkedPaused = host.forceStall(id, 20);
    const pausedMode = host.peerModes[id];
    const pausedState = host.peerLiveness(id);
    host.setPaused(false);
    const checkedPlaying = host.forceStall(id, 20);
    return { checkedPaused, pausedMode, pausedState, checkedPlaying, playingMode: host.peerModes[id] };
  }, ready.id);
  ok('暂停期间仍保持 P2P', result.checkedPaused && result.pausedMode.startsWith('p2p-'), result.pausedMode);
  ok('暂停期间不累计停滞时长', result.pausedState.stalledSince === 0);
  ok('恢复推送后持续停滞仍可降级', result.checkedPlaying && result.playingMode === 'relay', result.playingMode);

  ok('页面无未捕获异常', errs.length === 0, errs.join(' | '));

  await browser.close();
  console.log(`\n通过 ${pass}/${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('测试异常：', e); process.exit(1); });
