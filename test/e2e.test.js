import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { loadCore, randomBytes } from './helpers.js';
import { launch, sendFile } from './harness.js';

const sha256 = (u8) => createHash('sha256').update(u8).digest('hex');

// ---------------------------------------------------------------------------------------------
// 1. No camera at all: the real Send UI renders QR frames, we read the canvas back with jsQR
//    (sampling it at an unrelated rate, so frames get missed and repeated, like a camera would),
//    feed the bytes into a receiving session and compare the SHA-256 of the result.
// ---------------------------------------------------------------------------------------------
for (const [label, size] of [['empty file', 0], ['single byte', 1], ['25 kB', 25000]]) {
  test(`e2e (canvas -> jsQR): ${label} is reconstructed bit-exactly`, { timeout: 120000 }, async () => {
    const h = await launch();
    try {
      const data = randomBytes(size, size + 11);
      await sendFile(h.page, { name: `file-${size}.bin`, buffer: data, fps: 24 });
      const out = await h.page.evaluate(async () => {
        const { Core } = window.QRBeamApp, session = new Core.Session();
        const c = document.querySelector('#qr'), ctx = c.getContext('2d', { willReadFrequently: true });
        const t0 = performance.now();
        let reads = 0, misses = 0;
        while (!(session.done && session.meta) && performance.now() - t0 < 90000) {
          await new Promise((r) => setTimeout(r, 17));
          const img = ctx.getImageData(0, 0, c.width, c.height);
          const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
          if (!code) { misses++; continue; }
          reads++;
          session.push(Uint8Array.from(code.binaryData));
        }
        const v = await session.verify();
        return { ok: v.ok, level: v.level, name: session.meta && session.meta.name, bytes: Array.from(v.data), reads, misses, stats: session.stats, ms: performance.now() - t0 };
      });
      assert.ok(out.ok && out.level === 'full');
      assert.equal(out.name, `file-${size}.bin`);
      assert.equal(sha256(Uint8Array.from(out.bytes)), sha256(data));
      console.log(`  ${label}: ${out.reads} QR reads in ${(out.ms / 1000).toFixed(1)} s, stats`, JSON.stringify(out.stats));
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });
}

// ---------------------------------------------------------------------------------------------
// 2. Fake camera: the Receive UI films the sender's canvas (rotated, blurred, 15 % of camera
//    frames dropped), finishes, and the downloaded file must equal the original.
// ---------------------------------------------------------------------------------------------
for (const bd of [null, 'latin1', 'lossy']) {
  test(`e2e (fake camera, native detector: ${bd ?? 'absent'}): UI receives and downloads the file`, { timeout: 180000 }, async () => {
    const h = await launch({ bd });
    try {
      const data = randomBytes(30000, 77);
      await sendFile(h.page, { name: 'Übung 数据.bin', mimeType: 'application/x-test', buffer: data, fps: 20 });
      await h.page.evaluate(() => window.__pump({ drop: 0.15 }));
      await h.page.click('#tab-recv');
      await h.page.click('#btn-cam');
      await h.page.waitForSelector('#result:not([hidden])', { timeout: 150000 });
      assert.match(await h.page.textContent('#res-title'), /verified/i);
      assert.equal(await h.page.textContent('#res-name'), 'Übung 数据.bin');
      const [dl] = await Promise.all([h.page.waitForEvent('download'), h.page.click('#btn-dl')]);
      assert.equal(dl.suggestedFilename(), 'Übung 数据.bin');
      const got = await readFile(await dl.path());
      assert.equal(sha256(got), sha256(data));
      const det = await h.page.evaluate(() => ({ on: window.QRBeamApp.det.on, ok: window.QRBeamApp.det.ok, calls: window.__bdCalls || 0 }));
      if (bd === 'latin1') assert.ok(det.on && det.ok > 0, 'a well-behaved native detector should be used: ' + JSON.stringify(det));
      if (bd === 'lossy') assert.ok(!det.on && det.ok === 0, 'a lossy native detector must be abandoned: ' + JSON.stringify(det));
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });
}

test('e2e: after Reset the receiver takes a second, different file', { timeout: 120000 }, async () => {
  const h = await launch();
  try {
    const first = randomBytes(9000, 1), second = randomBytes(4000, 2);
    await sendFile(h.page, { name: 'one.bin', buffer: first, fps: 20 });
    await h.page.evaluate(() => window.__pump({ drop: 0 }));
    await h.page.click('#tab-recv');
    await h.page.click('#btn-cam');
    await h.page.waitForSelector('#result:not([hidden])', { timeout: 60000 });
    assert.equal(await h.page.textContent('#res-name'), 'one.bin');
    // sender switches to another file, receiver resets and films again
    await h.page.click('#tab-send');
    await h.page.setInputFiles('#file', { name: 'two.txt', mimeType: 'text/plain', buffer: Buffer.from(second) });
    await h.page.click('#tab-recv');
    await h.page.click('#btn-reset');
    assert.equal(await h.page.isHidden('#result'), true);
    await h.page.click('#btn-cam');
    await h.page.waitForSelector('#result:not([hidden])', { timeout: 60000 });
    assert.equal(await h.page.textContent('#res-name'), 'two.txt');
    const [dl] = await Promise.all([h.page.waitForEvent('download'), h.page.click('#btn-dl')]);
    assert.equal(sha256(await readFile(await dl.path())), sha256(second));
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('e2e: several files travel in one transfer and are checked and saved one by one', { timeout: 180000 }, async () => {
  const h = await launch({ viewport: { width: 390, height: 844 } });
  try {
    const long = 'a-very-long-file-name-without-any-space-'.repeat(3) + '.bin';
    const files = [
      { name: 'image.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(randomBytes(6000, 1)) },
      { name: 'image.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(randomBytes(3000, 2)) },
      { name: long, mimeType: '', buffer: Buffer.from(randomBytes(500, 3)) },
      { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
    ];
    const names = ['image.jpg', 'image (2).jpg', long, 'empty.txt'];
    const fits = async (where) => assert.ok(await h.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), where + ' overflows');
    await sendFile(h.page, { files, fps: 20 });
    assert.equal(await h.page.textContent('#s-name'), '4 files');
    assert.equal(await h.page.locator('#s-list li').count(), 4);
    await fits('sender');
    const qr = await h.page.locator('#qr').boundingBox();
    assert.ok(qr.y + qr.height <= 844, 'the file list must not push the QR code off the screen');
    await h.page.evaluate(() => window.__pump({ drop: 0.15 }));
    await h.page.click('#tab-recv');
    await h.page.click('#btn-cam');
    await h.page.waitForSelector('#result:not([hidden])', { timeout: 150000 });
    assert.match(await h.page.textContent('#res-title'), /verified/i);
    assert.match(await h.page.textContent('#r-status'), /All 4 files/);
    await fits('receiver');
    const save = async (loc) => {
      const [dl] = await Promise.all([h.page.waitForEvent('download'), loc.click()]);
      return { name: dl.suggestedFilename(), data: await readFile(await dl.path()) };
    };
    for (let i = 0; i < files.length; i++) {
      const got = await save(h.page.locator('#res-list li').nth(i).locator('button'));
      assert.equal(got.name, names[i]);
      assert.equal(sha256(got.data), sha256(files[i].buffer), names[i]);
    }
    const zip = await save(h.page.locator('#btn-dl'));
    assert.equal(zip.name, 'qr-beam-4-files.zip');
    const inside = await loadCore().unpackBundle(new Uint8Array(zip.data));
    assert.deepEqual(inside.map((f) => f.name), names);
    inside.forEach((f, i) => assert.equal(sha256(f.data), sha256(files[i].buffer)));

    // a single file afterwards must not show the old list
    await h.page.click('#tab-send');
    await sendFile(h.page, { name: 'one.bin', buffer: randomBytes(900, 5) });
    await h.page.waitForFunction(() => document.querySelector('#s-name').textContent === 'one.bin');   // the old stream runs until then
    assert.equal(await h.page.isHidden('#s-list'), true);
    await h.page.click('#tab-recv');
    await h.page.click('#btn-reset');
    await h.page.click('#btn-cam');
    await h.page.waitForSelector('#result:not([hidden])', { timeout: 60000 });
    assert.equal(await h.page.textContent('#res-name'), 'one.bin');
    assert.equal(await h.page.isHidden('#res-list'), true);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('e2e: an unreadable item (a dropped folder) is named and nothing is sent half', async () => {
  const h = await launch();
  try {
    await h.page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['ok'], 'ok.txt')); dt.items.add(new File(['x'], 'holiday'));
      const read = File.prototype.arrayBuffer;           // browsers reject like this for a folder
      File.prototype.arrayBuffer = function () { return this.name === 'holiday' ? Promise.reject(new DOMException('', 'NotFoundError')) : read.call(this); };
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await h.page.waitForSelector('#s-error:not([hidden])');
    assert.match(await h.page.textContent('#s-error'), /"holiday"/);
    assert.equal(await h.page.isHidden('#send-stage'), true);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

// Collects what the page puts on the clipboard, without touching the real one of this computer.
const fakeClipboard = (page, works = true) => page.evaluate((ok) => {
  window.__copied = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (t) => { if (!ok) throw new DOMException('', 'NotAllowedError'); window.__copied.push(t); },
  } });
}, works);

test('e2e: text is typed, received, shown, copied and saved', { timeout: 120000 }, async () => {
  const h = await launch({ viewport: { width: 390, height: 844 } });
  try {
    const { page } = h, text = 'Grüße 数据 👋\n\thttps://example.org/?a=1&b=2\n<img src=x onerror="document.title=1">\n' + 'x'.repeat(300);
    const fits = async (where) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), where + ' overflows');
    await fakeClipboard(page);
    assert.equal(await page.isDisabled('#btn-text'), true, 'nothing to send yet');
    await page.fill('#text', '  \n');
    assert.equal(await page.isDisabled('#btn-text'), true, 'blank text is nothing to send');
    await page.fill('#text', text);
    await page.click('#btn-text');
    await page.waitForSelector('#s-state[data-state="running"]');
    assert.equal(await page.textContent('#s-name'), 'Text');
    assert.equal(await page.isHidden('#text-form'), true);
    await fits('sender');
    await page.evaluate(() => window.__pump({ drop: 0.15 }));
    await page.click('#tab-recv');
    await page.click('#btn-cam');
    await page.waitForSelector('#result:not([hidden])', { timeout: 60000 });
    assert.match(await page.textContent('#res-title'), /verified/i);
    assert.match(await page.textContent('#r-status'), /The text is complete/);
    assert.equal(await page.inputValue('#res-text'), text);
    await fits('receiver');
    const map = await page.locator('#map').boundingBox();
    assert.ok(map.width <= 60, 'the map of a single block must not fill the screen: ' + map.width);
    await page.click('#btn-copy');
    await page.waitForFunction(() => document.querySelector('#btn-copy').textContent === 'Copied');
    assert.deepEqual(await page.evaluate(() => window.__copied), [text]);
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-dl')]);
    assert.equal(dl.suggestedFilename(), 'qr-beam-text.txt');
    assert.equal(await readFile(await dl.path(), 'utf8'), text);

    // back to the box: the text is still there to be edited; a file afterwards shows no text
    await page.click('#tab-send');
    await page.click('#btn-newfile');
    assert.equal(await page.inputValue('#text'), text);
    await sendFile(page, { name: 'one.bin', buffer: randomBytes(900, 5) });
    assert.equal(await page.textContent('#btn-newfile'), 'Other files');
    await page.click('#tab-recv');
    await page.click('#btn-reset');
    assert.equal(await page.inputValue('#res-text'), '', 'Reset clears the text');
    await page.click('#btn-cam');
    await page.waitForSelector('#result:not([hidden])', { timeout: 60000 });
    assert.equal(await page.textContent('#res-name'), 'one.bin');
    assert.equal(await page.isHidden('#res-text'), true);
    assert.equal(await page.isHidden('#btn-copy'), true);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('e2e: text pasted or dropped on the page waits in the box; Ctrl+Enter sends it', async () => {
  const h = await launch();
  try {
    const { page } = h;
    const paste = (text) => page.evaluate((t) => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', t);
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, text);
    await paste('one ');
    await page.evaluate(() => {
      const dataTransfer = new DataTransfer(); dataTransfer.setData('text/plain', 'two');
      document.body.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });
    assert.equal(await page.inputValue('#text'), 'one two');
    assert.equal(await page.isHidden('#send-stage'), true, 'pasting alone must not show a QR code');
    await page.click('#tab-recv');
    await paste('elsewhere');
    await page.click('#tab-send');
    assert.equal(await page.inputValue('#text'), 'one two', 'a paste on the Receive tab is not for the box');
    await page.press('#text', 'Control+Enter');
    await page.waitForSelector('#s-state[data-state="running"]');
    assert.equal(await page.evaluate(() => new TextDecoder().decode(window.QRBeamApp.S.data)), 'one two');
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

// A paste as the browser delivers it: files (a screenshot arrives as image.png) and, from some programs, text as well.
const pasteFiles = (page, files, { text = '', target = 'body' } = {}) => page.evaluate(async ([list, t, sel]) => {
  const clipboardData = new DataTransfer();
  if (t) clipboardData.setData('text/plain', t);
  for (const f of list) clipboardData.items.add(new File([f.bytes ? Uint8Array.from(f.bytes) : f.body ?? 'x'], f.name, { type: f.type ?? '' }));
  return document.querySelector(sel).dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}, [files, text, target]);
const makePng = async (page) => Array.from(Buffer.from(await page.evaluate(() => {
  const c = document.createElement('canvas'); c.width = 120; c.height = 40;
  const x = c.getContext('2d'); x.fillStyle = '#c33'; x.fillRect(10, 10, 60, 20);
  return c.toDataURL('image/png').split(',')[1];
}), 'base64'));

test('e2e: a pasted screenshot is shown first, sent on request and arrives unchanged', { timeout: 120000 }, async () => {
  const h = await launch({ viewport: { width: 390, height: 844 } });
  try {
    const { page } = h, bytes = await makePng(page);
    await pasteFiles(page, [{ name: 'image.png', type: 'image/png', bytes }]);
    assert.equal(await page.isVisible('#pending'), true);
    assert.equal(await page.isHidden('#send-stage'), true, 'pasting alone must not show a QR code');
    assert.equal(await page.isHidden('#drop'), true);
    assert.match(await page.textContent('#p-title'), /^1 file ready, \d+ B$/);
    await page.waitForFunction(() => document.querySelector('#p-list img')?.naturalWidth === 120);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-pending', 'Enter sends');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'overflows');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#s-state[data-state="running"]');
    assert.equal(await page.isHidden('#pending'), true);
    await page.evaluate(() => window.__pump({ drop: 0.15 }));
    await page.click('#tab-recv');
    await page.click('#btn-cam');
    await page.waitForSelector('#result:not([hidden])', { timeout: 60000 });
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-dl')]);
    assert.equal(dl.suggestedFilename(), 'image.png');
    assert.equal(sha256(await readFile(await dl.path())), sha256(Uint8Array.from(bytes)));
    await page.click('#tab-send');
    await page.click('#btn-newfile');
    assert.equal(await page.isVisible('#drop'), true);
    assert.equal(await page.isHidden('#pending'), true, 'what was sent does not come back');
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('e2e: pasted files collect, can be removed or discarded, and leave as one bundle', async () => {
  const h = await launch();
  try {
    const { page } = h, bytes = await makePng(page);
    const names = () => page.$$eval('#p-list .n', (els) => els.map((e) => e.firstChild.textContent));
    await pasteFiles(page, [{ name: 'image.png', type: 'image/png', bytes }]);
    await pasteFiles(page, [{ name: 'image.png', type: 'image/png', bytes }, { name: '<b>notes.txt', type: 'text/plain', body: 'hi' }]);
    await page.evaluate(() => {
      const dataTransfer = new DataTransfer(); dataTransfer.items.add(new File(['no picture'], 'broken.png', { type: 'image/png' }));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });
    assert.deepEqual(await names(), ['image.png', 'image.png', '<b>notes.txt', 'broken.png'], 'a drop joins what is waiting');
    assert.equal(await page.isHidden('#send-stage'), true);
    await page.waitForFunction(() => document.querySelectorAll('#p-list img').length === 2, null, { timeout: 5000 });
    await page.click('#p-list li:nth-child(4) button');
    assert.deepEqual(await names(), ['image.png', 'image.png', '<b>notes.txt']);

    await pasteFiles(page, [], { text: 'a note' });
    assert.match(await page.textContent('#s-error'), /Text cannot travel/);

    await page.click('#btn-pending');
    await page.waitForSelector('#s-state[data-state="running"]');
    assert.equal(await page.textContent('#s-name'), '3 files');
    assert.equal(await page.isHidden('#s-error'), true);
    await pasteFiles(page, [{ name: 'late.txt' }]);
    assert.equal(await page.isHidden('#pending'), true, 'a paste must not disturb a running transfer');
    await page.click('#btn-newfile');

    await pasteFiles(page, [{ name: 'a.txt' }]);
    await page.click('#btn-discard');
    assert.equal(await page.isHidden('#pending'), true);
    assert.equal(await page.isVisible('#drop'), true);
    await pasteFiles(page, [{ name: 'b.txt' }]);
    assert.deepEqual(await names(), ['b.txt'], 'discarded files stay gone');
    await page.click('#p-list button');
    assert.equal(await page.isVisible('#drop'), true, 'removing the last one leads back to the start');
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('e2e: a paste with files and text is read the way it was meant', async () => {
  const h = await launch();
  try {
    const { page } = h, png = { name: 'image.png', type: 'image/png' };
    const state = () => page.evaluate(() => [document.querySelector('#text').value, document.querySelectorAll('#p-list li').length]);
    await pasteFiles(page, [png], { text: 'A1\tB1' });                          // cells copied in a spreadsheet
    assert.deepEqual(await state(), ['A1\tB1', 0]);
    assert.equal(await pasteFiles(page, [png], { text: 'x', target: '#text' }), true, 'the box pastes text itself');
    assert.deepEqual(await state(), ['A1\tB1', 0]);
    await page.click('#tab-recv');
    await pasteFiles(page, [png]);
    assert.deepEqual(await state(), ['A1\tB1', 0], 'a paste on the Receive tab is not for sending');
    await page.click('#tab-send');
    assert.equal(await pasteFiles(page, [{ ...png, name: 'photo.png' }], { text: 'photo.png', target: '#text' }), false);   // file manager
    assert.deepEqual(await state(), ['A1\tB1', 1]);
    await pasteFiles(page, [{ name: 'c.csv', type: 'text/csv' }, png], { text: 'c.csv\nimage.png' });
    assert.deepEqual(await state(), ['A1\tB1', 3]);
    await page.click('#btn-discard');
    assert.deepEqual(await state(), ['A1\tB1', 0], 'the typed text is still there');
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('e2e: adding or discarding while the files are being read stops the send', async () => {
  const h = await launch();
  try {
    const { page } = h;
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function () { return new Promise((go) => { window.__go = () => go(read.call(this)); }); };
    });
    const release = async () => { await page.evaluate(() => window.__go()); await page.waitForTimeout(150); };
    await pasteFiles(page, [{ name: 'a.txt' }]);
    await page.click('#btn-pending');
    await pasteFiles(page, [{ name: 'b.txt' }]);
    await release();
    assert.equal(await page.isHidden('#send-stage'), true, 'b.txt would have been lost');
    assert.equal(await page.locator('#p-list li').count(), 2);
    await page.click('#btn-pending');
    await page.click('#p-list button');
    await release(); await release();                                       // both files, read one after the other
    assert.equal(await page.isHidden('#send-stage'), true, 'a removed file must not be sent');
    assert.equal(await page.locator('#p-list li').count(), 1);
    await page.click('#btn-pending');
    await page.click('#btn-discard');
    await release();
    assert.equal(await page.isHidden('#send-stage'), true, 'discarded, yet sent');
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('e2e: received text is copied exactly, refused clipboards are said, broken text stays a file', { timeout: 120000 }, async () => {
  const h = await launch();
  try {
    const { page } = h;
    // Any sender can write these packets, so the sending page is given them directly.
    const receive = async (bytes) => {
      await page.evaluate(async (list) => {
        const { Core, S } = window.QRBeamApp;
        const enc = await Core.Encoder.create(Uint8Array.from(list), { blockSize: 200, name: Core.TEXT_NAME, mime: Core.TEXT_MIME });
        S.stream = enc.stream(1);
      }, Array.from(bytes));
      await page.click('#tab-recv');
      if (await page.isEnabled('#btn-reset')) await page.click('#btn-reset');
      await page.click('#btn-cam');
      await page.waitForSelector('#result:not([hidden])', { timeout: 60000 });
    };
    await sendFile(page, { name: 'start.bin', buffer: randomBytes(10, 1), fps: 20 });
    const windows = '\uFEFFline 1\r\nline 2\r\n';
    await page.evaluate(() => window.__pump({ drop: 0 }));
    await receive(new TextEncoder().encode(windows));
    await fakeClipboard(page);
    await page.click('#btn-copy');
    await page.waitForFunction(() => window.__copied.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__copied), [windows], 'line ends and BOM survive');
    await fakeClipboard(page, false);
    await page.click('#btn-copy');
    await page.waitForFunction(() => /selection/.test(document.querySelector('#btn-copy').textContent));
    assert.equal(await page.evaluate(() => { const t = document.querySelector('#res-text'); return document.activeElement === t && t.selectionEnd - t.selectionStart === t.value.length; }), true);

    await receive(Uint8Array.of(0x41, 0xFF, 0x42));           // says it is text, is not UTF-8
    assert.equal(await page.isHidden('#res-text'), true);
    assert.equal(await page.isHidden('#btn-copy'), true);
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-dl')]);
    assert.deepEqual([...await readFile(await dl.path())], [0x41, 0xFF, 0x42]);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test('every block size from 100 to 1500 B produces a QR that jsQR reads back (no decoder blind spots)', { timeout: 240000 }, async () => {
  const h = await launch();
  try {
    const bad = await h.page.evaluate(() => {
      const { Core, renderQR } = window.QRBeamApp, c = document.createElement('canvas');
      const sizes = [];
      for (let bs = 100; bs <= 1500; bs += 25) sizes.push(bs);
      for (let bs = 970; bs <= 1110; bs += 5) sizes.push(bs);          // includes QR version 23, which jsQR cannot read at level L
      const failures = [];
      for (const ecc of ['L', 'M']) for (const bs of sizes) {
        const payload = Uint8Array.from({ length: bs }, (_, i) => (i * 131 + bs * 7) & 255);
        const bytes = Core.packPacket({ type: 0, size: bs, blockSize: bs, k: 1, seed: bs, hash4: new Uint8Array(4), payload });
        renderQR(bytes, ecc);
        const src = document.querySelector('#qr'), ctx = c.getContext('2d', { willReadFrequently: true });
        c.width = src.width; c.height = src.height; ctx.drawImage(src, 0, 0);
        const code = window.jsQR(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height, { inversionAttempts: 'dontInvert' });
        if (!code || code.binaryData.length !== bytes.length || code.binaryData.some((v, i) => v !== bytes[i])) failures.push(ecc + ' ' + bs);
      }
      return failures;
    });
    assert.deepEqual(bad, []);
  } finally { await h.close(); }
});

test('data smaller than one block gets a coarser QR code instead of padding', async () => {
  const h = await launch();
  try {
    for (const [size, blockSize, k] of [[0, 100, 1], [40, 100, 1], [250, 250, 1], [600, 600, 1], [601, 600, 2]]) {
      await sendFile(h.page, { name: `${size}.bin`, buffer: randomBytes(size, 1) });
      await h.page.waitForFunction((n) => document.querySelector('#s-name').textContent === n, `${size}.bin`);
      assert.deepEqual(await h.page.evaluate(() => { const { enc } = window.QRBeamApp.S; return [enc.blockSize, enc.k]; }), [blockSize, k], `${size} B`);
    }
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

// ---------------------------------------------------------------------------------------------
// 3. Page hygiene
// ---------------------------------------------------------------------------------------------
test('page loads without errors, offline-capable, and fits a phone screen', async () => {
  const h = await launch({ viewport: { width: 390, height: 844 } });
  try {
    const requests = [];
    h.page.on('request', (r) => requests.push(r.url()));
    await h.page.reload();
    for (const tab of ['#tab-send', '#tab-recv']) {
      await h.page.click(tab);
      const overflow = await h.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${tab}: horizontal overflow of ${overflow}px`);
    }
    assert.deepEqual(requests.filter((u) => !u.startsWith(h.server.url) && !u.startsWith('data:')), []);
    assert.equal(await h.page.isHidden('#cam-notice'), true, 'notice is only shown without a secure context');
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});
