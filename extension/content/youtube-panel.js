/*
 * The chat panel on YouTube watch pages (isolated content-script world).
 *  - Docks above the recommended videos, or floats bottom-right when there is no side column.
 *  - Loads the transcript through content/youtube-page.js (page world) and keeps it per video.
 *  - Sends each question to the background worker over a port and streams the answer in.
 *  - Timestamps in answers ([2:15]) are buttons that seek the video.
 */
(function () {
  'use strict';

  // When the extension is reloaded or updated, the copy of this script already on the page is cut off
  // from the extension ("orphaned") but keeps running, and a new copy is injected. The newest copy
  // wins: it tells any older copy to remove itself (a DOM event reaches every script world) and
  // clears panels left behind by copies too old to listen.
  document.dispatchEvent(new CustomEvent('yvqa:replaced'));
  document.querySelectorAll('#yvqa-root').forEach((node) => node.remove());

  const { renderMarkdown, escapeHtml } = globalThis.__YVQA__.markdown;

  const isLive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };

  // Listeners are registered through listen() so dispose() can remove them all.
  const cleanups = [];
  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    cleanups.push(() => target.removeEventListener(type, handler, options));
  }

  // Must match content/youtube-page.js. The version changes when the messages change, so a page
  // bridge left over from an older version never answers.
  const CHANNEL_OUT = 'yvqa2:panel->page';
  const CHANNEL_IN = 'yvqa2:page->panel';

  // lib/transcript.js runs in the page world (Chrome injects a file only once per page), so the two
  // tiny helpers this world needs are defined here.
  const isVideoId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
  function formatTimestamp(totalSeconds) {
    const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }

  const SUGGESTIONS = [
    'Summarize this video in 5 bullet points',
    'What are the key takeaways?',
    "Explain what's being said right now",
    'What should I watch again to understand the main idea?',
  ];
  const HISTORY_TURNS = 6;

  /* ------------------------------------------------------------ talking to the page world */

  let callSeq = 0;
  const pendingCalls = new Map();
  listen(window, 'message', (event) => {
    if (event.source !== window || event.data?.channel !== CHANNEL_IN) return;
    const call = pendingCalls.get(event.data.id);
    if (!call) return;
    pendingCalls.delete(event.data.id);
    clearInterval(call.retry);
    clearTimeout(call.timeout);
    if (event.data.ok) call.resolve(event.data.result);
    else call.reject(new Error(event.data.error));
  });

  /** Calls a method in youtube-page.js. Re-sends until answered, in case that script loads later. */
  function callPage(method, ...args) {
    return new Promise((resolve, reject) => {
      const id = `${Date.now().toString(36)}-${++callSeq}`;
      const send = () => window.postMessage({ channel: CHANNEL_OUT, id, method, args }, location.origin);
      const call = { resolve, reject };
      call.retry = setInterval(send, 1500);
      call.timeout = setTimeout(() => {
        clearInterval(call.retry);
        if (pendingCalls.delete(id)) reject(new Error('The YouTube page did not respond'));
      }, 45_000);
      pendingCalls.set(id, call);
      send();
    });
  }

  /* ------------------------------------------------------------ state */

  const state = {
    videoId: null,
    video: null,
    transcript: null, // { status, segments, chapters, source, compact }
    transcriptPromise: null,
    messages: [], // { role: 'user' | 'assistant', text, status, statusText, errorCode }
    conversationKey: null,
    port: null,
    collapsed: false,
    provider: 'chatgpt-web',
    maxTranscriptChars: 60000,
    placement: null, // 'docked' | 'floating'
  };
  const chats = new Map(); // videoId -> { messages, conversationKey } so going back keeps the chat

  const newConversationKey = (videoId) => `${videoId}:${Date.now().toString(36)}`;
  const isBusy = () => Boolean(state.port);

  /* ------------------------------------------------------------ DOM */

  const ICONS = {
    logo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-7.6L7 21v-4H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm6 3.5v6l5-3-5-3Z"/></svg>',
    reset: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 5V2L7 6l5 4V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7Z"/></svg>',
    settings: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19.4 13a7.5 7.5 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-1.7-1L15 3.5h-4L10.6 6a7 7 0 0 0-1.7 1l-2.4-1-2 3.4L6.6 11a7.5 7.5 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7 7 0 0 0 1.7-1l2.4 1 2-3.4-2.1-1.6ZM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7Z" transform="translate(-1 0)"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7.4 8.6 12 13.2l4.6-4.6L18 10l-6 6-6-6 1.4-1.4Z"/></svg>',
    send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3.4 20.4 21 12 3.4 3.6 3.4 10l12.6 2-12.6 2v6.4Z"/></svg>',
    stop: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16 1H6a2 2 0 0 0-2 2v12h2V3h10V1Zm3 4H10a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm0 16h-9V7h9v14Z"/></svg>',
  };

  // YouTube enforces Trusted Types. All HTML below is built by this file and lib/markdown.js, which
  // escape every piece of text, so a pass-through policy is safe. Where Trusted Types are not
  // enforced (or policies cannot be created), plain strings are used.
  // A copy injected after an update may share this world with the old one, so reuse its policy
  // (a page can refuse a second policy with the same name).
  const htmlPolicy = (() => {
    if (globalThis.__yvqaHtmlPolicy) return globalThis.__yvqaHtmlPolicy;
    const rules = { createHTML: (html) => html };
    for (const name of ['yvqa-panel', `yvqa-panel-${Date.now().toString(36)}`]) {
      try {
        const policy = globalThis.trustedTypes?.createPolicy?.(name, rules);
        if (policy) return (globalThis.__yvqaHtmlPolicy = policy);
      } catch {
        /* name refused; try the next */
      }
    }
    return null;
  })();
  const trusted = (html) => (htmlPolicy ? htmlPolicy.createHTML(html) : html);

  const host = document.createElement('div');
  host.id = 'yvqa-root';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = trusted(`
    <style>${styles()}</style>
    <section class="panel" aria-label="Video Q&A">
      <header>
        <div class="title">
          <span class="logo">${ICONS.logo}</span>
          <h2>Video Q&amp;A</h2>
          <span class="badge" data-ref="badge">ChatGPT</span>
        </div>
        <div class="actions">
          <button class="icon" data-action="reset" title="New chat" aria-label="Start a new chat">${ICONS.reset}</button>
          <button class="icon" data-action="settings" title="Settings" aria-label="Open settings">${ICONS.settings}</button>
          <button class="icon collapse" data-action="collapse" title="Minimise" aria-label="Minimise panel" aria-expanded="true">${ICONS.chevron}</button>
        </div>
      </header>
      <div class="body" data-ref="body">
        <div class="status" data-ref="status" role="status"></div>
        <div class="log" data-ref="log" role="log" aria-label="Conversation"></div>
        <form class="composer" data-ref="form">
          <textarea data-ref="input" rows="1" maxlength="2000" placeholder="Ask about this video…" aria-label="Your question"></textarea>
          <button type="submit" class="send" data-ref="send" aria-label="Send question">${ICONS.send}</button>
        </form>
        <div class="hint">Enter to send · Shift+Enter for a new line</div>
      </div>
    </section>`);

  const $ = (ref) => shadow.querySelector(`[data-ref="${ref}"]`);
  const el = {
    panel: shadow.querySelector('.panel'),
    badge: $('badge'),
    body: $('body'),
    status: $('status'),
    log: $('log'),
    form: $('form'),
    input: $('input'),
    send: $('send'),
    collapse: shadow.querySelector('[data-action="collapse"]'),
  };

  // YouTube's keyboard shortcuts (k, f, j, l, /, space…) listen on the document. Typing in our panel
  // must not pause or seek the video, so key events stop at the panel's edge.
  for (const type of ['keydown', 'keypress', 'keyup']) {
    host.addEventListener(type, (event) => event.stopPropagation());
  }

  /** Removes this copy of the panel completely (a newer copy has taken over, or the extension is gone). */
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        /* the extension context may already be gone */
      }
    }
    for (const call of pendingCalls.values()) {
      clearInterval(call.retry);
      clearTimeout(call.timeout);
    }
    pendingCalls.clear();
    try {
      state.port?.disconnect();
    } catch {
      /* gone */
    }
    host.remove();
  }
  listen(document, 'yvqa:replaced', dispose);

  /* ------------------------------------------------------------ rendering */

  function setStatus(html, tone = '') {
    el.status.innerHTML = trusted(html);
    el.status.className = `status ${tone}`;
  }

  function renderTranscriptStatus() {
    const t = state.transcript;
    if (!t || t.status === 'loading') {
      setStatus('<span class="dot pulse"></span>Loading transcript…');
    } else if (t.status === 'ready') {
      const duration = state.video?.durationSec ? ` · ${formatTimestamp(state.video.durationSec)}` : '';
      const chapters = t.chapters.length ? ` · ${t.chapters.length} chapters` : '';
      const cut = t.compact?.truncated ? ' · shortened to fit' : '';
      setStatus(
        `<span class="dot ok"></span>Transcript ready: ${t.segments.length} lines${duration}${chapters}${cut}`,
        'ok',
      );
    } else if (t.status === 'none') {
      setStatus(
        '<span class="dot warn"></span>No transcript for this video. Answers will rely on the title and general knowledge.',
        'warn',
      );
    } else {
      setStatus(
        `<span class="dot warn"></span>Could not load the transcript. <button class="link" data-action="retry-transcript">Try again</button>`,
        'warn',
      );
    }
  }

  function renderEmpty() {
    const title = state.video?.title ? `“${escapeHtml(state.video.title)}”` : 'this video';
    el.log.innerHTML = trusted(`
      <div class="empty">
        <p>Ask anything about ${title}. Answers are based on the video's transcript and link back to the moments they come from.</p>
        <div class="chips">
          ${SUGGESTIONS.map((s) => `<button type="button" class="chip" data-suggestion="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join('')}
        </div>
      </div>`);
  }

  const ERROR_ACTIONS = {
    CHATGPT_NOT_READY: 'open-chatgpt',
    NO_RESPONSE: 'open-chatgpt',
    SUBMIT_FAILED: 'open-chatgpt',
    TIMEOUT: 'open-chatgpt',
    BRIDGE_UNREACHABLE: 'open-chatgpt',
    CHATGPT_CLOSED: 'open-chatgpt',
    NO_API_KEY: 'settings',
    API_ERROR: 'settings',
  };

  function messageHtml(message, index) {
    if (message.role === 'user') {
      return `<div class="msg user"><div class="bubble">${escapeHtml(message.text).replace(/\n/g, '<br>')}</div></div>`;
    }
    if (message.status === 'error') {
      const action = ERROR_ACTIONS[message.errorCode];
      const actionButton =
        action === 'open-chatgpt'
          ? '<button class="link" data-action="open-chatgpt">Open ChatGPT</button>'
          : action === 'settings'
            ? '<button class="link" data-action="settings">Settings</button>'
            : '';
      const partial = message.text ? `<div class="md">${renderMarkdown(message.text)}</div>` : '';
      return `<div class="msg assistant" data-index="${index}">
        <div class="bubble error">${partial}<p>${escapeHtml(message.statusText || 'Something went wrong.')}</p>
        <div class="row">${actionButton}<button class="link" data-action="retry" data-index="${index}">Retry</button></div></div></div>`;
    }
    if (!message.text) {
      return `<div class="msg assistant" data-index="${index}" aria-busy="true">
        <div class="bubble thinking"><span class="typing"><i></i><i></i><i></i></span>${escapeHtml(message.statusText || 'Thinking…')}</div></div>`;
    }
    const streaming = message.status === 'streaming';
    return `<div class="msg assistant" data-index="${index}" aria-busy="${streaming}">
      <div class="bubble md${streaming ? ' streaming' : ''}">${renderMarkdown(message.text)}</div>
      ${streaming ? '' : `<div class="tools"><button class="icon small" data-action="copy" data-index="${index}" title="Copy answer" aria-label="Copy answer">${ICONS.copy}</button></div>`}
    </div>`;
  }

  function renderMessages() {
    if (!state.messages.length) {
      renderEmpty();
    } else {
      const stick = el.log.scrollHeight - el.log.scrollTop - el.log.clientHeight < 80;
      el.log.innerHTML = trusted(state.messages.map(messageHtml).join(''));
      if (stick) el.log.scrollTop = el.log.scrollHeight;
    }
    el.send.innerHTML = trusted(isBusy() ? ICONS.stop : ICONS.send);
    el.send.setAttribute('aria-label', isBusy() ? 'Stop answer' : 'Send question');
    el.send.classList.toggle('busy', isBusy());
  }

  /** Re-renders only the answer being streamed, so the rest of the log doesn't flicker. */
  function renderMessage(index) {
    const node = el.log.querySelector(`.msg[data-index="${index}"]`);
    if (!node) {
      renderMessages();
      return;
    }
    const stick = el.log.scrollHeight - el.log.scrollTop - el.log.clientHeight < 80;
    node.outerHTML = trusted(messageHtml(state.messages[index], index));
    if (stick) el.log.scrollTop = el.log.scrollHeight;
  }

  function renderProvider() {
    el.badge.textContent = state.provider === 'openai-api' ? 'OpenAI API' : 'ChatGPT';
    el.badge.title =
      state.provider === 'openai-api' ? 'Answers come from the OpenAI API (your key)' : 'Answers come from the free ChatGPT web app';
  }

  function renderCollapsed() {
    el.panel.classList.toggle('collapsed', state.collapsed);
    el.collapse.setAttribute('aria-expanded', String(!state.collapsed));
    el.collapse.title = state.collapsed ? 'Expand' : 'Minimise';
    el.collapse.setAttribute('aria-label', state.collapsed ? 'Expand panel' : 'Minimise panel');
  }

  function autosize() {
    el.input.style.height = 'auto';
    el.input.style.height = `${Math.min(el.input.scrollHeight, 120)}px`;
    el.input.style.overflowY = el.input.scrollHeight > 120 ? 'auto' : 'hidden';
  }

  /* ------------------------------------------------------------ transcript */

  function loadTranscript(videoId) {
    state.transcript = { status: 'loading', segments: [], chapters: [], source: null, compact: null };
    renderTranscriptStatus();
    const promise = callPage('getTranscript', videoId, { maxChars: state.maxTranscriptChars })
      .then((result) => {
        if (state.videoId !== videoId) return;
        state.video = result.video;
        state.transcript = {
          status: result.segments.length ? 'ready' : 'none',
          segments: result.segments,
          chapters: result.chapters || [],
          source: result.source,
          compact: result.compact || null,
        };
        if (!result.segments.length && result.failures?.length) {
          console.info('[Video Q&A] transcript strategies failed:', result.failures);
        }
      })
      .catch((err) => {
        if (state.videoId !== videoId) return;
        console.warn('[Video Q&A] transcript error:', err);
        state.transcript = { status: 'error', segments: [], chapters: [], source: null, compact: null };
      })
      .finally(() => {
        if (state.videoId !== videoId) return;
        renderTranscriptStatus();
        if (!state.messages.length) renderEmpty();
      });
    state.transcriptPromise = promise;
    return promise;
  }

  /* ------------------------------------------------------------ asking */

  function completedTurns(beforeIndex) {
    const turns = [];
    for (let i = 0; i < beforeIndex - 1; i++) {
      const q = state.messages[i];
      const a = state.messages[i + 1];
      if (q.role === 'user' && a?.role === 'assistant' && a.status === 'done' && a.text) {
        turns.push({ question: q.text, answer: a.text });
      }
    }
    return turns.slice(-HISTORY_TURNS);
  }

  async function ask(rawQuestion, { replaceIndex } = {}) {
    const question = String(rawQuestion || '').trim();
    if (!question || isBusy() || !state.videoId) return;
    const videoId = state.videoId;

    let answerIndex;
    if (replaceIndex !== undefined) {
      answerIndex = replaceIndex;
      state.messages[answerIndex] = { role: 'assistant', text: '', status: 'pending', statusText: 'Thinking…' };
    } else {
      state.messages.push({ role: 'user', text: question });
      state.messages.push({ role: 'assistant', text: '', status: 'pending', statusText: 'Thinking…' });
      answerIndex = state.messages.length - 1;
    }
    const answer = state.messages[answerIndex];

    let port;
    try {
      port = chrome.runtime.connect({ name: 'yvqa-ask' });
    } catch {
      Object.assign(answer, {
        status: 'error',
        errorCode: 'EXTENSION_RELOADED',
        statusText: 'The extension was updated. Reload this page to keep using it.',
      });
      renderMessages();
      return;
    }
    state.port = port;
    renderMessages();
    el.log.scrollTop = el.log.scrollHeight;

    if (state.transcript?.status === 'loading') {
      answer.statusText = 'Waiting for the transcript…';
      renderMessage(answerIndex);
      await state.transcriptPromise;
    }
    if (state.videoId !== videoId || state.port !== port) {
      Object.assign(answer, { status: 'error', errorCode: 'CANCELLED', statusText: 'Stopped.' });
      try {
        port.disconnect();
      } catch {
        /* gone */
      }
      return;
    }

    // Messages keep the extension's service worker awake while ChatGPT works on a long answer.
    const keepAlive = setInterval(() => {
      try {
        port.postMessage({ type: 'keepalive' });
      } catch {
        clearInterval(keepAlive);
      }
    }, 10_000);

    let finished = false;
    const finish = (patch) => {
      if (finished) return;
      finished = true;
      clearInterval(keepAlive);
      Object.assign(answer, patch);
      if (state.port === port) state.port = null;
      try {
        port.disconnect();
      } catch {
        /* gone */
      }
      if (state.videoId === videoId) renderMessages();
    };

    // The answer object is updated even if the viewer has moved to another video meanwhile
    // (the chat is kept per video); it is only drawn while its video is showing.
    const render = () => {
      if (state.videoId === videoId) renderMessage(answerIndex);
    };
    port.onMessage.addListener((message) => {
      if (message.type === 'status') {
        answer.statusText = message.text;
        if (!answer.text) render();
      } else if (message.type === 'delta') {
        answer.text = message.text;
        answer.status = 'streaming';
        render();
      } else if (message.type === 'done') {
        finish({ text: message.text || answer.text, status: 'done' });
      } else if (message.type === 'error') {
        if (message.code === 'CANCELLED' && answer.text) finish({ status: 'done' });
        else finish({ status: 'error', errorCode: message.code, statusText: message.message });
      }
    });
    port.onDisconnect.addListener(() =>
      finish({ status: 'error', errorCode: 'DISCONNECTED', statusText: 'Lost the connection to the extension. Try again.' }),
    );

    let currentTime = null;
    try {
      currentTime = await callPage('getTime');
    } catch {
      /* not essential */
    }

    const t = state.transcript;
    port.postMessage({
      type: 'ask',
      conversationKey: state.conversationKey,
      video: state.video || { id: videoId, url: location.href, title: document.title },
      chapters: t?.chapters || [],
      transcript: t?.compact
        ? { text: t.compact.text, truncated: t.compact.truncated, source: t.source }
        : { text: '', truncated: false, source: null },
      question,
      currentTime,
      history: completedTurns(answerIndex),
    });
  }

  function stop() {
    try {
      state.port?.postMessage({ type: 'cancel' });
    } catch {
      /* gone */
    }
  }

  /* ------------------------------------------------------------ events */

  el.form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (isBusy()) {
      stop();
      return;
    }
    const question = el.input.value;
    if (!question.trim()) return;
    el.input.value = '';
    autosize();
    ask(question);
  });

  el.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!isBusy()) el.form.requestSubmit();
    }
  });
  el.input.addEventListener('input', autosize);

  shadow.addEventListener('click', async (event) => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.classList.contains('ts')) {
      callPage('seek', Number(target.dataset.seek)).catch(() => {});
      return;
    }
    if (target.dataset.suggestion) {
      ask(target.dataset.suggestion);
      return;
    }
    switch (target.dataset.action) {
      case 'collapse':
        state.collapsed = !state.collapsed;
        renderCollapsed();
        chrome.storage.local.set({ panelCollapsed: state.collapsed }).catch(() => {});
        break;
      case 'reset':
        if (isBusy()) stop();
        state.port = null;
        state.messages = [];
        state.conversationKey = newConversationKey(state.videoId);
        saveChat();
        renderMessages();
        el.input.focus();
        break;
      case 'settings':
        chrome.runtime.sendMessage({ type: 'open-options' }).catch(() => {});
        break;
      case 'open-chatgpt':
        chrome.runtime.sendMessage({ type: 'focus-chatgpt' }).catch(() => {});
        break;
      case 'retry': {
        const index = Number(target.dataset.index);
        const question = state.messages[index - 1]?.text;
        if (question) ask(question, { replaceIndex: index });
        break;
      }
      case 'retry-transcript':
        loadTranscript(state.videoId);
        break;
      case 'copy': {
        const text = state.messages[Number(target.dataset.index)]?.text || '';
        try {
          await navigator.clipboard.writeText(text);
          target.classList.add('done');
          setTimeout(() => target.classList.remove('done'), 1200);
        } catch {
          /* clipboard blocked */
        }
        break;
      }
      default:
        break;
    }
  });

  /* ------------------------------------------------------------ placement & navigation */

  function sideColumn() {
    const column = document.querySelector('ytd-watch-flexy #secondary-inner');
    if (!column) return null;
    const rect = column.getBoundingClientRect();
    return rect.width >= 300 ? column : null;
  }

  function place() {
    if (disposed) return;
    const column = sideColumn();
    if (column) {
      if (host.parentElement !== column || column.firstElementChild !== host) column.prepend(host);
      state.placement = 'docked';
    } else {
      if (host.parentElement !== document.body) document.body.appendChild(host);
      state.placement = 'floating';
    }
    el.panel.classList.toggle('floating', state.placement === 'floating');
  }

  function saveChat() {
    if (state.videoId) chats.set(state.videoId, { messages: state.messages, conversationKey: state.conversationKey });
  }

  function currentVideoId() {
    if (location.pathname !== '/watch') return null;
    const id = new URLSearchParams(location.search).get('v');
    return isVideoId(id) ? id : null;
  }

  function onNavigate() {
    if (disposed) return;
    const id = currentVideoId();
    if (!id) {
      if (isBusy()) stop();
      saveChat();
      state.videoId = null;
      host.remove();
      return;
    }
    if (id !== state.videoId) {
      if (isBusy()) stop();
      saveChat();
      state.port = null;
      state.videoId = id;
      state.video = null;
      const saved = chats.get(id);
      state.messages = saved?.messages || [];
      state.conversationKey = saved?.conversationKey || newConversationKey(id);
      loadTranscript(id);
      renderMessages();
    }
    place();
  }

  listen(document, 'yt-navigate-finish', () => setTimeout(onNavigate, 50));
  listen(window, 'popstate', () => setTimeout(onNavigate, 50));
  let resizeTimer;
  listen(window, 'resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => state.videoId && place(), 250);
  });
  // YouTube rebuilds parts of the page without a navigation event; check now and then.
  const watchdog = setInterval(() => {
    if (!isLive()) {
      dispose(); // the extension was removed, disabled or reloaded
      return;
    }
    if (currentVideoId() !== state.videoId) onNavigate();
    else if (state.videoId && (!host.isConnected || (state.placement === 'floating' && sideColumn()))) place();
  }, 1500);
  cleanups.push(() => clearInterval(watchdog));

  /* ------------------------------------------------------------ toolbar icon */

  let shownOnRequest = false;

  /** Called when the toolbar icon is clicked on a video: bring the panel into view, ready to type. */
  function showPanel() {
    onNavigate();
    if (!state.videoId) return false;
    shownOnRequest = true;
    if (state.collapsed) {
      state.collapsed = false;
      renderCollapsed();
      chrome.storage.local.set({ panelCollapsed: false }).catch(() => {});
    }
    place();
    host.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    el.input.focus({ preventScroll: true });
    el.panel.classList.remove('flash');
    void el.panel.offsetWidth; // restart the highlight animation
    el.panel.classList.add('flash');
    return true;
  }

  const onRuntimeMessage = (message, _sender, sendResponse) => {
    if (message?.type !== 'show-panel') return;
    sendResponse({ ok: showPanel() });
  };
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  cleanups.push(() => chrome.runtime.onMessage.removeListener(onRuntimeMessage));

  /* ------------------------------------------------------------ settings */

  chrome.storage.local
    .get({ provider: 'chatgpt-web', maxTranscriptChars: 60000, panelCollapsed: false })
    .then((settings) => {
      if (disposed) return;
      state.provider = settings.provider;
      state.maxTranscriptChars = Number(settings.maxTranscriptChars) || 60000;
      // The icon may have opened the panel before the saved state arrived; don't fold it back up.
      if (!shownOnRequest) state.collapsed = Boolean(settings.panelCollapsed);
      renderProvider();
      renderCollapsed();
    })
    .catch(() => {});
  const onStorageChanged = (changes, area) => {
    if (area !== 'local') return;
    if (changes.provider) {
      state.provider = changes.provider.newValue;
      renderProvider();
    }
    if (changes.maxTranscriptChars && state.videoId) {
      state.maxTranscriptChars = Number(changes.maxTranscriptChars.newValue) || 60000;
      loadTranscript(state.videoId);
    }
  };
  chrome.storage.onChanged.addListener(onStorageChanged);
  cleanups.push(() => chrome.storage.onChanged.removeListener(onStorageChanged));

  renderProvider();
  onNavigate();

  /* ------------------------------------------------------------ styles */

  function styles() {
    return `
    :host { all: initial; display: block; }
    * { box-sizing: border-box; }
    .panel {
      --bg: var(--yt-spec-base-background, #fff);
      --raised: var(--yt-spec-raised-background, var(--bg));
      --text: var(--yt-spec-text-primary, #0f0f0f);
      --muted: var(--yt-spec-text-secondary, #606060);
      --line: var(--yt-spec-10-percent-layer, rgba(0,0,0,.1));
      --chip: var(--yt-spec-badge-chip-background, rgba(0,0,0,.05));
      --accent: var(--yt-spec-call-to-action, #065fd4);
      --user: var(--yt-spec-call-to-action, #065fd4);
      --ok: #2ba640; --warn: #f2a60c; --err: #cc0000;
      font: 14px/1.45 "Roboto", "Arial", sans-serif;
      color: var(--text);
      background: var(--raised);
      border: 1px solid var(--line);
      border-radius: 12px;
      margin: 0 0 16px;
      display: flex; flex-direction: column;
      height: 540px; overflow: hidden;
    }
    .panel.floating {
      position: fixed; right: 20px; bottom: 20px; z-index: 2300;
      width: 380px; max-width: calc(100vw - 40px); height: min(560px, calc(100vh - 100px));
      box-shadow: 0 8px 28px rgba(0,0,0,.28); margin: 0;
    }
    .panel.flash { animation: flash 1.2s ease-out; }
    @keyframes flash { from { box-shadow: 0 0 0 3px var(--accent); } to { box-shadow: 0 0 0 3px transparent; } }
    .panel.collapsed { height: auto; }
    .panel.collapsed .body { display: none; }
    .panel.collapsed .collapse svg { transform: rotate(180deg); }
    header {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 8px 8px 8px 14px; border-bottom: 1px solid var(--line);
    }
    .panel.collapsed header { border-bottom: 0; }
    .title { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .logo { color: #ff0033; display: inline-flex; }
    .logo svg { width: 22px; height: 22px; }
    h2 { font-size: 16px; font-weight: 500; margin: 0; white-space: nowrap; }
    .badge {
      font-size: 11px; font-weight: 500; color: var(--muted);
      border: 1px solid var(--line); border-radius: 999px; padding: 1px 8px; white-space: nowrap;
    }
    .actions { display: flex; gap: 2px; }
    button { font: inherit; color: inherit; }
    button.icon {
      width: 34px; height: 34px; border-radius: 50%; border: 0; background: transparent;
      display: inline-flex; align-items: center; justify-content: center; cursor: pointer; color: var(--text);
    }
    button.icon:hover { background: var(--chip); }
    button.icon svg { width: 20px; height: 20px; transition: transform .15s; }
    button.icon.small { width: 28px; height: 28px; }
    button.icon.small svg { width: 16px; height: 16px; }
    button.icon.done { color: var(--ok); }
    button:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .body { display: flex; flex-direction: column; flex: 1; min-height: 0; }
    .status {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      font-size: 12px; color: var(--muted); padding: 8px 14px; border-bottom: 1px solid var(--line);
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex: none; }
    .dot.ok { background: var(--ok); }
    .dot.warn { background: var(--warn); }
    .pulse { animation: pulse 1s ease-in-out infinite alternate; }
    @keyframes pulse { from { opacity: .3; } to { opacity: 1; } }
    .log { flex: 1; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; scroll-behavior: smooth; }
    .empty p { color: var(--muted); margin: 4px 0 12px; }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; }
    .chip {
      border: 0; background: var(--chip); color: var(--text); border-radius: 8px;
      padding: 7px 11px; cursor: pointer; text-align: left; font-size: 13px;
    }
    .chip:hover { background: var(--line); }
    .msg { display: flex; flex-direction: column; }
    .msg.user { align-items: flex-end; }
    .msg.assistant { align-items: flex-start; }
    .bubble { max-width: 92%; padding: 8px 12px; border-radius: 14px; overflow-wrap: anywhere; }
    .user .bubble { background: var(--user); color: #fff; border-bottom-right-radius: 4px; }
    .assistant .bubble { background: var(--chip); border-bottom-left-radius: 4px; }
    .bubble.error { border: 1px solid var(--err); background: transparent; }
    .bubble.error p { margin: 0; }
    .bubble.thinking { color: var(--muted); display: flex; align-items: center; gap: 8px; }
    .typing { display: inline-flex; gap: 3px; }
    .typing i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; animation: blink 1.2s infinite; }
    .typing i:nth-child(2) { animation-delay: .2s; }
    .typing i:nth-child(3) { animation-delay: .4s; }
    @keyframes blink { 0%, 80%, 100% { opacity: .25; } 40% { opacity: 1; } }
    .md p { margin: 0 0 8px; }
    .md p:last-child, .md ul:last-child, .md ol:last-child { margin-bottom: 0; }
    .md ul, .md ol { margin: 0 0 8px; padding-left: 20px; }
    .md li { margin: 2px 0; }
    .md code { font-family: "Roboto Mono", Consolas, monospace; font-size: 12px; background: var(--line); padding: 1px 4px; border-radius: 4px; }
    .md pre { background: var(--line); padding: 8px; border-radius: 8px; overflow-x: auto; margin: 0 0 8px; }
    .md pre code { background: none; padding: 0; }
    .md blockquote { margin: 0 0 8px; padding-left: 10px; border-left: 3px solid var(--line); color: var(--muted); }
    .md a { color: var(--accent); }
    .streaming > :last-child::after { content: "▍"; animation: blink 1s infinite; margin-left: 2px; }
    button.ts {
      border: 0; background: rgba(62,166,255,.15); color: var(--accent); cursor: pointer;
      font-size: 12px; font-weight: 500; padding: 0 6px; border-radius: 6px; line-height: 20px;
    }
    button.ts:hover { background: rgba(62,166,255,.3); }
    .tools { display: flex; gap: 4px; margin-top: 2px; opacity: .7; }
    .tools:hover { opacity: 1; }
    .row { display: flex; gap: 12px; margin-top: 6px; }
    button.link { border: 0; background: none; color: var(--accent); cursor: pointer; padding: 0; font-weight: 500; }
    .composer { display: flex; align-items: flex-end; gap: 8px; padding: 10px 12px 4px; border-top: 1px solid var(--line); }
    textarea {
      flex: 1; resize: none; min-height: 38px; max-height: 120px; padding: 9px 12px; overflow-y: hidden;
      font: inherit; color: var(--text); background: var(--bg);
      border: 1px solid var(--line); border-radius: 18px;
    }
    textarea::placeholder { color: var(--muted); }
    .send {
      width: 38px; height: 38px; flex: none; border: 0; border-radius: 50%; cursor: pointer;
      background: var(--accent); color: #fff; display: inline-flex; align-items: center; justify-content: center;
    }
    .send.busy { background: var(--text); color: var(--bg); }
    .send svg { width: 18px; height: 18px; }
    .hint { font-size: 11px; color: var(--muted); padding: 0 14px 8px 18px; }
    @media (prefers-reduced-motion: reduce) {
      * { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
    }`;
  }
})();
