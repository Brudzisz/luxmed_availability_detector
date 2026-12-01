(() => {
  const DEFAULT_STATE = {
    enabled: false,
    pendingStart: false,
    resultPageReady: false,
    tabId: null,
    status: globalThis.LuxMedMonitorMachine.STATUS.STOPPED,
    lastAvailability: "unknown",
    lastCheckedAt: null
  };

  async function read() {
    const { monitorState } = await chrome.storage.local.get("monitorState");
    return { ...DEFAULT_STATE, ...monitorState };
  }

  async function update(changes) {
    const current = await read();
    const next = { ...current, ...changes };
    await chrome.storage.local.set({ monitorState: next });
    return next;
  }

  async function getDoctorFilter() {
    const { doctorFilterConfigured, doctorFilterEnabled, selectedDoctors } =
      await chrome.storage.local.get([
        "doctorFilterConfigured",
        "doctorFilterEnabled",
        "selectedDoctors"
      ]);
    const doctors = Array.isArray(selectedDoctors)
      ? selectedDoctors.filter((doctor) => typeof doctor === "string")
      : [];
    const enabled =
      typeof doctorFilterEnabled === "boolean"
        ? doctorFilterEnabled
        : doctorFilterConfigured === true && doctors.length > 0;
    return {
      configured: doctorFilterConfigured === true,
      enabled,
      doctors: enabled ? doctors : []
    };
  }

  globalThis.LuxMedMonitorStore = { read, update, getDoctorFilter };
})();
