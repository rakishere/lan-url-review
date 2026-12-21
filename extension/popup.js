// @ts-check
const statusEl = /** @type {HTMLElement} */ (document.getElementById('status'));
chrome.runtime.sendMessage({ type: 'status' }, (res) => {
  if (chrome.runtime.lastError || !res) {
    statusEl.textContent = 'Logging service status unknown.';
    return;
  }
  statusEl.textContent = res.connected
    ? 'Logging is active.'
    : `Logging service not reachable right now (${res.queued} events waiting).`;
});
