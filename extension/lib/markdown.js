/*
 * A small, safe Markdown renderer for chat answers.
 * Every piece of text is HTML-escaped first; only the tags generated here ever reach innerHTML.
 * Timestamps such as [2:15], (1:02:03) or [2:15-3:40] become buttons that seek the video.
 */
(function (root) {
  'use strict';

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);
  }

  function toSeconds(stamp) {
    const parts = stamp.split(':').map(Number);
    if (parts.some((n) => !Number.isFinite(n))) return null;
    if (parts[parts.length - 1] >= 60) return null;
    return parts.reduce((total, n) => total * 60 + n, 0);
  }

  function timestampButton(stamp) {
    const seconds = toSeconds(stamp);
    if (seconds === null) return escapeHtml(stamp);
    return `<button type="button" class="ts" data-seek="${seconds}" title="Jump to ${stamp}">${stamp}</button>`;
  }

  const STAMP = String.raw`\d{1,2}:\d{2}(?::\d{2})?`;
  const TIMESTAMP_RE = new RegExp(String.raw`[\[(](${STAMP})(?:\s*(?:-|–|—|to)\s*(${STAMP}))?[\])]`, 'g');

  /** Renders one line of inline Markdown. Input is raw text; output is safe HTML. */
  function renderInline(raw) {
    const tokens = [];
    const hold = (html) => `\u0000${tokens.push(html) - 1}\u0000`;
    let text = String(raw ?? '').replace(/\u0000/g, '');

    // Code spans first so nothing inside them is formatted.
    text = text.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code>${escapeHtml(code)}</code>`));
    // Links: only http(s) targets are kept as links.
    text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
      hold(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`),
    );
    // Timestamps and timestamp ranges.
    text = text.replace(TIMESTAMP_RE, (match, a, b) => {
      if (toSeconds(a) === null || (b && toSeconds(b) === null)) return match; // e.g. [1:75]: leave as text
      return hold(b ? `${timestampButton(a)}–${timestampButton(b)}` : timestampButton(a));
    });

    let html = escapeHtml(text);
    html = html.replace(/\*\*(?=\S)([^*]+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/__(?=\S)([^_]+?)__/g, '<strong>$1</strong>');
    html = html.replace(/(^|[^*\w])\*(?=\S)([^*\n]+?)\*(?!\w)/g, '$1<em>$2</em>');
    return html.replace(/\u0000(\d+)\u0000/g, (_, i) => tokens[Number(i)]);
  }

  /** Renders a Markdown answer to safe HTML (paragraphs, lists, headings, quotes, code blocks). */
  function renderMarkdown(markdown) {
    const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let paragraph = [];
    let list = null; // { type: 'ul' | 'ol', items: [] }

    const flushParagraph = () => {
      if (paragraph.length) out.push(`<p>${paragraph.map(renderInline).join('<br>')}</p>`);
      paragraph = [];
    };
    const flushList = () => {
      if (list) out.push(`<${list.type}>${list.items.map((i) => `<li>${renderInline(i)}</li>`).join('')}</${list.type}>`);
      list = null;
    };
    const flush = () => {
      flushParagraph();
      flushList();
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      const fence = /^\s*```/.exec(line);
      if (fence) {
        flush();
        const code = [];
        while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
        out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
        continue;
      }
      if (!line.trim()) {
        flush();
        continue;
      }
      const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
      if (heading) {
        flush();
        out.push(`<p class="heading"><strong>${renderInline(heading[1])}</strong></p>`);
        continue;
      }
      const quote = /^\s*>\s?(.*)$/.exec(line);
      if (quote) {
        flush();
        out.push(`<blockquote>${renderInline(quote[1])}</blockquote>`);
        continue;
      }
      const bullet = /^\s*(?:[-*•+])\s+(.*)$/.exec(line);
      const numbered = /^\s*\d{1,3}[.)]\s+(.*)$/.exec(line);
      if (bullet || numbered) {
        flushParagraph();
        const type = bullet ? 'ul' : 'ol';
        if (list && list.type !== type) flushList();
        if (!list) list = { type, items: [] };
        list.items.push((bullet || numbered)[1]);
        continue;
      }
      if (list && /^\s{2,}\S/.test(line)) {
        // Indented continuation of the previous list item.
        list.items[list.items.length - 1] += ` ${line.trim()}`;
        continue;
      }
      flushList();
      paragraph.push(line.trim());
    }
    flush();
    return out.join('');
  }

  const api = { escapeHtml, renderInline, renderMarkdown };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else {
    root.__YVQA__ = root.__YVQA__ || {};
    root.__YVQA__.markdown = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
