// Content script – runs on youtube.com/watch pages
// Minimal script: real data extraction is done via scripting.executeScript in the service worker
// This script is kept for future use and connection-check purposes.

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'PING') {
    sendResponse({ pong: true, url: window.location.href });
  }
  return false;
});
