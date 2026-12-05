// Clicking the toolbar icon opens (or focuses) the dashboard tab.
const DASHBOARD = chrome.runtime.getURL('dashboard.html');

chrome.action.onClicked.addListener(async () => {
  const tabs = await chrome.tabs.query({ url: DASHBOARD });
  if (tabs.length) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    await chrome.windows.update(tabs[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: DASHBOARD });
  }
});
