/*
 * Background service worker: the extension's "backend".
 *
 * The YouTube panel opens a port named "yvqa-ask" per question and sends
 *   { type: 'ask', conversationKey, video, chapters, transcript, question, currentTime, history }
 * This worker routes it to the chosen provider and streams the answer back:
 *   { type: 'status', text } · { type: 'delta', text } · { type: 'done', text } · { type: 'error', code, message }
 *
 * Providers:
 *  - "chatgpt-web" (default, free): drives a chatgpt.com window through content/chatgpt-bridge.js.
 *    The transcript goes in the first message of a ChatGPT conversation; follow-ups reuse it.
 *  - "openai-api" (optional): calls the OpenAI API with the user's own key, stored only in this browser.
 */
importScripts('lib/prompt.js');

const { buildFirstPrompt, buildFollowUpPrompt, buildApiMessages } = self.__YVQA__.prompt;

const CHATGPT_HOME = 'https://chatgpt.com/';
const DEFAULT_SETTINGS = {
  provider: 'chatgpt-web',
  chatgptWindow: 'popup',
  openaiApiKey: '',
  openaiModel: 'gpt-5-mini',
  maxWords: 120,
  maxTranscriptChars: 60000,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function getSettings() {
  return chrome.storage.local.get(DEFAULT_SETTINGS);
}

/* ------------------------------------------------------------------ ChatGPT window management */

async function getChatTab() {
  const { chatTabId } = await chrome.storage.session.get('chatTabId');
  if (chatTabId) {
    try {
      const tab = await chrome.tabs.get(chatTabId);
      if (tab?.url?.startsWith(CHATGPT_HOME)) return tab;
    } catch {
      /* closed */
    }
  }
  return null;
}

function waitForTabLoad(tabId, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(fail('CHATGPT_LOAD_TIMEOUT', 'ChatGPT took too long to load.'));
    }, timeoutMs);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function openChatTab(url, mode) {
  let tab;
  if (mode === 'tab') {
    tab = await chrome.tabs.create({ url, active: false, pinned: true });
  } else {
    const win = await chrome.windows.create({ url, type: 'popup', focused: false, width: 520, height: 780 });
    tab = win.tabs[0];
  }
  await chrome.storage.session.set({ chatTabId: tab.id });
  return tab; // pingBridge() waits until the page and its bridge script are ready
}

async function navigateChatTab(tabId, url) {
  const loaded = waitForTabLoad(tabId);
  await chrome.tabs.update(tabId, { url });
  await loaded;
}

/**
 * Waits until the bridge script answers in the ChatGPT tab. With expectConversation, also gives a
 * restored conversation a few seconds to render its earlier messages.
 */
async function pingBridge(tabId, { expectConversation = false, timeoutMs = 25_000, conversationWaitMs = 6000 } = {}) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await chrome.tabs.sendMessage(tabId, { type: 'bridge-ping' });
    } catch {
      last = null; // page still loading, bridge not injected yet
    }
    if (last?.ok && (!expectConversation || last.assistantCount > 0 || Date.now() - start > conversationWaitMs)) {
      return last;
    }
    await sleep(400);
  }
  throw fail('BRIDGE_UNREACHABLE', 'Could not reach the ChatGPT page. Reload it and try again.');
}

function sameConversation(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname.replace(/\/$/, '') === ub.pathname.replace(/\/$/, '');
  } catch {
    return false;
  }
}

async function getConversations() {
  const { conversations = {} } = await chrome.storage.session.get('conversations');
  return conversations;
}

async function saveConversation(key, url) {
  const conversations = await getConversations();
  conversations[key] = { url, updatedAt: Date.now() };
  // Keep the map small.
  const entries = Object.entries(conversations).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, 50);
  await chrome.storage.session.set({ conversations: Object.fromEntries(entries) });
}

async function focusChatGPT() {
  const tab = await getChatTab();
  if (!tab) {
    const settings = await getSettings();
    await openChatTab(CHATGPT_HOME, settings.chatgptWindow);
    return;
  }
  await chrome.windows.update(tab.windowId, { focused: true });
  await chrome.tabs.update(tab.id, { active: true });
}

/* One ChatGPT window answers one question at a time. */
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

async function askChatGPTWeb(request, settings, emit, signal) {
  if (signal.aborted) throw fail('CANCELLED', 'Cancelled.'); // stopped while waiting in the queue
  const conversations = await getConversations();
  const known = conversations[request.conversationKey];
  let isNew = !known;

  emit({ type: 'status', text: 'Opening ChatGPT…' });
  let tab = await getChatTab();
  if (!tab) {
    tab = await openChatTab(known?.url || CHATGPT_HOME, settings.chatgptWindow);
  } else if (isNew) {
    await navigateChatTab(tab.id, CHATGPT_HOME);
  } else if (!sameConversation(tab.url, known.url)) {
    await navigateChatTab(tab.id, known.url);
  }
  if (signal.aborted) throw fail('CANCELLED', 'Cancelled.');

  const state = await pingBridge(tab.id, { expectConversation: !isNew });
  if (!isNew && state.assistantCount === 0) {
    // The old conversation could not be restored (e.g. logged-out chats expire): start over,
    // re-sending the transcript and a summary of the earlier questions.
    isNew = true;
    if (!sameConversation(state.url, CHATGPT_HOME)) {
      await navigateChatTab(tab.id, CHATGPT_HOME);
      await pingBridge(tab.id);
    }
  }

  const prompt = isNew
    ? buildFirstPrompt({ ...request, maxWords: settings.maxWords })
    : buildFollowUpPrompt({ ...request, maxWords: settings.maxWords });
  emit({ type: 'status', text: isNew ? 'Sending the transcript to ChatGPT…' : 'Asking ChatGPT…' });

  let result;
  try {
    result = await runBridge(tab.id, { type: 'ask', prompt }, emit, signal);
  } catch (err) {
    if (err.code !== 'CHATGPT_CLOSED' || signal.aborted) throw err;
    // ChatGPT may reload its page while it starts a new chat, which restarts the bridge script.
    // If the window is still there, pick the answer up from the new page.
    const reloaded = await getChatTab();
    if (!reloaded) throw err;
    await pingBridge(reloaded.id);
    result = await runBridge(reloaded.id, { type: 'collect' }, emit, signal);
  }
  await saveConversation(request.conversationKey, result.url);
  return result.text;
}

/** Sends one command to the bridge in the ChatGPT tab and relays its streamed answer. */
function runBridge(tabId, command, emit, signal) {
  const port = chrome.tabs.connect(tabId, { name: 'yvqa-bridge' });
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      try {
        port.postMessage({ type: 'stop' });
      } catch {
        /* already gone */
      }
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      try {
        port.disconnect();
      } catch {
        /* already gone */
      }
      fn(value);
    };
    signal.addEventListener('abort', onAbort);
    port.onMessage.addListener((message) => {
      if (message.type === 'delta') emit({ type: 'delta', text: message.text });
      else if (message.type === 'done') finish(resolve, message);
      else if (message.type === 'error') finish(reject, fail(message.code, message.message));
    });
    port.onDisconnect.addListener(() =>
      finish(reject, fail('CHATGPT_CLOSED', 'The ChatGPT page was closed or reloaded before it answered.')),
    );
    port.postMessage(command);
  });
}

/* ------------------------------------------------------------------ OpenAI API provider */

async function askOpenAIApi(request, settings, emit, signal) {
  if (!settings.openaiApiKey) {
    throw fail('NO_API_KEY', 'Add your OpenAI API key in the extension settings, or switch to the free ChatGPT provider.');
  }
  emit({ type: 'status', text: 'Asking the OpenAI API…' });
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${settings.openaiApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: settings.openaiModel || DEFAULT_SETTINGS.openaiModel,
      messages: buildApiMessages({ ...request, maxWords: settings.maxWords }),
      stream: true,
    }),
    signal,
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json())?.error?.message || '';
    } catch {
      /* not JSON */
    }
    throw fail('API_ERROR', `OpenAI API error ${res.status}${detail ? `: ${detail}` : ''}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const data = line.replace(/^data:\s*/, '').trim();
      if (!line.startsWith('data:') || !data || data === '[DONE]') continue;
      try {
        const piece = JSON.parse(data).choices?.[0]?.delta?.content;
        if (piece) {
          text += piece;
          emit({ type: 'delta', text });
        }
      } catch {
        /* keep-alive or partial line */
      }
    }
  }
  return text;
}

/* ------------------------------------------------------------------ routing */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'yvqa-ask') return;
  const controller = new AbortController();
  let finished = false;
  const emit = (message) => {
    try {
      port.postMessage(message);
    } catch {
      /* panel closed */
    }
  };
  port.onDisconnect.addListener(() => {
    if (!finished) controller.abort();
  });
  port.onMessage.addListener(async (message) => {
    if (message?.type === 'cancel') {
      controller.abort();
      return;
    }
    if (message?.type !== 'ask') return;
    try {
      const settings = await getSettings();
      const text =
        settings.provider === 'openai-api'
          ? await askOpenAIApi(message, settings, emit, controller.signal)
          : await enqueue(() => askChatGPTWeb(message, settings, emit, controller.signal));
      finished = true;
      emit({ type: 'done', text });
    } catch (err) {
      finished = true;
      const cancelled = controller.signal.aborted || err.name === 'AbortError';
      emit({
        type: 'error',
        code: cancelled ? 'CANCELLED' : err.code || 'UNKNOWN',
        message: cancelled ? 'Stopped.' : err.message || String(err),
      });
    }
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'open-options') {
    chrome.runtime.openOptionsPage();
  } else if (message?.type === 'focus-chatgpt') {
    focusChatGPT().then(
      () => sendResponse({ ok: true }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  } else if (message?.type === 'get-settings') {
    getSettings().then((s) => sendResponse({ provider: s.provider, maxTranscriptChars: s.maxTranscriptChars }));
    return true;
  }
  return false;
});

/* ------------------------------------------------------------------ toolbar icon & install */

const PAGE_WORLD_FILES = ['lib/transcript.js', 'content/youtube-page.js'];
const PANEL_FILES = ['lib/markdown.js', 'content/youtube-panel.js'];

/** Adds the panel to a YouTube tab that was open before the extension was installed or reloaded. */
async function injectPanel(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: PAGE_WORLD_FILES });
  await chrome.scripting.executeScript({ target: { tabId }, files: PANEL_FILES });
}

async function showPanel(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: 'show-panel' });
    if (response?.ok) return true;
  } catch {
    /* no live panel in this tab yet */
  }
  await injectPanel(tabId);
  await sleep(400);
  const response = await chrome.tabs.sendMessage(tabId, { type: 'show-panel' }).catch(() => null);
  return Boolean(response?.ok);
}

// On a YouTube video the icon shows the panel; anywhere else it opens the settings.
// (Settings are also in the panel's gear menu and in the icon's right-click "Options".)
chrome.action.onClicked.addListener(async (tab) => {
  const onVideo = /^https:\/\/www\.youtube\.com\/watch\?/.test(tab?.url || '');
  if (!onVideo) {
    chrome.runtime.openOptionsPage();
    return;
  }
  try {
    await showPanel(tab.id);
  } catch {
    chrome.runtime.openOptionsPage();
  }
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') chrome.runtime.openOptionsPage();
  if (reason !== 'install' && reason !== 'update') return;
  // Content scripts only arrive in tabs loaded after install, so add them to open YouTube tabs now.
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
  await Promise.all(tabs.map((tab) => injectPanel(tab.id).catch(() => {})));
});
