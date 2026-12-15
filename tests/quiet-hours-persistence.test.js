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
    DEFAULT_QUIET_HOURS,
    parseQuietHour,
    initSettingsTable,
    loadQuietHours,
    saveQuietHours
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

async function startPrivateServer({ tmpDir, dbPath, serverPort, uniPort }) {
    const serverScript = path.resolve(__dirname, "../server/server.js");
    const child = spawn(process.execPath, [serverScript], {
        cwd: tmpDir,
        env: {
            ...process.env,
            SERVER_PORT: String(serverPort),
            UNIVERSITY_API_URL: `http://127.0.0.1:${uniPort}/spaces`,
            LIBRARY_AUTH_ENABLED: "false",
            LIBRARY_ADMIN_PASSWORD: "",
            SERVER_TAILSCALE_IP: "",
            TELEGRAM_BOT_TOKEN: "",
            TELEGRAM_CHAT_ID: "",
            TELEGRAM_CHAT_ID_DEBUG: "",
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

test("parseQuietHour accepts valid 0..23 integers/digit strings and rejects invalid inputs", () => {
    assert.equal(parseQuietHour(0), 0);
    assert.equal(parseQuietHour(6), 6);
    assert.equal(parseQuietHour(23), 23);
    assert.equal(parseQuietHour("0"), 0);
    assert.equal(parseQuietHour("12"), 12);
    assert.equal(parseQuietHour(" 23 "), 23);

    for (const bad of ["", " ", null, undefined, false, true, -1, 24, 1.5, NaN, Infinity, "abc", "24", "-1", "1.5", {}]) {
        assert.equal(parseQuietHour(bad), null, `Expected null for ${String(bad)}`);
    }
});

test("loadQuietHours returns defaults on a fresh database", async () => {
    const db = await openMemoryDb();
    try {
        const loaded = await loadQuietHours(db);
        assert.deepEqual(loaded, DEFAULT_QUIET_HOURS);
    } finally {
        await db.close();
    }
});

test("saveQuietHours persists and overwrites normal, overnight, and disabled windows", async () => {
    const db = await openMemoryDb();
    try {
        assert.deepEqual(await saveQuietHours(db, 1, 8), { quiet_start_hour: 1, quiet_end_hour: 8 });
        assert.deepEqual(await loadQuietHours(db), { quiet_start_hour: 1, quiet_end_hour: 8 });

        assert.deepEqual(await saveQuietHours(db, 22, 7), { quiet_start_hour: 22, quiet_end_hour: 7 });
        assert.deepEqual(await loadQuietHours(db), { quiet_start_hour: 22, quiet_end_hour: 7 });

        assert.deepEqual(await saveQuietHours(db, 0, 0), { quiet_start_hour: 0, quiet_end_hour: 0 });
        assert.deepEqual(await loadQuietHours(db), { quiet_start_hour: 0, quiet_end_hour: 0 });

        assert.deepEqual(await saveQuietHours(db, 12, 12), { quiet_start_hour: 12, quiet_end_hour: 12 });
        assert.deepEqual(await loadQuietHours(db), { quiet_start_hour: 12, quiet_end_hour: 12 });
    } finally {
        await db.close();
    }
});

test("loadQuietHours falls back per key when a row is missing or corrupted", async () => {
    const db = await openMemoryDb();
    try {
        await db.run(`INSERT INTO app_settings (key, value) VALUES ('quiet_start_hour', '21')`);
        assert.deepEqual(await loadQuietHours(db), {
            quiet_start_hour: 21,
            quiet_end_hour: DEFAULT_QUIET_HOURS.quiet_end_hour
        });

        await db.run(`INSERT INTO app_settings (key, value) VALUES ('quiet_end_hour', 'not-a-number')`);
        assert.deepEqual(await loadQuietHours(db), {
            quiet_start_hour: 21,
            quiet_end_hour: DEFAULT_QUIET_HOURS.quiet_end_hour
        });

        await db.run(`UPDATE app_settings SET value = '25' WHERE key = 'quiet_start_hour'`);
        await db.run(`UPDATE app_settings SET value = '9' WHERE key = 'quiet_end_hour'`);
        assert.deepEqual(await loadQuietHours(db), {
            quiet_start_hour: DEFAULT_QUIET_HOURS.quiet_start_hour,
            quiet_end_hour: 9
        });
    } finally {
        await db.close();
    }
});

test("saveQuietHours rejects invalid inputs without modifying existing values", async () => {
    const db = await openMemoryDb();
    try {
        await saveQuietHours(db, 22, 6);
        await assert.rejects(() => saveQuietHours(db, 24, 6), RangeError);
        await assert.rejects(() => saveQuietHours(db, 22, ""), RangeError);
        await assert.rejects(() => saveQuietHours(db, -1, 6), RangeError);
        assert.deepEqual(await loadQuietHours(db), { quiet_start_hour: 22, quiet_end_hour: 6 });
    } finally {
        await db.close();
    }
});

test("quiet hours persist across server restarts including 0..0 disabled window", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lib-quiet-persist-"));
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

    const uniPort = mockUniversityApi.address().port;
    let activeChild = null;

    try {
        // Instance 1: verify initial defaults, reject bad inputs, save 22 -> 7
        const port1 = await getFreePort();
        activeChild = await startPrivateServer({ tmpDir, dbPath, serverPort: port1, uniPort });
        const base1 = `http://127.0.0.1:${port1}`;

        const initRes = await fetch(`${base1}/api/get-fetch-frequency`);
        assert.equal(initRes.status, 200);
        const initBody = await initRes.json();
        assert.equal(initBody.quiet_start_hour, 0);
        assert.equal(initBody.quiet_end_hour, 6);

        const badRangeRes = await fetch(`${base1}/api/change-quiet-hours`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ startHour: 24, endHour: 6 })
        });
        assert.equal(badRangeRes.status, 400);

        const badEmptyRes = await fetch(`${base1}/api/change-quiet-hours`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ startHour: "", endHour: 6 })
        });
        assert.equal(badEmptyRes.status, 400);

        const update1Res = await fetch(`${base1}/api/change-quiet-hours`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ startHour: 22, endHour: 7 })
        });
        assert.equal(update1Res.status, 200);
        const update1Body = await update1Res.json();
        assert.equal(update1Body.quiet_start_hour, 22);
        assert.equal(update1Body.quiet_end_hour, 7);

        await stopServer(activeChild);
        activeChild = null;

        // Instance 2: verify 22 -> 7 survived restart, then set disabled window 0 -> 0
        const port2 = await getFreePort();
        activeChild = await startPrivateServer({ tmpDir, dbPath, serverPort: port2, uniPort });
        const base2 = `http://127.0.0.1:${port2}`;

        const restart1Res = await fetch(`${base2}/api/get-fetch-frequency`);
        assert.equal(restart1Res.status, 200);
        const restart1Body = await restart1Res.json();
        assert.equal(restart1Body.quiet_start_hour, 22);
        assert.equal(restart1Body.quiet_end_hour, 7);

        const update2Res = await fetch(`${base2}/api/change-quiet-hours`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ startHour: 0, endHour: 0 })
        });
        assert.equal(update2Res.status, 200);
        const update2Body = await update2Res.json();
        assert.equal(update2Body.quiet_start_hour, 0);
        assert.equal(update2Body.quiet_end_hour, 0);

        await stopServer(activeChild);
        activeChild = null;

        // Instance 3: verify 0 -> 0 survived restart (zeros are not treated as falsy)
        const port3 = await getFreePort();
        activeChild = await startPrivateServer({ tmpDir, dbPath, serverPort: port3, uniPort });
        const base3 = `http://127.0.0.1:${port3}`;

        const restart2Res = await fetch(`${base3}/api/get-fetch-frequency`);
        assert.equal(restart2Res.status, 200);
        const restart2Body = await restart2Res.json();
        assert.equal(restart2Body.quiet_start_hour, 0);
        assert.equal(restart2Body.quiet_end_hour, 0);
    } finally {
        await stopServer(activeChild);
        await new Promise(resolve => mockUniversityApi.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
