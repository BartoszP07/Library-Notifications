
const express = require("express");
const path = require("path");
const dotenv = require("dotenv").config();
const sqlite3 = require("sqlite3");
const { open } = require("sqlite");
const { makePrivateGuard, isAuthenticationEnabled } = require("./private-guard");
const { createOccupancyPoller, OCCUPANCY_REFRESH_MS } = require("./occupancy-poller");
const {
    VALID_REGIMES,
    REGIME_LABELS,
    CalendarValidationError,
    getUkDateParts,
    initCalendarTables,
    listPeriods,
    createPeriod,
    updatePeriod,
    deletePeriod,
    resolvePeriodForDate
} = require("./calendar-periods");
const { computeForecast } = require("./forecast-engine");
const {
    DEFAULT_QUIET_HOURS,
    DEFAULT_NOTIFICATIONS_ENABLED,
    parseQuietHour,
    initSettingsTable,
    loadQuietHours,
    saveQuietHours,
    loadNotificationsEnabled,
    saveNotificationsEnabled
} = require("./settings-store");

const app = express();

app.use(makePrivateGuard(process.env.LIBRARY_ADMIN_PASSWORD, isAuthenticationEnabled(process.env.LIBRARY_AUTH_ENABLED)));
app.use(express.static(path.join(__dirname, "../client")));
app.use(express.json());

let db;

let waiting_minutes = 60;
let quiet_start_hour = DEFAULT_QUIET_HOURS.quiet_start_hour; // 12:00 AM (midnight)
let quiet_end_hour = DEFAULT_QUIET_HOURS.quiet_end_hour;     // 6:00 AM (active when hour >= 6 and <= 23)
let notifications_enabled = DEFAULT_NOTIFICATIONS_ENABLED;
let telegram_target = "main"; // "main" | "debug"
const NOTIFICATIONS_PAUSED_MESSAGE = "Stopping notifications for now. If you want live library information, please visit https://library.bartoszp.dev";
const NOTIFICATIONS_RESUMED_MESSAGE = "Telegram notifications are back on! You can also check live library information anytime at https://library.bartoszp.dev";
let usage_config = {
    lowMax: 600,
    highMin: 1100,
    lowLabel: "Low",
    normalLabel: "Normal",
    highLabel: "High"
};
let library_data;

function formatOccupancyMetrics(freeVal, totalVal, rawUsageFallback) {
    const free = Math.max(0, Number(freeVal) || 0);
    const total = Math.max(0, Number(totalVal) || 0);
    const freePercentage = total > 0 ? Number(((free / total) * 100).toFixed(1)) : 0;
    const usedPercentage = total > 0 ? Number((((total - free) / total) * 100).toFixed(1)) : 0;
    const raw_usage = rawUsageFallback ?? (
        total === 0
            ? "low"
            : free === 0
                ? "full"
                : freePercentage <= 25
                    ? "high"
                    : freePercentage <= 50
                        ? "normal"
                        : "low"
    );
    const usage_tier = total === 0
        ? "unavailable"
        : (free === 0 || freePercentage <= 25)
            ? "high"
            : freePercentage <= 50
                ? "normal"
                : "low";
    return {
        free,
        total,
        freePercentage,
        usedPercentage,
        usage: raw_usage,
        raw_usage,
        usage_tier
    };
}

function normalizeLibraryData(rawData) {
    const occupancyRoot = rawData?.occupancy ?? rawData;
    const telepen = occupancyRoot?.telepen ?? rawData;
    const influxdb = occupancyRoot?.influxdb ?? null;

    const formatted = {
        free: Number(telepen.free),
        total: Number(telepen.total),
        freePercentage: Number(telepen.freePercentage),
        usedPercentage: Number(telepen.usedPercentage),
        usage: telepen.usage,
        raw_usage: telepen.usage
    };

    if (influxdb && typeof influxdb === "object") {
        const levels = {};
        const dirMap = { n: "north", e: "east", s: "south", w: "west" };
        for (let lvl = 1; lvl <= 4; lvl++) {
            let levelFree = 0;
            let levelTotal = 0;
            let hasLevelData = false;
            const sections = {};
            for (const [dir, sectionName] of Object.entries(dirMap)) {
                const sector = influxdb[`Level${lvl}${dir}`];
                if (sector && typeof sector === "object") {
                    hasLevelData = true;
                    const secFree = Number(sector.free) || 0;
                    const secTotal = Number(sector.total ?? sector.capacity) || 0;
                    levelFree += secFree;
                    levelTotal += secTotal;
                    sections[sectionName] = {
                        label: sector.label ?? sectionName,
                        available: sector.available !== false,
                        ...formatOccupancyMetrics(secFree, secTotal, sector.usage)
                    };
                }
            }
            if (hasLevelData) {
                levels[`level${lvl}`] = {
                    ...formatOccupancyMetrics(levelFree, levelTotal),
                    sections
                };
            }
        }
        if (Object.keys(levels).length > 0) {
            formatted.levels = levels;
        }
    }

    return formatted;
}

function applyUsageTier(entry, metricValue, lowThreshold, highThreshold) {
    if (!entry || entry.total === undefined || entry.free === undefined) {
        return;
    }
    if (entry.raw_usage === undefined && entry.usage !== undefined) {
        entry.raw_usage = entry.usage;
    }
    if (metricValue < lowThreshold) {
        entry.usage = usage_config.lowLabel;
        entry.usage_tier = "low";
    } else if (metricValue > highThreshold) {
        entry.usage = usage_config.highLabel;
        entry.usage_tier = "high";
    } else {
        entry.usage = usage_config.normalLabel;
        entry.usage_tier = "normal";
    }
}

function applyProportionalUsage(entry, lowRatio, highRatio) {
    if (!entry || entry.total === undefined || entry.free === undefined) {
        return;
    }
    const total = Number(entry.total);
    if (entry.available === false || total === 0) {
        if (entry.raw_usage === undefined) {
            entry.raw_usage = entry.usage ?? "low";
        }
        entry.usage = "Unavailable";
        entry.usage_tier = "unavailable";
        return;
    }
    const occupied = Math.max(0, total - Number(entry.free));
    applyUsageTier(entry, occupied / total, lowRatio, highRatio);
}

function applyCustomUsage() {
    if (!library_data || library_data.total === undefined || library_data.free === undefined) {
        return;
    }
    const totalCapacity = Number(library_data.total);
    const occupied = Math.max(0, totalCapacity - Number(library_data.free));
    applyUsageTier(library_data, occupied, usage_config.lowMax, usage_config.highMin);

    if (library_data.levels && typeof library_data.levels === "object" && totalCapacity > 0) {
        const lowRatio = usage_config.lowMax / totalCapacity;
        const highRatio = usage_config.highMin / totalCapacity;
        for (const levelData of Object.values(library_data.levels)) {
            if (!levelData || levelData.total === undefined || levelData.free === undefined) {
                continue;
            }
            applyProportionalUsage(levelData, lowRatio, highRatio);
            if (levelData.sections && typeof levelData.sections === "object") {
                for (const sectionData of Object.values(levelData.sections)) {
                    applyProportionalUsage(sectionData, lowRatio, highRatio);
                }
            }
        }
    }
}

function isQuietHour(hour) {
    if (quiet_start_hour === quiet_end_hour) return false;
    if (quiet_start_hour < quiet_end_hour) {
        return hour >= quiet_start_hour && hour < quiet_end_hour;
    }
    // Overnight window (e.g., 23:00 to 06:00)
    return hour >= quiet_start_hour || hour < quiet_end_hour;
}

async function init_database(){
    // open the db file into a local handle and expose `db` only after schema and seeds are ready
    const database = await open({
        filename: process.env.LIBRARY_DB_PATH || "./library_history.db",
        driver: sqlite3.Database
    });

    // Create the table if its the first time running
    await database.exec(`
        CREATE TABLE IF NOT EXISTS occupancy (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            dayOfWeek INTEGER,
            hourOfDay INTEGER,
            freeSpaces INTEGER,
            totalSpaces INTEGER
        )    
    `);
    await initCalendarTables(database);
    await initSettingsTable(database);
    const savedQuietHours = await loadQuietHours(database);
    quiet_start_hour = savedQuietHours.quiet_start_hour;
    quiet_end_hour = savedQuietHours.quiet_end_hour;
    notifications_enabled = await loadNotificationsEnabled(database);
    db = database;
    console.log(`SQLite DB is ready... (Quiet hours: ${quiet_start_hour}:00 to ${quiet_end_hour}:00, Telegram notifications: ${notifications_enabled ? "ON" : "OFF"})`);
}

// Save history
async function save_library_history(free, total){
    const { dayOfWeek: day, hourOfDay: hour } = getUkDateParts(new Date());

    try{
        await db.run(
            `INSERT INTO occupancy (dayOfWeek, hourOfDay, freeSpaces, totalSpaces)
            VALUES (?, ?, ?, ?)`,
            [day, hour, free, total]
        );
        console.log("Saved library data");
    }
    catch (error){
        console.error("Failed to save to database, ", error);
    }
}

async function get_library_forecast(now = new Date()) {
    if (!db) return null;
    return computeForecast(db, {
        now,
        usageConfig: usage_config,
        capacity: library_data?.total || null
    });
}

async function getCalendarPayload() {
    const periods = await listPeriods(db);
    const { dateStr } = getUkDateParts(new Date());
    const activePeriod = resolvePeriodForDate(dateStr, periods);
    return { periods, activePeriod };
}

app.post("/api/change-fetch-frequency", (req, res) => {
    const new_freq = Number(req.body.frequency);
    if (!Number.isFinite(new_freq) || new_freq < 1 || new_freq > 120) {
        return res.status(400).json({error: "Invalid frequency"});
    }
    UpdateWaitTime(new_freq);
    return res.status(200).json({
        message: "changed frequency",
        freq_mins: waiting_minutes,
        next_run_time: next_scheduled_time
    });
})

app.post("/api/change-quiet-hours", async (req, res) => {
    if (!db) {
        return res.status(503).json({ error: "Database is starting up. Try again shortly." });
    }
    const start = parseQuietHour(req.body?.startHour);
    const end = parseQuietHour(req.body?.endHour);
    if (start === null || end === null) {
        return res.status(400).json({ error: "Hours must be integers between 0 and 23" });
    }
    try {
        await saveQuietHours(db, start, end);
        quiet_start_hour = start;
        quiet_end_hour = end;
        console.log(`Quiet hours updated: ${quiet_start_hour}:00 to ${quiet_end_hour}:00`);
        return res.status(200).json({
            message: "changed quiet hours",
            quiet_start_hour,
            quiet_end_hour
        });
    } catch (error) {
        console.error("Failed to save quiet hours:", error);
        return res.status(500).json({ error: "Could not save quiet hours." });
    }
})

app.post("/api/change-usage-settings", (req, res) => {
    const lowMax = Number(req.body.lowMax);
    const highMin = Number(req.body.highMin);
    const lowLabel = String(req.body.lowLabel ?? "Low").trim() || "Low";
    const normalLabel = String(req.body.normalLabel ?? "Normal").trim() || "Normal";
    const highLabel = String(req.body.highLabel ?? "High").trim() || "High";

    if (!Number.isFinite(lowMax) || !Number.isFinite(highMin) || lowMax < 0 || highMin < lowMax) {
        return res.status(400).json({error: "Invalid thresholds: High threshold must be >= Low threshold."});
    }

    usage_config = {
        lowMax: Math.round(lowMax),
        highMin: Math.round(highMin),
        lowLabel,
        normalLabel,
        highLabel
    };

    applyCustomUsage();
    console.log("Usage config updated:", usage_config);
    return res.status(200).json({
        message: "changed usage settings",
        usage_config
    });
})

app.post("/api/change-telegram-target", (req, res) => {
    const target = req.body.target === "debug" ? "debug" : "main";
    if (target === "debug" && !process.env.TELEGRAM_CHAT_ID_DEBUG) {
        return res.status(400).json({error: "TELEGRAM_CHAT_ID_DEBUG is not set in .env"});
    }
    telegram_target = target;
    console.log(`Telegram target switched to: ${telegram_target}`);
    return res.status(200).json({
        message: "changed telegram target",
        telegram_target
    });
})

app.post("/api/change-notifications-enabled", async (req, res) => {
    if (!db) {
        return res.status(503).json({ error: "Database is starting up. Try again shortly." });
    }
    if (typeof req.body?.enabled !== "boolean") {
        return res.status(400).json({ error: "enabled must be a boolean" });
    }

    const enabled = req.body.enabled;
    const previous = notifications_enabled;

    try {
        await saveNotificationsEnabled(db, enabled);
        notifications_enabled = enabled;
        console.log(`Telegram notifications ${enabled ? "enabled" : "disabled"}`);
    } catch (error) {
        console.error("Failed to save notification state:", error);
        return res.status(500).json({ error: "Could not save notification setting." });
    }

    if (enabled !== previous) {
        const noticeMessage = enabled ? NOTIFICATIONS_RESUMED_MESSAGE : NOTIFICATIONS_PAUSED_MESSAGE;
        const noticeRes = await SendTelegramNotification(noticeMessage);
        return res.status(200).json({
            message: enabled ? "notifications enabled" : "notifications disabled",
            notifications_enabled,
            noticeSent: Boolean(noticeRes.ok),
            noticeTarget: noticeRes.target || telegram_target,
            noticeError: noticeRes.ok
                ? null
                : (typeof noticeRes.error === "string" ? noticeRes.error : "Telegram API Error")
        });
    }

    return res.status(200).json({
        message: "notifications unchanged",
        notifications_enabled,
        noticeSent: false,
        noticeTarget: telegram_target,
        noticeError: null
    });
})

app.get("/api/get-fetch-frequency", (req, res) => {
    return res.status(200).json({
        freq_mins: waiting_minutes,
        next_run_time: next_scheduled_time,
        quiet_start_hour,
        quiet_end_hour,
        usage_config,
        telegram_target,
        notifications_enabled
    })
})

app.get("/api/get-spaces", async (req, res) => {
    if (library_data){
        return res.status(200).json({
            data: library_data,
            updatedAt: occupancyPoller.getUpdatedAt(),
            refreshIntervalSeconds: OCCUPANCY_REFRESH_MS / 1000,
            notificationsEnabled: notifications_enabled
        });
    }
    return res.status(500).json({error: "No data found!"})
})

// Read-only forecast for the dashboard; does not send or schedule notifications.
app.get("/api/forecast", async (req, res) => {
    if (!db) return res.status(503).json({ error: "History database is starting up. Try again shortly." });
    try {
        const forecast = await get_library_forecast();
        res.set("Cache-Control", "no-store");
        return res.json({ data: forecast });
    } catch (error) {
        console.error("Dashboard forecast failed:", error);
        return res.status(500).json({ error: "Could not load the library forecast." });
    }
});

app.get("/api/calendar-periods", async (req, res) => {
    if (!db) return res.status(503).json({ error: "History database is starting up. Try again shortly." });
    try {
        const payload = await getCalendarPayload();
        return res.status(200).json({
            ...payload,
            regimes: VALID_REGIMES,
            regimeLabels: REGIME_LABELS
        });
    } catch (error) {
        console.error("Failed to list calendar periods:", error);
        return res.status(500).json({ error: "Could not load academic calendar periods." });
    }
});

app.post("/api/calendar-periods", async (req, res) => {
    if (!db) return res.status(503).json({ error: "History database is starting up. Try again shortly." });
    try {
        const period = await createPeriod(db, req.body || {});
        const payload = await getCalendarPayload();
        return res.status(201).json({ period, ...payload });
    } catch (error) {
        if (error instanceof CalendarValidationError || error?.statusCode === 400) {
            return res.status(400).json({ error: error.message });
        }
        console.error("Failed to create calendar period:", error);
        return res.status(500).json({ error: "Could not create academic calendar period." });
    }
});

app.put("/api/calendar-periods/:id", async (req, res) => {
    if (!db) return res.status(503).json({ error: "History database is starting up. Try again shortly." });
    try {
        const period = await updatePeriod(db, Number(req.params.id), req.body || {});
        if (!period) {
            return res.status(404).json({ error: "Calendar period not found." });
        }
        const payload = await getCalendarPayload();
        return res.status(200).json({ period, ...payload });
    } catch (error) {
        if (error instanceof CalendarValidationError || error?.statusCode === 400) {
            return res.status(400).json({ error: error.message });
        }
        console.error("Failed to update calendar period:", error);
        return res.status(500).json({ error: "Could not update academic calendar period." });
    }
});

app.delete("/api/calendar-periods/:id", async (req, res) => {
    if (!db) return res.status(503).json({ error: "History database is starting up. Try again shortly." });
    try {
        const deletedId = Number(req.params.id);
        const deleted = await deletePeriod(db, deletedId);
        if (!deleted) {
            return res.status(404).json({ error: "Calendar period not found." });
        }
        const payload = await getCalendarPayload();
        return res.status(200).json({ deletedId, ...payload });
    } catch (error) {
        if (error instanceof CalendarValidationError || error?.statusCode === 400) {
            return res.status(400).json({ error: error.message });
        }
        console.error("Failed to delete calendar period:", error);
        return res.status(500).json({ error: "Could not delete academic calendar period." });
    }
});

async function fetchLibrarySpaces(){
    const UNIVERSITY_API_URL = process.env.UNIVERSITY_API_URL;
    try{
        const apiOrigin = new URL(UNIVERSITY_API_URL).origin;
        const response = await fetch(UNIVERSITY_API_URL, {
            method: "GET",
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
                "Accept": "application/json, text/plain, */*",
                "Accept-Language": "en-GB,en;q=0.9",
                "Referer": `${apiOrigin}/`,
                "Cache-Control": "no-cache"
            },
            signal: AbortSignal.timeout(10000)
        });

        if (!response.ok) {
            console.error(`University API returned status ${response.status}: ${response.statusText}`);
            return "NOT OK";
        }

        const rawData = await response.json();
        library_data = normalizeLibraryData(rawData);
        applyCustomUsage();
        return "OK";
    }
    catch (err){
        console.error("Failed to fetch library spaces:", err.message || err);
        return "NOT OK";
    }
}

const occupancyPoller = createOccupancyPoller(fetchLibrarySpaces);

function GetLibrarySpaces(options) {
    return occupancyPoller.refresh(options);
}

app.post("/api/get-updated-spaces", async (req, res) => {
    const response = await GetLibrarySpaces();
    if (response == "OK"){
        console.log("got new data");
        return res.status(200).json({message: "got new data"});
    }
    else{
        return res.status(500).json({error: "Failed to fetch updated spaces"});
    }

})

app.post("/api/send-telegram-noti", async (req, res) => {
    console.log(req.body);
    const message = req.body.message;
    const targetOverride = req.body.target;
    const response = await SendTelegramNotification(message, targetOverride);
    if (!response.ok) {
        console.error("Telegram Rejected Message:", response);
        return res.status(500).json({error: response.error || "Telegram API Error"});
    }
    return res.status(200).json({message: "Sent notification", target: response.target});
    
})

function isLeafObject(value) {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.values(value).every((v) => v === null || typeof v !== "object")
    );
}

function formatCompactJson(value, indent = 0) {
    if (value === null || typeof value !== "object" || isLeafObject(value)) {
        return JSON.stringify(value);
    }
    const pad = " ".repeat(indent);
    const childPad = " ".repeat(indent + 2);
    if (Array.isArray(value)) {
        if (value.length === 0) return "[]";
        const items = value.map((item) => `${childPad}${formatCompactJson(item, indent + 2)}`);
        return `[\n${items.join(",\n")}\n${pad}]`;
    }
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    const props = entries.map(([k, v]) => `${childPad}${JSON.stringify(k)}: ${formatCompactJson(v, indent + 2)}`);
    return `{\n${props.join(",\n")}\n${pad}}`;
}

function formatTelegramDataMessage(data) {
    const lines = Object.entries(data).flatMap(([key, value]) => {
        if (key === "levels" && typeof value === "object" && value !== null) {
            return Object.entries(value).flatMap(([levelKey, levelData]) => {
                const occupied = Math.max(0, Number(levelData.total) - Number(levelData.free));
                const levelLine = `${levelKey}: ${levelData.free}/${levelData.total} free (${occupied} occupied, ${levelData.usedPercentage}% used, usage: ${levelData.usage})`;
                const activeSections = Object.entries(levelData.sections || {})
                    .filter(([, sec]) => sec.available !== false && Number(sec.total) > 0)
                    .map(([, sec]) => `${sec.label} ${sec.free}/${sec.total} (${sec.usedPercentage}%)`);
                return activeSections.length > 0
                    ? [levelLine, `  ${activeSections.join(" | ")}`]
                    : [levelLine];
            });
        }
        const formattedVal = typeof value === "object" && value !== null
            ? JSON.stringify(value)
            : String(value);
        return `${key}: ${formattedVal}`;
    });

    const header =
        `📊 Library API Server Data (${new Date().toLocaleTimeString()})\n` +
        `────────────────────\n` +
        lines.join("\n") +
        `\n\nRaw JSON:\n`;

    const compactRaw = formatCompactJson(data);
    return header.length + compactRaw.length <= 4096
        ? header + compactRaw
        : header + JSON.stringify(data);
}

app.post("/api/send-telegram-data", async (req, res) => {
    const targetOverride = req.body?.target;
    if (!library_data) {
        await GetLibrarySpaces();
    }
    if (!library_data) {
        return res.status(500).json({error: "No library data available on server"});
    }

    const fullMessage = formatTelegramDataMessage(library_data);

    const response = await SendTelegramNotification(fullMessage, targetOverride);
    if (!response.ok) {
        console.error("Telegram Rejected Server Data Message:", response);
        return res.status(500).json({error: response.error || "Telegram API Error"});
    }
    return res.status(200).json({message: "Sent full server data", target: response.target});
})

async function SendTelegramNotification(message, targetOverride){
    const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
    const activeTarget = targetOverride ? (targetOverride === "debug" ? "debug" : "main") : telegram_target;
    const CHAT_ID = activeTarget === "debug"
        ? process.env.TELEGRAM_CHAT_ID_DEBUG
        : process.env.TELEGRAM_CHAT_ID;

    if (!CHAT_ID) {
        console.error(`Missing chat ID for target: ${activeTarget}`);
        return { ok: false, error: `Missing chat ID in .env for ${activeTarget} chat` };
    }

    const telegramApiBase = process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org";

    try{
        const response = await fetch(`${telegramApiBase}/bot${BOT_TOKEN}/sendMessage`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                chat_id: CHAT_ID,
                text: message
            })
        });

	const data = await response.json();
	
        if (!response.ok) {
            console.error("Telegram API error", response);
	    return { ok: false, error: data};
        }

        console.log(`Sent notification (${activeTarget})`);
        return {ok: true, data: data, target: activeTarget};
        
    }
    catch (err){
        console.error(err);
	return {ok: false, error: err.message};
    }
}

let current_timer_id = null;
let next_scheduled_time = null;

async function runLibraryLoop() {
    // Reuse the live cache without changing Telegram or history timing.
    await GetLibrarySpaces({ maxAgeMs: OCCUPANCY_REFRESH_MS });

    // Get the current time
    const now = new Date();

    // Check the desired date
    // 0 - 23 so 9am is 8.
    if (notifications_enabled && now.getHours() == 8 && now.getMinutes() == 0) {
        await sendDailyForecast();
    }

    
    if (library_data) { 
        let message = `There are currently ${library_data.total - library_data.free} / ${library_data.total} people using the library. Usage is ${library_data.usage}`;
        // Dont send the message during quiet hours or at the time of the forecast message
        if (notifications_enabled && !(now.getHours() == 8 && now.getMinutes() == 0) && !isQuietHour(now.getHours())) {
            await SendTelegramNotification(message);    
        }
        

        // Save the library data
        await save_library_history(library_data.free, library_data.total);
    }

    ScheduleNextRun();
}

function ScheduleNextRun() {
    const interval_ms = waiting_minutes * 60 * 1000;
    const now = Date.now();
    // Add 1-15 seconds of random jitter so requests don't fire on the exact millisecond mark
    const jitter_ms = Math.floor(Math.random() * 14000) + 1000;
    const ms_until_next = (interval_ms - (now % interval_ms)) + jitter_ms;
    current_timer_id = setTimeout(runLibraryLoop, ms_until_next);
    
    const next_time = new Date(Date.now() + ms_until_next);
    next_scheduled_time = next_time.toISOString();
    console.log(`Next check scheduled for: ${next_time.toLocaleTimeString()}`);
}

function UpdateWaitTime(newMinutes) {
    waiting_minutes = newMinutes;
    console.log(`Frequency changed! Syncing clock to every ${newMinutes} minutes.`);

    if (current_timer_id) {
        clearTimeout(current_timer_id);
    }
    ScheduleNextRun(); 
}

async function sendDailyForecast() {
    const forecast = await get_library_forecast();
    if (!forecast) {
        console.log("Not enough data to generate a forecast yet.");
        return;
    }

    if (forecast.isClosed) {
        const closedName = forecast.period?.name || "Scheduled closure";
        await SendTelegramNotification(
            `📅 *Today's Library Forecast*\n\n` +
            `🔒 *Library Closed:* ${closedName} — no study-space forecast today.`
        );
        console.log("📨 Daily closed notice sent!");
        return;
    }

    if (!forecast.availableHours) {
        console.log(forecast.basisSummary || "Not enough data to generate a forecast yet.");
        return;
    }

    const periodSuffix = forecast.period?.name ? ` — ${forecast.period.name}` : "";
    const adjustmentLine = forecast.adjustment?.applied
        ? `\nℹ️ _Adjusted ${forecast.adjustment.direction} based on recent ${forecast.adjustment.recentDaysChecked}-day turnout._`
        : "";

    const forecast_message =
        `📅 *Today's Library Forecast*${periodSuffix}\n\n` +
        `🚨 *Times to Avoid (Peak):*\n` +
        `${forecast.peakWindows !== "None" ? `• ${forecast.peakWindows}` : "• None! Should be manageable all day."}\n\n` +
        `🟢 *Best Study Windows (Quiet):*\n` +
        `${forecast.quietWindows !== "None" ? `• ${forecast.quietWindows}` : "• None. It's going to be a busy day!"}` +
        adjustmentLine;

    await SendTelegramNotification(forecast_message);
    console.log("📨 Daily forecast sent!");
}

const tailnetAddress = process.env.SERVER_TAILSCALE_IP;
if (tailnetAddress && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:\d{1,3})\.(?:\d{1,3})$/.test(tailnetAddress)) {
    throw new Error("SERVER_TAILSCALE_IP must be this machine's Tailscale IPv4 address (100.64.0.0/10).");
}

async function Start(){
    await init_database();
    ScheduleNextRun();

    const port = process.env.SERVER_PORT || 3001;
    app.listen(port, "127.0.0.1", async function(){
        console.log(`Private dashboard on 127.0.0.1:${port}`);
        await occupancyPoller.start();
    });
    if (tailnetAddress) {
        app.listen(port, tailnetAddress, () => {
            console.log(`Private dashboard on Tailscale address ${tailnetAddress}:${port}`);
        });
    }
}

Start().catch((error) => {
    console.error("Failed to start server:", error);
    process.exit(1);
});


async function seedTestDatabase() {
    await init_database();
    console.log("🌱 Seeding database with test data...");
    const totalSpaces = 1800;

    // Loop through days 0 (Sunday) to 6 (Saturday)
    for (let day = 0; day <= 6; day++) {
        // Loop through hours 0 to 23
        for (let hour = 0; hour <= 23; hour++) {
            
            // Generate a random number of free spaces between 200 and 1800
            const freeSpaces = Math.floor(Math.random() * 1600) + 200;

            try {
                await db.run(
                    `INSERT INTO occupancy (dayOfWeek, hourOfDay, freeSpaces, totalSpaces) 
                     VALUES (?, ?, ?, ?)`,
                    [day, hour, freeSpaces, totalSpaces]
                );
            } catch (error) {
                console.error("Error inserting data:", error);
            }
        }
    }
    console.log("✅ Database successfully seeded with 168 test rows!");
}

// seedTestDatabase();
