chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== "PRISM_FETCH") {
    return false;
  }

  (async () => {
    try {
      const res = await fetch(message.url, message.options || {});
      const text = await res.text();
      sendResponse({ ok: res.ok, status: res.status, text });
    } catch (err) {
      sendResponse({ ok: false, status: 0, error: err ? String(err) : "Fetch failed" });
    }
  })();

  return true;
});

