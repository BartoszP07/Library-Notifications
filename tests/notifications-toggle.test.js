const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const sqlite3 = require("sqlite3");
const { open } = require("sqlite");
const {
    DEFAULT_NOTIFICATIONS_ENABLED,
    parseNotificationsEnabled,
    initSettingsTable,
    loadNotificationsEnabled,
    saveNotificationsEnabled
} = require("../server/settings-store");

async function openMemoryDb() {
    const db = await open({ filename: ":memory:", driver: sqlite3.Database });
    await initSettingsTable(db);
    return db;
}

async function getFreePort() {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    return port;
}

async function startPrivateServer({ tmpDir, dbPath, serverPort, uniPort, telegramPort }) {
    const serverScript = path.resolve(__dirname, "../server/server.js");
    const child = spawn(process.execPath, [serverScript], {
        cwd: tmpDir,
        env: {
            ...process.env,
            SERVER_PORT: String(serverPort),
            UNIVERSITY_API_URL: `http://127.0.0.1:${uniPort}/spaces`,
            TELEGRAM_API_BASE_URL: `http://127.0.0.1:${telegramPort}`,
            LIBRARY_AUTH_ENABLED: "false",
            LIBRARY_ADMIN_PASSWORD: "",
            SERVER_TAILSCALE_IP: "",
            TELEGRAM_BOT_TOKEN: "test-bot-token",
            TELEGRAM_CHAT_ID: "main-chat-123",
            TELEGRAM_CHAT_ID_DEBUG: "debug-chat-456",
            LIBRARY_DB_PATH: dbPath
        },
        stdio: ["ignore", "pipe", "pipe"]
    });

    let stderr = "";
    child.stderr.on("data", chunk => {
        stderr += chunk.toString();
    });

    await Promise.race([
        new Promise(resolve => {
            let stdout = "";
            child.stdout.on("data", chunk => {
                stdout += chunk.toString();
                if (stdout.includes(`Private dashboard on 127.0.0.1:${serverPort}`)) {
                    resolve();
                }
            });
        }),
        once(child, "exit").then(([code, signal]) => {
            throw new Error(`Private server exited early (code=${code}, signal=${signal}): ${stderr}`);
        })
    ]);

    return child;
}

async function stopServer(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
}

test("parseNotificationsEnabled parses booleans and canonical strings and rejects invalid values", () => {
    assert.equal(parseNotificationsEnabled(true), true);
    assert.equal(parseNotificationsEnabled(false), false);
    assert.equal(parseNotificationsEnabled("true"), true);
    assert.equal(parseNotificationsEnabled(" TRUE "), true);
    assert.equal(parseNotificationsEnabled("1"), true);
    assert.equal(parseNotificationsEnabled("false"), false);
    assert.equal(parseNotificationsEnabled(" FALSE "), false);
    assert.equal(parseNotificationsEnabled("0"), false);

    for (const bad of ["", " ", "yes", "no", 1, 0, null, undefined, {}]) {
        assert.equal(parseNotificationsEnabled(bad), null, `Expected null for ${String(bad)}`);
    }
});

test("loadNotificationsEnabled defaults to true and saveNotificationsEnabled persists changes", async () => {
    const db = await openMemoryDb();
    try {
        assert.equal(await loadNotificationsEnabled(db), DEFAULT_NOTIFICATIONS_ENABLED);
        assert.equal(await saveNotificationsEnabled(db, false), false);
        assert.equal(await loadNotificationsEnabled(db), false);
        assert.equal(await saveNotificationsEnabled(db, true), true);
        assert.equal(await loadNotificationsEnabled(db), true);

        await assert.rejects(() => saveNotificationsEnabled(db, "invalid"), RangeError);
        assert.equal(await loadNotificationsEnabled(db), true);
    } finally {
        await db.close();
    }
});

test("notification toggle sends pause/resume notices to selected chat, avoids duplicates, and persists across restarts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lib-noti-toggle-"));
    const dbPath = path.join(tmpDir, "test_history.db");

    const mockUniversityApi = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
            free: 1700,
            total: 1800,
            freePercentage: 94.4,
            usedPercentage: 5.6,
            usage: "low"
        }));
    });
    mockUniversityApi.listen(0, "127.0.0.1");
    await once(mockUniversityApi, "listening");

    const sentTelegramMessages = [];
    const mockTelegramApi = http.createServer((req, res) => {
        let body = "";
        req.on("data", chunk => {
            body += chunk.toString();
        });
        req.on("end", () => {
            sentTelegramMessages.push({
                url: req.url,
                body: JSON.parse(body || "{}")
            });
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: true, result: { message_id: sentTelegramMessages.length } }));
        });
    });
    mockTelegramApi.listen(0, "127.0.0.1");
    await once(mockTelegramApi, "listening");

    const uniPort = mockUniversityApi.address().port;
    const telegramPort = mockTelegramApi.address().port;
    let activeChild = null;

    try {
        const port1 = await getFreePort();
        activeChild = await startPrivateServer({ tmpDir, dbPath, serverPort: port1, uniPort, telegramPort });
        const base1 = `http://127.0.0.1:${port1}`;

        const freqRes = await fetch(`${base1}/api/get-fetch-frequency`);
        assert.equal(freqRes.status, 200);
        const freqBody = await freqRes.json();
        assert.equal(freqBody.notifications_enabled, true);

        let spacesRes;
        for (let i = 0; i < 40; i++) {
            spacesRes = await fetch(`${base1}/api/get-spaces`);
            if (spacesRes.status === 200) break;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.equal(spacesRes.status, 200);
        const spacesBody = await spacesRes.json();
        assert.equal(spacesBody.notificationsEnabled, true);

        const badRes = await fetch(`${base1}/api/change-notifications-enabled`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: "no" })
        });
        assert.equal(badRes.status, 400);

        const targetRes = await fetch(`${base1}/api/change-telegram-target`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ target: "debug" })
        });
        assert.equal(targetRes.status, 200);

        const disableRes = await fetch(`${base1}/api/change-notifications-enabled`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: false })
        });
        assert.equal(disableRes.status, 200);
        const disableBody = await disableRes.json();
        assert.equal(disableBody.notifications_enabled, false);
        assert.equal(disableBody.noticeSent, true);
        assert.equal(disableBody.noticeTarget, "debug");
        assert.equal(sentTelegramMessages.length, 1);
        assert.equal(sentTelegramMessages[0].body.chat_id, "debug-chat-456");
        assert.match(sentTelegramMessages[0].body.text, /library\.bartoszp\.dev/);

        const duplicateDisableRes = await fetch(`${base1}/api/change-notifications-enabled`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: false })
        });
        assert.equal(duplicateDisableRes.status, 200);
        const duplicateBody = await duplicateDisableRes.json();
        assert.equal(duplicateBody.noticeSent, false);
        assert.equal(sentTelegramMessages.length, 1);

        await stopServer(activeChild);
        activeChild = null;

        const port2 = await getFreePort();
        activeChild = await startPrivateServer({ tmpDir, dbPath, serverPort: port2, uniPort, telegramPort });
        const base2 = `http://127.0.0.1:${port2}`;

        const restartFreq = await (await fetch(`${base2}/api/get-fetch-frequency`)).json();
        assert.equal(restartFreq.notifications_enabled, false);

        let restartSpacesRes;
        for (let i = 0; i < 40; i++) {
            restartSpacesRes = await fetch(`${base2}/api/get-spaces`);
            if (restartSpacesRes.status === 200) break;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.equal(restartSpacesRes.status, 200);
        const restartSpacesBody = await restartSpacesRes.json();
        assert.equal(restartSpacesBody.notificationsEnabled, false);

        const enableRes = await fetch(`${base2}/api/change-notifications-enabled`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: true })
        });
        assert.equal(enableRes.status, 200);
        const enableBody = await enableRes.json();
        assert.equal(enableBody.notifications_enabled, true);
        assert.equal(enableBody.noticeSent, true);
        assert.equal(enableBody.noticeTarget, "main");
        assert.equal(sentTelegramMessages.length, 2);
        assert.equal(sentTelegramMessages[1].body.chat_id, "main-chat-123");
        assert.match(sentTelegramMessages[1].body.text, /back on/i);
    } finally {
        await stopServer(activeChild);
        await new Promise(resolve => mockUniversityApi.close(resolve));
        await new Promise(resolve => mockTelegramApi.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
