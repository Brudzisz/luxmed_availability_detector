importScripts("./monitor-store.js");

const {
  read: readMonitorState,
  update: setMonitorState,
  getDoctorFilter
} = globalThis.LuxMedMonitorStore;
const REFRESH_ALARM = "luxmed-refresh";
const MONITOR_CHECK_INTERVAL_MINUTES = 1;
const MONITOR_CHECK_INTERVAL_MS = MONITOR_CHECK_INTERVAL_MINUTES * 60 * 1000;
const SEARCH_RETRY_DELAY_MS = 1000;
const PAGE_STABILITY_DELAY_MS = 1000;
const alertingTabs = new Set();
const pendingStartTabs = new Set();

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

async function stopMonitoring(status = "stopped") {
  await chrome.alarms.clear(REFRESH_ALARM);
  await setMonitorState({
    enabled: false,
    pendingStart: false,
    resultPageReady: false,
    status,
    lastAvailability: "unknown"
  });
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

async function restoreRecentSearch(tabId) {
  try {
    await setMonitorState({
      status: "selecting-service",
      pendingStart: false,
      resultPageReady: false,
      lastAvailability: "unknown",
      lastCheckedAt: Date.now()
    });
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
    await setMonitorState({
      status: "page-not-detected",
      pendingStart: false,
      resultPageReady: false,
      error: error instanceof Error ? error.message : String(error),
      lastCheckedAt: Date.now()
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
    await setMonitorState({
      status: "search-error",
      pendingStart: false,
      resultPageReady: false,
      error: error instanceof Error ? error.message : String(error),
      lastCheckedAt: Date.now()
    });
    await scheduleNextCheck();
    return false;
  }
}

async function setSearchingStatus({ clearAlarm = false } = {}) {
  if (clearAlarm) {
    await chrome.alarms.clear(REFRESH_ALARM);
  }
  await setMonitorState({
    status: "searching",
    pendingStart: false,
    resultPageReady: false,
    lastAvailability: "unknown",
    lastCheckedAt: Date.now()
  });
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
  await setSearchingStatus();
}

async function handleNoTermsStatus(scheduleCheck) {
  await setMonitorState({
    status: "no-terms",
    pendingStart: false,
    resultPageReady: true,
    lastAvailability: "no-terms",
    lastCheckedAt: Date.now()
  });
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
    await setMonitorState({
      status: "page-not-detected",
      pendingStart: false,
      resultPageReady: false,
      error: error instanceof Error ? error.message : String(error),
      lastCheckedAt: Date.now()
    });
    await scheduleNextCheck();
  }
}

async function handleAvailableSlots(state, tabId) {
  await chrome.alarms.clear(REFRESH_ALARM);
  const shouldAlert =
    state.lastAvailability !== "available" && !alertingTabs.has(tabId);
  if (shouldAlert) {
    alertingTabs.add(tabId);
  }
  await setMonitorState({
    enabled: false,
    pendingStart: false,
    status: "available",
    resultPageReady: true,
    lastAvailability: "available",
    lastCheckedAt: Date.now()
  });

  if (!shouldAlert) {
    return;
  }

  try {
    await playAlert();
  } catch (error) {
    await setMonitorState({
      status: "audio-error",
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

  if (pageState?.isSelectingService) {
    return;
  }

  if (pageState?.hasSkipAppointmentPrompt) {
    await dismissPagePrompt(tabId);
    return;
  }

  const shouldRestoreRecentSearch =
    pageState?.hasRecentSearch &&
    !pageState?.hasNoTermsMessage &&
    !pageState?.hasResultsReady &&
    (!pageState?.hasSearchForm ||
      state.status === "refreshing" ||
      state.status === "checking");
  if (shouldRestoreRecentSearch) {
    await restoreRecentSearch(tabId);
    return;
  }

  if (pageState?.hasNoTermsMessage && pageState?.hasResultsReady) {
    await handleNoTermsStatus(scheduleCheck);
    return;
  }

  if (pageState?.hasSearchForm || pageState?.isSubmittingSearch) {
    await handleSearchStatus(pageState, tabId);
    return;
  }

  if (pageState?.isAppointmentPage && !pageState?.hasResultsReady) {
    await setSearchingStatus({ clearAlarm: true });
    return;
  }

  if (
    (state.status === "refreshing" || state.status === "selecting-service") &&
    !pageState?.hasAppointmentCue
  ) {
    return;
  }

  if (!pageState?.isAppointmentPage) {
    await setMonitorState({
      status: "page-not-detected",
      pendingStart: false,
      resultPageReady: false,
      lastAvailability: "unknown",
      lastCheckedAt: Date.now(),
      error: "Nie rozpoznano etapu wyszukiwania. Ponawiam sprawdzanie."
    });
    await scheduleNextCheck();
    return;
  }

  if (!pageState?.hasAvailableSlots || !pageState?.hasResultsReady) {
    await setSearchingStatus();
    return;
  }

  await handleAvailableSlots(state, tabId);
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

    await setMonitorState({
      enabled: true,
      pendingStart: false,
      status: "checking"
    });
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
    !["available", "no-terms", "audio-error"].includes(state.status)
  ) {
    return;
  }

  const isResultsPage =
    pageState?.isAppointmentPage && pageState?.hasResultsReady;
  const status = isResultsPage
    ? pageState.hasNoTermsMessage
      ? "no-terms"
      : pageState.hasAvailableSlots
        ? "available"
        : "stopped"
    : "stopped";
  await setMonitorState({
    status,
    resultPageReady: status === "available" || status === "no-terms",
    lastAvailability:
      status === "available" || status === "no-terms" ? status : "unknown"
  });
}

async function runMonitorCycle() {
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
    await setMonitorState({
      pendingStart: false,
      status: "page-not-detected",
      resultPageReady: false,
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
      state.status === "no-terms" &&
      !pageState?.hasRecentSearch &&
      !pageState?.hasSearchForm &&
      !pageState?.isSubmittingSearch &&
      pageState?.hasResultsReady &&
      pageState?.hasNoTermsMessage;

    if (shouldRefreshNoTerms) {
      await handlePageStatus(pageState, state.tabId, { scheduleCheck: false });
      const currentState = await readMonitorState();
      if (!currentState.enabled || currentState.status !== "no-terms") {
        return;
      }

      const preparation = await sendTabMessage(state.tabId, {
        type: "PREPARE_AUTO_REFRESH"
      });
      if (!preparation?.ok) {
        throw new Error("Nie udało się przygotować automatycznego odświeżenia.");
      }

      await setMonitorState({
        status: "refreshing",
        resultPageReady: false,
        lastRefreshAt: Date.now()
      });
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
    await setMonitorState({
      pendingStart: false,
      status: "refresh-error",
      resultPageReady: false,
      error: error instanceof Error ? error.message : String(error),
      lastRefreshAt: Date.now()
    });
    await scheduleNextCheck();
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
  await setMonitorState({
    enabled: true,
    pendingStart: true,
    resultPageReady: false,
    tabId: tab.id,
    status: "checking",
    lastAvailability: "unknown",
    lastCheckedAt: null,
    lastRefreshAt: null,
    error: null
  });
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
    await setMonitorState({
      enabled: true,
      pendingStart: false,
      resultPageReady: false,
      status: "page-not-detected",
      error: `${message} Ponowię sprawdzanie.`,
      lastCheckedAt: Date.now()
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
          await setMonitorState({
            enabled: true,
            pendingStart: false,
            resultPageReady: false,
            status: "search-error",
            error: `${message.error} Ponowię sprawdzanie.`,
            lastCheckedAt: Date.now()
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

    return setMonitorState({
      resultPageReady: false
    });
  });
});

chrome.runtime.onStartup.addListener(() => {
  void ensureRefreshAlarm();
});

chrome.runtime.onInstalled.addListener(() => {
  void ensureRefreshAlarm();
});