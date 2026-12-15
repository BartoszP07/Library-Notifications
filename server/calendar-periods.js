const TIME_ZONE = "Europe/London";
const VALID_REGIMES = ["term", "vacation", "exams", "closed"];
const REGIME_LABELS = {
    term: "Term time",
    vacation: "Vacation / break",
    exams: "Exam period",
    closed: "Library closed"
};
const REGIME_PRIORITY = {
    closed: 4,
    exams: 3,
    vacation: 2,
    term: 1
};

const DEFAULT_DURHAM_PERIODS = [
    { name: "Michaelmas Term 2026", regime: "term", startDate: "2026-10-05", endDate: "2026-12-11" },
    { name: "Winter Break 2026–27", regime: "vacation", startDate: "2026-12-12", endDate: "2027-01-10" },
    { name: "Christmas Closure 2026", regime: "closed", startDate: "2026-12-24", endDate: "2027-01-01" },
    { name: "Epiphany Term 2027", regime: "term", startDate: "2027-01-11", endDate: "2027-03-19" },
    { name: "Easter Break 2027", regime: "vacation", startDate: "2027-03-20", endDate: "2027-04-25" },
    { name: "Easter Term 2027", regime: "term", startDate: "2027-04-26", endDate: "2027-06-25" },
    { name: "Main Exam Period 2027", regime: "exams", startDate: "2027-05-03", endDate: "2027-06-11" },
    { name: "Summer Vacation 2027", regime: "vacation", startDate: "2027-06-26", endDate: "2027-09-26" },
    { name: "Michaelmas Term 2027", regime: "term", startDate: "2027-10-04", endDate: "2027-12-10" },
    { name: "Winter Break 2027–28", regime: "vacation", startDate: "2027-12-11", endDate: "2028-01-09" },
    { name: "Christmas Closure 2027", regime: "closed", startDate: "2027-12-24", endDate: "2028-01-01" },
    { name: "Epiphany Term 2028", regime: "term", startDate: "2028-01-10", endDate: "2028-03-17" },
    { name: "Easter Break 2028", regime: "vacation", startDate: "2028-03-18", endDate: "2028-04-23" },
    { name: "Easter Term 2028", regime: "term", startDate: "2028-04-24", endDate: "2028-06-23" },
    { name: "Main Exam Period 2028", regime: "exams", startDate: "2028-05-01", endDate: "2028-06-09" },
    { name: "Summer Vacation 2028", regime: "vacation", startDate: "2028-06-24", endDate: "2028-09-24" }
];

const UK_PARTS_FORMATTER = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    weekday: "short"
});

const WEEKDAY_INDEX = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6
};

class CalendarValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = "CalendarValidationError";
        this.statusCode = 400;
    }
}

function getUkDateParts(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) {
        throw new Error("Invalid date supplied to getUkDateParts");
    }

    const parts = {};
    for (const part of UK_PARTS_FORMATTER.formatToParts(d)) {
        if (part.type !== "literal") {
            parts[part.type] = part.value;
        }
    }

    const rawHour = Number(parts.hour);
    const hourOfDay = rawHour === 24 ? 0 : rawHour;
    const dayOfWeek = WEEKDAY_INDEX[parts.weekday];
    if (dayOfWeek === undefined || !Number.isInteger(hourOfDay)) {
        throw new Error("Failed to format UK date parts");
    }

    return {
        dateStr: `${parts.year}-${parts.month}-${parts.day}`,
        dayOfWeek,
        hourOfDay
    };
}

function parseSqliteTimestampToUk(timestamp) {
    if (timestamp === null || timestamp === undefined) {
        return null;
    }
    const raw = String(timestamp).trim();
    if (!raw) {
        return null;
    }

    let normalized = raw;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
        normalized = raw.replace(" ", "T") + "Z";
    } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
        normalized = raw + "Z";
    }

    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) {
        return null;
    }
    return getUkDateParts(parsed);
}

function isValidIsoDate(dateStr) {
    if (typeof dateStr !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return false;
    }
    const [year, month, day] = dateStr.split("-").map(Number);
    const check = new Date(Date.UTC(year, month - 1, day));
    return (
        check.getUTCFullYear() === year &&
        check.getUTCMonth() + 1 === month &&
        check.getUTCDate() === day
    );
}

function daysBetweenIsoDates(startDate, endDate) {
    if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate)) {
        return NaN;
    }
    const [sy, sm, sd] = startDate.split("-").map(Number);
    const [ey, em, ed] = endDate.split("-").map(Number);
    const startUtc = Date.UTC(sy, sm - 1, sd);
    const endUtc = Date.UTC(ey, em - 1, ed);
    return Math.round((endUtc - startUtc) / 86400000);
}

function validatePeriodInput(input) {
    if (!input || typeof input !== "object") {
        return { ok: false, error: "Invalid period payload." };
    }

    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 80) {
        return { ok: false, error: "Period name must be between 1 and 80 characters." };
    }

    const regime = typeof input.regime === "string" ? input.regime.trim() : "";
    if (!VALID_REGIMES.includes(regime)) {
        return { ok: false, error: `Regime must be one of: ${VALID_REGIMES.join(", ")}.` };
    }

    const startDate = typeof input.startDate === "string" ? input.startDate.trim() : "";
    const endDate = typeof input.endDate === "string" ? input.endDate.trim() : "";
    if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate)) {
        return { ok: false, error: "Start and end dates must be valid YYYY-MM-DD dates." };
    }

    if (startDate > endDate) {
        return { ok: false, error: "End date must be on or after start date." };
    }

    return {
        ok: true,
        value: { name, regime, startDate, endDate }
    };
}

function resolvePeriodForDate(dateStr, periods = []) {
    const matching = (Array.isArray(periods) ? periods : []).filter(
        period =>
            period &&
            typeof period.startDate === "string" &&
            typeof period.endDate === "string" &&
            period.startDate <= dateStr &&
            dateStr <= period.endDate
    );

    if (matching.length === 0) {
        return {
            id: null,
            name: null,
            regime: "term",
            regimeLabel: REGIME_LABELS.term,
            startDate: null,
            endDate: null,
            isDefault: true
        };
    }

    const sorted = [...matching].sort((a, b) => {
        const priorityDiff = (REGIME_PRIORITY[b.regime] || 0) - (REGIME_PRIORITY[a.regime] || 0);
        if (priorityDiff !== 0) return priorityDiff;

        const spanA = daysBetweenIsoDates(a.startDate, a.endDate);
        const spanB = daysBetweenIsoDates(b.startDate, b.endDate);
        const safeSpanA = Number.isFinite(spanA) ? spanA : Number.MAX_SAFE_INTEGER;
        const safeSpanB = Number.isFinite(spanB) ? spanB : Number.MAX_SAFE_INTEGER;
        if (safeSpanA !== safeSpanB) return safeSpanA - safeSpanB;

        return (Number(b.id) || 0) - (Number(a.id) || 0);
    });

    const winner = sorted[0];
    return {
        id: winner.id ?? null,
        name: winner.name,
        regime: winner.regime,
        regimeLabel: REGIME_LABELS[winner.regime] || winner.regime,
        startDate: winner.startDate,
        endDate: winner.endDate,
        isDefault: false
    };
}

async function initCalendarTables(db) {
    await db.exec(`
        CREATE TABLE IF NOT EXISTS calendar_periods (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            regime TEXT NOT NULL CHECK (regime IN ('term', 'vacation', 'exams', 'closed')),
            startDate TEXT NOT NULL,
            endDate TEXT NOT NULL,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS calendar_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_calendar_periods_dates
            ON calendar_periods(startDate, endDate);
    `);

    const occupancyTable = await db.get(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'occupancy'`
    );
    if (occupancyTable) {
        await db.exec(
            `CREATE INDEX IF NOT EXISTS idx_occupancy_timestamp ON occupancy(timestamp)`
        );
    }

    const seededMeta = await db.get(
        `SELECT value FROM calendar_meta WHERE key = 'seeded_default_periods'`
    );
    if (seededMeta) {
        return;
    }

    const existingCount = await db.get(`SELECT COUNT(*) as c FROM calendar_periods`);
    await db.exec("BEGIN");
    try {
        if ((existingCount?.c ?? 0) === 0) {
            for (const period of DEFAULT_DURHAM_PERIODS) {
                await db.run(
                    `INSERT INTO calendar_periods (name, regime, startDate, endDate)
                     VALUES (?, ?, ?, ?)`,
                    [period.name, period.regime, period.startDate, period.endDate]
                );
            }
        }
        await db.run(
            `INSERT OR IGNORE INTO calendar_meta (key, value) VALUES ('seeded_default_periods', '1')`
        );
        await db.exec("COMMIT");
    } catch (error) {
        await db.exec("ROLLBACK").catch(() => {});
        throw error;
    }
}

async function listPeriods(db) {
    return db.all(
        `SELECT id, name, regime, startDate, endDate, createdAt
         FROM calendar_periods
         ORDER BY startDate ASC, endDate ASC, id ASC`
    );
}

async function createPeriod(db, input) {
    const validation = validatePeriodInput(input);
    if (!validation.ok) {
        throw new CalendarValidationError(validation.error);
    }
    const { name, regime, startDate, endDate } = validation.value;
    const result = await db.run(
        `INSERT INTO calendar_periods (name, regime, startDate, endDate)
         VALUES (?, ?, ?, ?)`,
        [name, regime, startDate, endDate]
    );
    return db.get(
        `SELECT id, name, regime, startDate, endDate, createdAt
         FROM calendar_periods WHERE id = ?`,
        [result.lastID]
    );
}

function parsePositiveId(id) {
    const num = Number(id);
    if (!Number.isInteger(num) || num <= 0) {
        throw new CalendarValidationError("Invalid period ID.");
    }
    return num;
}

async function updatePeriod(db, id, input) {
    const periodId = parsePositiveId(id);
    const validation = validatePeriodInput(input);
    if (!validation.ok) {
        throw new CalendarValidationError(validation.error);
    }
    const { name, regime, startDate, endDate } = validation.value;
    const result = await db.run(
        `UPDATE calendar_periods
         SET name = ?, regime = ?, startDate = ?, endDate = ?
         WHERE id = ?`,
        [name, regime, startDate, endDate, periodId]
    );
    if (result.changes === 0) {
        return null;
    }
    return db.get(
        `SELECT id, name, regime, startDate, endDate, createdAt
         FROM calendar_periods WHERE id = ?`,
        [periodId]
    );
}

async function deletePeriod(db, id) {
    const periodId = parsePositiveId(id);
    const result = await db.run(`DELETE FROM calendar_periods WHERE id = ?`, [periodId]);
    return result.changes > 0;
}

module.exports = {
    TIME_ZONE,
    VALID_REGIMES,
    REGIME_LABELS,
    REGIME_PRIORITY,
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
};
