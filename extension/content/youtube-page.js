/*
 * Runs in YouTube's own JavaScript world (manifest "world": "MAIN"), because only there can we read
 * the page's config (ytcfg) and talk to the video player. The panel content script asks for things
 * through window.postMessage and this script answers:
 *   getTranscript(videoId, { maxChars }) -> { video, segments, chapters, source, compact }
 *   getTime()              -> current playback position in seconds
 *   seek(seconds)          -> jumps the player to that moment
 */
(function () {
  'use strict';

  // The page's own world outlives extension reloads, so a tab opened before an update still runs the
  // old copy of this script when the new one arrives. The newest copy replaces it.
  window.__yvqaPageBridge?.dispose?.();

  const T = window.__YVQA__.transcript;
  // Must match content/youtube-panel.js. Bump the version when the messages change, so a copy left
  // over from an older version (which can't be removed) never answers.
  const CHANNEL_IN = 'yvqa2:panel->page';
  const CHANNEL_OUT = 'yvqa2:page->panel';
  const cache = new Map(); // videoId -> Promise<transcript result>

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function player() {
    return document.getElementById('movie_player');
  }

  function cfg(key) {
    const ytcfg = window.ytcfg;
    if (!ytcfg) return undefined;
    return typeof ytcfg.get === 'function' ? ytcfg.get(key) : ytcfg.data_?.[key];
  }

  function playerResponseFor(videoId) {
    const fromPlayer = player()?.getPlayerResponse?.();
    if (fromPlayer?.videoDetails?.videoId === videoId) return fromPlayer;
    const initial = window.ytInitialPlayerResponse;
    if (initial?.videoDetails?.videoId === videoId) return initial;
    return null;
  }

  /** Right after an in-page navigation the player can still hold the previous video for a moment. */
  async function waitForPlayerResponse(videoId, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const response = playerResponseFor(videoId);
      if (response || Date.now() > deadline) return response;
      await sleep(250);
    }
  }

  function videoInfo(videoId) {
    const details = playerResponseFor(videoId)?.videoDetails;
    const playerOnThisVideo = player()?.getVideoData?.()?.video_id === videoId;
    return {
      id: videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: details?.title || document.title.replace(/\s*-\s*YouTube\s*$/, ''),
      author: details?.author || '',
      durationSec:
        Number(details?.lengthSeconds) || (playerOnThisVideo ? Math.floor(player().getDuration?.() || 0) : 0),
    };
  }

  /**
   * A transcript that runs past the end of the video belongs to another one (YouTube keeps the
   * previous video's page parts around for a moment after navigating).
   */
  function fitsVideo(segments, durationSec) {
    if (!durationSec || !segments.length) return true;
    return segments[segments.length - 1].start <= durationSec + 15;
  }

  async function innertube(endpoint, body) {
    const context = cfg('INNERTUBE_CONTEXT');
    if (!context) throw new Error('YouTube page config is not ready yet');
    const headers = {
      'Content-Type': 'application/json',
      'X-Youtube-Client-Name': String(cfg('INNERTUBE_CONTEXT_CLIENT_NAME') || 1),
      'X-Youtube-Client-Version': String(cfg('INNERTUBE_CLIENT_VERSION') || ''),
    };
    const visitor = context.client?.visitorData || cfg('VISITOR_DATA');
    if (visitor) headers['X-Goog-Visitor-Id'] = visitor;
    const res = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify({ context, ...body }),
    });
    if (!res.ok) throw new Error(`${endpoint} returned HTTP ${res.status}`);
    return res.json();
  }

  // Strategy 1: the request YouTube's own "Show transcript" button makes (works logged in or out).
  async function fromTranscriptPanel(videoId) {
    const json = await innertube('get_panel', {
      panelId: 'PAmodern_transcript_view',
      params: T.buildTranscriptPanelParams(videoId),
    });
    return T.parseTranscriptPanel(json);
  }

  // Strategy 2: the older get_transcript endpoint, still served to some accounts and regions.
  async function fromLegacyEndpoint(videoId) {
    const data = window.ytInitialData;
    if (data?.currentVideoEndpoint?.watchEndpoint?.videoId !== videoId) return null;
    let params = null;
    T.walkJson(data, (key, value) => {
      if (key === 'getTranscriptEndpoint' && value?.params) params = value.params;
    });
    if (!params) return null;
    return T.parseLegacyTranscript(await innertube('get_transcript', { params }));
  }

  // Strategy 3: the caption file the player lists. Often empty now that YouTube requires a
  // proof-of-origin token, but cheap to try.
  async function fromCaptionTrack(videoId) {
    const tracks =
      playerResponseFor(videoId)?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    if (!tracks.length) return null;
    const lang = (navigator.language || 'en').slice(0, 2);
    const track =
      tracks.find((t) => t.languageCode?.startsWith(lang) && t.kind !== 'asr') ||
      tracks.find((t) => t.languageCode?.startsWith(lang)) ||
      tracks.find((t) => t.kind !== 'asr') ||
      tracks[0];
    const res = await fetch(`${track.baseUrl}&fmt=json3`, { credentials: 'same-origin' });
    const body = await res.text();
    if (!res.ok || !body.trim()) return null;
    return T.parseJson3(JSON.parse(body));
  }

  // Strategy 4: open the transcript panel in the page and read it, then close it again.
  async function fromTranscriptDom(videoId) {
    if (new URLSearchParams(location.search).get('v') !== videoId) return null;
    // Without caption tracks there is no transcript; any transcript rows on the page are left over
    // from the previous video.
    const response = playerResponseFor(videoId);
    if (response && !response.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length) return null;
    const flexy = document.querySelector('ytd-watch-flexy');
    if (flexy?.getAttribute('video-id') && flexy.getAttribute('video-id') !== videoId) return null;
    const button = [
      ...document.querySelectorAll('ytd-watch-metadata ytd-video-description-transcript-section-renderer button'),
    ].find((b) => b.getClientRects().length);
    if (!button) return null;
    button.click();
    let rows = [];
    for (let i = 0; i < 30 && rows.length === 0; i++) {
      await sleep(250);
      rows = [...document.querySelectorAll('transcript-segment-view-model, ytd-transcript-segment-renderer')];
    }
    const segments = rows
      .map((row) => {
        const stamp = row.querySelector(
          '.ytwTranscriptSegmentViewModelTimestamp, .segment-timestamp',
        )?.textContent;
        const text = row.querySelector('[role="text"], .segment-text, yt-formatted-string')?.textContent;
        return { start: T.parseTimestamp(stamp) ?? 0, text: T.cleanText(text) };
      })
      .filter((s) => s.text);
    const close = document.querySelector(
      'ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"] #visibility-button button',
    );
    close?.click();
    return { segments, chapters: [] };
  }

  const STRATEGIES = [
    ['YouTube transcript panel', fromTranscriptPanel],
    ['YouTube transcript (legacy)', fromLegacyEndpoint],
    ['caption track', fromCaptionTrack],
    ['transcript panel (page)', fromTranscriptDom],
  ];

  async function loadTranscript(videoId) {
    if (!T.isVideoId(videoId)) throw new Error('This page is not a YouTube video');
    // The page config can lag behind a fast navigation; give it a moment.
    for (let i = 0; i < 20 && !cfg('INNERTUBE_CONTEXT'); i++) await sleep(250);
    await waitForPlayerResponse(videoId);
    const video = videoInfo(videoId);
    const failures = [];
    for (const [source, strategy] of STRATEGIES) {
      try {
        const result = await strategy(videoId);
        if (!result?.segments?.length) continue;
        if (!fitsVideo(result.segments, video.durationSec)) {
          failures.push(`${source}: transcript runs past the end of the video, so it is another video's`);
          continue;
        }
        return { video, source, ...result };
      } catch (err) {
        failures.push(`${source}: ${err.message}`);
      }
    }
    return { video, source: null, segments: [], chapters: [], failures };
  }

  const methods = {
    // Compaction happens here rather than in the panel: Chrome injects a script file only once per
    // page, so lib/transcript.js can live in this world or the panel's, not both.
    async getTranscript(videoId, { maxChars } = {}) {
      if (!cache.has(videoId)) {
        const pending = loadTranscript(videoId);
        cache.set(videoId, pending);
        // Don't keep failures around: captions may appear later, or the user may retry.
        pending.then(
          (r) => r.segments.length || cache.delete(videoId),
          () => cache.delete(videoId),
        );
      }
      const result = await cache.get(videoId);
      return { ...result, compact: T.compactTranscript(result.segments, { maxChars }) };
    },
    getTime() {
      return Number(player()?.getCurrentTime?.() || 0);
    },
    seek(seconds) {
      const p = player();
      if (!p?.seekTo) return false;
      p.seekTo(Math.max(0, Number(seconds) || 0), true);
      return true;
    },
  };

  async function onMessage(event) {
    if (event.source !== window || event.data?.channel !== CHANNEL_IN) return;
    const { id, method, args = [] } = event.data;
    const reply = (payload) => window.postMessage({ channel: CHANNEL_OUT, id, ...payload }, location.origin);
    if (!Object.prototype.hasOwnProperty.call(methods, method)) {
      reply({ ok: false, error: `Unknown method ${method}` });
      return;
    }
    try {
      reply({ ok: true, result: await methods[method](...args) });
    } catch (err) {
      reply({ ok: false, error: err?.message || String(err) });
    }
  }

  window.addEventListener('message', onMessage);
  window.__yvqaPageBridge = { dispose: () => window.removeEventListener('message', onMessage) };
})();
