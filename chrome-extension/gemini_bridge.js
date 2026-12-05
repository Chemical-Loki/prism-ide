const BACKEND_URL = "http://127.0.0.1:8000";
let isBusy = false;

console.log("[PrismIDE] Gemini DOM bridge active (mode picker + scaffold stream guard enabled).");

function findPromptEditor() {
  return (
    document.querySelector('div.ql-editor[contenteditable="true"]') ||
    document.querySelector('rich-textarea div[contenteditable="true"]') ||
    document.querySelector('div[contenteditable="true"][role="textbox"]')
  );
}

function findSendButton() {
  return (
    document.querySelector('button[aria-label="Send message"]') ||
    document.querySelector('button[aria-label*="Send" i]') ||
    document.querySelector("button.send-button") ||
    document.querySelector('button[data-test-id="send-button"]')
  );
}

function findModelPickerButton() {
  return (
    document.querySelector('button[aria-label*="mode picker" i]') ||
    document.querySelector('button[aria-label*="model" i]') ||
    document.querySelector('[data-test-id="bard-mode-menu-button"]') ||
    document.querySelector(".model-picker-button") ||
    [...document.querySelectorAll('button[aria-haspopup="menu"]')].find(
      (btn) => !/upload|tools|menu|settings/i.test(btn.getAttribute("aria-label") || "")
    )
  );
}

async function readDropdownOptions(openMenu = true) {
  const pickerBtn = findModelPickerButton();
  if (!pickerBtn) return [];

  if (openMenu) {
    pickerBtn.click();
    await new Promise((r) => setTimeout(r, 250));
  }

  const items = Array.from(
    document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], mat-option')
  );

  return items
    .map((el) => {
      const label = (el.innerText || el.textContent || "").split("\n")[0].trim();
      const disabled =
        el.getAttribute("aria-disabled") === "true" ||
        el.hasAttribute("disabled") ||
        Boolean(el.querySelector('mat-icon[fonticon="lock"]'));
      return { el, label, enabled: !disabled };
    })
    .filter(
      (item) =>
        item.label.length > 0 &&
        item.label.length < 40 &&
        !/upload|drive|photos|image|canvas|deep research/i.test(item.label)
    );
}

async function discoverAndReportModels() {
  try {
    const options = await readDropdownOptions(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    if (!options.length) return;

    await fetch(`${BACKEND_URL}/bridge/capabilities`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        models: options.map(({ label, enabled }) => ({ label, enabled })),
      }),
    });
    console.log("[PrismIDE] Discovered Gemini models:", options.map((o) => o.label));
  } catch (err) {
    console.warn("[PrismIDE] Could not read model dropdown:", err);
  }
}

async function ensureModelSelected(targetLabel) {
  if (!targetLabel) return;
  const pickerBtn = findModelPickerButton();
  if (!pickerBtn) return;

  if ((pickerBtn.innerText || "").toLowerCase().includes(targetLabel.toLowerCase())) {
    return;
  }

  const options = await readDropdownOptions(true);
  const match = options.find(
    (o) => o.enabled && o.label.toLowerCase().includes(targetLabel.toLowerCase())
  );

  if (match) {
    match.el.click();
    await new Promise((r) => setTimeout(r, 250));
    console.log(`[PrismIDE] Switched Gemini model to: ${match.label}`);
  } else {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }
}

function getLatestModelResponseText() {
  const responses = document.querySelectorAll(
    "model-response message-content, .model-response-text, message-content"
  );
  if (!responses.length) return "";
  const last = responses[responses.length - 1];
  return (last.innerText || last.textContent || "").trim();
}

function isStillGenerating() {
  return Boolean(
    document.querySelector('button[aria-label*="Stop" i]') ||
    document.querySelector('mat-icon[fonticon="stop"]')
  );
}

async function injectAndWaitForGemini(promptText, targetModel) {
  const editor = findPromptEditor();
  if (!editor) {
    throw new Error("Gemini prompt input box not found on page.");
  }

  await ensureModelSelected(targetModel);

  const previousResponse = getLatestModelResponseText();

  editor.focus();
  document.execCommand("selectAll", false, null);
  const inserted = document.execCommand("insertText", false, promptText);
  if (!inserted) {
    editor.textContent = promptText;
    editor.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText", data: promptText })
    );
  }

  let sendBtn = null;
  for (let i = 0; i < 30; i++) {
    const candidate = findSendButton();
    if (
      candidate &&
      !candidate.disabled &&
      candidate.getAttribute("aria-disabled") !== "true"
    ) {
      sendBtn = candidate;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  if (sendBtn) {
    sendBtn.click();
  } else {
    editor.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
      })
    );
  }

  const startTime = Date.now();
  let stableTicks = 0;
  let lastSeen = "";

  // 120s max timeout + 3.2s stability window (4 x 800ms) for large multi-file JSON scaffolds
  while (Date.now() - startTime < 120000) {
    await new Promise((r) => setTimeout(r, 800));
    const current = getLatestModelResponseText();
    const generating = isStillGenerating();

    if (current && current !== previousResponse && !generating) {
      if (current === lastSeen) {
        stableTicks += 1;
        if (stableTicks >= 4) {
          return current;
        }
      } else {
        stableTicks = 0;
        lastSeen = current;
      }
    }
  }

  throw new Error("Timed out waiting for Gemini response.");
}

async function pollLoop() {
  if (isBusy) return;
  try {
    const res = await fetch(`${BACKEND_URL}/dispatch/next`);
    if (!res.ok) return;
    const data = await res.json();
    if (!data.has_job || !data.job) return;

    isBusy = true;
    const job = data.job;
    console.log(
      `[PrismIDE] Executing job ${job.job_id} (target model: ${job.target_model || "default"})...`
    );

    const aiResponse = await injectAndWaitForGemini(
      job.assembled_prompt,
      job.target_model
    );

    await fetch(`${BACKEND_URL}/dispatch/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        job_id: job.job_id,
        ai_response: aiResponse,
        provider: "gemini_web",
      }),
    });
    console.log(`[PrismIDE] Completed and cached job ${job.job_id}.`);
  } catch (err) {
    console.error("[PrismIDE] Bridge error:", err);
  } finally {
    isBusy = false;
  }
}

setTimeout(discoverAndReportModels, 2000);
setInterval(pollLoop, 600);