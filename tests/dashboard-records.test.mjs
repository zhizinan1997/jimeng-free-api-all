import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const [, records] = html.match(/<script id="dashboard-records">([\s\S]*?)<\/script>/);
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.events = {}; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(name, listener) { this.events[name] = listener; }
  setAttribute(name, value) { this.attrs[name] = value; }
}
function fixture(fetch) {
  const elements = new Map(), notices = [];
  const $ = (id) => {
    assert.ok(html.includes(`id="${id}"`), `missing dashboard element ${id}`);
    if (!elements.has(id)) elements.set(id, new Element('div'));
    return elements.get(id);
  };
  const ctx = vm.createContext({ $, URL, URLSearchParams, fetch, confirm: () => true, showToast: (s) => notices.push(s),
    document: { createElement: (tag) => new Element(tag), querySelectorAll: () => [] } });
  vm.runInContext('let currentMediaPage = 1, currentMediaType = "";\n' + records, ctx);
  return { $, notices, run: (expr) => vm.runInContext(expr, ctx) };
}
const response = (body, ok = true) => ({ ok, json: async () => body });

test('media links use native, referrer-isolated navigation; unreadable links are inert cards', () => {
  const { run } = fixture();
  const card = run(`mediaCard({type: "image", url: "https://example.test/O'Connor.jpg", created_at: "<yesterday>"})`);
  assert.equal(card.tag, 'a');
  assert.equal(card.href, "https://example.test/O'Connor.jpg");
  assert.equal(card.rel, 'noopener noreferrer');
  assert.equal(card.target, '_blank');
  assert.match(card.attrs['aria-label'], /图片/);
  assert.equal(card.children[0].src, card.href);
  assert.equal(card.children[0].referrerPolicy, 'no-referrer');
  assert.equal(card.children[1].children[1].textContent, '<yesterday>');
  for (const val of ['file:///tmp/image.jpg', 'about:blank', 'not a url']) {
    const invalid = run(`mediaCard({type: "image", url: ${JSON.stringify(val)}})`);
    assert.equal(invalid.tag, 'div');
    assert.equal(invalid.href, undefined);
    assert.equal(invalid.children[0].textContent, '链接不可用');
    assert.equal(invalid.children[0].src, undefined);
  }
});

test('a slower previous media request cannot overwrite the selected page', async () => {
  let resolve, calls = 0;
  const { run, $ } = fixture(() => ++calls === 1 ? new Promise((r) => { resolve = r; }) : response({ items: [], totalPages: 2 }));
  const slow = run('loadMedia()');
  await run('currentMediaPage = 2; loadMedia()');
  resolve(response({ items: [{ type: 'image', url: 'https://example.test/old.jpg' }], totalPages: 5 }));
  await slow;
  assert.equal($('media-page').textContent, '2 / 2');
  assert.equal($('media-prev').disabled, false);
  assert.equal($('media-next').disabled, true);
  assert.equal($('media-grid').children[0].textContent, '暂无媒体资源');
});

test('filtering or failing to load logs does not leave old entries available to export', async () => {
  const log = { level: 'INFO', created_at: '2026-01-01', message: '<display as text>' };
  let resolve, calls = 0;
  const { run, $ } = fixture(() => {
    if (++calls === 1) return new Promise((r) => { resolve = r; });
    return calls === 2 ? response([log]) : response(null, false);
  });
  const slow = run('loadLogs()');
  await run('loadLogs()');
  assert.equal($('log-container').children[0].children[2].textContent, log.message);
  assert.equal($('logs-export').disabled, false);
  resolve(response([{}]));
  await slow;
  assert.equal($('log-container').children[0].children[2].textContent, log.message);
  await run('loadLogs()');
  assert.match($('log-container').children[0].textContent, /读取失败/);
  assert.equal($('logs-export').disabled, true);
});

test('failed, invalid and successful log clears are distinguishable', async () => {
  for (const result of [response({}, false), response({ error: 'rejected' }), response({ success: true })]) {
    const { run, $, notices } = fixture((url, init) => init.method === 'DELETE' ? result : response([]));
    await run('clearLogs()');
    assert.equal($('logs-clear').disabled, false);
    const body = await result.json();
    assert.equal(notices[0], body.success ? '日志已清理' : '未能确认日志已清理，请刷新查看。');
  }
});
