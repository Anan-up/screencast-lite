// 强制 P2P 协商失败，走真实的 MediaRecorder → WebSocket → MediaSource。
// 第二台大屏在第一台解码后才加入，防止漏掉缺少 WebM 初始化段的情形。
const assert = require('assert').strict;
let puppeteer;
try { puppeteer = require('puppeteer-core'); }
catch { console.log('SKIP: 未安装 puppeteer-core'); process.exit(0); }
const base = process.env.BASE_URL || 'http://localhost:8080';

(async () => {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/chromium', headless: 'new',
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const errors = [];
    const page = async path => {
      const p = await browser.newPage();
      p.on('pageerror', e => errors.push(e.message));
      await p.goto(base + path, { waitUntil: 'domcontentloaded' });
      await p.waitForFunction(() => window.__signal?.state === 1);
      return p;
    };
    const cast = await page('/cast?debug=1');
    const code = await cast.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext('2d');
      let n = 0;
      setInterval(() => {
        ctx.fillStyle = n++ % 2 ? 'green' : 'navy';
        ctx.fillRect(0, 0, 320, 180);
      }, 60);
      __host.setStream(canvas.captureStream(15));
      RTCPeerConnection.prototype.createOffer = async () => { throw new Error('test fallback'); };
      const start = MediaRecorder.prototype.start;
      MediaRecorder.prototype.start = function (...args) {
        window.activeRecorder = this;
        return start.apply(this, args);
      };
      const send = WebSocket.prototype.send;
      window.framesSent = [];
      WebSocket.prototype.send = function (data) {
        if (data instanceof Blob) framesSent.push(data);
        return send.call(this, data);
      };
      const created = new Promise(resolve => __signal.on('created', resolve));
      __signal.send({ type: 'create' });
      return (await created).code;
    });
    const watch = () => page('/view?debug=1&r=' + code);
    const playing = p => p.waitForFunction(() => {
      const v = document.getElementById('video');
      return __vx.mode === 'relay' && v.videoWidth === 320 && v.currentTime > 0.4 &&
        !v.paused && !v.error && getComputedStyle(v).opacity === '1';
    }, { timeout: 15000, polling: 100 });
    const first = await watch();
    await playing(first);
    const oldUrl = await first.evaluate(() => document.getElementById('video').src);
    console.log('  ✓ 直连失败后第一台已实际解码并播放');
    const second = await watch();
    await first.waitForFunction(url => document.getElementById('video').src !== url, { polling: 100, timeout: 6000 }, oldUrl);
    // Chromium 可挂起后台标签页的视频解码，分别切到前台检查实际播放。
    await playing(second);
    await first.bringToFront();
    await playing(first);
    console.log('  ✓ 第二台晚加入，两台大屏都能播放');
    const sizes = await cast.evaluate(async () => {
      const frame = framesSent[framesSent.length - 1];
      const prefix = await frame.slice(0, 24).text();
      return { prefix, bytes: frame.size, ids: __host.peerIds };
    });
    assert.equal(sizes.ids.length, 2);
    assert.equal(sizes.prefix, '@relay:2' + sizes.ids.join(''));
    assert(sizes.bytes > 24);
    console.log('  ✓ 两台共享一次上行，本片', sizes.bytes, '字节，逐台发送需', 2 * (sizes.bytes - 16), '字节');
    await second.close();
    await cast.waitForFunction(() => __host.peerIds.length === 1, { polling: 100, timeout: 6000 });
    const t = await first.evaluate(() => document.getElementById('video').currentTime);
    await first.waitForFunction(t => document.getElementById('video').currentTime > t + 0.6, { polling: 100, timeout: 6000 }, t);
    assert.equal(await cast.evaluate(() => framesSent.at(-1).slice(0, 8).text()), sizes.ids[0]);
    console.log('  ✓ 离开一台后恢复单屏帧头，剩余大屏持续播放');
    await cast.evaluate(() => activeRecorder.dispatchEvent(new Event('error')));
    await first.waitForFunction(() => !__joined && document.getElementById('joinHint').textContent.includes('编码中断'));
    assert.equal(await first.$eval('#codeInput', el => el.value), code);
    await first.click('#btnJoin');
    await playing(first);
    console.log('  ✓ 编码器异常后保留房间码，一次点击恢复播放');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
