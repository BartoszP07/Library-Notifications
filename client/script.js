const btn = document.getElementById("press-btn");
const msg_inp = document.getElementById("message-input");
const msg_btn = document.getElementById("send-message-btn");
const send_data_btn = document.getElementById("send-data-btn");

const total_spaces_p = document.getElementById("total-spaces");
const free_spaces_p = document.getElementById("free-spaces");
const free_spaces_percent_p = document.getElementById("free-spaces-percent");
const usage_status_p = document.getElementById("usage-status");
const occupancy_meter_fill = document.getElementById("occupancy-meter-fill");
const occupied_summary = document.getElementById("occupied-summary");

const update_time_p = document.getElementById("update-time-p");
const toast_container = document.getElementById("toast-container");

function showToast(title, message, isError = false) {
    if (!toast_container) return;

    const toast = document.createElement("div");
    toast.className = `toast${isError ? " toast-error" : ""}`;
    const tag = document.createElement("span");
    tag.className = "toast-tag";
    tag.textContent = title;
    const body = document.createElement("span");
    body.className = "toast-msg";
    body.textContent = message;
    toast.append(tag, body);

    toast_container.appendChild(toast);

    requestAnimationFrame(() => {
        toast.classList.add("show");
    });

    setTimeout(() => {
        toast.classList.remove("show");
        setTimeout(() => toast.remove(), 200);
    }, 3200);
}

const increase_freq = document.getElementById("increase-frequency-btn");
const decrease_freq = document.getElementById("decrease-frequency-btn");
const freq_value_p = document.getElementById("frequency-value");
const apply_freq_btn = document.getElementById("apply-frequency-btn");
const next_run_time_p = document.getElementById("next-run-time-p");

const quiet_start_select = document.getElementById("quiet-start-select");
const quiet_end_select = document.getElementById("quiet-end-select");
const apply_quiet_btn = document.getElementById("apply-quiet-btn");
const quiet_status_summary = document.getElementById("quiet-status-summary");

const low_label_input = document.getElementById("low-label-input");
const low_max_input = document.getElementById("low-max-input");
const normal_label_input = document.getElementById("normal-label-input");
const normal_range_readout = document.getElementById("normal-range-readout");
const high_label_input = document.getElementById("high-label-input");
const high_min_input = document.getElementById("high-min-input");
const apply_usage_btn = document.getElementById("apply-usage-btn");

const target_main_btn = document.getElementById("target-main-btn");
const target_debug_btn = document.getElementById("target-debug-btn");
const notifications_toggle_btn = document.getElementById("notifications-toggle-btn");
const notifications_status_pill = document.getElementById("notifications-status-pill");

const calendar_active_badge = document.getElementById("calendar-active-badge");
const calendar_form = document.getElementById("calendar-period-form");
const calendar_name_input = document.getElementById("calendar-name-input");
const calendar_regime_select = document.getElementById("calendar-regime-select");
const calendar_start_input = document.getElementById("calendar-start-input");
const calendar_end_input = document.getElementById("calendar-end-input");
const calendar_submit_btn = document.getElementById("calendar-submit-btn");
const calendar_cancel_btn = document.getElementById("calendar-cancel-btn");
const calendar_status = document.getElementById("calendar-status");
const calendar_periods_list = document.getElementById("calendar-periods-list");

let editing_calendar_period_id = null;

let current_telegram_target = "main";
let notifications_enabled = true;
let waiting_minutes;
let current_waiting_minutes = 60;
let settings_initialized = false;

let min_freq = 1;
let max_freq = 120;

let library_data;

function formatHourLabel(hour) {
    const ampm = hour >= 12 ? "PM" : "AM";
    const h = hour % 12 === 0 ? 12 : hour % 12;
    return `${h}:00 ${ampm}`;
}

function initQuietSelects() {
    if (!quiet_start_select || !quiet_end_select) return;
    quiet_start_select.innerHTML = "";
    quiet_end_select.innerHTML = "";

    for (let h = 0; h <= 23; h++) {
        const label = formatHourLabel(h);
        const optStart = document.createElement("option");
        optStart.value = h;
        optStart.textContent = label;
        quiet_start_select.appendChild(optStart);

        const optEnd = document.createElement("option");
        optEnd.value = h;
        optEnd.textContent = label;
        quiet_end_select.appendChild(optEnd);
    }

    quiet_start_select.value = "0";
    quiet_end_select.value = "6";
}

function updateQuietSummaryDisplay(startHour, endHour) {
    if (!quiet_status_summary) return;
    if (startHour === endHour) {
        quiet_status_summary.innerText = "QUIET: DISABLED (24/7 ACTIVE)";
    } else {
        quiet_status_summary.innerText = `QUIET: ${formatHourLabel(startHour)} - ${formatHourLabel(endHour)}`;
    }
}

function updateNextRunDisplay(isoString) {
    if (!next_run_time_p || !isoString) return;
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return;
    const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    next_run_time_p.innerText = `NEXT: ${timeStr}`;
}

function setTelegramTargetUI(target) {
    current_telegram_target = target === "debug" ? "debug" : "main";
    if (target_main_btn && target_debug_btn) {
        target_main_btn.classList.toggle("active", current_telegram_target === "main");
        target_debug_btn.classList.toggle("active", current_telegram_target === "debug");
    }
}

function updateHeaderFrequencyText() {
    if (!update_time_p) return;
    if (!notifications_enabled) {
        update_time_p.innerHTML = `Site updates every minute &middot; Telegram notifications <span class="metric-value">paused</span>`;
        return;
    }
    if (waiting_minutes) {
        update_time_p.innerHTML = `Site updates every minute &middot; Telegram every <span class="metric-value">${waiting_minutes}</span> minutes`;
    } else {
        update_time_p.innerHTML = `<span class="metric-value">Loading</span>`;
    }
}

function updateNotificationsToggleUI(enabled) {
    notifications_enabled = Boolean(enabled);
    if (notifications_toggle_btn) {
        notifications_toggle_btn.setAttribute("aria-checked", notifications_enabled ? "true" : "false");
    }
    if (notifications_status_pill) {
        notifications_status_pill.dataset.enabled = notifications_enabled ? "true" : "false";
        notifications_status_pill.textContent = notifications_enabled ? "On" : "Paused";
    }
    updateHeaderFrequencyText();
}

async function toggleNotificationsEnabled() {
    if (!notifications_toggle_btn) return;
    const nextEnabled = !notifications_enabled;
    notifications_toggle_btn.disabled = true;
    try {
        const response = await fetch("/api/change-notifications-enabled", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: nextEnabled })
        });
        const data = await response.json();
        if (response.ok) {
            updateNotificationsToggleUI(data.notifications_enabled);
            const targetLabel = (data.noticeTarget || current_telegram_target) === "debug" ? "Debug Chat" : "Main Chat";
            const stateTitle = data.notifications_enabled ? "NOTIFICATIONS ON" : "NOTIFICATIONS PAUSED";
            if (data.noticeSent) {
                showToast(
                    stateTitle,
                    data.notifications_enabled
                        ? `Resumed scheduled alerts and notified ${targetLabel}.`
                        : `Paused scheduled alerts and notified ${targetLabel}.`
                );
            } else if (data.noticeError) {
                showToast(
                    stateTitle,
                    `Saved setting, but Telegram notice to ${targetLabel} failed: ${data.noticeError}`,
                    true
                );
            } else {
                showToast(
                    stateTitle,
                    data.notifications_enabled ? "Scheduled Telegram alerts enabled." : "Scheduled Telegram alerts paused."
                );
            }
        } else {
            showToast("UPDATE FAILED", data.error || "Could not toggle Telegram notifications.", true);
        }
    } catch (err) {
        console.error(err);
        showToast("NETWORK ERROR", "Could not reach server to update Telegram notifications.", true);
    } finally {
        notifications_toggle_btn.disabled = false;
    }
}

if (notifications_toggle_btn) {
    notifications_toggle_btn.addEventListener("click", toggleNotificationsEnabled);
}

async function switchTelegramTarget(target) {
    try {
        const response = await fetch("/api/change-telegram-target", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({ target })
        });
        const data = await response.json();
        if (response.ok) {
            setTelegramTargetUI(data.telegram_target);
            const label = data.telegram_target === "debug" ? "Debug Chat" : "Main Chat";
            showToast("CHAT TARGET UPDATED", `Routing Telegram messages to ${label}.`);
        } else {
            showToast("TARGET ERROR", data.error || "Could not switch Telegram chat.", true);
        }
    } catch (err) {
        console.error(err);
        showToast("NETWORK ERROR", "Could not reach server to switch Telegram chat.", true);
    }
}

if (target_main_btn) {
    target_main_btn.addEventListener("click", () => switchTelegramTarget("main"));
}
if (target_debug_btn) {
    target_debug_btn.addEventListener("click", () => switchTelegramTarget("debug"));
}

initQuietSelects();

async function ApplyNewFrequency(){
    try{
        const response = await fetch("/api/change-fetch-frequency", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({frequency: current_waiting_minutes})
        });
        const data = await response.json();
        console.log(data);
        if (response.ok) {
            waiting_minutes = current_waiting_minutes;
            updateHeaderFrequencyText();
            if (data.next_run_time) {
                updateNextRunDisplay(data.next_run_time);
            }
            showToast("FREQUENCY UPDATED", `Telegram updates set to every ${current_waiting_minutes} minutes.`);
        } else {
            showToast("UPDATE FAILED", data.error || "Could not update frequency.", true);
        }
    }
    catch (err){
        console.error(err);
        showToast("NETWORK ERROR", "Could not reach server to update frequency.", true);
    }
}

apply_freq_btn.addEventListener("click", async function() {
    await ApplyNewFrequency();
})

async function ApplyQuietHours() {
    const startHour = Number(quiet_start_select.value);
    const endHour = Number(quiet_end_select.value);
    try {
        const response = await fetch("/api/change-quiet-hours", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({ startHour, endHour })
        });
        const data = await response.json();
        if (response.ok) {
            updateQuietSummaryDisplay(data.quiet_start_hour, data.quiet_end_hour);
            const msg = startHour === endHour
                ? "Quiet hours disabled — notifications active all day."
                : `Muted between ${formatHourLabel(startHour)} and ${formatHourLabel(endHour)}.`;
            showToast("QUIET HOURS SAVED", msg);
        } else {
            showToast("UPDATE FAILED", data.error || "Could not update quiet hours.", true);
        }
    } catch (err) {
        console.error(err);
        showToast("NETWORK ERROR", "Could not reach server to update quiet hours.", true);
    }
}

if (apply_quiet_btn) {
    apply_quiet_btn.addEventListener("click", ApplyQuietHours);
}

function updateNormalRangeReadout() {
    if (!normal_range_readout || !low_max_input || !high_min_input) return;
    const lowVal = Number(low_max_input.value) || 0;
    const highVal = Number(high_min_input.value) || 0;
    normal_range_readout.innerText = `${lowVal} – ${highVal}`;
}

if (low_max_input && high_min_input) {
    low_max_input.addEventListener("input", updateNormalRangeReadout);
    high_min_input.addEventListener("input", updateNormalRangeReadout);
}

async function ApplyUsageSettings() {
    const lowMax = Number(low_max_input.value);
    const highMin = Number(high_min_input.value);
    const lowLabel = low_label_input.value.trim() || "Low";
    const normalLabel = normal_label_input.value.trim() || "Normal";
    const highLabel = high_label_input.value.trim() || "High";

    if (highMin < lowMax) {
        showToast("INVALID RANGE", "High cutoff must be greater than or equal to Low cutoff.", true);
        return;
    }

    try {
        const response = await fetch("/api/change-usage-settings", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({
                lowMax,
                highMin,
                lowLabel,
                normalLabel,
                highLabel
            })
        });
        const data = await response.json();
        if (response.ok) {
            updateNormalRangeReadout();
            await GetSpaces();
            window.dispatchEvent(new Event("forecast-settings-changed"));
            showToast(
                "USAGE UPDATED",
                `${lowLabel} (<${lowMax}) · ${normalLabel} (${lowMax}–${highMin}) · ${highLabel} (>${highMin})`
            );
        } else {
            showToast("UPDATE FAILED", data.error || "Could not update usage settings.", true);
        }
    } catch (err) {
        console.error(err);
        showToast("NETWORK ERROR", "Could not reach server to update usage settings.", true);
    }
}

if (apply_usage_btn) {
    apply_usage_btn.addEventListener("click", ApplyUsageSettings);
}

function ChangeCurrentFreq(value){
    current_waiting_minutes += value;
    if (current_waiting_minutes < min_freq)
    { 
        current_waiting_minutes = min_freq;
    }
    else if (current_waiting_minutes > max_freq)
    { 
        current_waiting_minutes = max_freq;
    }
    freq_value_p.innerText = current_waiting_minutes;
}

increase_freq.addEventListener("click", function() {
    ChangeCurrentFreq(-1);
})

decrease_freq.addEventListener("click", function() {
    ChangeCurrentFreq(1);
})

btn.addEventListener("click", async function(){
    const originalText = btn.innerText;
    btn.disabled = true;
    btn.innerText = "Fetching...";
    try {
        const response = await fetch("/api/get-updated-spaces", {
            method: "POST"
        });
        console.log(response.ok);

        if (response.ok) {
            await GetSpaces();
            const details = library_data
                ? `Updated: ${library_data.free} / ${library_data.total} free spaces (${library_data.freePercentage}%).`
                : "Latest occupancy data fetched.";
            showToast("DATA SYNCED", details);
        } else {
            showToast("SYNC FAILED", "University API did not return updated data.", true);
        }
    } catch (err) {
        console.error(err);
        showToast("NETWORK ERROR", "Could not reach server to update data.", true);
    } finally {
        btn.disabled = false;
        btn.innerText = originalText;
    }
})

async function handleSendTelegram() {
    if (msg_inp.value.trim().length < 1) { return; }
    const messageToSend = msg_inp.value;
    msg_inp.value = "";
    await SendTelegram(messageToSend);
}

msg_btn.addEventListener("click", handleSendTelegram);

msg_inp.addEventListener("keydown", function(e) {
    if (e.key === "Enter") {
        handleSendTelegram();
    }
});

async function handleSendServerData() {
    if (!send_data_btn) return;
    const originalText = send_data_btn.innerText;
    send_data_btn.disabled = true;
    send_data_btn.innerText = "Sending...";
    try {
        const response = await fetch("/api/send-telegram-data", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ target: current_telegram_target })
        });
        const data = await response.json();
        if (response.ok) {
            const label = current_telegram_target === "debug" ? "Debug Chat" : "Main Chat";
            showToast("SERVER DATA SENT", `Full library_data payload sent to ${label}.`);
        } else {
            showToast("TELEGRAM ERROR", data.error || "Failed to send server data.", true);
        }
    } catch (err) {
        console.error(err);
        showToast("NETWORK ERROR", "Could not reach server to send data.", true);
    } finally {
        send_data_btn.disabled = false;
        send_data_btn.innerText = originalText;
    }
}

if (send_data_btn) {
    send_data_btn.addEventListener("click", handleSendServerData);
}

function setMetric(element, value, label) {
    const metric = document.createElement("span");
    metric.className = "metric-value";
    metric.textContent = String(value);
    element.replaceChildren(metric, ` ${label}`);
}

async function GetSpaces(){
    try{
        const response = await fetch("/api/get-spaces");
        const data = (await response.json()).data;
        library_data = data;
        if (usage_status_p) {
            // Use the server tier so custom labels and thresholds keep the right colour.
            const tier = data?.usage_tier === "medium" ? "normal" : data?.usage_tier;
            usage_status_p.dataset.usageTier = ["low", "normal", "high"].includes(tier) ? tier : "unknown";
        }
        console.log(library_data);

        // Update variables
        // Check if the data is defined
        if (data){
            setMetric(total_spaces_p, data.total, "Total Spaces");
            setMetric(free_spaces_p, data.free, "spaces free");
            setMetric(free_spaces_percent_p, `${data.freePercentage}%`, "Free");
            if (usage_status_p) setMetric(usage_status_p, data.usage ?? "--", "Usage Level");

            const occupied = Math.max(0, data.total - data.free);
            const occupiedPct = data.total > 0 ? Math.min(100, Math.round((occupied / data.total) * 100)) : 0;
            if (occupancy_meter_fill) {
                occupancy_meter_fill.style.width = `${occupiedPct}%`;
            }
            if (occupied_summary) {
                occupied_summary.innerText = `${occupied} / ${data.total} OCCUPIED (${occupiedPct}%)`;
            }
        }
        else{
            total_spaces_p.innerHTML = `<span class="metric-value">Loading</span> Total Spaces`;
            free_spaces_p.innerHTML = `<span class="metric-value">Loading</span> spaces free`;
            free_spaces_percent_p.innerHTML = `<span class="metric-value">Loading</span> Free`;
            if (usage_status_p) {
                usage_status_p.innerHTML = `<span class="metric-value">Loading</span> Usage Level`;
            }
        }

        if (typeof renderFloor === "function") {
            renderFloor();
        }
        
    }
    catch (err){
        console.error(err);
    }
}

async function SendTelegram(message){
    try{
        const response = await fetch("/api/send-telegram-noti", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                message: message,
                target: current_telegram_target
            })
        })
        const data = await response.json();

        console.log(data);
        if (response.ok) {
            const label = current_telegram_target === "debug" ? "Debug Chat" : "Main Chat";
            showToast("TELEGRAM SENT", `Dispatched to ${label}.`);
        } else {
            showToast("TELEGRAM ERROR", data.error || "Failed to send Telegram notification.", true);
        }
    }
    catch (err){
        console.error(err);
        showToast("TELEGRAM ERROR", "Network error while sending notification.", true);
    }
}

async function refreshStatus() {
    try{
        const response = await fetch("/api/get-fetch-frequency");
        const data = await response.json();
        waiting_minutes = data.freq_mins;

        if (data.next_run_time) {
            updateNextRunDisplay(data.next_run_time);
        }

        if (data.telegram_target) {
            setTelegramTargetUI(data.telegram_target);
        }

        if (typeof data.notifications_enabled === "boolean") {
            updateNotificationsToggleUI(data.notifications_enabled);
        }

        if (typeof data.quiet_start_hour === "number" && typeof data.quiet_end_hour === "number") {
            updateQuietSummaryDisplay(data.quiet_start_hour, data.quiet_end_hour);
        }

        if (!settings_initialized && waiting_minutes) {
            current_waiting_minutes = waiting_minutes;
            freq_value_p.innerText = current_waiting_minutes;
            if (typeof data.quiet_start_hour === "number" && quiet_start_select) {
                quiet_start_select.value = String(data.quiet_start_hour);
            }
            if (typeof data.quiet_end_hour === "number" && quiet_end_select) {
                quiet_end_select.value = String(data.quiet_end_hour);
            }
            if (data.usage_config) {
                if (low_label_input) low_label_input.value = data.usage_config.lowLabel ?? "Low";
                if (low_max_input) low_max_input.value = data.usage_config.lowMax ?? 600;
                if (normal_label_input) normal_label_input.value = data.usage_config.normalLabel ?? "Normal";
                if (high_label_input) high_label_input.value = data.usage_config.highLabel ?? "High";
                if (high_min_input) high_min_input.value = data.usage_config.highMin ?? 1100;
                updateNormalRangeReadout();
            }
            settings_initialized = true;
        }

        await GetSpaces();
    }
    catch (error){
        console.error(error);
    }

    updateHeaderFrequencyText();
}

// 5 Seconds
setInterval(refreshStatus, 5000);

function renderCalendarPeriodsList(listEl, periods, activePeriodId, handlers) {
    if (!listEl) return;
    const regimeLabels = {
        term: "Term time",
        vacation: "Vacation / break",
        exams: "Exam period",
        closed: "Library closed"
    };
    const items = (Array.isArray(periods) ? periods : []).map(period => {
        const isActive = activePeriodId !== null && activePeriodId !== undefined && period.id === activePeriodId;
        const regime = Object.prototype.hasOwnProperty.call(regimeLabels, period.regime) ? period.regime : "term";

        const li = document.createElement("li");
        li.className = isActive ? "calendar-period-row is-active" : "calendar-period-row";

        const main = document.createElement("div");
        main.className = "calendar-period-main";

        const titleRow = document.createElement("div");
        titleRow.className = "calendar-period-title-row";

        const nameEl = document.createElement("strong");
        nameEl.className = "calendar-period-name";
        nameEl.textContent = String(period.name ?? "");

        const regimeEl = document.createElement("span");
        regimeEl.className = `calendar-regime-pill regime-${regime}`;
        if (regimeEl.dataset) regimeEl.dataset.regime = regime;
        regimeEl.textContent = regimeLabels[regime];

        titleRow.append(nameEl, regimeEl);

        if (isActive) {
            const activeEl = document.createElement("span");
            activeEl.className = "calendar-active-pill";
            activeEl.textContent = "Active today";
            titleRow.append(activeEl);
        }

        const datesEl = document.createElement("span");
        datesEl.className = "calendar-period-dates";
        datesEl.textContent = `${period.startDate ?? ""} – ${period.endDate ?? ""}`;

        main.append(titleRow, datesEl);

        const actions = document.createElement("div");
        actions.className = "calendar-period-actions";

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "map-control";
        editBtn.textContent = "Edit";
        if (typeof editBtn.addEventListener === "function") {
            editBtn.addEventListener("click", () => {
                if (handlers && typeof handlers.onEdit === "function") {
                    handlers.onEdit(period);
                }
            });
        }

        const deleteBtn = document.createElement("button");
        deleteBtn.type = "button";
        deleteBtn.className = "map-control calendar-delete-btn";
        deleteBtn.textContent = "Delete";
        if (typeof deleteBtn.addEventListener === "function") {
            deleteBtn.addEventListener("click", () => {
                if (handlers && typeof handlers.onDelete === "function") {
                    handlers.onDelete(period);
                }
            });
        }

        actions.append(editBtn, deleteBtn);
        li.append(main, actions);
        return li;
    });

    listEl.replaceChildren(...items);
}

function resetCalendarForm() {
    editing_calendar_period_id = null;
    if (calendar_name_input) calendar_name_input.value = "";
    if (calendar_regime_select) calendar_regime_select.value = "vacation";
    if (calendar_start_input) calendar_start_input.value = "";
    if (calendar_end_input) calendar_end_input.value = "";
    if (calendar_submit_btn) calendar_submit_btn.textContent = "Add period";
    if (calendar_cancel_btn) calendar_cancel_btn.hidden = true;
}

function startEditingPeriod(period) {
    if (!period) return;
    editing_calendar_period_id = period.id;
    if (calendar_name_input) calendar_name_input.value = period.name || "";
    if (calendar_regime_select) calendar_regime_select.value = period.regime || "term";
    if (calendar_start_input) calendar_start_input.value = period.startDate || "";
    if (calendar_end_input) calendar_end_input.value = period.endDate || "";
    if (calendar_submit_btn) calendar_submit_btn.textContent = "Save period";
    if (calendar_cancel_btn) calendar_cancel_btn.hidden = false;
    if (calendar_name_input) calendar_name_input.focus();
}

function applyCalendarPayload(data) {
    const periods = Array.isArray(data?.periods) ? data.periods : [];
    const activePeriod = data?.activePeriod || null;
    if (calendar_active_badge) {
        const label = activePeriod?.name || activePeriod?.regimeLabel || "Term time";
        calendar_active_badge.textContent = `ACTIVE: ${label}`;
    }
    if (calendar_status) {
        if (periods.length === 0) {
            calendar_status.textContent = "No custom calendar periods configured. Forecasts default to term time.";
            calendar_status.hidden = false;
        } else {
            calendar_status.hidden = true;
        }
    }
    renderCalendarPeriodsList(calendar_periods_list, periods, activePeriod?.id ?? null, {
        onEdit: startEditingPeriod,
        onDelete: handleDeleteCalendarPeriod
    });
}

async function loadCalendarPeriods() {
    if (!calendar_periods_list) return;
    try {
        const response = await fetch("/api/calendar-periods", { cache: "no-store" });
        if (!response.ok) throw new Error("Calendar request failed");
        const data = await response.json();
        applyCalendarPayload(data);
    } catch (err) {
        console.error(err);
        if (calendar_status) {
            calendar_status.textContent = "Could not load academic calendar periods.";
            calendar_status.hidden = false;
        }
    }
}

async function handleDeleteCalendarPeriod(period) {
    if (!period || period.id === undefined || period.id === null) return;
    try {
        const response = await fetch(`/api/calendar-periods/${encodeURIComponent(period.id)}`, {
            method: "DELETE"
        });
        const data = await response.json();
        if (response.ok) {
            if (editing_calendar_period_id === period.id) {
                resetCalendarForm();
            }
            applyCalendarPayload(data);
            window.dispatchEvent(new Event("forecast-settings-changed"));
            showToast("PERIOD REMOVED", `Deleted "${period.name}".`);
        } else {
            showToast("CALENDAR ERROR", data.error || "Could not delete period.", true);
        }
    } catch (err) {
        console.error(err);
        showToast("NETWORK ERROR", "Could not reach server to delete period.", true);
    }
}

if (calendar_cancel_btn) {
    calendar_cancel_btn.addEventListener("click", resetCalendarForm);
}

if (calendar_form) {
    calendar_form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const name = calendar_name_input ? calendar_name_input.value.trim() : "";
        const regime = calendar_regime_select ? calendar_regime_select.value : "term";
        const startDate = calendar_start_input ? calendar_start_input.value : "";
        const endDate = calendar_end_input ? calendar_end_input.value : "";

        if (!name || !startDate || !endDate) {
            showToast("MISSING DETAILS", "Enter a period name, start date, and end date.", true);
            return;
        }
        if (endDate < startDate) {
            showToast("INVALID DATES", "End date must be on or after start date.", true);
            return;
        }

        const isEditing = editing_calendar_period_id !== null;
        const url = isEditing
            ? `/api/calendar-periods/${encodeURIComponent(editing_calendar_period_id)}`
            : "/api/calendar-periods";
        const method = isEditing ? "PUT" : "POST";

        if (calendar_submit_btn) calendar_submit_btn.disabled = true;
        try {
            const response = await fetch(url, {
                method,
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name, regime, startDate, endDate })
            });
            const data = await response.json();
            if (response.ok) {
                applyCalendarPayload(data);
                resetCalendarForm();
                window.dispatchEvent(new Event("forecast-settings-changed"));
                showToast(
                    isEditing ? "PERIOD UPDATED" : "PERIOD ADDED",
                    `${data.period.name} (${data.period.startDate} – ${data.period.endDate})`
                );
            } else {
                showToast("CALENDAR ERROR", data.error || "Could not save period.", true);
            }
        } catch (err) {
            console.error(err);
            showToast("NETWORK ERROR", "Could not reach server to save period.", true);
        } finally {
            if (calendar_submit_btn) calendar_submit_btn.disabled = false;
        }
    });
}

// On window loaded
window.addEventListener("load", () => {
    refreshStatus();
    loadCalendarPeriods();
});
