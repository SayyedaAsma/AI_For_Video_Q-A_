/*
 * Converts a rendered ChatGPT answer (HTML) back into Markdown, so the YouTube panel can render it
 * with its own safe renderer instead of copying foreign HTML.
 */
(function (root) {
  'use strict';

  const SKIP = new Set(['BUTTON', 'SVG', 'STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'IMG', 'VIDEO', 'FORM', 'INPUT']);
  const BLOCK = new Set([
    'P', 'DIV', 'SECTION', 'ARTICLE', 'UL', 'OL', 'LI', 'PRE', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR',
  ]);
  const TEXT_NODE = 3;
  const ELEMENT_NODE = 1;

  function isHidden(el) {
    return el.getAttribute?.('aria-hidden') === 'true' || el.hidden;
  }

  function inline(node) {
    if (node.nodeType === TEXT_NODE) return node.nodeValue.replace(/\s+/g, ' ');
    if (node.nodeType !== ELEMENT_NODE) return '';
    const tag = node.tagName.toUpperCase();
    if (SKIP.has(tag) || isHidden(node)) return '';
    const inner = () => Array.from(node.childNodes, inline).join('');
    switch (tag) {
      case 'BR':
        return '\n';
      case 'STRONG':
      case 'B': {
        const t = inner().trim();
        return t ? `**${t}**` : '';
      }
      case 'EM':
      case 'I': {
        const t = inner().trim();
        return t ? `*${t}*` : '';
      }
      case 'CODE':
        return `\`${node.textContent}\``;
      case 'A': {
        const href = node.getAttribute('href') || '';
        const t = inner().trim();
        return /^https?:/i.test(href) && t && t !== href ? `[${t}](${href})` : t || href;
      }
      default:
        return inner();
    }
  }

  function hasBlockChild(el) {
    return Array.from(el.children).some((c) => BLOCK.has(c.tagName.toUpperCase()));
  }

  function blocks(node, out, depth) {
    if (node.nodeType === TEXT_NODE) {
      const t = node.nodeValue.replace(/\s+/g, ' ').trim();
      if (t) out.push(t);
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;
    const tag = node.tagName.toUpperCase();
    if (SKIP.has(tag) || isHidden(node)) return;

    if (/^H[1-6]$/.test(tag)) {
      out.push(`**${inline(node).trim()}**`, '');
      return;
    }
    if (tag === 'P') {
      const t = inline(node).trim();
      if (t) out.push(t, '');
      return;
    }
    if (tag === 'PRE') {
      const code = node.querySelector('code') || node;
      out.push('```', code.textContent.replace(/\n$/, ''), '```', '');
      return;
    }
    if (tag === 'BLOCKQUOTE') {
      const inner = [];
      Array.from(node.childNodes).forEach((c) => blocks(c, inner, depth));
      inner.filter(Boolean).forEach((l) => out.push(`> ${l}`));
      out.push('');
      return;
    }
    if (tag === 'UL' || tag === 'OL') {
      let n = Number(node.getAttribute('start')) || 1;
      for (const li of node.children) {
        if (li.tagName.toUpperCase() !== 'LI') continue;
        const marker = tag === 'OL' ? `${n++}.` : '-';
        const own = [];
        const nested = [];
        for (const child of li.childNodes) {
          const childTag = child.nodeType === ELEMENT_NODE ? child.tagName.toUpperCase() : '';
          if (childTag === 'UL' || childTag === 'OL') blocks(child, nested, depth + 1);
          else own.push(inline(child));
        }
        out.push(`${'  '.repeat(depth)}${marker} ${own.join(' ').replace(/\s+/g, ' ').trim()}`);
        nested.filter((l) => l !== '').forEach((l) => out.push(l));
      }
      if (depth === 0) out.push('');
      return;
    }
    if (tag === 'TABLE') {
      for (const row of node.querySelectorAll('tr')) {
        const cells = Array.from(row.children, (c) => inline(c).trim());
        out.push(`- ${cells.join(' | ')}`);
      }
      out.push('');
      return;
    }
    if (tag === 'HR') return;
    if (hasBlockChild(node)) {
      Array.from(node.childNodes).forEach((c) => blocks(c, out, depth));
      return;
    }
    const t = inline(node).trim();
    if (t) out.push(t, '');
  }

  function domToMarkdown(rootEl) {
    if (!rootEl) return '';
    const out = [];
    blocks(rootEl, out, 0);
    return out
      .join('\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const api = { domToMarkdown };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else {
    root.__YVQA__ = root.__YVQA__ || {};
    root.__YVQA__.domToMarkdown = domToMarkdown;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
