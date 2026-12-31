// Background service worker for VoiceNoteTaker Chrome Extension (MV3).
// Intentionally minimal: opens the Side Panel on toolbar icon click only.

const configureSidePanel = async (): Promise<void> => {
  try {
    if (chrome?.sidePanel?.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch (err) {
    console.warn('[VoiceNoteTaker] Failed to configure side panel behavior:', err);
  }
};

chrome.runtime.onInstalled.addListener(() => {
  void configureSidePanel();
});

chrome.runtime.onStartup?.addListener(() => {
  void configureSidePanel();
});

void configureSidePanel();
