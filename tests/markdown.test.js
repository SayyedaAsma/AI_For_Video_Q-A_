'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderMarkdown, renderInline, escapeHtml } = require('../extension/lib/markdown.js');

test('escapes HTML everywhere', () => {
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  const html = renderMarkdown('<img src=x onerror=alert(1)> **<b>bold</b>** `<script>`');
  assert.ok(!html.includes('<img'), html);
  assert.ok(!html.includes('<script>'), html);
  assert.ok(!html.includes('<b>'), html);
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), html);
});

test('only http(s) links become links', () => {
  assert.equal(
    renderInline('[docs](https://example.com/a?b=1&c=2)'),
    '<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">docs</a>',
  );
  const bad = renderInline('[click](javascript:alert(1))');
  assert.ok(!bad.includes('<a'), bad);
  const quote = renderInline('[x](https://e.com/"onmouseover="alert(1))');
  assert.ok(!quote.includes('"onmouseover'), quote);
});

test('timestamps become seek buttons', () => {
  assert.equal(
    renderInline('See [2:15].'),
    'See <button type="button" class="ts" data-seek="135" title="Jump to 2:15">2:15</button>.',
  );
  const range = renderInline('Covered in (1:02:03 - 1:05:00)');
  assert.ok(range.includes('data-seek="3723"') && range.includes('data-seek="3900"'), range);
  assert.equal(renderInline('[1:75]'), '[1:75]', 'invalid seconds stay text');
  assert.equal(renderInline('ratio 3:45 without brackets'), 'ratio 3:45 without brackets');
});

test('bold, italics and code', () => {
  assert.equal(renderInline('**key** and *soft* and `x*y*z`'), '<strong>key</strong> and <em>soft</em> and <code>x*y*z</code>');
  assert.equal(renderInline('2 * 3 * 4'), '2 * 3 * 4');
});

test('block structure: paragraphs, lists, headings, code', () => {
  const html = renderMarkdown(
    [
      '## Summary',
      'First line',
      'second line',
      '',
      '- one [0:10]',
      '- two',
      '  continued',
      '1. first',
      '2) second',
      '',
      '```js',
      'const a = "<b>";',
      '```',
      '> quoted',
    ].join('\n'),
  );
  assert.equal(
    html,
    '<p class="heading"><strong>Summary</strong></p>' +
      '<p>First line<br>second line</p>' +
      '<ul><li>one <button type="button" class="ts" data-seek="10" title="Jump to 0:10">0:10</button></li><li>two continued</li></ul>' +
      '<ol><li>first</li><li>second</li></ol>' +
      '<pre><code>const a = &quot;&lt;b&gt;&quot;;</code></pre>' +
      '<blockquote>quoted</blockquote>',
  );
});

test('placeholder characters in input cannot inject tokens', () => {
  const html = renderInline('\u00000\u0000 `code`');
  assert.ok(!html.includes('undefined'), html);
});
