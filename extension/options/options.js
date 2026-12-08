'use strict';

const DEFAULTS = {
  provider: 'chatgpt-web',
  chatgptWindow: 'popup',
  openaiApiKey: '',
  openaiModel: 'gpt-5-mini',
  maxWords: 120,
  maxTranscriptChars: 60000,
};

const savedNote = document.getElementById('saved');
let savedTimer;

function showSaved() {
  savedNote.textContent = 'Saved';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (savedNote.textContent = ''), 1500);
}

function updateSections(provider) {
  for (const section of document.querySelectorAll('section[data-for]')) {
    section.hidden = section.dataset.for !== provider;
  }
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

async function init() {
  const settings = await chrome.storage.local.get(DEFAULTS);

  for (const name of ['provider', 'chatgptWindow']) {
    for (const radio of document.querySelectorAll(`input[name="${name}"]`)) {
      radio.checked = radio.value === settings[name];
      radio.addEventListener('change', async () => {
        await chrome.storage.local.set({ [name]: radio.value });
        if (name === 'provider') updateSections(radio.value);
        showSaved();
      });
    }
  }
  updateSections(settings.provider);

  const fields = {
    openaiApiKey: (v) => v.trim(),
    openaiModel: (v) => v.trim() || DEFAULTS.openaiModel,
    maxWords: (v) => clamp(v, 30, 600, DEFAULTS.maxWords),
    maxTranscriptChars: (v) => clamp(v, 5000, 400000, DEFAULTS.maxTranscriptChars),
  };
  for (const [id, normalise] of Object.entries(fields)) {
    const input = document.getElementById(id);
    input.value = settings[id];
    input.addEventListener('change', async () => {
      const value = normalise(input.value);
      input.value = value;
      await chrome.storage.local.set({ [id]: value });
      showSaved();
    });
  }

  document.getElementById('open-chatgpt').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'focus-chatgpt' });
  });
}

init();
