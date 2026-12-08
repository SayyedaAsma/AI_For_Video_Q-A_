'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../extension/lib/transcript.js');
const panelResponse = require('./fixtures/get-panel-response.json');

test('formatTimestamp and parseTimestamp round-trip', () => {
  assert.equal(T.formatTimestamp(0), '0:00');
  assert.equal(T.formatTimestamp(75), '1:15');
  assert.equal(T.formatTimestamp(3725), '1:02:05');
  assert.equal(T.formatTimestamp(-4), '0:00');
  assert.equal(T.parseTimestamp('1:15'), 75);
  assert.equal(T.parseTimestamp('1:02:05'), 3725);
  assert.equal(T.parseTimestamp(' 0:08 '), 8);
  assert.equal(T.parseTimestamp('1:75'), null);
  assert.equal(T.parseTimestamp('1:60:00'), null);
  assert.equal(T.parseTimestamp('soon'), null);
  for (const s of [0, 59, 60, 599, 3599, 3600, 36000]) {
    assert.equal(T.parseTimestamp(T.formatTimestamp(s)), s);
  }
});

test('buildTranscriptPanelParams matches what YouTube sends', () => {
  // Captured from the "Show transcript" button on https://www.youtube.com/watch?v=3wglqgskzjQ
  assert.equal(T.buildTranscriptPanelParams('3wglqgskzjQ'), 'qgkPCgszd2dscWdza3pqURgB');
  assert.throws(() => T.buildTranscriptPanelParams('not-an-id'));
  assert.throws(() => T.buildTranscriptPanelParams('<script>x</'));
});

test('parseTranscriptPanel extracts segments and chapters', () => {
  const { segments, chapters } = T.parseTranscriptPanel(panelResponse);
  assert.deepEqual(chapters, [
    { start: 0, title: 'How things evolved' },
    { start: 327, title: 'Programmatic tool call' },
  ]);
  assert.equal(segments.length, 3, 'blank segments are dropped');
  assert.deepEqual(segments[0], { start: 0, text: 'So, Anthropic has released a list of really interesting updates' });
  assert.equal(segments[1].start, 8);
  assert.equal(segments[2].start, 327, 'falls back to the timestamp text when the tap target has no time');
});

test('parseLegacyTranscript and parseJson3', () => {
  const legacy = {
    actions: [
      {
        transcriptSegmentListRenderer: {
          initialSegments: [
            { transcriptSegmentRenderer: { startMs: '1500', snippet: { runs: [{ text: 'hello ' }, { text: 'world' }] } } },
            { transcriptSegmentRenderer: { startMs: '61000', snippet: { simpleText: 'again' } } },
          ],
        },
      },
    ],
  };
  assert.deepEqual(T.parseLegacyTranscript(legacy).segments, [
    { start: 1, text: 'hello world' },
    { start: 61, text: 'again' },
  ]);
  const json3 = { events: [{ tStartMs: 0, segs: [{ utf8: 'one ' }, { utf8: 'two' }] }, { tStartMs: 2000 }, { tStartMs: 4200, segs: [{ utf8: '\n' }] }] };
  assert.deepEqual(T.parseJson3(json3).segments, [{ start: 0, text: 'one two' }]);
});

test('compactTranscript groups segments into timestamped lines', () => {
  const segments = [
    { start: 0, text: 'a' },
    { start: 10, text: 'b' },
    { start: 29, text: 'c' },
    { start: 30, text: 'd' },
    { start: 95, text: 'e' },
  ];
  const result = T.compactTranscript(segments, { windowSec: 30 });
  assert.equal(result.text, '[0:00] a b c\n[0:30] d\n[1:35] e');
  assert.equal(result.lineCount, 3);
  assert.equal(result.truncated, false);
});

test('compactTranscript shortens every line evenly when over budget', () => {
  const segments = Array.from({ length: 60 }, (_, i) => ({ start: i * 30, text: 'word '.repeat(200) }));
  const result = T.compactTranscript(segments, { windowSec: 30, maxChars: 6000 });
  assert.equal(result.truncated, true);
  assert.equal(result.lineCount, 60, 'every part of the video is still represented');
  assert.ok(result.text.length <= 6000 + 60 * 2, `length ${result.text.length}`);
  assert.ok(result.text.split('\n').every((line) => line.endsWith('…')));
  assert.ok(result.text.includes('[29:30]'), 'the end of the video is kept');
});
