/*
 * Transcript helpers, shared by the YouTube page script, the panel content script and the tests.
 * Plain script (no modules) so it can be listed in manifest.json content_scripts and require()d by Node.
 */
(function (root) {
  'use strict';

  /** 75 -> "1:15", 3725 -> "1:02:05" */
  function formatTimestamp(totalSeconds) {
    const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }

  /** "1:15" -> 75, "1:02:05" -> 3725, anything else -> null */
  function parseTimestamp(text) {
    const match = /^\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*$/.exec(String(text ?? ''));
    if (!match) return null;
    const [, h, m, s] = match;
    if (Number(s) >= 60) return null;
    if (h !== undefined && Number(m) >= 60) return null;
    return Number(h || 0) * 3600 + Number(m) * 60 + Number(s);
  }

  function isVideoId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
  }

  /**
   * The `params` YouTube's own "Show transcript" button sends to /youtubei/v1/get_panel:
   * base64 of the protobuf message {149: {1: videoId, 3: 1}}.
   */
  function buildTranscriptPanelParams(videoId) {
    if (!isVideoId(videoId)) throw new Error(`Not a YouTube video id: ${videoId}`);
    const id = Array.from(videoId, (c) => c.charCodeAt(0));
    const inner = [0x0a, id.length, ...id, 0x18, 0x01];
    const bytes = [0xaa, 0x09, inner.length, ...inner]; // 0xaa 0x09 = varint(149 << 3 | 2)
    return btoa(String.fromCharCode(...bytes));
  }

  /** Calls visit(key, value) for every property in a JSON tree (iterative, so deep trees are safe). */
  function walkJson(rootValue, visit) {
    const stack = [rootValue];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      for (const key of Object.keys(node)) {
        const value = node[key];
        visit(key, value);
        if (value && typeof value === 'object') stack.push(value);
      }
    }
  }

  function cleanText(text) {
    return String(text ?? '')
      .replace(/[​-‍﻿]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function byStart(a, b) {
    return a.start - b.start;
  }

  /** Parses the /youtubei/v1/get_panel transcript response (the current "modern transcript view"). */
  function parseTranscriptPanel(json) {
    const segments = [];
    const chapters = [];
    walkJson(json, (key, value) => {
      if (key !== 'macroMarkersPanelItemViewModel' || !value || typeof value !== 'object') return;
      const item = value.item || {};
      const tapStart = Number(value.onTap?.innertubeCommand?.watchEndpoint?.startTimeSeconds);
      if (item.timelineChapterViewModel) {
        const title = cleanText(item.timelineChapterViewModel.title).replace(/^Chapter \d+:\s*/i, '');
        if (title) chapters.push({ start: Number.isFinite(tapStart) ? tapStart : 0, title });
        return;
      }
      const timeline = item.timelineItemViewModel;
      if (!timeline) return;
      const text = cleanText(
        (timeline.contentItems || [])
          .map((c) => c?.transcriptSegmentViewModel?.simpleText || '')
          .join(' '),
      );
      if (!text) return;
      const start = Number.isFinite(tapStart) ? tapStart : parseTimestamp(timeline.timestamp);
      segments.push({ start: start ?? 0, text });
    });
    return { segments: segments.sort(byStart), chapters: chapters.sort(byStart) };
  }

  /** Parses the older /youtubei/v1/get_transcript response (transcriptSegmentRenderer items). */
  function parseLegacyTranscript(json) {
    const segments = [];
    walkJson(json, (key, value) => {
      if (key !== 'transcriptSegmentRenderer' || !value) return;
      const text = cleanText(
        value.snippet?.simpleText ?? (value.snippet?.runs || []).map((r) => r.text).join(''),
      );
      if (!text) return;
      segments.push({ start: Math.floor(Number(value.startMs || 0) / 1000), text });
    });
    return { segments: segments.sort(byStart), chapters: [] };
  }

  /** Parses a timedtext ?fmt=json3 caption file. */
  function parseJson3(json) {
    const segments = [];
    for (const event of json?.events || []) {
      if (!event.segs) continue;
      const text = cleanText(event.segs.map((s) => s.utf8 || '').join(''));
      if (text) segments.push({ start: Math.floor(Number(event.tStartMs || 0) / 1000), text });
    }
    return { segments: segments.sort(byStart), chapters: [] };
  }

  /**
   * Turns many short caption segments into fewer "[m:ss] text" lines (about windowSec each), which
   * saves tokens while keeping timestamps the model can cite. If the result is longer than maxChars,
   * every line is shortened by the same ratio so the whole video stays covered.
   */
  function compactTranscript(segments, options = {}) {
    const windowSec = options.windowSec ?? 30;
    const maxChars = options.maxChars ?? 60000;
    const lines = [];
    let current = null;
    for (const seg of segments || []) {
      const text = cleanText(seg.text);
      if (!text) continue;
      if (!current || seg.start - current.start >= windowSec) {
        current = { start: seg.start, parts: [] };
        lines.push(current);
      }
      current.parts.push(text);
    }
    const full = lines.map((l) => ({ stamp: `[${formatTimestamp(l.start)}] `, text: l.parts.join(' ') }));
    const fullLength = full.reduce((n, l) => n + l.stamp.length + l.text.length + 1, 0);
    let truncated = false;
    let rendered = full;
    if (fullLength > maxChars && full.length) {
      truncated = true;
      const stampChars = full.reduce((n, l) => n + l.stamp.length + 2, 0);
      const ratio = Math.max(0, (maxChars - stampChars) / Math.max(1, fullLength - stampChars));
      rendered = full.map((l) => {
        const keep = Math.max(20, Math.floor(l.text.length * ratio));
        return keep >= l.text.length ? l : { stamp: l.stamp, text: `${l.text.slice(0, keep).trimEnd()}…` };
      });
    }
    return {
      text: rendered.map((l) => l.stamp + l.text).join('\n'),
      lineCount: rendered.length,
      truncated,
    };
  }

  const api = {
    formatTimestamp,
    parseTimestamp,
    isVideoId,
    buildTranscriptPanelParams,
    walkJson,
    cleanText,
    parseTranscriptPanel,
    parseLegacyTranscript,
    parseJson3,
    compactTranscript,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else {
    root.__YVQA__ = root.__YVQA__ || {};
    root.__YVQA__.transcript = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
