const {
    TIME_ZONE,
    getUkDateParts,
    parseSqliteTimestampToUk,
    daysBetweenIsoDates,
    resolvePeriodForDate,
    listPeriods
} = require("./calendar-periods");

const HISTORY_QUERY_DAYS = 400;
const MIN_SAME_WEEKDAY_DAYS = 2;
const MAX_SAME_WEEKDAY_DAYS = 8;
const MAX_BUCKET_DAYS = 10;
const RECENCY_DECAY = 0.75;
const DAYTIME_HOURS = [10, 11, 12, 13, 14, 15, 16, 17, 18];
const SHIFT_RECENT_WINDOW_DAYS = 5;
const SHIFT_MIN_DAYS = 2;
const SHIFT_MIN_DAYTIME_HOURS = 4;
const SHIFT_MIN_EXPECTED_DAYTIME = 50;
const SHIFT_LOW_THRESHOLD = 0.55;
const SHIFT_HIGH_THRESHOLD = 1.45;
const SHIFT_DAY_LOW_AGREE = 0.65;
const SHIFT_DAY_HIGH_AGREE = 1.35;
const SHIFT_MIN_FACTOR = 0.1;
const SHIFT_MAX_FACTOR = 2.0;

const WEEKDAY_NAMES = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday"
];

const REGIME_NOUNS = {
    term: "term",
    vacation: "break",
    exams: "exam"
};

function formatAMPM(hour) {
    if (hour === 24) return "12 AM";
    const ampm = hour >= 12 ? "PM" : "AM";
    const formattedHour = hour % 12 === 0 ? 12 : hour % 12;
    return `${formattedHour} ${ampm}`;
}

function createTimeString(start, end) {
    if (start === 0 && end === 23) {
        return "All day";
    }
    return `${formatAMPM(start)} - ${formatAMPM(end + 1)}`;
}

function formatTimeBlocks(filteredArray) {
    if (!Array.isArray(filteredArray) || filteredArray.length === 0) {
        return "None";
    }

    const hours = [...new Set(
        filteredArray
            .map(row => Number(row?.hour ?? row?.hourOfDay))
            .filter(h => Number.isInteger(h) && h >= 0 && h < 24)
    )].sort((a, b) => a - b);

    if (hours.length === 0) {
        return "None";
    }

    const blocks = [];
    let startHour = hours[0];
    let endHour = hours[0];

    for (let i = 1; i < hours.length; i++) {
        if (hours[i] === endHour + 1) {
            endHour = hours[i];
        } else {
            blocks.push(createTimeString(startHour, endHour));
            startHour = hours[i];
            endHour = hours[i];
        }
    }
    blocks.push(createTimeString(startHour, endHour));

    return blocks.join(", ");
}

function weightedHourlyAverage(days) {
    const result = new Map();
    for (let hour = 0; hour < 24; hour++) {
        let weightedSum = 0;
        let weightTotal = 0;
        for (let rank = 0; rank < days.length; rank++) {
            const val = days[rank].hours.get(hour);
            if (val !== undefined) {
                const weight = RECENCY_DECAY ** rank;
                weightedSum += val * weight;
                weightTotal += weight;
            }
        }
        if (weightTotal > 0) {
            result.set(hour, weightedSum / weightTotal);
        }
    }
    return result;
}

function computeShiftAdjustment(sameRegime, todayDateStr) {
    const noAdjustment = {
        appliedScale: 1,
        adjustment: { applied: false, factor: 1, recentDaysChecked: 0, direction: null }
    };

    const recentSameRegime = sameRegime
        .filter(day => {
            const diff = daysBetweenIsoDates(day.dateStr, todayDateStr);
            return diff >= 1 && diff <= SHIFT_RECENT_WINDOW_DAYS;
        })
        .slice(0, 3);

    if (recentSameRegime.length < SHIFT_MIN_DAYS) {
        return noAdjustment;
    }

    const cutoffDate = recentSameRegime[recentSameRegime.length - 1].dateStr;
    const priorSameRegime = sameRegime.filter(day => day.dateStr < cutoffDate);
    if (priorSameRegime.length === 0) {
        return noAdjustment;
    }

    const validRatios = [];
    for (const day of recentSameRegime) {
        const dayHoursPresent = DAYTIME_HOURS.filter(hour => day.hours.has(hour));
        if (dayHoursPresent.length < SHIFT_MIN_DAYTIME_HOURS) {
            continue;
        }

        const priorWeekday = priorSameRegime.filter(p => p.dayOfWeek === day.dayOfWeek);
        const priorBucket = priorSameRegime.filter(p => p.isWeekend === day.isWeekend);
        const priorRefDays = priorWeekday.length >= MIN_SAME_WEEKDAY_DAYS
            ? priorWeekday.slice(0, MAX_SAME_WEEKDAY_DAYS)
            : priorBucket.slice(0, MAX_BUCKET_DAYS);

        if (priorRefDays.length === 0) {
            continue;
        }

        const priorBaseline = weightedHourlyAverage(priorRefDays);
        const overlapHours = dayHoursPresent.filter(hour => priorBaseline.has(hour));
        if (overlapHours.length < SHIFT_MIN_DAYTIME_HOURS) {
            continue;
        }

        const actualMean = overlapHours.reduce((sum, h) => sum + day.hours.get(h), 0) / overlapHours.length;
        const expectedMean = overlapHours.reduce((sum, h) => sum + priorBaseline.get(h), 0) / overlapHours.length;
        if (expectedMean < SHIFT_MIN_EXPECTED_DAYTIME) {
            continue;
        }

        validRatios.push(actualMean / expectedMean);
    }

    if (validRatios.length < SHIFT_MIN_DAYS) {
        return noAdjustment;
    }

    const allLow = validRatios.every(r => r < SHIFT_DAY_LOW_AGREE);
    const allHigh = validRatios.every(r => r > SHIFT_DAY_HIGH_AGREE);
    const avgRatio = validRatios.reduce((sum, r) => sum + r, 0) / validRatios.length;

    if ((allLow && avgRatio < SHIFT_LOW_THRESHOLD) || (allHigh && avgRatio > SHIFT_HIGH_THRESHOLD)) {
        const appliedScale = Math.max(SHIFT_MIN_FACTOR, Math.min(SHIFT_MAX_FACTOR, avgRatio));
        return {
            appliedScale,
            adjustment: {
                applied: true,
                factor: Number(appliedScale.toFixed(2)),
                recentDaysChecked: validRatios.length,
                direction: appliedScale < 1 ? "down" : "up"
            }
        };
    }

    return noAdjustment;
}

function buildBasisSummary({ basis, sampleDays, activePeriod, today, todayIsWeekend, adjustment }) {
    const periodLabel = activePeriod.name || activePeriod.regimeLabel;
    const noun = REGIME_NOUNS[activePeriod.regime] || activePeriod.regime;
    const plural = sampleDays === 1 ? "" : "s";
    let summary;

    if (basis === "regime_weekday") {
        const weekday = WEEKDAY_NAMES[today.dayOfWeek];
        summary = `Based on ${sampleDays} recent ${noun} ${weekday}${plural} (${periodLabel}).`;
    } else if (basis === "regime_bucket") {
        const bucketName = todayIsWeekend ? "weekend day" : "weekday";
        summary = `Based on ${sampleDays} recent ${noun} ${bucketName}${plural} (${periodLabel}).`;
    } else {
        summary = `Based on ${sampleDays} recent ${noun} day${plural} (${periodLabel}).`;
    }

    if (adjustment.applied) {
        summary += ` Adjusted ${adjustment.direction} to match turnout over the last ${adjustment.recentDaysChecked} days.`;
    }
    return summary;
}

function buildForecastFromRows(rows, periods = [], { now = new Date(), usageConfig = {}, capacity = null } = {}) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const today = getUkDateParts(nowDate);
    const todayIsWeekend = today.dayOfWeek === 0 || today.dayOfWeek === 6;
    const activePeriod = resolvePeriodForDate(today.dateStr, periods);

    const lowMax = Number.isFinite(Number(usageConfig?.lowMax)) ? Number(usageConfig.lowMax) : 600;
    const highMin = Number.isFinite(Number(usageConfig?.highMin)) ? Number(usageConfig.highMin) : 1100;
    const thresholds = { lowMax, highMin };
    const normalizedCapacity = Number.isFinite(Number(capacity)) && Number(capacity) > 0 ? Number(capacity) : null;

    if (activePeriod.regime === "closed") {
        return {
            date: today.dateStr,
            timeZone: TIME_ZONE,
            generatedAt: nowDate.toISOString(),
            lookbackDays: 28,
            availableHours: 24,
            capacity: normalizedCapacity,
            thresholds,
            quietWindows: "None",
            peakWindows: "None",
            isClosed: true,
            period: activePeriod,
            basis: "closed",
            sampleDays: 0,
            basisSummary: `Library scheduled closed (${activePeriod.name || "Closed period"}).`,
            adjustment: { applied: false, factor: 1, recentDaysChecked: 0, direction: null },
            hours: Array.from({ length: 24 }, (_, hour) => ({
                hour,
                averagePeople: 0,
                tier: "closed"
            }))
        };
    }

    const dayBuckets = new Map();
    for (const row of rows || []) {
        const uk = parseSqliteTimestampToUk(row?.timestamp);
        if (!uk || uk.dateStr >= today.dateStr) {
            continue;
        }
        const free = Number(row.freeSpaces);
        const total = Number(row.totalSpaces);
        if (!Number.isFinite(free) || !Number.isFinite(total) || free < 0 || total < 0) {
            continue;
        }
        const occupied = Math.max(0, total - free);

        let bucket = dayBuckets.get(uk.dateStr);
        if (!bucket) {
            bucket = {
                dateStr: uk.dateStr,
                dayOfWeek: uk.dayOfWeek,
                hourlySums: new Map()
            };
            dayBuckets.set(uk.dateStr, bucket);
        }
        const prev = bucket.hourlySums.get(uk.hourOfDay) || { sum: 0, count: 0 };
        prev.sum += occupied;
        prev.count += 1;
        bucket.hourlySums.set(uk.hourOfDay, prev);
    }

    const historicalDays = [...dayBuckets.values()]
        .sort((a, b) => b.dateStr.localeCompare(a.dateStr))
        .map(bucket => {
            const hours = new Map();
            for (const [hour, stats] of bucket.hourlySums.entries()) {
                hours.set(hour, stats.sum / stats.count);
            }
            return {
                dateStr: bucket.dateStr,
                dayOfWeek: bucket.dayOfWeek,
                isWeekend: bucket.dayOfWeek === 0 || bucket.dayOfWeek === 6,
                regime: resolvePeriodForDate(bucket.dateStr, periods).regime,
                hours
            };
        });

    const sameRegime = historicalDays.filter(day => day.regime === activePeriod.regime);
    const sameWeekday = sameRegime.filter(day => day.dayOfWeek === today.dayOfWeek);
    const sameBucket = sameRegime.filter(day => day.isWeekend === todayIsWeekend);

    let selectedDays = [];
    let basis = "no_regime_history";
    if (sameWeekday.length >= MIN_SAME_WEEKDAY_DAYS) {
        selectedDays = sameWeekday.slice(0, MAX_SAME_WEEKDAY_DAYS);
        basis = "regime_weekday";
    } else if (sameBucket.length >= 1) {
        selectedDays = sameBucket.slice(0, MAX_BUCKET_DAYS);
        basis = "regime_bucket";
    } else if (sameRegime.length >= 1) {
        selectedDays = sameRegime.slice(0, MAX_BUCKET_DAYS);
        basis = "regime_any";
    }

    if (selectedDays.length === 0) {
        return {
            date: today.dateStr,
            timeZone: TIME_ZONE,
            generatedAt: nowDate.toISOString(),
            lookbackDays: 28,
            availableHours: 0,
            capacity: normalizedCapacity,
            thresholds,
            quietWindows: "None",
            peakWindows: "None",
            isClosed: false,
            period: activePeriod,
            basis: "no_regime_history",
            sampleDays: 0,
            basisSummary: activePeriod.name
                ? `${activePeriod.name} just started — collecting occupancy history for this period.`
                : "Not enough history yet for this period.",
            adjustment: { applied: false, factor: 1, recentDaysChecked: 0, direction: null },
            hours: Array.from({ length: 24 }, (_, hour) => ({
                hour,
                averagePeople: null,
                tier: "unknown"
            }))
        };
    }

    const baselineMap = weightedHourlyAverage(selectedDays);
    const { appliedScale, adjustment } = computeShiftAdjustment(sameRegime, today.dateStr);

    const hours = Array.from({ length: 24 }, (_, hour) => {
        if (!baselineMap.has(hour)) {
            return { hour, averagePeople: null, tier: "unknown" };
        }
        let averagePeople = Math.round(baselineMap.get(hour) * appliedScale);
        averagePeople = Math.max(0, averagePeople);
        if (normalizedCapacity !== null) {
            averagePeople = Math.min(normalizedCapacity, averagePeople);
        }
        const tier = averagePeople < lowMax
            ? "low"
            : averagePeople > highMin
                ? "high"
                : "normal";
        return { hour, averagePeople, tier };
    });

    const knownHours = hours.filter(h => h.averagePeople !== null);
    const peakHours = knownHours.filter(h => h.averagePeople > highMin);
    const quietHours = knownHours.filter(h => h.averagePeople < lowMax);
    const oldestDate = selectedDays[selectedDays.length - 1].dateStr;
    const span = daysBetweenIsoDates(oldestDate, today.dateStr);

    return {
        date: today.dateStr,
        timeZone: TIME_ZONE,
        generatedAt: nowDate.toISOString(),
        lookbackDays: Number.isFinite(span) && span > 0 ? span : 28,
        availableHours: knownHours.length,
        capacity: normalizedCapacity,
        thresholds,
        quietWindows: formatTimeBlocks(quietHours),
        peakWindows: formatTimeBlocks(peakHours),
        isClosed: false,
        period: activePeriod,
        basis,
        sampleDays: selectedDays.length,
        basisSummary: buildBasisSummary({
            basis,
            sampleDays: selectedDays.length,
            activePeriod,
            today,
            todayIsWeekend,
            adjustment
        }),
        adjustment,
        hours
    };
}

async function computeForecast(db, { now = new Date(), usageConfig = {}, capacity = null } = {}) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const cutoffUtc = new Date(nowDate.getTime() - HISTORY_QUERY_DAYS * 86400000)
        .toISOString()
        .slice(0, 19)
        .replace("T", " ");

    const [periods, rows] = await Promise.all([
        listPeriods(db),
        db.all(
            `SELECT timestamp, freeSpaces, totalSpaces
             FROM occupancy
             WHERE timestamp >= ?
             ORDER BY timestamp ASC`,
            [cutoffUtc]
        )
    ]);

    return buildForecastFromRows(rows, periods, { now: nowDate, usageConfig, capacity });
}

module.exports = {
    computeForecast,
    buildForecastFromRows,
    formatTimeBlocks,
    formatAMPM
};
