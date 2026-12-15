const { test } = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3");
const { open } = require("sqlite");
const { initCalendarTables, listPeriods } = require("../server/calendar-periods");
const { buildForecastFromRows, computeForecast, formatTimeBlocks } = require("../server/forecast-engine");

const DEFAULT_USAGE = { lowMax: 600, highMin: 1100 };

function makeDayRows(dateStr, hourlyOccupiedMap, totalSpaces = 1800) {
    const rows = [];
    for (let hour = 0; hour < 24; hour++) {
        const occ = hourlyOccupiedMap[hour] ?? 0;
        const hh = String(hour).padStart(2, "0");
        rows.push({
            timestamp: `${dateStr} ${hh}:00:05`,
            freeSpaces: Math.max(0, totalSpaces - occ),
            totalSpaces
        });
    }
    return rows;
}

function makeTermDay(dateStr, peak = 1400) {
    return makeDayRows(dateStr, {
        8: 40,
        9: 200,
        10: 500,
        11: 900,
        12: 1100,
        13: 1200,
        14: peak,
        15: peak,
        16: 1300,
        17: 1000,
        18: 700,
        19: 500,
        20: 400,
        21: 300,
        22: 200,
        23: 100
    });
}

function makeVacationDay(dateStr, peak = 189) {
    return makeDayRows(dateStr, {
        9: 10,
        10: 48,
        11: 85,
        12: 117,
        13: 141,
        14: 164,
        15: 174,
        16: peak,
        17: 165,
        18: 116,
        19: 76,
        20: 0,
        21: 0,
        22: 0,
        23: 0
    });
}

async function getDefaultPeriods() {
    const db = await open({ filename: ":memory:", driver: sqlite3.Database });
    try {
        await initCalendarTables(db);
        return await listPeriods(db);
    } finally {
        await db.close();
    }
}

test("winter break cold-start fallback uses vacation weekday instead of term Tuesdays", async () => {
    const periods = await getDefaultPeriods();
    const rows = [
        ...makeTermDay("2026-11-17", 1400),
        ...makeTermDay("2026-11-24", 1450),
        ...makeTermDay("2026-12-01", 1550),
        ...makeTermDay("2026-12-08", 1380),
        ...makeVacationDay("2026-12-14", 189) // Monday vacation day
    ];

    const forecast = buildForecastFromRows(rows, periods, {
        now: new Date("2026-12-15T08:00:00Z"),
        usageConfig: DEFAULT_USAGE,
        capacity: 1800
    });

    assert.equal(forecast.period.name, "Winter Break 2026–27");
    assert.equal(forecast.period.regime, "vacation");
    assert.equal(forecast.basis, "regime_bucket");
    assert.equal(forecast.hours[16].averagePeople, 189);
    assert.equal(forecast.hours[20].averagePeople, 0);
    assert.equal(forecast.hours[23].averagePeople, 0);
    assert.equal(forecast.peakWindows, "None");
    assert.equal(forecast.quietWindows, "All day");
});

test("Epiphany Term Day 1 switches back to term Mondays and ignores winter break", async () => {
    const periods = await getDefaultPeriods();
    const rows = [
        ...makeTermDay("2026-11-30", 1500), // Term Monday
        ...makeTermDay("2026-12-07", 1520), // Term Monday
        ...makeVacationDay("2026-12-14", 180),
        ...makeVacationDay("2026-12-21", 90),
        ...makeVacationDay("2027-01-04", 140),
        ...makeVacationDay("2027-01-08", 150),
        ...makeVacationDay("2027-01-09", 110),
        ...makeVacationDay("2027-01-10", 120)
    ];

    const forecast = buildForecastFromRows(rows, periods, {
        now: new Date("2027-01-11T08:00:00Z"), // Monday Day 1 of Epiphany Term
        usageConfig: DEFAULT_USAGE,
        capacity: 1800
    });

    assert.equal(forecast.period.name, "Epiphany Term 2027");
    assert.equal(forecast.period.regime, "term");
    assert.equal(forecast.basis, "regime_weekday");
    assert.equal(forecast.adjustment.applied, false);
    assert.ok(forecast.hours[14].averagePeople >= 1450);
});

test("Christmas closure short-circuits to closed forecast", async () => {
    const periods = await getDefaultPeriods();
    const rows = [...makeVacationDay("2026-12-21", 100)];

    const forecast = buildForecastFromRows(rows, periods, {
        now: new Date("2026-12-25T08:00:00Z"),
        usageConfig: DEFAULT_USAGE,
        capacity: 1800
    });

    assert.equal(forecast.isClosed, true);
    assert.equal(forecast.basis, "closed");
    assert.equal(forecast.period.name, "Christmas Closure 2026");
    assert.equal(forecast.quietWindows, "None");
    assert.equal(forecast.peakWindows, "None");
    assert.ok(forecast.hours.every(h => h.averagePeople === 0 && h.tier === "closed"));
});

test("Day 1 of first break with zero vacation history returns no_regime_history", async () => {
    const periods = await getDefaultPeriods();
    const rows = [
        ...makeTermDay("2026-12-05", 800),
        ...makeTermDay("2026-12-11", 500)
    ];

    const forecast = buildForecastFromRows(rows, periods, {
        now: new Date("2026-12-12T08:00:00Z"), // First day of Winter Break
        usageConfig: DEFAULT_USAGE,
        capacity: 1800
    });

    assert.equal(forecast.period.regime, "vacation");
    assert.equal(forecast.basis, "no_regime_history");
    assert.equal(forecast.availableHours, 0);
    assert.match(forecast.basisSummary, /Winter Break 2026–27 just started/);
});

test("today partial rows are excluded and newer matching weekdays carry higher weight", async () => {
    const periods = await getDefaultPeriods();
    // Two prior Tuesdays: older (Nov 17) had 400 at 14:00, newer (Dec 1) had 1200 at 14:00
    // Expected weighted mean with decay 0.75: (1200 * 1 + 400 * 0.75) / 1.75 = 1500 / 1.75 = 857
    const rows = [
        ...makeDayRows("2026-11-17", { 14: 400 }),
        ...makeDayRows("2026-12-01", { 14: 1200 }),
        // Partial reading already saved today (Dec 8) should NOT affect Dec 8's forecast
        ...makeDayRows("2026-12-08", { 14: 50 })
    ];

    const forecast = buildForecastFromRows(rows, periods, {
        now: new Date("2026-12-08T15:00:00Z"),
        usageConfig: DEFAULT_USAGE,
        capacity: 1800
    });

    assert.equal(forecast.basis, "regime_weekday");
    assert.equal(forecast.sampleDays, 2);
    assert.equal(forecast.hours[14].averagePeople, 857);
});

test("within-regime shift safety net adjusts for unconfigured break after multiple low days, not single anomaly", async () => {
    const periods = [
        { id: 1, name: "Always Term", regime: "term", startDate: "2026-10-01", endDate: "2026-12-31" }
    ];
    const baselineRows = [
        ...makeTermDay("2026-11-09", 1200),
        ...makeTermDay("2026-11-10", 1200),
        ...makeTermDay("2026-11-11", 1200),
        ...makeTermDay("2026-11-16", 1200),
        ...makeTermDay("2026-11-17", 1200),
        ...makeTermDay("2026-11-18", 1200),
        ...makeTermDay("2026-11-23", 1200),
        ...makeTermDay("2026-11-24", 1200),
        ...makeTermDay("2026-11-25", 1200)
    ];

    // Single low day should NOT trigger shift adjustment
    const singleAnomaly = buildForecastFromRows(
        [...baselineRows, ...makeVacationDay("2026-11-30", 120)],
        periods,
        { now: new Date("2026-12-01T08:00:00Z"), usageConfig: DEFAULT_USAGE, capacity: 1800 }
    );
    assert.equal(singleAnomaly.adjustment.applied, false);

    // Three consecutive low days (~10% of normal) SHOULD trigger downward adjustment
    const multiDayShift = buildForecastFromRows(
        [
            ...baselineRows,
            ...makeTermDay("2026-11-12", 1200),
            ...makeTermDay("2026-11-19", 1200),
            ...makeTermDay("2026-11-26", 1200),
            ...makeVacationDay("2026-11-30", 120),
            ...makeVacationDay("2026-12-01", 120),
            ...makeVacationDay("2026-12-02", 120)
        ],
        periods,
        { now: new Date("2026-12-03T08:00:00Z"), usageConfig: DEFAULT_USAGE, capacity: 1800 }
    );
    assert.equal(multiDayShift.adjustment.applied, true);
    assert.equal(multiDayShift.adjustment.direction, "down");
    assert.ok(multiDayShift.adjustment.factor <= 0.25);
    assert.ok(multiDayShift.hours[14].averagePeople < 400);
    assert.match(multiDayShift.basisSummary, /Adjusted down/);
});

test("computeForecast queries SQLite database cleanly", async () => {
    const db = await open({ filename: ":memory:", driver: sqlite3.Database });
    try {
        await db.exec(`
            CREATE TABLE occupancy (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                dayOfWeek INTEGER,
                hourOfDay INTEGER,
                freeSpaces INTEGER,
                totalSpaces INTEGER
            )
        `);
        await initCalendarTables(db);
        for (const row of makeVacationDay("2026-12-14", 189)) {
            await db.run(
                `INSERT INTO occupancy (timestamp, dayOfWeek, hourOfDay, freeSpaces, totalSpaces)
                 VALUES (?, 1, 0, ?, ?)`,
                [row.timestamp, row.freeSpaces, row.totalSpaces]
            );
        }

        const forecast = await computeForecast(db, {
            now: new Date("2026-12-15T13:00:00Z"),
            usageConfig: DEFAULT_USAGE,
            capacity: 1800
        });
        assert.equal(forecast.period.name, "Winter Break 2026–27");
        assert.equal(forecast.basis, "regime_bucket");
        assert.equal(forecast.hours[16].averagePeople, 189);
        assert.equal(formatTimeBlocks([{ hour: 0 }, { hour: 23 }]), "12 AM - 1 AM, 11 PM - 12 AM");
    } finally {
        await db.close();
    }
});
