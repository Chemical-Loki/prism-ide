const BACKEND_URL = "http://127.0.0.1:8000";
let isBusy = false;
let backendOfflineLogged = false;
let modelsReported = false;
let pollTimerId = null;

console.log("[PrismIDE] Gemini DOM bridge active (MV3 worker fetch + resilient model router).");

async function bridgeFetch(path, options = {}) {
  const url = `${BACKEND_URL}${path}`;
  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
    const resp = await chrome.runtime.sendMessage({
      type: "PRISM_FETCH",
      url,
      options,
    });
    if (!resp) {
      throw new Error("Chrome extension background worker did not respond (reload extension).");
    }
    if (resp.error) {
      throw new Error(resp.error);
    }
    return {
      ok: resp.ok,
      status: resp.status,
      json: async () => JSON.parse(resp.text || "{}"),
      text: async () => resp.text || "",
    };
  }
  return fetch(url, options);
}

function findPromptEditor() {
  return (
    document.querySelector('div.ql-editor[contenteditable="true"]') ||
    document.querySelector('rich-textarea div[contenteditable="true"]') ||
    document.querySelector('rich-textarea [contenteditable="true"]') ||
    document.querySelector('div[contenteditable="true"][aria-label*="prompt" i]') ||
    document.querySelector('div[contenteditable="true"][role="textbox"]') ||
    document.querySelector('textarea[aria-label*="prompt" i]')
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
    [...document.querySelectorAll('button[aria-haspopup="menu"]')].find((btn) => {
      const lbl = `${btn.getAttribute("aria-label") || ""} ${btn.textContent || ""}`.trim();
      if (/upload|tools|menu|settings|share|export|conversation|options|more|account|profile|help|history/i.test(lbl)) {
        return false;
      }
      return /\b(gemini|flash|pro|thinking|fast|deep|model|mode|\d+\.\d+)\b/i.test(lbl);
    })
  );
}

function getOpenMenuItems() {
  return Array.from(
    document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], mat-option')
  );
}

async function closeDropdownMenu() {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await new Promise((r) => setTimeout(r, 80));
  if (getOpenMenuItems().length > 0 && document.body) {
    document.body.click();
  }
}

async function readDropdownOptions(openMenu = true) {
  const pickerBtn = findModelPickerButton();
  if (!pickerBtn) return [];

  if (openMenu && getOpenMenuItems().length === 0) {
    pickerBtn.click();
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      if (getOpenMenuItems().length > 0) break;
    }
  }

  const items = getOpenMenuItems();
  const seen = new Set();

  return items
    .map((el) => {
      const label = (el.innerText || el.textContent || "").split("\n")[0].trim();
      const disabled =
        el.getAttribute("aria-disabled") === "true" ||
        el.hasAttribute("disabled") ||
        el.classList.contains("mat-mdc-menu-item-disabled") ||
        Boolean(el.querySelector('mat-icon[fonticon="lock"]'));
      return { el, label, enabled: !disabled };
    })
    .filter((item) => {
      if (
        item.label.length === 0 ||
        item.label.length >= 40 ||
        !/\b(gemini|flash|pro|thinking|fast|deep|auto|reasoning|experimental|hydrogen|carbon|neon|\d+\.\d+)\b/i.test(item.label) ||
        /upload|drive|photos|image|canvas|deep research|share|export|pin|rename|delete|drafts|modify/i.test(item.label)
      ) {
        return false;
      }
      const key = item.label.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

async function discoverAndReportModels() {
  if (isBusy) return false;
  const editor = findPromptEditor();
  if (editor && document.activeElement === editor) return false;

  try {
    const options = await readDropdownOptions(true);
    await closeDropdownMenu();
    if (!options.length) return false;

    const res = await bridgeFetch("/bridge/capabilities", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        models: options.map(({ label, enabled }) => ({ label, enabled })),
      }),
    });
    if (res.ok) {
      modelsReported = true;
      console.log("[PrismIDE] Discovered Gemini models:", options.map((o) => o.label));
      return true;
    }
  } catch (err) {
    const msg = err ? String(err.message || err) : "";
    if (!/failed to fetch|err_connection_refused|networkerror/i.test(msg)) {
      console.warn("[PrismIDE] Could not read model dropdown:", err);
    }
  }
  return false;
}

function labelsMatch(a, b) {
  const x = (a || "").trim().toLowerCase();
  const y = (b || "").trim().toLowerCase();
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

function pickFallbackByTier(options, tier) {
  const enabled = options.filter((o) => o.enabled);
  if (!enabled.length) return null;
  const patterns =
    tier === "deep"
      ? [/\bpro\b/i, /\bthinking\b/i, /\bdeep\b/i, /\breasoning\b/i, /\bcarbon\b/i, /\bneon\b/i]
      : [/\bflash[- ]?lite\b/i, /\bfast\b/i, /\bflash\b/i, /\bhydrogen\b/i, /\bauto\b/i];
  for (const pat of patterns) {
    const hit = enabled.find((o) => pat.test(o.label));
    if (hit) return hit;
  }
  return enabled[0];
}

async function ensureModelSelected(targetLabel, complexityTier = "balanced") {
  if (!targetLabel && !complexityTier) return;
  try {
    const pickerBtn = findModelPickerButton();
    if (!pickerBtn) return;

    const currentLabel = (pickerBtn.innerText || pickerBtn.textContent || "").trim();
    if (targetLabel && labelsMatch(currentLabel, targetLabel)) {
      return;
    }

    const options = await readDropdownOptions(true);
    if (!options.length) {
      await closeDropdownMenu();
      return;
    }

    let match = targetLabel
      ? options.find((o) => o.enabled && labelsMatch(o.label, targetLabel))
      : null;

    if (!match) {
      match = pickFallbackByTier(options, complexityTier);
    }

    if (match && !labelsMatch(currentLabel, match.label)) {
      match.el.click();
      await new Promise((r) => setTimeout(r, 250));
      console.log(`[PrismIDE] Switched Gemini model to: ${match.label}`);
    } else {
      await closeDropdownMenu();
    }
  } catch (err) {
    console.warn("[PrismIDE] Model switch skipped safely:", err);
    await closeDropdownMenu();
  }
}

function getLatestModelResponseText() {
  const responses = document.querySelectorAll(
    "model-response message-content, .model-response-text, message-content"
  );
  if (!responses.length) return "";
  const last = responses[responses.length - 1];

  const clone = last.cloneNode(true);
  const fullRawText = clone.textContent || "";
  const hasPrismDelimiters = /<<<PRISM_(?:META|FILE|CMD|TERMINAL)[\s\S]*?>>>/.test(fullRawText);

  // Restore any LaTeX/KaTeX-rendered $...$ spans back to plain shell text
  clone.querySelectorAll("[data-math]").forEach((mathEl) => {
    const rawMath = (mathEl.getAttribute("data-math") || "")
      .replace(/\\vert\{\}/g, "|")
      .replace(/\\vert\b/g, "|")
      .replace(/\\_/g, "_")
      .replace(/\\&/g, "&");
    if (rawMath) {
      mathEl.replaceWith(document.createTextNode(`$${rawMath}$`));
    }
  });

  const codeBlocks = [];
  const preNodes = Array.from(clone.querySelectorAll("pre"));

  preNodes.forEach((pre, idx) => {
    const codeEl = pre.querySelector("code") || pre;
    const rawCode = (codeEl.textContent || "").replace(/\r\n/g, "\n").replace(/\n+$/, "");

    let lang = "";
    const langMatch = (codeEl.className || "").match(/language-([\w+-]+)/i);
    if (langMatch) {
      lang = langMatch[1];
    }

    const codeBlockHost = pre.closest("code-block, .code-block");
    if (codeBlockHost) {
      codeBlockHost
        .querySelectorAll(".code-block-decoration, button, mat-icon, [aria-label*='Copy' i]")
        .forEach((uiEl) => {
          if (!pre.contains(uiEl)) {
            uiEl.remove();
          }
        });
    }

    codeBlocks.push({ rawCode, lang });
    const marker = document.createTextNode(`\n__PRISM_PRE_BLOCK_${idx}__\n`);
    pre.replaceWith(marker);
  });

  let serialized = "";
  if (document.body) {
    const offscreen = document.createElement("div");
    offscreen.style.cssText =
      "position:fixed;left:-99999px;top:0;width:900px;opacity:0;pointer-events:none;z-index:-1;";
    offscreen.appendChild(clone);
    document.body.appendChild(offscreen);
    try {
      serialized = clone.innerText || clone.textContent || "";
    } finally {
      offscreen.remove();
    }
  } else {
    serialized = clone.textContent || "";
  }

  for (let i = 0; i < codeBlocks.length; i += 1) {
    const { rawCode, lang } = codeBlocks[i];
    const token = `__PRISM_PRE_BLOCK_${i}__`;
    const replacement =
      hasPrismDelimiters || rawCode.trimStart().startsWith("```")
        ? rawCode
        : `\`\`\`${lang}\n${rawCode}\n\`\`\``;
    serialized = serialized.replace(token, () => replacement);
  }

  return serialized.trim();
}

function isStillGenerating() {
  return Boolean(
    document.querySelector('button[aria-label*="Stop" i]') ||
    document.querySelector('mat-icon[fonticon="stop"]')
  );
}

async function injectAndWaitForGemini(promptText, targetModel, complexityTier) {
  const editor = findPromptEditor();
  if (!editor) {
    throw new Error("Gemini prompt input box not found on page.");
  }

  await ensureModelSelected(targetModel, complexityTier);

  const previousResponse = getLatestModelResponseText();
  const isScaffoldJob = promptText.includes("[TASK: SCAFFOLD_PROJECT]");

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

  // Give Gemini 2.5s to register submission and start streaming before polling stability
  await new Promise((r) => setTimeout(r, 2500));

  const startTime = Date.now();
  let stableTicks = 0;
  let lastSeen = "";

  while (Date.now() - startTime < 120000) {
    await new Promise((r) => setTimeout(r, 800));
    const current = getLatestModelResponseText();
    const generating = isStillGenerating();

    // For scaffold jobs, never accept a partial stream before <<<END_PRISM_FILE>>> appears
    const scaffoldComplete = !isScaffoldJob || current.includes("<<<END_PRISM_FILE>>>");

    if (current && current !== previousResponse && !generating && scaffoldComplete) {
      if (current === lastSeen) {
        stableTicks += 1;
        if (stableTicks >= 4) {
          return current;
        }
      } else {
        stableTicks = 0;
        lastSeen = current;
      }
    } else {
      stableTicks = 0;
      lastSeen = current;
    }
  }

  throw new Error("Timed out waiting for Gemini response.");
}

async function openNewGeminiChat() {
  const selectors = [
    'button[aria-label*="New chat" i]',
    'a[aria-label*="New chat" i]',
    '[data-test-id="new-chat-button"]',
    'button[mattooltip*="New chat" i]',
    '[role="button"][aria-label*="New chat" i]',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true") {
      el.click();
      modelsReported = false;
      console.log("[PrismIDE] Opened new Gemini chat for switched workspace.");
      await new Promise((r) => setTimeout(r, 300));
      return;
    }
  }

  // Fallback: navigate to clean /app (or /u/N/app) if sidebar New Chat button is hidden
  const match = window.location.pathname.match(/^(\/u\/\d+)?\/app/);
  const basePath = match ? `${match[1] || ""}/app` : "/app";
  const targetUrl = `${window.location.origin}${basePath}`;
  if (window.location.href !== targetUrl) {
    console.log("[PrismIDE] Navigating to new Gemini chat:", targetUrl);
    window.location.href = targetUrl;
  }
}

async function pollLoop() {
  if (isBusy) return;
  let activeJobId = null;
  try {
    const res = await bridgeFetch("/dispatch/next");
    if (!res.ok) return;
    if (backendOfflineLogged) {
      backendOfflineLogged = false;
      console.log("[PrismIDE] Connected to local backend at " + BACKEND_URL);
      void discoverAndReportModels();
    } else if (!modelsReported) {
      void discoverAndReportModels();
    }

    const data = await res.json();
    if (data.new_chat) {
      await openNewGeminiChat();
    }
    if (!data.has_job || !data.job) return;

    isBusy = true;
    const job = data.job;
    activeJobId = job.job_id;
    console.log(
      `[PrismIDE] Executing job ${job.job_id} (target model: ${job.target_model || "default"} | tier: ${job.complexity_tier || "auto"})...`
    );

    const aiResponse = await injectAndWaitForGemini(
      job.assembled_prompt,
      job.target_model,
      job.complexity_tier
    );

    await bridgeFetch("/dispatch/result", {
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
    const msg = err ? String(err.message || err) : "";
    if (/extension context invalidated/i.test(msg)) {
      if (pollTimerId !== null) {
        clearInterval(pollTimerId);
        pollTimerId = null;
      }
      console.warn("[PrismIDE] Extension reloaded — refresh this Gemini tab once to reconnect.");
    } else if (/failed to fetch|err_connection_refused|networkerror/i.test(msg)) {
      modelsReported = false;
      if (!backendOfflineLogged) {
        backendOfflineLogged = true;
        console.warn(`[PrismIDE] Backend unreachable at ${BACKEND_URL}. Start uvicorn to enable dispatch.`);
      }
    } else {
      console.error("[PrismIDE] Bridge error:", err);
      if (activeJobId) {
        try {
          await bridgeFetch("/dispatch/result", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              job_id: activeJobId,
              ai_response: "",
              provider: "gemini_web",
              error: msg || "Chrome bridge execution failed",
            }),
          });
        } catch {
          // ignore secondary reporting errors
        }
      }
    }
  } finally {
    isBusy = false;
  }
}

setTimeout(() => void discoverAndReportModels(), 2000);
setTimeout(() => { if (!modelsReported) void discoverAndReportModels(); }, 5500);
pollTimerId = setInterval(pollLoop, 600);