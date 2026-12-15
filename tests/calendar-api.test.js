const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { DEFAULT_DURHAM_PERIODS } = require("../server/calendar-periods");

async function getFreePort() {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    return port;
}

test("private server exposes calendar period CRUD and regime-aware forecast", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lib-cal-api-"));
    const dbPath = path.join(tmpDir, "test_history.db");
    const serverScript = path.resolve(__dirname, "../server/server.js");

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

    const serverPort = await getFreePort();
    const uniPort = mockUniversityApi.address().port;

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

    try {
        await Promise.race([
            new Promise(resolve => {
                child.stdout.on("data", chunk => {
                    if (chunk.toString().includes(`Private dashboard on 127.0.0.1:${serverPort}`)) {
                        resolve();
                    }
                });
            }),
            once(child, "exit").then(code => {
                throw new Error(`Private server exited early with code ${code}`);
            })
        ]);

        const baseUrl = `http://127.0.0.1:${serverPort}`;

        let listRes;
        for (let i = 0; i < 40; i++) {
            listRes = await fetch(`${baseUrl}/api/calendar-periods`);
            if (listRes.status === 200) break;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.equal(listRes.status, 200);
        const listBody = await listRes.json();
        assert.equal(listBody.periods.length, DEFAULT_DURHAM_PERIODS.length);
        assert.ok(listBody.activePeriod);
        assert.deepEqual(listBody.regimes, ["term", "vacation", "exams", "closed"]);

        const badCreate = await fetch(`${baseUrl}/api/calendar-periods`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Invalid",
                regime: "vacation",
                startDate: "2027-02-10",
                endDate: "2027-02-01"
            })
        });
        assert.equal(badCreate.status, 400);

        const goodCreate = await fetch(`${baseUrl}/api/calendar-periods`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Reading Week Test",
                regime: "vacation",
                startDate: "2027-02-15",
                endDate: "2027-02-19"
            })
        });
        assert.equal(goodCreate.status, 201);
        const createdBody = await goodCreate.json();
        assert.equal(createdBody.period.name, "Reading Week Test");
        const createdId = createdBody.period.id;

        const goodUpdate = await fetch(`${baseUrl}/api/calendar-periods/${createdId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Updated Reading Week",
                regime: "exams",
                startDate: "2027-02-15",
                endDate: "2027-02-21"
            })
        });
        assert.equal(goodUpdate.status, 200);
        const updatedBody = await goodUpdate.json();
        assert.equal(updatedBody.period.name, "Updated Reading Week");
        assert.equal(updatedBody.period.regime, "exams");

        const missingUpdate = await fetch(`${baseUrl}/api/calendar-periods/999999`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Missing",
                regime: "term",
                startDate: "2027-02-15",
                endDate: "2027-02-21"
            })
        });
        assert.equal(missingUpdate.status, 404);

        const goodDelete = await fetch(`${baseUrl}/api/calendar-periods/${createdId}`, {
            method: "DELETE"
        });
        assert.equal(goodDelete.status, 200);
        const deletedBody = await goodDelete.json();
        assert.equal(deletedBody.deletedId, createdId);

        const secondDelete = await fetch(`${baseUrl}/api/calendar-periods/${createdId}`, {
            method: "DELETE"
        });
        assert.equal(secondDelete.status, 404);

        const forecastRes = await fetch(`${baseUrl}/api/forecast`);
        assert.equal(forecastRes.status, 200);
        const forecastBody = await forecastRes.json();
        assert.ok(forecastBody.data);
        assert.ok(forecastBody.data.period);
        assert.ok(typeof forecastBody.data.basis === "string");
        assert.ok(typeof forecastBody.data.basisSummary === "string");
        assert.ok(forecastBody.data.adjustment);
        assert.equal(forecastBody.data.hours.length, 24);
    } finally {
        child.kill();
        await new Promise(resolve => mockUniversityApi.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
