/* Opens the SFTP Browser page.
 *
 * - Toolbar button: opens a new SFTP Browser tab (each tab is its own session).
 * - Address bar: type `sftp files.example.com` or `sftp sftp://deploy@web1:2222/var/www`
 *   to open the browser with that server filled in.
 */

const PAGE = browser.runtime.getURL("browser.html");

async function openBrowser(target, disposition = "currentTab") {
  const url = target ? `${PAGE}#${encodeURIComponent(target)}` : PAGE;
  if (disposition === "currentTab") {
    await browser.tabs.update({ url });
  } else {
    await browser.tabs.create({ url, active: disposition === "newForegroundTab" });
  }
}

browser.action.onClicked.addListener(() => openBrowser(null, "newForegroundTab"));

browser.omnibox.setDefaultSuggestion({
  description: "Open SFTP Browser for a server (e.g. files.example.com or deploy@web1:/var/www)",
});

browser.omnibox.onInputEntered.addListener((text, disposition) => {
  openBrowser(text.trim() || null, disposition);
});

// First install: open SFTP Browser, which walks the user through installing
// the helper if it isn't there yet.
browser.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") openBrowser(null, "newForegroundTab");
});
