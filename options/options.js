"use strict";

async function load() {
  let settings = {};
  try {
    settings = (await messenger.storage.local.get("settings")).settings || {};
  } catch (e) {
    // Defaults.
  }
  const current = settings.sender === "server" ? "server" : "local";
  for (const input of document.querySelectorAll('input[name="sender"]')) {
    input.checked = input.value === current;
    input.addEventListener("change", async () => {
      const latest = (await messenger.storage.local.get("settings")).settings || {};
      await messenger.storage.local.set({ settings: { ...latest, sender: input.value } });
      document.getElementById("saved").textContent =
        input.value === "server" ? "Saved: your server sends new scheduled emails." : "Saved: Thunderbird sends new scheduled emails.";
    });
  }
}

load();
