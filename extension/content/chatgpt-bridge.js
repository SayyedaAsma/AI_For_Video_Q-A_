/*
 * Runs on chatgpt.com (the free web version). The background service worker connects a port named
 * "yvqa-bridge" and sends { type: 'ask', prompt }. This script types the prompt into ChatGPT's
 * composer, submits it, and streams the answer back as Markdown. ({ type: 'collect' } instead
 * streams the latest answer already on the page, used after the page reloads mid-answer.)
 *   { type: 'delta', text }  partial answer so far
 *   { type: 'done', text, url }  final answer and the conversation URL
 *   { type: 'error', code, message }
 *
 * ChatGPT's page changes often, and the logged-in and logged-out versions differ, so every lookup
 * below tries several selectors, then falls back to generic heuristics.
 */
(function () {
  'use strict';

  if (window.__yvqaBridge) return;
  window.__yvqaBridge = true;

  const domToMarkdown = window.__YVQA__.domToMarkdown;

  // Logged-in chatgpt.com (late 2026) marks an answer with [data-chatgpt-assistant-response] and its
  // text with [data-response-body]; the logged-out app uses [data-message-role]; older versions used
  // [data-message-author-role]. Keep the newest first.
  const SELECTORS = {
    composer: ['#prompt-textarea', 'textarea[name="prompt"]', 'div[contenteditable="true"][role="textbox"]', 'form textarea'],
    send: ['[data-testid="send-button"]', '#composer-submit-button', 'form button[type="submit"][aria-label="Send"]', 'button[aria-label*="Send" i]'],
    stop: [
      '[data-testid="stop-button"]',
      'button[aria-label^="Stop generating" i]',
      'button[aria-label^="Stop streaming" i]',
      'button[aria-label^="Stop response" i]',
      'form button[aria-label^="Stop" i]:not([aria-label*="dictat" i]):not([aria-label*="voice" i]):not([aria-label*="record" i])',
    ],
    assistant: ['[data-chatgpt-assistant-response]', '[data-message-author-role="assistant"]', '[data-message-role="assistant"]'],
    user: ['[data-user-message-bubble]', '[data-message-author-role="user"]', '[data-message-role="user"]'],
    answerBody: [
      '[data-response-body] [data-markdown-copy="contents"]',
      '[data-response-body]',
      '[data-assistant-markdown-root]',
      '.markdown',
      '[class*="markdown"]',
    ],
  };

  const FIRST_TOKEN_TIMEOUT_MS = 60_000;
  const ANSWER_TIMEOUT_MS = 180_000;
  const STABLE_MS = 2000; // no completion signal: finished once the text stops changing this long
  const SETTLE_MS = 600; // completion signal seen: let the last update land
  const HEARTBEAT_MS = 5000; // keeps the extension's service worker awake during long waits

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function visible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  }

  function findVisible(selectors) {
    for (const selector of selectors) {
      const el = [...document.querySelectorAll(selector)].find(visible);
      if (el) return el;
    }
    return null;
  }

  function all(selectors) {
    return [...document.querySelectorAll(selectors.join(','))];
  }

  async function waitFor(check, timeoutMs, intervalMs = 250) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = check();
      if (value) return value;
      if (Date.now() > deadline) return null;
      await sleep(intervalMs);
    }
  }

  function isGenerating() {
    return Boolean(findVisible(SELECTORS.stop));
  }

  /**
   * 'complete' or 'pending' when the page says so, 'unknown' when this layout gives no signal
   * (then the stop button and a quiet period decide).
   */
  function completionState(message) {
    if (message.hasAttribute('data-message-complete')) return 'complete';
    const turn = message.closest('[data-talvt-turn-state]');
    if (turn) return turn.getAttribute('data-talvt-turn-state') === 'complete' ? 'complete' : 'pending';
    return 'unknown';
  }

  function answerText(message) {
    const body = SELECTORS.answerBody.map((s) => message.querySelector(s)).find(Boolean) || message;
    return domToMarkdown(body);
  }

  function setComposerText(el, text) {
    el.focus();
    if (el instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    // Rich-text composer (ProseMirror): select everything and insert, as a paste would.
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    const inserted = document.execCommand('insertText', false, text);
    if (!inserted || !el.textContent.trim()) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
  }

  function composerIsEmpty(el) {
    return el instanceof HTMLTextAreaElement ? !el.value.trim() : !el.textContent.trim();
  }

  function pressEnter(el) {
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  async function submit(composer, userCountBefore) {
    const submitted = () =>
      composerIsEmpty(composer) || isGenerating() || all(SELECTORS.user).length > userCountBefore;
    const attempts = [
      () => {
        const button = findVisible(SELECTORS.send);
        if (button && !button.disabled) button.click();
        else pressEnter(composer);
      },
      () => pressEnter(composer),
      () => composer.closest('form')?.requestSubmit(),
    ];
    for (const attempt of attempts) {
      attempt();
      if (await waitFor(submitted, 2500, 100)) return true;
    }
    return false;
  }

  function fail(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  let activeRun = null;

  /** The newest assistant message, if it comes after the newest user message. */
  function latestAnswer() {
    const turns = all([...SELECTORS.user, ...SELECTORS.assistant]);
    const last = turns[turns.length - 1];
    return last && last.matches(SELECTORS.assistant.join(',')) ? last : null;
  }

  /** Streams an answer that is being written (or already written) until ChatGPT finishes it. */
  async function streamAnswer(firstMessage, post, run) {
    let last = '';
    let changedAt = Date.now();
    const deadline = Date.now() + ANSWER_TIMEOUT_MS;
    for (;;) {
      await sleep(300);
      // Re-query each time: the page may replace the message element while it streams.
      const list = all(SELECTORS.assistant);
      const message = list[list.length - 1] || firstMessage;
      const text = answerText(message);
      if (text !== last) {
        last = text;
        changedAt = Date.now();
        post({ type: 'delta', text });
      }
      const generating = isGenerating();
      const state = completionState(message);
      const quietFor = Date.now() - changedAt;
      if (text && !generating) {
        if (state === 'complete' && quietFor >= SETTLE_MS) break;
        if (state === 'unknown' && quietFor >= STABLE_MS) break;
      }
      if (run.stopped && !generating) break;
      if (Date.now() > deadline) throw fail('TIMEOUT', 'ChatGPT took too long to answer.');
    }
    return { text: last, url: location.href };
  }

  async function withRun(task) {
    const run = { stopped: false };
    activeRun = run;
    try {
      return await task(run);
    } finally {
      if (activeRun === run) activeRun = null;
    }
  }

  /** Picks up the latest answer, e.g. after ChatGPT reloaded its page while starting a new chat. */
  function collect(post) {
    return withRun(async (run) => {
      const first = await waitFor(latestAnswer, FIRST_TOKEN_TIMEOUT_MS);
      if (!first) throw fail('NO_RESPONSE', 'Could not find ChatGPT\'s answer on its page.');
      return streamAnswer(first, post, run);
    });
  }

  async function ask(prompt, post) {
    const composer = await waitFor(() => findVisible(SELECTORS.composer), 20_000);
    if (!composer) {
      throw fail(
        'CHATGPT_NOT_READY',
        'ChatGPT is not ready to take a question. Open the ChatGPT window and check for a log-in or verification prompt.',
      );
    }
    const assistantBefore = all(SELECTORS.assistant).length;
    const userBefore = all(SELECTORS.user).length;

    setComposerText(composer, prompt);
    await sleep(200);
    if (!(await submit(composer, userBefore))) {
      setComposerText(composer, ''); // don't leave a transcript-sized draft behind
      throw fail('SUBMIT_FAILED', 'Could not send the question to ChatGPT. Its page layout may have changed.');
    }

    return withRun(async (run) => {
      const firstAnswer = await waitFor(() => {
        const list = all(SELECTORS.assistant);
        return list.length > assistantBefore ? list[list.length - 1] : null;
      }, FIRST_TOKEN_TIMEOUT_MS);
      if (!firstAnswer) {
        throw fail('NO_RESPONSE', 'ChatGPT did not start answering. It may be rate-limiting or showing a prompt in its window.');
      }
      return streamAnswer(firstAnswer, post, run);
    });
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'yvqa-bridge') return;
    const post = (message) => {
      try {
        port.postMessage(message);
      } catch {
        /* the asker went away */
      }
    };
    port.onMessage.addListener(async (message) => {
      if (message?.type === 'stop') {
        if (activeRun) activeRun.stopped = true;
        findVisible(SELECTORS.stop)?.click();
        return;
      }
      if (message?.type !== 'ask' && message?.type !== 'collect') return;
      // Chrome stops an extension's service worker after ~30 s without events; ChatGPT can think
      // longer than that before the first word, so send a heartbeat while waiting.
      const heartbeat = setInterval(() => post({ type: 'heartbeat' }), HEARTBEAT_MS);
      try {
        const result =
          message.type === 'collect' ? await collect(post) : await ask(String(message.prompt || ''), post);
        post({ type: 'done', ...result });
      } catch (err) {
        post({ type: 'error', code: err.code || 'BRIDGE_ERROR', message: err.message || String(err) });
      } finally {
        clearInterval(heartbeat);
      }
    });
  });

  // Lets the background check this page is ready and whether it already holds a conversation.
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== 'bridge-ping') return;
    sendResponse({
      ok: true,
      url: location.href,
      assistantCount: all(SELECTORS.assistant).length,
      hasComposer: Boolean(findVisible(SELECTORS.composer)),
    });
  });
})();
