(() => {
  if (globalThis.__luxmedMonitorContentLoaded) {
    return;
  }
  globalThis.__luxmedMonitorContentLoaded = true;

  const STATUS_MESSAGE = "PAGE_STATUS";
  const RECENT_SEARCH_SELECTION_DELAY_MS = 2000;
  const SKIP_APPOINTMENT_PROMPT_WAIT_MS = 3000;
  const SKIP_APPOINTMENT_PROMPT_SETTLE_DELAY_MS = 2000;
  const SEARCH_BUTTON_READY_WAIT_MS = 15000;
  const SEARCH_SUBMISSION_RETRY_DELAY_MS = 60 * 1000;
  const SERVICE_PHASE = Object.freeze({
    IDLE: "idle",
    SELECTING: "selecting",
    SELECTED: "selected"
  });
  const SEARCH_PHASE = Object.freeze({
    IDLE: "idle",
    CONFIGURING: "configuring",
    REQUESTED: "requested",
    RETRY_WAIT: "retry-wait",
    SUBMITTED: "submitted",
    AWAITING_RESULTS: "awaiting-results"
  });
  const FLOW_EVENT = Object.freeze({
    BEGIN_SERVICE_SELECTION: "BEGIN_SERVICE_SELECTION",
    SERVICE_CLICKED: "SERVICE_CLICKED",
    SERVICE_SELECTION_FINISHED: "SERVICE_SELECTION_FINISHED",
    SERVICE_SELECTION_FAILED: "SERVICE_SELECTION_FAILED",
    BEGIN_SEARCH_CONFIGURATION: "BEGIN_SEARCH_CONFIGURATION",
    SEARCH_CONFIGURATION_FAILED: "SEARCH_CONFIGURATION_FAILED",
    REQUEST_SEARCH: "REQUEST_SEARCH",
    FORCE_SEARCH_REQUEST: "FORCE_SEARCH_REQUEST",
    SCHEDULE_SEARCH_RETRY: "SCHEDULE_SEARCH_RETRY",
    SEARCH_RETRY_READY: "SEARCH_RETRY_READY",
    SEARCH_SUBMITTED: "SEARCH_SUBMITTED",
    SEARCH_SUBMISSION_FAILED: "SEARCH_SUBMISSION_FAILED",
    SEARCH_RESULT_OBSERVED: "SEARCH_RESULT_OBSERVED",
    SEARCH_SUBMISSION_TIMED_OUT: "SEARCH_SUBMISSION_TIMED_OUT"
  });
  const doctorFilter = globalThis.LuxMedDoctorFilter;
  let lastReportedState = "";
  let observer;
  let pageUpdateRevision = 0;
  let pageReportScheduled = false;
  const flow = {
    servicePhase: SERVICE_PHASE.IDLE,
    serviceClicked: false,
    searchPhase: SEARCH_PHASE.IDLE,
    searchStartedAt: 0,
    allowSearchRetryWhenStopped: false
  };
  let skipPromptDismissalPromise = null;

  function transitionFlow(event) {
    switch (event) {
      case FLOW_EVENT.BEGIN_SERVICE_SELECTION:
        flow.servicePhase = SERVICE_PHASE.SELECTING;
        return;
      case FLOW_EVENT.SERVICE_CLICKED:
        flow.serviceClicked = true;
        return;
      case FLOW_EVENT.SERVICE_SELECTION_FINISHED:
        flow.serviceClicked = true;
        flow.servicePhase = SERVICE_PHASE.SELECTED;
        return;
      case FLOW_EVENT.SERVICE_SELECTION_FAILED:
        flow.servicePhase = flow.serviceClicked
          ? SERVICE_PHASE.SELECTED
          : SERVICE_PHASE.IDLE;
        return;
      case FLOW_EVENT.BEGIN_SEARCH_CONFIGURATION:
        if (
          flow.servicePhase === SERVICE_PHASE.SELECTING ||
          flow.searchPhase === SEARCH_PHASE.CONFIGURING
        ) {
          return false;
        }
        flow.searchPhase = SEARCH_PHASE.CONFIGURING;
        return true;
      case FLOW_EVENT.SEARCH_CONFIGURATION_FAILED:
        if (flow.searchPhase === SEARCH_PHASE.CONFIGURING) {
          flow.searchPhase = SEARCH_PHASE.IDLE;
        }
        return;
      case FLOW_EVENT.REQUEST_SEARCH:
        if (
          flow.searchPhase === SEARCH_PHASE.SUBMITTED ||
          flow.searchPhase === SEARCH_PHASE.AWAITING_RESULTS
        ) {
          return;
        }
        flow.searchPhase = SEARCH_PHASE.REQUESTED;
        flow.allowSearchRetryWhenStopped = true;
        return;
      case FLOW_EVENT.FORCE_SEARCH_REQUEST:
        flow.searchPhase = SEARCH_PHASE.REQUESTED;
        flow.allowSearchRetryWhenStopped = true;
        return;
      case FLOW_EVENT.SCHEDULE_SEARCH_RETRY:
        if (flow.searchPhase === SEARCH_PHASE.REQUESTED) {
          flow.searchPhase = SEARCH_PHASE.RETRY_WAIT;
        }
        return;
      case FLOW_EVENT.SEARCH_RETRY_READY:
        if (flow.searchPhase === SEARCH_PHASE.RETRY_WAIT) {
          flow.searchPhase = SEARCH_PHASE.REQUESTED;
        }
        return;
      case FLOW_EVENT.SEARCH_SUBMITTED:
        flow.searchPhase = SEARCH_PHASE.SUBMITTED;
        flow.searchStartedAt = Date.now();
        flow.allowSearchRetryWhenStopped = false;
        return;
      case FLOW_EVENT.SEARCH_SUBMISSION_FAILED:
        flow.searchPhase = SEARCH_PHASE.REQUESTED;
        flow.searchStartedAt = 0;
        return;
      case FLOW_EVENT.SEARCH_RESULT_OBSERVED:
        if (flow.searchPhase === SEARCH_PHASE.SUBMITTED) {
          flow.searchPhase = SEARCH_PHASE.AWAITING_RESULTS;
        }
        return;
      case FLOW_EVENT.SEARCH_SUBMISSION_TIMED_OUT:
        flow.searchPhase = SEARCH_PHASE.IDLE;
        flow.searchStartedAt = 0;
        return;
      default:
        throw new Error(`Unknown content flow event: ${event}`);
    }
  }

  function waitForBackgroundDelay(type) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type }, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
        } else if (!response?.ok) {
          reject(new Error("Nie udało się odczekać na stabilizację strony."));
        } else {
          resolve();
        }
      });
    });
  }

  async function waitUntilPageStable() {
    while (true) {
      const revision = pageUpdateRevision;
      await waitForBackgroundDelay("WAIT_FOR_STABLE_PAGE");
      if (revision === pageUpdateRevision) {
        return;
      }
    }
  }

  function reportFlowError(error) {
    chrome.runtime.sendMessage(
      {
        type: "FLOW_ERROR",
        error: error instanceof Error ? error.message : String(error)
      },
      () => void chrome.runtime.lastError
    );
  }

  function getRecentSearchButton() {
    return document
      .querySelector(".recent-search-parameters-box")
      ?.querySelector("button");
  }

  function getSkipAppointmentPromptButton() {
    return Array.from(
      document.querySelectorAll(
        'button[data-dismiss="modal"].btn-outline-primary'
      )
    ).find(
      (button) =>
        button.textContent?.replace(/\s+/g, " ").trim() === "Pomiń" &&
        button.getClientRects().length > 0
    );
  }

  function dismissSkipAppointmentPrompt() {
    if (skipPromptDismissalPromise) {
      return skipPromptDismissalPromise;
    }

    const dismissal = new Promise((resolve) => {
      let timeout;
      const mutationObserver = new MutationObserver(() => {
        const button = getSkipAppointmentPromptButton();
        if (button) {
          clearTimeout(timeout);
          mutationObserver.disconnect();
          button.click();
          setTimeout(
            () => resolve(true),
            SKIP_APPOINTMENT_PROMPT_SETTLE_DELAY_MS
          );
        }
      });

      const existingButton = getSkipAppointmentPromptButton();
      if (existingButton) {
        existingButton.click();
        setTimeout(
          () => resolve(true),
          SKIP_APPOINTMENT_PROMPT_SETTLE_DELAY_MS
        );
        return;
      }

      mutationObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class", "style", "aria-hidden"]
      });
      timeout = setTimeout(() => {
        mutationObserver.disconnect();
        resolve(false);
      }, SKIP_APPOINTMENT_PROMPT_WAIT_MS);
    });
    skipPromptDismissalPromise = dismissal.finally(() => {
      skipPromptDismissalPromise = null;
    });
    return skipPromptDismissalPromise;
  }

  function getPageState() {
    const detectedState = globalThis.LuxMedDetector.detectAppointmentPage(
      document,
      window.location
    );
    const recentSearchButton = getRecentSearchButton();
    const searchButton = findSearchButton();
    const hasSearchButton = Boolean(searchButton);
    if (
      flow.searchPhase === SEARCH_PHASE.SUBMITTED &&
      (detectedState.hasNoTermsMessage ||
        detectedState.hasAppointmentCue ||
        (!hasSearchButton && detectedState.hasAppointmentRoute))
    ) {
      transitionFlow(FLOW_EVENT.SEARCH_RESULT_OBSERVED);
    }
    if (
      [SEARCH_PHASE.SUBMITTED, SEARCH_PHASE.AWAITING_RESULTS].includes(
        flow.searchPhase
      ) &&
      hasSearchButton &&
      !searchButton.disabled &&
      !detectedState.hasResultsReady &&
      !detectedState.hasNoTermsMessage &&
      Date.now() - flow.searchStartedAt >=
        SEARCH_SUBMISSION_RETRY_DELAY_MS
    ) {
      transitionFlow(FLOW_EVENT.SEARCH_SUBMISSION_TIMED_OUT);
    }

    return {
      ...detectedState,
      hasSkipAppointmentPrompt: Boolean(getSkipAppointmentPromptButton()),
      isSelectingService: flow.servicePhase === SERVICE_PHASE.SELECTING,
      hasRecentSearch: Boolean(
        recentSearchButton &&
        !recentSearchButton.disabled &&
        recentSearchButton.getClientRects().length > 0
      ),
      hasSearchForm: Boolean(
        hasSearchButton && !detectedState.hasResultsReady
      ),
      hasDoctorField: Boolean(doctorFilter.getDoctorInput()),
      isSubmittingSearch: flow.searchPhase === SEARCH_PHASE.SUBMITTED
    };
  }

  function findSearchButton() {
    const candidates = Array.from(
      document.querySelectorAll('button, input[type="submit"]')
    ).filter((element) => {
      const style = window.getComputedStyle(element);
      return (
        element.getClientRects().length > 0 &&
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        element.getAttribute("aria-hidden") !== "true"
      );
    });

    const isEnabled = (element) =>
      !element.disabled && element.getAttribute("aria-disabled") !== "true";

    const searchButton = candidates.find(
      (element) => element.matches(".btn-search") && isEnabled(element)
    );
    if (searchButton) {
      return searchButton;
    }

    return (
      candidates.find((element) => {
        const label =
          element instanceof HTMLInputElement
            ? element.value
            : element.textContent;
        return (
          isEnabled(element) &&
          `${label ?? ""} ${element.getAttribute("aria-label") ?? ""}`
            .replace(/\s+/g, " ")
            .trim()
            .toLocaleLowerCase("pl")
            .includes("szukaj")
        );
      }) ??
      candidates.find((element) => element.matches(".btn-search")) ??
      candidates.find((element) => {
        const label =
          element instanceof HTMLInputElement
            ? element.value
            : element.textContent;
        return `${label ?? ""} ${element.getAttribute("aria-label") ?? ""}`
          .replace(/\s+/g, " ")
          .trim()
          .toLocaleLowerCase("pl")
          .includes("szukaj");
      }) ??
      null
    );
  }

  function waitForSearchButtonEnabled() {
    return new Promise((resolve, reject) => {
      let timeout;
      const getEnabledButton = () => {
        const button = findSearchButton();
        return button &&
          !button.disabled &&
          button.getAttribute("aria-disabled") !== "true"
          ? button
          : null;
      };
      const mutationObserver = new MutationObserver(() => {
        const button = getEnabledButton();
        if (button) {
          clearTimeout(timeout);
          mutationObserver.disconnect();
          resolve(button);
        }
      });

      const enabledButton = getEnabledButton();
      if (enabledButton) {
        resolve(enabledButton);
        return;
      }

      mutationObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          "aria-disabled",
          "aria-hidden",
          "class",
          "disabled",
          "style"
        ]
      });
      timeout = setTimeout(() => {
        mutationObserver.disconnect();
        reject(
          new Error(
            "Po wybraniu usługi przycisk „Szukaj” nie stał się aktywny."
          )
        );
      }, SEARCH_BUTTON_READY_WAIT_MS);
    });
  }

  function activateSearchButton(searchButton) {
    const isSubmitButton =
      (searchButton instanceof HTMLButtonElement &&
        searchButton.type === "submit") ||
      (searchButton instanceof HTMLInputElement &&
        searchButton.type === "submit");
    const form = isSubmitButton ? searchButton.form : null;
    if (form && typeof form.requestSubmit === "function") {
      form.requestSubmit(searchButton);
      return;
    }

    searchButton.click();
  }

  function retrySearchWhenReady() {
    if (flow.searchPhase === SEARCH_PHASE.RETRY_WAIT) {
      return;
    }

    transitionFlow(FLOW_EVENT.SCHEDULE_SEARCH_RETRY);
    chrome.runtime.sendMessage(
      {
        type: "WAIT_BEFORE_SEARCH",
        allowWhenStopped: flow.allowSearchRetryWhenStopped
      },
      (response) => {
        transitionFlow(FLOW_EVENT.SEARCH_RETRY_READY);
        const error = chrome.runtime.lastError;
        if (error) {
          reportFlowError(error);
          return;
        }

        if (response?.ok) {
          submitSearchIfReady();
        }
      }
    );
  }

  function submitSearchIfReady() {
    if (flow.searchPhase !== SEARCH_PHASE.REQUESTED) {
      return;
    }

    const searchButton = findSearchButton();
    if (!searchButton) {
      return;
    }
    if (
      searchButton.disabled ||
      searchButton.getAttribute("aria-disabled") === "true"
    ) {
      retrySearchWhenReady();
      return;
    }

    transitionFlow(FLOW_EVENT.SEARCH_SUBMITTED);
    try {
      activateSearchButton(searchButton);
    } catch (error) {
      transitionFlow(FLOW_EVENT.SEARCH_SUBMISSION_FAILED);
      reportFlowError(error);
      return;
    }
    reportPageState();
  }

  function reportPageState() {
    const pageState = getPageState();
    const stateKey = JSON.stringify(pageState);
    if (stateKey === lastReportedState) {
      return pageState;
    }

    lastReportedState = stateKey;
    chrome.runtime.sendMessage(
      { type: STATUS_MESSAGE, pageState },
      () => void chrome.runtime.lastError
    );
    return pageState;
  }

  function observePageChanges() {
    observer = new MutationObserver(() => {
      pageUpdateRevision += 1;
      submitSearchIfReady();
      if (globalThis.LuxMedDetector.hasResultsReadyMarker(document)) {
        reportPageState();
      }
      if (pageReportScheduled) {
        return;
      }
      pageReportScheduled = true;
      void waitUntilPageStable().then(() => {
        pageReportScheduled = false;
        submitSearchIfReady();
        reportPageState();
      }).catch((error) => {
        pageReportScheduled = false;
        reportFlowError(error);
      });
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "disabled", "style"]
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === "DISMISS_SKIP_APPOINTMENT_PROMPT") {
      void (async () => {
        try {
          if (!(await dismissSkipAppointmentPrompt())) {
            throw new Error("Nie znaleziono przycisku „Pomiń” na stronie.");
          }
          await waitForSearchButtonEnabled();
          sendResponse({ ok: true });
        } catch (error) {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      })();
      return true;
    }

    if (message.type === "SELECT_RECENT_SEARCH") {
      if (flow.servicePhase === SERVICE_PHASE.SELECTING) {
        sendResponse({ ok: true, inProgress: true });
        return false;
      }

      const recentSearchButton = getRecentSearchButton();
      if (!flow.serviceClicked) {
        if (
          !(recentSearchButton instanceof HTMLButtonElement) ||
          recentSearchButton.disabled ||
          recentSearchButton.getClientRects().length === 0
        ) {
          sendResponse({
            ok: false,
            error: "Nie znaleziono aktywnej ostatnio wyszukiwanej usługi."
          });
          return false;
        }
      }

      transitionFlow(FLOW_EVENT.BEGIN_SERVICE_SELECTION);
      void (async () => {
        try {
          if (!flow.serviceClicked) {
            recentSearchButton.click();
            transitionFlow(FLOW_EVENT.SERVICE_CLICKED);
          }
          const promptDismissal = dismissSkipAppointmentPrompt();
          await new Promise((resolve) =>
            setTimeout(resolve, RECENT_SEARCH_SELECTION_DELAY_MS)
          );
          await promptDismissal;
          if (getSkipAppointmentPromptButton()) {
            const dismissed = await dismissSkipAppointmentPrompt();
            if (!dismissed) {
              throw new Error("Nie udało się pominąć sugestii zmiany usługi.");
            }
          }
          await waitForSearchButtonEnabled();
          if (message.doctorFilterEnabled === true) {
            await doctorFilter.clearDoctorSelection();
            await doctorFilter.applyDoctorSelection(message.doctors);
          } else {
            await doctorFilter.clearDoctorSelection();
          }
          transitionFlow(FLOW_EVENT.SERVICE_SELECTION_FINISHED);
          transitionFlow(FLOW_EVENT.REQUEST_SEARCH);
          submitSearchIfReady();
          reportPageState();
          sendResponse({
            ok: true,
            serviceName: recentSearchButton?.textContent?.trim() ?? ""
          });
        } catch (error) {
          transitionFlow(FLOW_EVENT.SERVICE_SELECTION_FAILED);
          reportPageState();
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      })();
      return true;
    }

    if (message.type === "SUBMIT_SEARCH") {
      if (
        flow.searchPhase === SEARCH_PHASE.SUBMITTED ||
        flow.searchPhase === SEARCH_PHASE.AWAITING_RESULTS
      ) {
        sendResponse({ ok: true, alreadySubmitted: true });
        return false;
      }
      if (!transitionFlow(FLOW_EVENT.BEGIN_SEARCH_CONFIGURATION)) {
        sendResponse({ ok: true, inProgress: true });
        return false;
      }

      void (async () => {
        try {
          if (message.doctorFilterEnabled === true) {
            await doctorFilter.clearDoctorSelection();
            await doctorFilter.applyDoctorSelection(message.doctors);
          } else {
            await doctorFilter.clearDoctorSelection();
          }
          transitionFlow(FLOW_EVENT.REQUEST_SEARCH);
          submitSearchIfReady();
          sendResponse({ ok: true });
        } catch (error) {
          transitionFlow(FLOW_EVENT.SEARCH_CONFIGURATION_FAILED);
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      })();
      return true;
    }

    if (message.type === "GET_DOCTORS") {
      void doctorFilter.getDoctorNames()
        .then((doctors) => sendResponse({ ok: true, doctors }))
        .catch((error) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          })
        );
      return true;
    }

    if (message.type === "APPLY_DOCTORS") {
      if (!transitionFlow(FLOW_EVENT.BEGIN_SEARCH_CONFIGURATION)) {
        sendResponse({ ok: true, inProgress: true });
        return false;
      }
      void (async () => {
        try {
          await doctorFilter.applyDoctorSelection(message.doctors ?? []);
          transitionFlow(FLOW_EVENT.FORCE_SEARCH_REQUEST);
          submitSearchIfReady();
          sendResponse({ ok: true });
        } catch (error) {
          transitionFlow(FLOW_EVENT.SEARCH_CONFIGURATION_FAILED);
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      })();
      return true;
    }

    if (message.type === "PREPARE_AUTO_REFRESH") {
      window.dispatchEvent(new Event("luxmed-monitor:prepare-auto-refresh"));
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "CANCEL_AUTO_REFRESH") {
      window.dispatchEvent(new Event("luxmed-monitor:cancel-auto-refresh"));
      sendResponse({ ok: true });
      return false;
    }

    if (message.type !== "CHECK_AND_REFRESH") {
      return false;
    }

    try {
      const pageState = getPageState();
      lastReportedState = JSON.stringify(pageState);
      sendResponse(pageState);
    } catch (error) {
      reportFlowError(error);
      sendResponse({
        isAppointmentPage: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
    return false;
  });

  observePageChanges();
  pageUpdateRevision += 1;
  submitSearchIfReady();
  if (globalThis.LuxMedDetector.hasResultsReadyMarker(document)) {
    reportPageState();
  } else {
    pageReportScheduled = true;
    void waitUntilPageStable().then(() => {
      pageReportScheduled = false;
      submitSearchIfReady();
      reportPageState();
    }).catch((error) => {
      pageReportScheduled = false;
      reportFlowError(error);
    });
  }
})();