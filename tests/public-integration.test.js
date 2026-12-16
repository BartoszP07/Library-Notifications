const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const password = 'a sufficiently long test password';
for (const enabled of [true, false]) test(`public service reads upstream with authentication ${enabled ? 'enabled' : 'disabled'} and rejects private actions`, async () => {
    const expected = 'Basic ' + Buffer.from(`admin:${password}`).toString('base64');
    let value = 42;
    let occupancyReads = 0;
    let fail = false;
    const upstream = http.createServer((req, res) => {
        if ((enabled && req.headers.authorization !== expected) || (!enabled && req.headers.authorization)) { res.writeHead(401).end(); return; }
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/get-spaces') {
            occupancyReads++;
            setTimeout(() => {
                res.statusCode = fail ? 503 : 200;
                res.end(JSON.stringify({ data: { value }, notificationsEnabled: false }));
            }, 50);
        } else {
            res.end(JSON.stringify({ data: { value } }));
        }
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const probe = http.createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const child = spawn(process.execPath, ['public-app/server.js'], { env: { ...process.env, PUBLIC_PORT: String(port), PRIVATE_PORT: String(upstream.address().port), LIBRARY_ADMIN_PASSWORD: password, LIBRARY_AUTH_ENABLED: String(enabled) }, stdio: ['ignore','pipe','pipe'] });
    try {
        await Promise.race([new Promise(resolve => { child.stdout.on('data', chunk => { if (chunk.toString().includes('Public dashboard listening')) resolve(); }); }), once(child, 'exit').then(() => { throw new Error('Public service exited'); })]);
        let response;
        for (let i = 0; i < 40; i++) {
            response = await fetch(`http://127.0.0.1:${port}/api/get-spaces`);
            if (response.status === 200) break;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.equal(response.status, 200);
        const initialBody = await response.json();
        assert.equal(initialBody.data.value, 42);
        assert.equal(initialBody.notificationsEnabled, false);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const readPublic = async () => {
            const response = await fetch(`http://127.0.0.1:${port}/api/get-spaces`);
            assert.equal(response.status, 200);
            return (await response.json()).data.value;
        };
        value = 43;
        await new Promise(resolve => setTimeout(resolve, 5100));
        const refreshed = await Promise.all(Array.from({ length: 100 }, readPublic));
        assert.ok(refreshed.every(value => value === 43));
        assert.equal(occupancyReads, 2, 'Concurrent refreshes share one private-cache read');
        fail = true;
        await new Promise(resolve => setTimeout(resolve, 5100));
        const fallback = await Promise.all(Array.from({ length: 100 }, readPublic));
        assert.ok(fallback.every(value => value === 43), 'Failed upstream read preserves previous data');
        await Promise.all(Array.from({ length: 100 }, readPublic));
        assert.equal(occupancyReads, 3, 'Failure retries remain throttled');
        const page = await fetch(`http://127.0.0.1:${port}/`);
        const policy = page.headers.get('content-security-policy');
        assert.match(policy, /script-src 'self' 'nonce-[A-Za-z0-9+/]+'/);
        assert.doesNotMatch(policy, /script-src[^;]*'unsafe-inline'/);
        assert.equal(page.headers.get('cache-control'), 'no-store');
        const markup = await page.text();
        assert.match(markup, /id="press-btn"/);
        assert.match(markup, /id="refresh-forecast-btn"/);
        assert.match(markup, /id="telegram-status-badge"/);
        assert.doesNotMatch(markup, /id="notifications-toggle-btn"/);
        assert.doesNotMatch(markup, /id="floor-select"/);
        const nextPage = await fetch(`http://127.0.0.1:${port}/`);
        assert.notEqual(nextPage.headers.get('content-security-policy'), policy);
        const script = await fetch(`http://127.0.0.1:${port}/public.js`);
        assert.equal(script.headers.get('cache-control'), 'no-store');
        assert.equal((await fetch(`http://127.0.0.1:${port}/favicon.ico`)).status, 200);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/send-telegram-noti`, {method:'POST'})).status, 404);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/change-notifications-enabled`, {method:'POST'})).status, 404);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/get-updated-spaces`, {method:'POST'})).status, 404);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/calendar-periods`)).status, 404);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/calendar-periods`, {method:'POST'})).status, 404);
    } finally { child.kill(); await new Promise(resolve => upstream.close(resolve)); }
});
