/* Service worker: opens the SFTP Browser page.
 *
 * - Toolbar button: opens a new SFTP Browser tab (each tab is its own session).
 * - Address bar: type `sftp`, then Tab or Space, then a server such as
 *   `files.example.com` or `sftp://deploy@web1:2222/var/www`.
 */

const PAGE = chrome.runtime.getURL("browser.html");

async function openBrowser(target, disposition = "currentTab") {
  const url = target ? `${PAGE}#${encodeURIComponent(target)}` : PAGE;
  if (disposition === "currentTab") {
    await chrome.tabs.update({ url });
  } else {
    await chrome.tabs.create({ url, active: disposition === "newForegroundTab" });
  }
}

chrome.action.onClicked.addListener(() => openBrowser(null, "newForegroundTab"));

chrome.omnibox.setDefaultSuggestion({
  description: "Open SFTP Browser for a server (e.g. files.example.com or deploy@web1:/var/www)",
});

chrome.omnibox.onInputEntered.addListener((text, disposition) => {
  openBrowser(text.trim() || null, disposition);
});

// First install: open SFTP Browser, which walks the user through installing
// the helper if it isn't there yet.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") openBrowser(null, "newForegroundTab");
});
