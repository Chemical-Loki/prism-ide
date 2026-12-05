const PRISM_BACKEND = "http://127.0.0.1:8000";
const POLL_INTERVAL_MS = 1000;
let isProcessing = false;

console.log("[PrismIDE] Gemini DOM bridge active.");

function getResponseNodes() {
  return [...document.querySelectorAll("model-response, message-content, .model-response-text")];
}

function extractLatestResponseText(previousCount) {
  const nodes = getResponseNodes();
  if (nodes.length <= previousCount) return "";
  const latest = nodes[nodes.length - 1];
  return (latest.innerText || latest.textContent || "").trim();
}

function isGenerating() {
  return Boolean(
    document.querySelector(
      'button[aria-label*="Stop" i], mat-progress-bar, .loading-indicator'
    )
  );
}

async function injectAndSubmit(promptText) {
  const editor = document.querySelector(
    'div.ql-editor[contenteditable="true"], rich-textarea div[contenteditable="true"]'
  );
  if (!editor) {
    throw new Error("Gemini prompt editor (div.ql-editor) not found.");
  }

  // Focus and insert via execCommand so Quill mounts button[aria-label="Send message"]
  editor.focus();
  document.execCommand("selectAll", false, null);
  const inserted = document.execCommand("insertText", false, promptText);
  if (!inserted) {
    editor.textContent = promptText;
    editor.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText", data: promptText })
    );
  }

  // Poll up to 1.5s for button[aria-label="Send message"] to render and enable
  let sendBtn = null;
  for (let i = 0; i < 30; i++) {
    sendBtn = document.querySelector('button[aria-label="Send message"]');
    if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute("aria-disabled") !== "true") {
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
}

async function waitForCompletion(previousCount, timeoutMs = 45000) {
  const start = Date.now();
  let lastText = "";
  let stableTicks = 0;

  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 400));
    const currentText = extractLatestResponseText(previousCount);
    const generating = isGenerating();

    if (currentText && !generating && currentText === lastText) {
      stableTicks += 1;
      if (stableTicks >= 3) {
        return currentText;
      }
    } else {
      stableTicks = 0;
    }
    lastText = currentText;
  }

  if (lastText) return lastText;
  throw new Error("Timed out waiting for Gemini web UI response.");
}

async function pollAndExecute() {
  if (isProcessing || document.hidden) return;
  isProcessing = true;

  try {
    const res = await fetch(`${PRISM_BACKEND}/dispatch/next`);
    if (!res.ok) return;
    const data = await res.json();
    const job = data.job || (data.job_id ? data : null);
    if (!job || !job.job_id) return;

    const promptToSend = job.assembled_prompt || job.prompt;
    const prevCount = getResponseNodes().length;

    await injectAndSubmit(promptToSend);
    const aiResponse = await waitForCompletion(prevCount);

    await fetch(`${PRISM_BACKEND}/dispatch/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        job_id: job.job_id,
        ai_response: aiResponse,
        status: "completed",
      }),
    });
    console.log(`[PrismIDE] Completed job ${job.job_id}`);
  } catch (err) {
    console.error("[PrismIDE] Bridge execution error:", err);
  } finally {
    isProcessing = false;
  }
}

setInterval(pollAndExecute, POLL_INTERVAL_MS);