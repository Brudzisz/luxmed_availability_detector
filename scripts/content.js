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
  const doctorFilter = globalThis.LuxMedDoctorFilter;
  let lastReportedState = "";
  let observer;
  let pageUpdateRevision = 0;
  let pageReportScheduled = false;
  let recentSearchClickAttempted = false;
  let shouldSubmitSearch = false;
  let searchSubmitScheduled = false;
  let searchSubmitAttempted = false;
  let searchSubmissionPending = false;
  let searchSubmissionStartedAt = 0;
  let recentSearchFlowActive = false;
  let skipPromptDismissalPromise = null;
  let allowSearchRetryWhenStopped = false;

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
      searchSubmissionPending &&
      (detectedState.hasNoTermsMessage ||
        detectedState.hasAppointmentCue ||
        (!hasSearchButton && detectedState.hasAppointmentRoute))
    ) {
      searchSubmissionPending = false;
    }
    if (
      searchSubmitAttempted &&
      hasSearchButton &&
      !searchButton.disabled &&
      !detectedState.hasResultsReady &&
      !detectedState.hasNoTermsMessage &&
      Date.now() - searchSubmissionStartedAt >=
        SEARCH_SUBMISSION_RETRY_DELAY_MS
    ) {
      searchSubmissionPending = false;
      searchSubmitAttempted = false;
      searchSubmissionStartedAt = 0;
    }

    return {
      ...detectedState,
      hasSkipAppointmentPrompt: Boolean(getSkipAppointmentPromptButton()),
      isSelectingService: recentSearchFlowActive,
      hasRecentSearch: Boolean(
        recentSearchButton &&
        !recentSearchButton.disabled &&
        recentSearchButton.getClientRects().length > 0
      ),
      hasSearchForm: Boolean(
        hasSearchButton && !detectedState.hasResultsReady
      ),
      hasDoctorField: Boolean(doctorFilter.getDoctorInput()),
      isSubmittingSearch: searchSubmissionPending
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
    if (searchSubmitScheduled) {
      return;
    }

    searchSubmitScheduled = true;
    chrome.runtime.sendMessage(
      {
        type: "WAIT_BEFORE_SEARCH",
        allowWhenStopped: allowSearchRetryWhenStopped
      },
      (response) => {
        searchSubmitScheduled = false;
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
    if (
      !shouldSubmitSearch ||
      searchSubmitAttempted ||
      searchSubmitScheduled
    ) {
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

    searchSubmitAttempted = true;
    shouldSubmitSearch = false;
    allowSearchRetryWhenStopped = false;
    searchSubmissionPending = true;
    searchSubmissionStartedAt = Date.now();
    try {
      activateSearchButton(searchButton);
    } catch (error) {
      searchSubmitAttempted = false;
      searchSubmissionPending = false;
      shouldSubmitSearch = true;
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
      if (recentSearchFlowActive) {
        sendResponse({ ok: true, inProgress: true });
        return false;
      }

      const recentSearchButton = getRecentSearchButton();
      if (!recentSearchClickAttempted) {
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

        recentSearchClickAttempted = true;
        recentSearchButton.click();
      }

      recentSearchFlowActive = true;
      void (async () => {
        try {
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
          allowSearchRetryWhenStopped = true;
          shouldSubmitSearch = true;
          submitSearchIfReady();
          recentSearchFlowActive = false;
          reportPageState();
          sendResponse({
            ok: true,
            serviceName: recentSearchButton?.textContent?.trim() ?? ""
          });
        } catch (error) {
          recentSearchFlowActive = false;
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
      if (searchSubmitAttempted) {
        sendResponse({ ok: true, alreadySubmitted: true });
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
          allowSearchRetryWhenStopped = true;
          shouldSubmitSearch = true;
          submitSearchIfReady();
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
      void (async () => {
        try {
          await doctorFilter.applyDoctorSelection(message.doctors ?? []);
          searchSubmitAttempted = false;
          allowSearchRetryWhenStopped = true;
          shouldSubmitSearch = true;
          submitSearchIfReady();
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