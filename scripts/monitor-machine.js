(() => {
  const STATUS = Object.freeze({
    STOPPED: "stopped",
    CHECKING: "checking",
    SELECTING_SERVICE: "selecting-service",
    SEARCHING: "searching",
    REFRESHING: "refreshing",
    SEARCH_ERROR: "search-error",
    PAGE_NOT_DETECTED: "page-not-detected",
    REFRESH_ERROR: "refresh-error",
    NO_TERMS: "no-terms",
    AVAILABLE: "available",
    AUDIO_ERROR: "audio-error",
    EMAIL_ERROR: "email-error"
  });

  const EVENT = Object.freeze({
    START: "START",
    START_FAILED: "START_FAILED",
    START_CONFIRMED: "START_CONFIRMED",
    STOP: "STOP",
    SERVICE_SELECTION_STARTED: "SERVICE_SELECTION_STARTED",
    SEARCHING: "SEARCHING",
    NO_TERMS: "NO_TERMS",
    REFRESHING: "REFRESHING",
    SEARCH_FAILED: "SEARCH_FAILED",
    PAGE_NOT_DETECTED: "PAGE_NOT_DETECTED",
    REFRESH_FAILED: "REFRESH_FAILED",
    AVAILABLE: "AVAILABLE",
    AUDIO_FAILED: "AUDIO_FAILED",
    EMAIL_FAILED: "EMAIL_FAILED",
    INACTIVE_RESULT: "INACTIVE_RESULT",
    RESULT_PAGE_INVALIDATED: "RESULT_PAGE_INVALIDATED"
  });

  const PAGE_ACTION = Object.freeze({
    WAIT: "WAIT",
    DISMISS_PROMPT: "DISMISS_PROMPT",
    RESTORE_RECENT_SEARCH: "RESTORE_RECENT_SEARCH",
    HANDLE_NO_TERMS: "HANDLE_NO_TERMS",
    HANDLE_SEARCH_FORM: "HANDLE_SEARCH_FORM",
    SEARCHING: "SEARCHING",
    PAGE_NOT_DETECTED: "PAGE_NOT_DETECTED",
    AVAILABLE: "AVAILABLE"
  });

  function classifyPage(state, pageState) {
    if (!state.enabled || pageState?.isSelectingService) {
      return { action: PAGE_ACTION.WAIT };
    }

    if (pageState?.hasSkipAppointmentPrompt) {
      return { action: PAGE_ACTION.DISMISS_PROMPT };
    }

    const shouldRestoreRecentSearch =
      pageState?.hasRecentSearch &&
      !pageState?.hasNoTermsMessage &&
      !pageState?.hasResultsReady &&
      (!pageState?.hasSearchForm ||
        state.status === STATUS.REFRESHING ||
        state.status === STATUS.CHECKING);
    if (shouldRestoreRecentSearch) {
      return { action: PAGE_ACTION.RESTORE_RECENT_SEARCH };
    }

    if (pageState?.hasNoTermsMessage && pageState?.hasResultsReady) {
      return { action: PAGE_ACTION.HANDLE_NO_TERMS };
    }

    if (pageState?.hasSearchForm || pageState?.isSubmittingSearch) {
      return { action: PAGE_ACTION.HANDLE_SEARCH_FORM };
    }

    if (pageState?.isAppointmentPage && !pageState?.hasResultsReady) {
      return { action: PAGE_ACTION.SEARCHING, clearAlarm: true };
    }

    if (
      (state.status === STATUS.REFRESHING ||
        state.status === STATUS.SELECTING_SERVICE) &&
      !pageState?.hasAppointmentCue
    ) {
      return { action: PAGE_ACTION.WAIT };
    }

    if (!pageState?.isAppointmentPage) {
      return {
        action: PAGE_ACTION.PAGE_NOT_DETECTED,
        error: "Nie rozpoznano etapu wyszukiwania. Ponawiam sprawdzanie."
      };
    }

    if (!pageState?.hasAvailableSlots || !pageState?.hasResultsReady) {
      return { action: PAGE_ACTION.SEARCHING };
    }

    return { action: PAGE_ACTION.AVAILABLE };
  }

  function transition(state, event) {
    if (
      event.type !== EVENT.START &&
      event.tabId !== undefined &&
      event.tabId !== state.tabId
    ) {
      return state;
    }

    const withTimestamp = (changes) => ({
      ...state,
      ...changes,
      ...(event.at === undefined ? {} : { lastCheckedAt: event.at })
    });
    const isActive = state.enabled || state.pendingStart;

    switch (event.type) {
      case EVENT.START:
        return {
          ...state,
          enabled: true,
          pendingStart: true,
          resultPageReady: false,
          tabId: event.tabId,
          status: STATUS.CHECKING,
          lastAvailability: "unknown",
          lastCheckedAt: null,
          lastRefreshAt: null,
          error: null
        };
      case EVENT.START_FAILED:
        if (!isActive) {
          return state;
        }
        return withTimestamp({
          enabled: true,
          pendingStart: false,
          resultPageReady: false,
          status: STATUS.PAGE_NOT_DETECTED,
          error: event.error
        });
      case EVENT.START_CONFIRMED:
        if (!state.pendingStart) {
          return state;
        }
        return withTimestamp({
          enabled: true,
          pendingStart: false,
          status: STATUS.CHECKING,
          error: null
        });
      case EVENT.STOP:
        return {
          ...state,
          enabled: false,
          pendingStart: false,
          resultPageReady: false,
          status: STATUS.STOPPED,
          lastAvailability: "unknown"
        };
      case EVENT.SERVICE_SELECTION_STARTED:
        if (!isActive) {
          return state;
        }
        return withTimestamp({
          pendingStart: false,
          resultPageReady: false,
          status: STATUS.SELECTING_SERVICE,
          lastAvailability: "unknown",
          error: null
        });
      case EVENT.SEARCHING:
        if (!isActive) {
          return state;
        }
        return withTimestamp({
          pendingStart: false,
          resultPageReady: false,
          status: STATUS.SEARCHING,
          lastAvailability: "unknown",
          error: null
        });
      case EVENT.NO_TERMS:
        if (!isActive) {
          return state;
        }
        return withTimestamp({
          pendingStart: false,
          resultPageReady: true,
          status: STATUS.NO_TERMS,
          lastAvailability: STATUS.NO_TERMS,
          error: null
        });
      case EVENT.REFRESHING:
        if (!isActive) {
          return state;
        }
        return withTimestamp({
          pendingStart: false,
          resultPageReady: false,
          status: STATUS.REFRESHING,
          lastRefreshAt: event.at,
          error: null
        });
      case EVENT.SEARCH_FAILED:
        if (!isActive) {
          return state;
        }
        return withTimestamp({
          pendingStart: false,
          resultPageReady: false,
          status: STATUS.SEARCH_ERROR,
          error: event.error
        });
      case EVENT.PAGE_NOT_DETECTED:
        if (!isActive) {
          return state;
        }
        return withTimestamp({
          pendingStart: false,
          resultPageReady: false,
          lastAvailability: "unknown",
          status: STATUS.PAGE_NOT_DETECTED,
          error: event.error
        });
      case EVENT.REFRESH_FAILED:
        if (!isActive) {
          return state;
        }
        return withTimestamp({
          pendingStart: false,
          resultPageReady: false,
          status: STATUS.REFRESH_ERROR,
          error: event.error,
          lastRefreshAt: event.at
        });
      case EVENT.AVAILABLE:
        if (!state.enabled) {
          return state;
        }
        return withTimestamp({
          enabled: false,
          pendingStart: false,
          status: STATUS.AVAILABLE,
          resultPageReady: true,
          lastAvailability: STATUS.AVAILABLE,
          error: null
        });
      case EVENT.AUDIO_FAILED:
        if (
          ![STATUS.AVAILABLE, STATUS.EMAIL_ERROR].includes(state.status) ||
          state.enabled
        ) {
          return state;
        }
        return withTimestamp({
          status:
            state.status === STATUS.EMAIL_ERROR
              ? STATUS.EMAIL_ERROR
              : STATUS.AUDIO_ERROR,
          error: [state.error, event.error].filter(Boolean).join(" ")
        });
      case EVENT.EMAIL_FAILED:
        if (
          ![STATUS.AVAILABLE, STATUS.AUDIO_ERROR].includes(state.status) ||
          state.enabled
        ) {
          return state;
        }
        return withTimestamp({
          status: STATUS.EMAIL_ERROR,
          error: [state.error, event.error].filter(Boolean).join(" ")
        });
      case EVENT.INACTIVE_RESULT:
        if (state.enabled || state.pendingStart) {
          return state;
        }
        if (
          ![STATUS.AVAILABLE, STATUS.NO_TERMS, STATUS.STOPPED].includes(
            event.status
          )
        ) {
          throw new Error(`Unknown inactive monitor status: ${event.status}`);
        }
        return {
          ...state,
          status: event.status,
          resultPageReady:
            event.status === STATUS.AVAILABLE ||
            event.status === STATUS.NO_TERMS,
          lastAvailability:
            event.status === STATUS.AVAILABLE ||
            event.status === STATUS.NO_TERMS
              ? event.status
              : "unknown"
        };
      case EVENT.RESULT_PAGE_INVALIDATED:
        return { ...state, resultPageReady: false };
      default:
        throw new Error(`Unknown monitor event: ${event.type}`);
    }
  }

  globalThis.LuxMedMonitorMachine = {
    STATUS,
    EVENT,
    PAGE_ACTION,
    classifyPage,
    transition
  };
})();
