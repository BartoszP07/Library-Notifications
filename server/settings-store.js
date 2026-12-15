const DEFAULT_QUIET_HOURS = Object.freeze({
    quiet_start_hour: 0,
    quiet_end_hour: 6
});

const QUIET_START_KEY = "quiet_start_hour";
const QUIET_END_KEY = "quiet_end_hour";

/**
 * Parse an integer hour in 0..23 from a number or non-empty digit string.
 */
function parseQuietHour(value) {
    if (typeof value === "number") {
        return Number.isInteger(value) && value >= 0 && value <= 23 ? value : null;
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (!/^\d+$/.test(trimmed)) {
            return null;
        }
        const parsed = Number(trimmed);
        return Number.isInteger(parsed) && parsed >= 0 && parsed <= 23 ? parsed : null;
    }
    return null;
}

/**
 * Create the SQLite key-value table for persisted application settings.
 */
async function initSettingsTable(db) {
    await db.exec(`
        CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
    `);
}

/**
 * Load persisted quiet hours, falling back per key to defaults if absent or invalid.
 */
async function loadQuietHours(db) {
    const rows = await db.all(
        `SELECT key, value FROM app_settings WHERE key IN (?, ?)`,
        [QUIET_START_KEY, QUIET_END_KEY]
    );
    const valuesByKey = new Map(rows.map(row => [row.key, row.value]));

    const parsedStart = parseQuietHour(valuesByKey.get(QUIET_START_KEY));
    const parsedEnd = parseQuietHour(valuesByKey.get(QUIET_END_KEY));

    return {
        quiet_start_hour: parsedStart !== null ? parsedStart : DEFAULT_QUIET_HOURS.quiet_start_hour,
        quiet_end_hour: parsedEnd !== null ? parsedEnd : DEFAULT_QUIET_HOURS.quiet_end_hour
    };
}

/**
 * Validate and atomically persist both quiet hour bounds in SQLite.
 */
async function saveQuietHours(db, startHour, endHour) {
    const start = parseQuietHour(startHour);
    const end = parseQuietHour(endHour);
    if (start === null || end === null) {
        throw new RangeError("Hours must be integers between 0 and 23");
    }

    await db.run(
        `INSERT INTO app_settings (key, value)
         VALUES (?, ?), (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [QUIET_START_KEY, String(start), QUIET_END_KEY, String(end)]
    );

    return {
        quiet_start_hour: start,
        quiet_end_hour: end
    };
}

module.exports = {
    DEFAULT_QUIET_HOURS,
    parseQuietHour,
    initSettingsTable,
    loadQuietHours,
    saveQuietHours
};
