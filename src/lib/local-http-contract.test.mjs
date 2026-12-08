import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { inspect } from 'node:util';
import { build } from 'esbuild';
import mime from 'mime';

const src = fileURLToPath(new URL('./', import.meta.url));
const built = await build({
    stdin: { contents: "export {default} from './server.ts'", resolveDir: src },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    plugins: [{name: 'local-server-fixtures', setup(b) {
        b.onLoad({ filter: /[/\\]lib[/\\](config|logger|util)\.ts$/ }, ({path}) => ({
            contents: path.endsWith('config.ts') ? 'export default {service:{urlPrefix:""},system:{requestBody:{},requestLog:true}}'
                : path.endsWith('util.ts') ? 'export default {timestamp:Date.now}'
                : 'const write=(...args)=>globalThis.__localHttpLogs.push(args); export default {error:write,debug:write,warn:write,info:write,success(){}}',
        }));
    }}],
});
const capturedLogs = globalThis.__localHttpLogs = [];
const fixture = { exports: {} };
const require = createRequire(import.meta.url);
new Function('require', 'module', 'exports', built.outputFiles[0].text)(
    name => name === 'mime' ? mime : require(name), fixture, fixture.exports,
);
const server = fixture.exports.default;
server.attachRoutes([{ get: {
    '/sync': () => ({healthy:true}),
    '/rows/:id': () => ({healthy:true}),
    '/dashboard/summary': () => ({healthy:true}),
    '/failure': () => { throw Error('private implementation detail'); },
    '/validation': req => req.validate('query.name'),
}, post: {'/body': req => req.body} }]);

test('local route, parser and server failures preserve HTTP semantics', async t => {
    const listener = server.app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    t.after(() => new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); }));
    const url = 'http://127.0.0.1:' + listener.address().port;
    for (const [path, status, code, options] of [
        ['/sync', 200, undefined],
        ['/missing', 404, -1002],
        ['/validation', 400, -2000],
        ['/failure', 500, -1000],
        ['/body', 400, -1000, {method:'POST', headers:{'content-type':'application/json'}, body:'{'}],
    ]) {
        const res = await fetch(url + path, options);
        const body = await res.json();
        assert.equal(res.status, status, path);
        assert.equal(body.code, code, path);
        if (path === '/sync') assert.equal(body.healthy, true);
        if (path === '/failure') assert.doesNotMatch(body.message, /private implementation detail/);
    }
});


test('local HTTP logs keep diagnostics without recording request data', async t => {
    const listener = server.app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    t.after(() => new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); }));
    const url = 'http://127.0.0.1:' + listener.address().port;
    capturedLogs.length = 0;
    for (const path of ['/rows/private-row?note=private-search', '/unknown-private-path?note=private-search',
        '/sync?tab=/dashboard', '/dashboard/summary']) {
        await (await fetch(url + path)).text();
    }
    await (await fetch(url + '/body', { method:'POST', headers:{'content-type':'application/json'}, body:'["private-draft",'})).text();
    const output = inspect(capturedLogs, { depth: 6 });
    assert.doesNotMatch(output, /private-row|private-search|unknown-private-path|private-draft/);
    assert.match(output, /GET \/rows\/:id/);
    assert.match(output, /GET \/sync/);
    assert.doesNotMatch(output, /GET \/dashboard/);
    assert.match(output, /400/);
});
