const statusElement = document.getElementById("status");
const lastCheckElement = document.getElementById("last-check");
const startButton = document.getElementById("start");
const stopButton = document.getElementById("stop");
const chooseDoctorsCheckbox = document.getElementById("choose-doctors");
const doctorSelectionElement = document.getElementById("doctor-selection");
const doctorMessageElement = document.getElementById("doctor-message");
const doctorListElement = document.getElementById("doctor-list");
const emailNotificationCheckbox = document.getElementById(
  "email-notification-enabled"
);
const emailRecipientInput = document.getElementById("email-recipient");
const emailMessageElement = document.getElementById("email-message");
const { STATUS } = globalThis.LuxMedMonitorMachine;

const STATUS_TEXT = {
  [STATUS.STOPPED]: "Monitor jest wyłączony.",
  monitoring: "Monitor działa na karcie Lux Med.",
  [STATUS.CHECKING]: "Sprawdzam dostępność terminów…",
  [STATUS.SELECTING_SERVICE]: "Wybieram ostatnio wyszukiwaną usługę…",
  [STATUS.SEARCHING]: "Wyszukuję terminy…",
  [STATUS.REFRESHING]: "Odświeżam stronę…",
  [STATUS.SEARCH_ERROR]: "Wyszukiwanie nie powiodło się; monitor ponowi próbę.",
  [STATUS.AVAILABLE]: "Wykryto dostępny termin! Wybierz go na stronie.",
  [STATUS.NO_TERMS]: "Brak dostępnych terminów.",
  [STATUS.PAGE_NOT_DETECTED]: "Nie rozpoznano etapu; monitor ponowi próbę.",
  [STATUS.AUDIO_ERROR]: "Termin wykryty, ale nie udało się odtworzyć dźwięku.",
  [STATUS.EMAIL_ERROR]: "Termin wykryty, ale nie udało się otworzyć szkicu e-maila.",
  [STATUS.REFRESH_ERROR]: "Odświeżenie nie powiodło się; monitor ponowi próbę."
};

let availableDoctors = [];
let selectedDoctors = [];
let doctorListLoading = false;
let activeTabId = null;
let activeTabIsLuxMed = false;

function displayStatus(state) {
  const savedStatus = state.status ?? STATUS.STOPPED;
  const isCurrentResultsPage =
    state.resultPageReady &&
    state.tabId === activeTabId &&
    activeTabIsLuxMed;
  const status =
    [
      STATUS.AVAILABLE,
      STATUS.NO_TERMS,
      STATUS.AUDIO_ERROR
    ].includes(
      savedStatus
    ) &&
    !isCurrentResultsPage
      ? state.enabled
        ? "monitoring"
        : STATUS.STOPPED
      : savedStatus;
  const isError =
    status === STATUS.PAGE_NOT_DETECTED ||
    status === STATUS.AUDIO_ERROR ||
    status === STATUS.EMAIL_ERROR ||
    status === STATUS.REFRESH_ERROR ||
    status === STATUS.SEARCH_ERROR;
  const statusMessage = state.pendingStart
    ? "Wyszukiwanie terminów. Monitor włączy się po wyświetleniu wyników."
    : (status === STATUS.PAGE_NOT_DETECTED ||
        status === STATUS.AUDIO_ERROR ||
        status === STATUS.EMAIL_ERROR ||
        status === STATUS.REFRESH_ERROR ||
        status === STATUS.SEARCH_ERROR) &&
      state.error
    ? `${STATUS_TEXT[status]} ${state.error}`
    : STATUS_TEXT[status] ?? STATUS_TEXT.checking;
  statusElement.textContent = statusMessage;
  statusElement.dataset.state = isError ? "error" : status;
  const isStarting = state.status === STATUS.CHECKING && !state.enabled;
  startButton.disabled = state.enabled || state.pendingStart || isStarting;
  startButton.textContent = state.pendingStart
    ? "Wyszukiwanie terminów…"
    : isStarting
      ? "Sprawdzam stronę…"
      : "Zastosuj i włącz monitor";
  stopButton.disabled = !state.enabled && !state.pendingStart;
  lastCheckElement.textContent = state.lastCheckedAt
    ? `Ostatnie sprawdzenie: ${new Date(state.lastCheckedAt).toLocaleTimeString("pl-PL")}`
    : "";
}

function displayDoctorMessage(message, isError = false) {
  doctorMessageElement.textContent = message;
  doctorMessageElement.dataset.state = isError ? "error" : "";
}

function displayEmailMessage(message, isError = false) {
  emailMessageElement.textContent = message;
  emailMessageElement.dataset.state = isError ? "error" : "";
}

async function saveEmailSettings() {
  await chrome.storage.local.set({
    emailNotificationEnabled: emailNotificationCheckbox.checked,
    notificationEmail: emailRecipientInput.value.trim()
  });
  displayEmailMessage(
    emailNotificationCheckbox.checked
      ? "Szkic otworzy się po wykryciu terminu; wysłanie wymaga zatwierdzenia."
      : "Powiadomienie e-mail jest wyłączone."
  );
}

function renderDoctors() {
  doctorListElement.replaceChildren();
  const doctors = [
    ...availableDoctors,
    ...selectedDoctors.filter((doctor) => !availableDoctors.includes(doctor))
  ];

  doctors.forEach((doctor, index) => {
    const label = document.createElement("label");
    label.className = "doctor-option";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = doctor;
    checkbox.checked = selectedDoctors.includes(doctor);
    checkbox.addEventListener("change", () => {
      selectedDoctors = Array.from(
        doctorListElement.querySelectorAll('input[type="checkbox"]:checked'),
        (input) => input.value
      );
      void chrome.storage.local.set({
        selectedDoctors,
        doctorFilterConfigured: true
      }).catch((error) => {
        displayDoctorMessage(
          error instanceof Error ? error.message : String(error),
          true
        );
      });
    });

    const name = document.createElement("span");
    name.textContent = availableDoctors.includes(doctor)
      ? doctor
      : `${doctor} (niedostępny na tej stronie)`;
    label.htmlFor = `doctor-${index}`;
    checkbox.id = `doctor-${index}`;
    label.append(checkbox, name);
    doctorListElement.append(label);
  });
}

async function getActiveLuxMedTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    throw new Error("Nie znaleziono aktywnej karty.");
  }
  return tab;
}

async function loadDoctors() {
  doctorListLoading = true;
  displayDoctorMessage("Pobieram listę lekarzy…");
  try {
    const tab = await getActiveLuxMedTab();
    const result = await chrome.runtime.sendMessage({
      type: "GET_DOCTORS",
      tabId: tab.id
    });
    if (!result?.ok) {
      throw new Error(result?.error ?? "Nie udało się pobrać listy lekarzy.");
    }

    availableDoctors = result.doctors;
    renderDoctors();
    displayDoctorMessage(
      availableDoctors.length
        ? `Znaleziono lekarzy: ${availableDoctors.length}.`
        : "Nie znaleziono lekarzy na stronie."
    );
  } catch (error) {
    displayDoctorMessage(
      error instanceof Error ? error.message : String(error),
      true
    );
  } finally {
    doctorListLoading = false;
  }
}

async function loadState() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  try {
    const hostname = new URL(tab?.url ?? "").hostname;
    activeTabIsLuxMed =
      hostname === "luxmed.pl" || hostname.endsWith(".luxmed.pl");
  } catch {
    activeTabIsLuxMed = false;
  }
  const state = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  displayStatus(state);
  return state;
}

chooseDoctorsCheckbox.addEventListener("change", async () => {
  doctorSelectionElement.hidden = !chooseDoctorsCheckbox.checked;
  try {
    await chrome.storage.local.set({
      doctorFilterConfigured: true,
      doctorFilterEnabled: chooseDoctorsCheckbox.checked
    });
    if (chooseDoctorsCheckbox.checked) {
      void loadDoctors();
    }
  } catch (error) {
    displayDoctorMessage(
      error instanceof Error ? error.message : String(error),
      true
    );
  }
});

emailNotificationCheckbox.addEventListener("change", () => {
  emailRecipientInput.disabled = !emailNotificationCheckbox.checked;
  void saveEmailSettings().catch((error) => {
    displayEmailMessage(
      error instanceof Error ? error.message : String(error),
      true
    );
  });
});

emailRecipientInput.addEventListener("change", () => {
  void saveEmailSettings().catch((error) => {
    displayEmailMessage(
      error instanceof Error ? error.message : String(error),
      true
    );
  });
});

startButton.addEventListener("click", async () => {
  if (chooseDoctorsCheckbox.checked && doctorListLoading) {
    displayDoctorMessage("Poczekaj na załadowanie listy lekarzy.");
    return;
  }

  if (emailNotificationCheckbox.checked && !emailRecipientInput.checkValidity()) {
    emailRecipientInput.reportValidity();
    displayEmailMessage("Podaj prawidłowy adres odbiorcy.", true);
    return;
  }

  startButton.disabled = true;
  try {
    await chrome.storage.local.set({
      selectedDoctors,
      doctorFilterEnabled: chooseDoctorsCheckbox.checked,
      emailNotificationEnabled: emailNotificationCheckbox.checked,
      notificationEmail: emailRecipientInput.value.trim(),
      ...(chooseDoctorsCheckbox.checked
        ? { doctorFilterConfigured: true }
        : {})
    });
    const tab = await getActiveLuxMedTab();
    const result = await chrome.runtime.sendMessage({
      type: "START_MONITOR",
      tabId: tab.id
    });
    if (!result?.ok) {
      throw new Error(
        result?.error ?? "Nie udało się uruchomić monitorowania."
      );
    }
    const state = await loadState();
    let doctorMessage = "";
    if (state.pendingStart) {
      doctorMessage =
        "Wyszukiwanie rozpoczęte. Monitor włączy się po wyświetleniu wyników.";
    } else if (state.enabled) {
      doctorMessage = chooseDoctorsCheckbox.checked
        ? "Wybór lekarzy zastosowano. Monitor jest włączony."
        : "Monitor jest włączony.";
    } else if (result.pending) {
      doctorMessage =
        "Wyszukiwanie rozpoczęte. Monitor włączy się po wyświetleniu wyników.";
    }
    displayDoctorMessage(doctorMessage);
  } catch (error) {
    displayDoctorMessage(
      error instanceof Error ? error.message : String(error),
      true
    );
    statusElement.textContent =
      error instanceof Error ? error.message : String(error);
    statusElement.dataset.state = "error";
    startButton.disabled = false;
  }
});

stopButton.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "STOP_MONITOR" });
  await loadState();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.monitorState?.newValue) {
    displayStatus(changes.monitorState.newValue);
  }
});

void chrome.storage.local
  .get([
    "selectedDoctors",
    "doctorFilterEnabled",
    "doctorFilterConfigured",
    "emailNotificationEnabled",
    "notificationEmail"
  ])
  .then((settings) => {
    selectedDoctors = Array.isArray(settings.selectedDoctors)
      ? settings.selectedDoctors.filter((doctor) => typeof doctor === "string")
      : [];
    chooseDoctorsCheckbox.checked =
      typeof settings.doctorFilterEnabled === "boolean"
        ? settings.doctorFilterEnabled
        : settings.doctorFilterConfigured === true &&
          selectedDoctors.length > 0;
    emailNotificationCheckbox.checked =
      settings.emailNotificationEnabled === true;
    emailRecipientInput.value =
      typeof settings.notificationEmail === "string"
        ? settings.notificationEmail
        : "";
    emailRecipientInput.disabled = !emailNotificationCheckbox.checked;
    displayEmailMessage(
      emailNotificationCheckbox.checked
        ? "Szkic otworzy się po wykryciu terminu; wysłanie wymaga zatwierdzenia."
        : "Powiadomienie e-mail jest wyłączone."
    );
    doctorSelectionElement.hidden = !chooseDoctorsCheckbox.checked;
    renderDoctors();
    if (chooseDoctorsCheckbox.checked) {
      void loadDoctors();
    } else if (selectedDoctors.length) {
      displayDoctorMessage(
        `Zapisany wybór lekarzy: ${selectedDoctors.length}.`
      );
    }
  });

void loadState();