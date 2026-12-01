importScripts("./monitor-machine.js", "./monitor-store.js");

const {
  read: readMonitorState,
  update: setMonitorState,
  getDoctorFilter
} = globalThis.LuxMedMonitorStore;
const {
  EVENT,
  PAGE_ACTION,
  STATUS,
  classifyPage,
  transition
} = globalThis.LuxMedMonitorMachine;
const REFRESH_ALARM = "luxmed-refresh";
const MONITOR_CHECK_INTERVAL_MINUTES = 1;
const MONITOR_CHECK_INTERVAL_MS = MONITOR_CHECK_INTERVAL_MINUTES * 60 * 1000;
const SEARCH_RETRY_DELAY_MS = 1000;
const PAGE_STABILITY_DELAY_MS = 1000;
const alertingTabs = new Set();
const pendingStartTabs = new Set();
let monitorEventQueue = Promise.resolve();

function dispatchMonitorEvent(type, details = {}) {
  const operation = monitorEventQueue.then(async () => {
    const current = await readMonitorState();
    const next = transition(current, {
      ...details,
      type,
      at: Date.now()
    });
    if (next !== current) {
      await setMonitorState(next);
    }
    return next;
  });
  monitorEventQueue = operation.catch(() => undefined);
  return operation;
}

async function ensureRefreshAlarm() {
  const state = await readMonitorState();
  const alarm = await chrome.alarms.get(REFRESH_ALARM);
  if (!state.enabled) {
    if (alarm) {
      await chrome.alarms.clear(REFRESH_ALARM);
    }
    return;
  }

  if (!alarm || alarm.periodInMinutes !== undefined) {
    if (alarm) {
      await chrome.alarms.clear(REFRESH_ALARM);
    }
    await chrome.alarms.create(REFRESH_ALARM, {
      when: Date.now() + MONITOR_CHECK_INTERVAL_MS
    });
  }
}

async function scheduleNextCheck() {
  const state = await readMonitorState();
  if (!state.enabled) {
    return;
  }

  const alarm = await chrome.alarms.get(REFRESH_ALARM);
  if (alarm && alarm.periodInMinutes === undefined) {
    return;
  }
  if (alarm) {
    await chrome.alarms.clear(REFRESH_ALARM);
  }
  await chrome.alarms.create(REFRESH_ALARM, {
    when: Date.now() + MONITOR_CHECK_INTERVAL_MS
  });
}

function isLuxMedUrl(url) {
  try {
    return new URL(url).hostname === "luxmed.pl" ||
      new URL(url).hostname.endsWith(".luxmed.pl");
  } catch {
    return false;
  }
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

function isMissingReceiverError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /Could not establish connection|Receiving end does not exist/i.test(message);
}

async function sendTabMessage(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    if (!isMissingReceiverError(error)) {
      throw error;
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      files: ["scripts/beforeunload.js"]
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      files: [
        "scripts/detector.js",
        "scripts/doctor-filter.js",
        "scripts/content.js"
      ]
    });
    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function stopMonitoring(status = STATUS.STOPPED) {
  await chrome.alarms.clear(REFRESH_ALARM);
  if (status !== STATUS.STOPPED) {
    throw new Error(`Unknown stop status: ${status}`);
  }
  await dispatchMonitorEvent(EVENT.STOP);
}

async function createAudioDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL("offscreen.html")]
  });
  if (contexts.length === 0) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["AUDIO_PLAYBACK"],
      justification: "Odtworzenie sygnału po wykryciu dostępnych terminów."
    });
  }
}

async function playAlert() {
  await createAudioDocument();
  const result = await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "PLAY_ALERT"
  });
  if (!result?.ok) {
    throw new Error(result?.error ?? "Nie udało się odtworzyć sygnału dźwiękowego.");
  }
}

async function openEmailDraft(tabId) {
  const { emailNotificationEnabled, notificationEmail } =
    await chrome.storage.local.get([
      "emailNotificationEnabled",
      "notificationEmail"
    ]);
  if (emailNotificationEnabled !== true) {
    return;
  }

  const recipient =
    typeof notificationEmail === "string" ? notificationEmail.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    throw new Error(
      "Włączono powiadomienie e-mail, ale adres odbiorcy jest nieprawidłowy."
    );
  }

  const tab = await getTab(tabId);
  if (!tab?.url) {
    throw new Error("Nie udało się pobrać adresu strony z wykrytym terminem.");
  }

  const subject = "Wykryto dostępny termin w Lux Med";
  const body = [
    "Wykryto dostępny termin wizyty w Lux Med.",
    "",
    `Strona z wynikami: ${tab.url}`,
    `Wykryto: ${new Date().toLocaleString("pl-PL")}`
  ].join("\n");
  const query = new URLSearchParams({ subject, body });
  await chrome.tabs.create({
    url: `mailto:${encodeURIComponent(recipient)}?${query}`,
    active: false
  });
}

async function restoreRecentSearch(tabId) {
  try {
    await dispatchMonitorEvent(EVENT.SERVICE_SELECTION_STARTED, { tabId });
    await scheduleNextCheck();
    const doctorFilter = await getDoctorFilter();
    const result = await sendTabMessage(tabId, {
      type: "SELECT_RECENT_SEARCH",
      doctors: doctorFilter.doctors,
      doctorFilterEnabled: doctorFilter.enabled
    });
    if (!result?.ok) {
      throw new Error(result?.error ?? "Nie udało się wybrać ostatniej usługi.");
    }
  } catch (error) {
    await dispatchMonitorEvent(EVENT.PAGE_NOT_DETECTED, {
      tabId,
      error: error instanceof Error ? error.message : String(error)
    });
    await scheduleNextCheck();
  }
}

async function submitSearch(tabId) {
  try {
    const doctorFilter = await getDoctorFilter();
    const result = await sendTabMessage(tabId, {
      type: "SUBMIT_SEARCH",
      doctors: doctorFilter.doctors,
      doctorFilterEnabled: doctorFilter.enabled
    });
    if (!result?.ok) {
      throw new Error(result?.error ?? "Nie udało się rozpocząć wyszukiwania.");
    }
    return true;
  } catch (error) {
    await dispatchMonitorEvent(EVENT.SEARCH_FAILED, {
      tabId,
      error: error instanceof Error ? error.message : String(error)
    });
    await scheduleNextCheck();
    return false;
  }
}

async function setSearchingStatus({ clearAlarm = false, tabId } = {}) {
  if (clearAlarm) {
    await chrome.alarms.clear(REFRESH_ALARM);
  }
  await dispatchMonitorEvent(EVENT.SEARCHING, { tabId });
  await scheduleNextCheck();
}

async function handleSearchStatus(pageState, tabId) {
  await chrome.alarms.clear(REFRESH_ALARM);
  if (
    pageState?.hasSearchForm &&
    !pageState?.isSubmittingSearch &&
    !(await submitSearch(tabId))
  ) {
    return;
  }
  await setSearchingStatus({ tabId });
}

async function handleNoTermsStatus(scheduleCheck, tabId) {
  await dispatchMonitorEvent(EVENT.NO_TERMS, { tabId });
  if (scheduleCheck) {
    await scheduleNextCheck();
  }
}

async function dismissPagePrompt(tabId) {
  try {
    const result = await sendTabMessage(tabId, {
      type: "DISMISS_SKIP_APPOINTMENT_PROMPT"
    });
    if (!result?.ok) {
      throw new Error(
        result?.error ?? "Nie udało się pominąć sugestii zmiany usługi."
      );
    }
    const pageState = await sendTabMessage(tabId, {
      type: "CHECK_AND_REFRESH"
    });
    if (pageState?.hasSkipAppointmentPrompt) {
      throw new Error("Sugestia zmiany usługi nadal jest widoczna.");
    }
    await handlePageStatus(pageState, tabId);
  } catch (error) {
    await dispatchMonitorEvent(EVENT.PAGE_NOT_DETECTED, {
      tabId,
      error: error instanceof Error ? error.message : String(error)
    });
    await scheduleNextCheck();
  }
}

async function handleAvailableSlots(state, tabId) {
  await chrome.alarms.clear(REFRESH_ALARM);
  const shouldAlert =
    state.lastAvailability !== STATUS.AVAILABLE && !alertingTabs.has(tabId);
  if (shouldAlert) {
    alertingTabs.add(tabId);
  }
  const nextState = await dispatchMonitorEvent(EVENT.AVAILABLE, { tabId });
  if (nextState.status !== STATUS.AVAILABLE) {
    return;
  }

  if (!shouldAlert) {
    return;
  }

  try {
    await openEmailDraft(tabId);
  } catch (error) {
    await dispatchMonitorEvent(EVENT.EMAIL_FAILED, {
      tabId,
      error: error instanceof Error ? error.message : String(error)
    });
  }

  try {
    await playAlert();
  } catch (error) {
    await dispatchMonitorEvent(EVENT.AUDIO_FAILED, {
      tabId,
      error: error instanceof Error ? error.message : String(error)
    });
  } finally {
    alertingTabs.delete(tabId);
  }
}

async function handlePageStatus(pageState, tabId, { scheduleCheck = true } = {}) {
  const state = await readMonitorState();
  if (!state.enabled || state.tabId !== tabId) {
    return;
  }

  const decision = classifyPage(state, pageState);
  switch (decision.action) {
    case PAGE_ACTION.WAIT:
      return;
    case PAGE_ACTION.DISMISS_PROMPT:
      await dismissPagePrompt(tabId);
      return;
    case PAGE_ACTION.RESTORE_RECENT_SEARCH:
      await restoreRecentSearch(tabId);
      return;
    case PAGE_ACTION.HANDLE_NO_TERMS:
      await handleNoTermsStatus(scheduleCheck, tabId);
      return;
    case PAGE_ACTION.HANDLE_SEARCH_FORM:
      await handleSearchStatus(pageState, tabId);
      return;
    case PAGE_ACTION.SEARCHING:
      await setSearchingStatus({
        clearAlarm: decision.clearAlarm === true,
        tabId
      });
      return;
    case PAGE_ACTION.PAGE_NOT_DETECTED:
      await dispatchMonitorEvent(EVENT.PAGE_NOT_DETECTED, {
        tabId,
        error: decision.error
      });
      await scheduleNextCheck();
      return;
    case PAGE_ACTION.AVAILABLE:
      await handleAvailableSlots(state, tabId);
      return;
    default:
      throw new Error(`Unknown page action: ${decision.action}`);
  }
}

async function handlePendingMonitorStart(pageState, tabId) {
  if (pendingStartTabs.has(tabId)) {
    return true;
  }
  pendingStartTabs.add(tabId);

  try {
    const state = await readMonitorState();
    if (!state.pendingStart || state.tabId !== tabId) {
      return false;
    }
    if (!pageState?.isAppointmentPage || !pageState?.hasResultsReady) {
      return true;
    }

    await dispatchMonitorEvent(EVENT.START_CONFIRMED, { tabId });
    await handlePageStatus(pageState, tabId);
    return true;
  } finally {
    pendingStartTabs.delete(tabId);
  }
}

async function updateInactiveResultStatus(pageState, tabId, state) {
  if (
    state.enabled ||
    state.pendingStart ||
    state.tabId !== tabId ||
    ![STATUS.AVAILABLE, STATUS.NO_TERMS, STATUS.AUDIO_ERROR].includes(
      state.status
    )
  ) {
    return;
  }

  const isResultsPage =
    pageState?.isAppointmentPage && pageState?.hasResultsReady;
  const status = isResultsPage
    ? pageState.hasNoTermsMessage
      ? STATUS.NO_TERMS
      : pageState.hasAvailableSlots
        ? STATUS.AVAILABLE
        : STATUS.STOPPED
    : STATUS.STOPPED;
  await dispatchMonitorEvent(EVENT.INACTIVE_RESULT, { status, tabId });
}

async function runMonitorCycleOnce() {
  const state = await readMonitorState();
  if (!state.enabled || state.tabId === null) {
    return;
  }

  const tab = await getTab(state.tabId);
  if (!tab) {
    await stopMonitoring();
    return;
  }

  if (!isLuxMedUrl(tab.url ?? "")) {
    await dispatchMonitorEvent(EVENT.PAGE_NOT_DETECTED, {
      tabId: state.tabId,
      error: "Otwórz stronę Lux Med. Ponowię sprawdzanie."
    });
    await scheduleNextCheck();
    return;
  }

  if (tab.status !== "complete") {
    await scheduleNextCheck();
    return;
  }

  try {
    const pageState = await sendTabMessage(state.tabId, {
      type: "CHECK_AND_REFRESH"
    });
    const shouldRefreshNoTerms =
      state.status === STATUS.NO_TERMS &&
      !pageState?.hasRecentSearch &&
      !pageState?.hasSearchForm &&
      !pageState?.isSubmittingSearch &&
      pageState?.hasResultsReady &&
      pageState?.hasNoTermsMessage;

    if (shouldRefreshNoTerms) {
      await handlePageStatus(pageState, state.tabId, { scheduleCheck: false });
      const currentState = await readMonitorState();
      if (!currentState.enabled || currentState.status !== STATUS.NO_TERMS) {
        return;
      }

      const preparation = await sendTabMessage(state.tabId, {
        type: "PREPARE_AUTO_REFRESH"
      });
      if (!preparation?.ok) {
        throw new Error("Nie udało się przygotować automatycznego odświeżenia.");
      }

      await dispatchMonitorEvent(EVENT.REFRESHING, { tabId: state.tabId });
      await scheduleNextCheck();
      await chrome.tabs.reload(state.tabId);
      return;
    }

    await handlePageStatus(pageState, state.tabId);
    await scheduleNextCheck();
  } catch (error) {
    try {
      await sendTabMessage(state.tabId, {
        type: "CANCEL_AUTO_REFRESH"
      });
    } catch {
      // The content script may be unavailable if the tab navigated away.
    }
    await dispatchMonitorEvent(EVENT.REFRESH_FAILED, {
      tabId: state.tabId,
      error: error instanceof Error ? error.message : String(error)
    });
    await scheduleNextCheck();
  }
}

let monitorCycleRunning = false;

async function runMonitorCycle() {
  if (monitorCycleRunning) {
    return;
  }

  monitorCycleRunning = true;
  try {
    await runMonitorCycleOnce();
  } finally {
    monitorCycleRunning = false;
  }
}

async function handleDoctorRequest(message) {
  const tab = await getTab(message.tabId);
  if (!tab || !isLuxMedUrl(tab.url ?? "")) {
    return {
      ok: false,
      error: "Otwórz stronę Lux Med z formularzem wyszukiwania."
    };
  }

  try {
    return await sendTabMessage(tab.id, {
      type: message.type,
      doctors: Array.isArray(message.doctors)
        ? message.doctors.filter((doctor) => typeof doctor === "string")
        : []
    });
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function startMonitor(tabId) {
  const tab = await getTab(tabId);
  if (!tab || !isLuxMedUrl(tab.url ?? "")) {
    return {
      ok: false,
      error: "Otwórz stronę Lux Med z wyszukanymi terminami."
    };
  }

  await chrome.alarms.clear(REFRESH_ALARM);
  await dispatchMonitorEvent(EVENT.START, { tabId: tab.id });
  await scheduleNextCheck();

  try {
    const pageState = await sendTabMessage(tab.id, {
      type: "CHECK_AND_REFRESH"
    });
    await handlePageStatus(pageState, tab.id);
    await scheduleNextCheck();
    const state = await readMonitorState();
    return { ok: true, pending: state.pendingStart };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Nie udało się rozpocząć wyszukiwania.";
    await dispatchMonitorEvent(EVENT.START_FAILED, {
      tabId: tab.id,
      error: `${message} Ponowię sprawdzanie.`
    });
    await scheduleNextCheck();
    return { ok: true, pending: true };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === "offscreen") {
    return false;
  }

  if (message.type === "WAIT_BEFORE_SEARCH") {
    void readMonitorState().then((state) => {
      if (
        (!state.enabled || state.tabId !== sender.tab?.id) &&
        message.allowWhenStopped !== true
      ) {
        sendResponse({ ok: false });
        return;
      }
      setTimeout(() => sendResponse({ ok: true }), SEARCH_RETRY_DELAY_MS);
    });
    return true;
  }

  if (message.type === "WAIT_FOR_STABLE_PAGE") {
    setTimeout(() => sendResponse({ ok: true }), PAGE_STABILITY_DELAY_MS);
    return true;
  }

  if (message.type === "FLOW_ERROR") {
    if (sender.tab?.id !== undefined) {
      void readMonitorState().then(async (state) => {
        if (
          (state.enabled || state.pendingStart) &&
          state.tabId === sender.tab?.id
        ) {
          await dispatchMonitorEvent(EVENT.SEARCH_FAILED, {
            tabId: sender.tab.id,
            error: `${message.error} Ponowię sprawdzanie.`
          });
          await scheduleNextCheck();
        }
      });
    }
    return false;
  }

  if (message.type === "PAGE_STATUS") {
    if (sender.tab?.id !== undefined) {
      void readMonitorState().then(async (state) => {
        if (state.pendingStart && state.tabId === sender.tab.id) {
          await handlePendingMonitorStart(message.pageState, sender.tab.id);
        } else if (state.enabled) {
          await handlePageStatus(message.pageState, sender.tab.id);
        } else {
          await updateInactiveResultStatus(
            message.pageState,
            sender.tab.id,
            state
          );
        }
      });
    }
    return false;
  }

  if (message.type === "GET_STATE") {
    void ensureRefreshAlarm()
      .then(readMonitorState)
      .then((state) => sendResponse(state));
    return true;
  }

  if (message.type === "GET_DOCTORS" || message.type === "APPLY_DOCTORS") {
    void handleDoctorRequest(message).then(sendResponse);
    return true;
  }

  if (message.type === "START_MONITOR") {
    void startMonitor(message.tabId).then(sendResponse);
    return true;
  }

  if (message.type === "STOP_MONITOR") {
    void stopMonitoring().then(() => sendResponse({ ok: true }));
    return true;
  }

  return false;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === REFRESH_ALARM) {
    void runMonitorCycle();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void readMonitorState().then((state) => {
    if (state.tabId === tabId) {
      return stopMonitoring("stopped");
    }
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "loading") {
    return;
  }

  void readMonitorState().then((state) => {
    if (state.tabId !== tabId || !state.resultPageReady) {
      return;
    }

    return dispatchMonitorEvent(EVENT.RESULT_PAGE_INVALIDATED, { tabId });
  });
});

chrome.runtime.onStartup.addListener(() => {
  void ensureRefreshAlarm();
});

chrome.runtime.onInstalled.addListener(() => {
  void ensureRefreshAlarm();
});