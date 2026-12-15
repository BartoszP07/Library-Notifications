const { test } = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3");
const { open } = require("sqlite");
const {
    DEFAULT_DURHAM_PERIODS,
    CalendarValidationError,
    getUkDateParts,
    parseSqliteTimestampToUk,
    isValidIsoDate,
    daysBetweenIsoDates,
    validatePeriodInput,
    resolvePeriodForDate,
    initCalendarTables,
    listPeriods,
    createPeriod,
    updatePeriod,
    deletePeriod
} = require("../server/calendar-periods");

async function openMemoryDb() {
    return open({ filename: ":memory:", driver: sqlite3.Database });
}

test("UK timezone helpers handle GMT and BST midnight crossover", () => {
    const winter = parseSqliteTimestampToUk("2026-12-15 13:00:06");
    assert.deepEqual(winter, { dateStr: "2026-12-15", dayOfWeek: 2, hourOfDay: 13 });

    const summerCrossover = parseSqliteTimestampToUk("2026-07-15 23:30:00");
    assert.deepEqual(summerCrossover, { dateStr: "2026-07-16", dayOfWeek: 4, hourOfDay: 0 });

    const isoParts = getUkDateParts(new Date("2026-08-01T23:15:00Z"));
    assert.deepEqual(isoParts, { dateStr: "2026-08-02", dayOfWeek: 0, hourOfDay: 0 });

    assert.equal(parseSqliteTimestampToUk("not-a-timestamp"), null);
    assert.equal(parseSqliteTimestampToUk(null), null);
});

test("date validation and period input validation reject bad inputs", () => {
    assert.equal(isValidIsoDate("2026-12-15"), true);
    assert.equal(isValidIsoDate("2024-02-29"), true);
    assert.equal(isValidIsoDate("2026-02-30"), false);
    assert.equal(isValidIsoDate("2026-13-01"), false);
    assert.equal(isValidIsoDate("15-12-2026"), false);

    assert.equal(daysBetweenIsoDates("2026-12-12", "2026-12-15"), 3);

    assert.equal(
        validatePeriodInput({
            name: "  Reading Week  ",
            regime: "vacation",
            startDate: "2026-11-02",
            endDate: "2026-11-08"
        }).ok,
        true
    );
    assert.equal(
        validatePeriodInput({
            name: "Bad Dates",
            regime: "term",
            startDate: "2026-12-15",
            endDate: "2026-12-10"
        }).ok,
        false
    );
    assert.equal(
        validatePeriodInput({
            name: "",
            regime: "term",
            startDate: "2026-12-10",
            endDate: "2026-12-15"
        }).ok,
        false
    );
    assert.equal(
        validatePeriodInput({
            name: "Unknown regime",
            regime: "reading",
            startDate: "2026-12-10",
            endDate: "2026-12-15"
        }).ok,
        false
    );
});

test("initCalendarTables seeds Durham defaults once and never re-seeds after user deletion", async () => {
    const db = await openMemoryDb();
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
        const seeded = await listPeriods(db);
        assert.equal(seeded.length, DEFAULT_DURHAM_PERIODS.length);

        const idx = await db.get(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_occupancy_timestamp'`
        );
        assert.equal(idx.name, "idx_occupancy_timestamp");

        for (const p of seeded) {
            await deletePeriod(db, p.id);
        }
        assert.equal((await listPeriods(db)).length, 0);

        await initCalendarTables(db);
        assert.equal((await listPeriods(db)).length, 0);
    } finally {
        await db.close();
    }
});

test("resolvePeriodForDate enforces priority on overlapping periods and defaults to term", async () => {
    const db = await openMemoryDb();
    try {
        await initCalendarTables(db);
        const periods = await listPeriods(db);

        const christmas = resolvePeriodForDate("2026-12-25", periods);
        assert.equal(christmas.regime, "closed");
        assert.equal(christmas.name, "Christmas Closure 2026");
        assert.equal(christmas.isDefault, false);

        const winterBreak = resolvePeriodForDate("2026-12-15", periods);
        assert.equal(winterBreak.regime, "vacation");
        assert.equal(winterBreak.name, "Winter Break 2026–27");

        const epiphanyStart = resolvePeriodForDate("2027-01-11", periods);
        assert.equal(epiphanyStart.regime, "term");
        assert.equal(epiphanyStart.name, "Epiphany Term 2027");

        const examDay = resolvePeriodForDate("2027-05-15", periods);
        assert.equal(examDay.regime, "exams");
        assert.equal(examDay.name, "Main Exam Period 2027");

        const unconfigured = resolvePeriodForDate("2030-03-01", periods);
        assert.equal(unconfigured.regime, "term");
        assert.equal(unconfigured.isDefault, true);
        assert.equal(unconfigured.name, null);

        // Same regime overlap favors narrower span, then higher ID
        const overlapSameRegime = resolvePeriodForDate("2026-11-10", [
            { id: 1, name: "Wide Term", regime: "term", startDate: "2026-10-01", endDate: "2026-12-15" },
            { id: 2, name: "Short Term", regime: "term", startDate: "2026-11-09", endDate: "2026-11-13" }
        ]);
        assert.equal(overlapSameRegime.name, "Short Term");
    } finally {
        await db.close();
    }
});

test("CRUD operations create, update, delete and report errors properly", async () => {
    const db = await openMemoryDb();
    try {
        await initCalendarTables(db);

        const created = await createPeriod(db, {
            name: "Spring Bank Holiday",
            regime: "closed",
            startDate: "2027-05-31",
            endDate: "2027-05-31"
        });
        assert.equal(created.name, "Spring Bank Holiday");
        assert.equal(created.regime, "closed");

        const updated = await updatePeriod(db, created.id, {
            name: "Spring Holiday",
            regime: "vacation",
            startDate: "2027-05-30",
            endDate: "2027-05-31"
        });
        assert.equal(updated.name, "Spring Holiday");
        assert.equal(updated.regime, "vacation");
        assert.equal(updated.startDate, "2027-05-30");

        assert.equal(
            await updatePeriod(db, 999999, {
                name: "Missing",
                regime: "term",
                startDate: "2027-05-30",
                endDate: "2027-05-31"
            }),
            null
        );

        await assert.rejects(
            () => createPeriod(db, { name: "Invalid", regime: "term", startDate: "2027-06-05", endDate: "2027-06-01" }),
            CalendarValidationError
        );
        await assert.rejects(() => deletePeriod(db, "abc"), CalendarValidationError);

        assert.equal(await deletePeriod(db, created.id), true);
        assert.equal(await deletePeriod(db, created.id), false);
    } finally {
        await db.close();
    }
});
