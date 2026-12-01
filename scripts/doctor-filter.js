(() => {
  const DOCTOR_DROPDOWN_SETTLE_DELAY_MS = 2000;
  const DOCTOR_SELECTION_SETTLE_DELAY_MS = 1000;
  const DOCTOR_INPUT_SELECTOR =
    'app-dropdown-multiselect-control#doctors input[type="text"]';

  function getDoctorInput() {
    return (
      Array.from(document.querySelectorAll(DOCTOR_INPUT_SELECTOR)).find(
        (input) =>
          input instanceof HTMLInputElement &&
          input.getClientRects().length > 0
      ) ?? null
    );
  }

  function getDoctorOptions() {
    const doctorControl = document.querySelector(
      "app-dropdown-multiselect-control#doctors"
    );
    return Array.from(
      doctorControl?.querySelectorAll("li.dropdown-list-group-item") ?? []
    ).filter(
      (item) =>
        item.getClientRects().length > 0 &&
        item.querySelector(".form-check-label") &&
        item.querySelector('input[type="checkbox"]')
    );
  }

  function waitForDoctorInput() {
    return new Promise((resolve, reject) => {
      const currentInput = getDoctorInput();
      if (currentInput) {
        resolve(currentInput);
        return;
      }

      let timeout;
      const mutationObserver = new MutationObserver(() => {
        const input = getDoctorInput();
        if (input) {
          clearTimeout(timeout);
          mutationObserver.disconnect();
          resolve(input);
        }
      });
      timeout = setTimeout(() => {
        mutationObserver.disconnect();
        reject(new Error("Nie znaleziono pola wyboru lekarza na stronie."));
      }, 5000);
      mutationObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style"]
      });
    });
  }

  function waitForDoctorOptions() {
    return new Promise((resolve, reject) => {
      let timeout;
      const mutationObserver = new MutationObserver(() => {
        const options = getDoctorOptions();
        if (options.length) {
          clearTimeout(timeout);
          mutationObserver.disconnect();
          resolve(options);
        }
      });

      const options = getDoctorOptions();
      if (options.length) {
        resolve(options);
        return;
      }

      mutationObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style"]
      });
      timeout = setTimeout(() => {
        mutationObserver.disconnect();
        reject(new Error("Nie udało się otworzyć listy lekarzy na stronie."));
      }, 8000);
    });
  }

  async function openDoctorOptions(doctorInput) {
    if (!getDoctorOptions().length) {
      doctorInput.click();
      await waitForDoctorOptions();
      await new Promise((resolve) =>
        setTimeout(resolve, DOCTOR_DROPDOWN_SETTLE_DELAY_MS)
      );
    }
  }

  function normalizeDoctorName(name) {
    return name.replace(/\s+/g, " ").trim().toLocaleLowerCase("pl");
  }

  function readDoctorOption(item) {
    const label = item.querySelector(".form-check-label");
    const checkbox = item.querySelector('input[type="checkbox"]');
    return {
      name: label?.textContent?.replace(/\s+/g, " ").trim() ?? "",
      checkbox
    };
  }

  function getDoctorClearButton(doctorInput) {
    const doctorControl = doctorInput.closest(
      "app-dropdown-multiselect-control#doctors"
    );
    const clearButton = doctorControl?.querySelector(
      ".dropdown-multiselect-clear"
    );
    return clearButton instanceof HTMLElement &&
      clearButton.getClientRects().length > 0
      ? clearButton
      : null;
  }

  function waitForDoctorSelectionClear(doctorInput) {
    return new Promise((resolve, reject) => {
      if (!getDoctorClearButton(doctorInput)) {
        resolve();
        return;
      }

      let timeout;
      const mutationObserver = new MutationObserver(() => {
        if (!getDoctorClearButton(doctorInput)) {
          clearTimeout(timeout);
          mutationObserver.disconnect();
          resolve();
        }
      });
      mutationObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style"]
      });
      timeout = setTimeout(() => {
        mutationObserver.disconnect();
        reject(new Error("Nie udało się wyczyścić poprzedniego wyboru lekarzy."));
      }, 3000);
    });
  }

  async function clearDoctorSelection() {
    const doctorInput = await waitForDoctorInput();
    const clearButton = getDoctorClearButton(doctorInput);
    if (clearButton) {
      clearButton.click();
      await waitForDoctorSelectionClear(doctorInput);
    }
  }

  async function findDoctorOption(doctorInput, doctorName) {
    const normalizedName = normalizeDoctorName(doctorName);
    let matchingOption = getDoctorOptions()
      .map(readDoctorOption)
      .find(({ name }) => normalizeDoctorName(name) === normalizedName);

    if (!matchingOption) {
      doctorInput.click();
      await waitForDoctorOptions();
      matchingOption = getDoctorOptions()
        .map(readDoctorOption)
        .find(({ name }) => normalizeDoctorName(name) === normalizedName);
    }

    if (!(matchingOption?.checkbox instanceof HTMLInputElement)) {
      throw new Error(`Nie udało się znaleźć lekarza: ${doctorName}.`);
    }
    return matchingOption;
  }

  function getDoctorDropdownChevron(doctorInput) {
    let container = doctorInput.parentElement;
    while (container) {
      const chevron = container.querySelector(
        ".dropdown-chevron-click-area"
      );
      if (chevron instanceof HTMLElement) {
        return chevron;
      }
      container = container.parentElement;
    }

    throw new Error("Nie znaleziono strzałki zatwierdzającej wybór lekarzy.");
  }

  async function getDoctorNames() {
    const doctorInput = await waitForDoctorInput();
    await openDoctorOptions(doctorInput);
    return Array.from(
      new Set(
        getDoctorOptions()
          .map((item) => readDoctorOption(item).name)
          .filter(Boolean)
      )
    );
  }

  async function applyDoctorSelection(doctorNames) {
    const doctorInput = await waitForDoctorInput();
    await openDoctorOptions(doctorInput);

    const selectedNames = new Set(doctorNames.map(normalizeDoctorName));
    const availableOptions = getDoctorOptions().map(readDoctorOption);
    const availableNames = new Set(
      availableOptions.map(({ name }) => normalizeDoctorName(name))
    );
    const missingNames = doctorNames.filter(
      (name) => !availableNames.has(normalizeDoctorName(name))
    );
    if (missingNames.length) {
      throw new Error(
        `Nie znaleziono wybranych lekarzy: ${missingNames.join(", ")}. Odśwież listę lekarzy.`
      );
    }

    for (const option of availableOptions) {
      const normalizedName = normalizeDoctorName(option.name);
      const shouldBeSelected = selectedNames.has(normalizedName);
      const matchingOption = await findDoctorOption(doctorInput, option.name);
      if (matchingOption.checkbox.checked !== shouldBeSelected) {
        matchingOption.checkbox.click();
        if (matchingOption.checkbox.checked !== shouldBeSelected) {
          throw new Error(`Nie udało się ustawić filtra dla lekarza: ${option.name}.`);
        }
      }
    }

    getDoctorDropdownChevron(doctorInput).click();
    await new Promise((resolve) =>
      setTimeout(resolve, DOCTOR_SELECTION_SETTLE_DELAY_MS)
    );

    return { ok: true, doctors: doctorNames };
  }

  globalThis.LuxMedDoctorFilter = {
    getDoctorInput,
    getDoctorNames,
    clearDoctorSelection,
    applyDoctorSelection
  };
})();
