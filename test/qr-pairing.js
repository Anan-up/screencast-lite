/* 扫码配对：真建房核对服务端候选，再模拟多网卡、换码、无网卡和 HTTPS 部署。 */
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
let puppeteer;
try { puppeteer = require('puppeteer-core'); }
catch { console.log('  ⚠ SKIP: 未安装 puppeteer-core（开发依赖）'); process.exit(0); }
const CHROME = process.env.CHROME_PATH || '/usr/bin/chromium';
const BASE = process.env.BASE_URL || 'http://localhost:8080';

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  try {
    const page = await browser.newPage();
    await page.goto(`${BASE}/cast?debug=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__signal?.state === 1, { timeout: 15000 });
    const created = await page.evaluate(() => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('建房超时')), 5000);
      const off = window.__signal.on('created', m => {
        clearTimeout(timeout);
        off();
        resolve({ code: m.code, addresses: m.lanAddresses });
      });
      window.__signal.send({ type: 'create', lanOrigin: location.origin });
    }));
    assert.ok(created.code && Array.isArray(created.addresses), '服务端须返回房间码及地址列表');

    // 同时核对链接文字、二维码实际像素和地址选择器，避免只改了文字。
    async function check(label, origin, code, selector = false, localOnly = false) {
      const expected = new URL('/view?r=' + code, origin).href;
      const state = await page.evaluate(url => {
        const $ = id => document.getElementById(id);
        const canvas = $('qrCanvas');
        const visible = !!canvas.getClientRects().length;
        return {
          url: $('qrUrl').textContent, visible,
          selector: !!$('qrAddress').getClientRects().length,
          valid: visible ? canvas.toDataURL() === window.Cast.QR.toCanvas(url, 196).toDataURL()
            : $('qrHint').getClientRects().length > 0 && $('qrHint').textContent.includes('仅本机'),
        };
      }, expected);
      assert.deepEqual(state, { url: expected, visible: !localOnly, selector, valid: true }, label);
      console.log('  ✓ ' + label);
    }
    const originFor = ip => { const u = new URL(BASE); if (ip) u.hostname = ip; return u.origin; };
    const ips = created.addresses;
    await check('实际建房匹配可用地址或本机提示', originFor(ips[0]), created.code, ips.length > 1, !ips.length);
    const candidates = ['192.168.10.2', '10.0.0.5'];
    const simulate = (code, lanAddresses = candidates) => page.evaluate(m => {
      window.__signal.emit('created', m);
    }, { code, lanAddresses });
    // 清掉真实网卡的选择，避免它刚好与模拟列表第二项同名。
    await simulate('INIT', []);
    await simulate('ABCD');
    await check('默认选择第一个局域网地址', originFor(candidates[0]), 'ABCD', true);
    await page.select('#qrAddress', candidates[1]);
    await check('切换网卡同步重画二维码', originFor(candidates[1]), 'ABCD', true);
    await simulate('EFGH');
    await check('换码保留已选网卡', originFor(candidates[1]), 'EFGH', true);
    await simulate('JKLM', []);
    await check('无候选时隐藏旧二维码并提示仅本机可用', BASE, 'JKLM', false, true);

    // 离线模拟域名访问。页面和脚本均由本地文件提供，禁用真实 WebSocket。
    await page.evaluateOnNewDocument(() => { window.WebSocket = class {}; });
    await page.setRequestInterception(true);
    page.on('request', req => {
      const file = new URL(req.url()).pathname;
      if (!['/cast', '/style.css', '/js/qrcode.js', '/js/core.js', '/js/host.js'].includes(file)) return req.abort();
      const body = fs.readFileSync(path.join(__dirname, '../public', file === '/cast' ? 'cast.html' : file));
      const contentType = file === '/cast' ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/css';
      return req.respond({ body, contentType: contentType + '; charset=utf-8' });
    });
    const external = 'https://screen.example.test:8443';
    await page.goto(external + '/cast?debug=1', { waitUntil: 'domcontentloaded' });
    await simulate('PQRS');
    await check('域名访问保留 HTTPS、域名和端口', external, 'PQRS');
  } finally {
    await browser.close();
  }
})().catch(e => { console.error('测试异常：', e); process.exitCode = 1; });
