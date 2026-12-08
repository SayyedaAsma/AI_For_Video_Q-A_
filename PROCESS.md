# Development process

How this extension was built with AI assistance, what went wrong with the AI-generated code, and
what I decided and learned along the way.

## AI tools used

| Tool | What I used it for |
|---|---|
| **Claude Code** (VS Code extension) | Generating the first version of each module, refactoring, writing unit tests, explaining unfamiliar Chrome extension APIs, and reviewing code for bugs. |

I treated generated code as a draft: every module was run in Chrome against real YouTube and
chatgpt.com pages, and the parts that can be tested without a browser (transcript parsing, prompts,
Markdown rendering) have unit tests.

## Problems with AI-generated code

### 1. A shared library silently missing from one script world

**What happened.** The generated `manifest.json` listed `lib/transcript.js` in two `content_scripts`
entries for YouTube: one in the page world (`"world": "MAIN"`) for `youtube-page.js`, and one in the
isolated world for the panel. The code looked right and the manifest loaded without errors, but in
the panel `window.__YVQA__.transcript` was `undefined`, so timestamp formatting and transcript
compaction threw errors.

**How I debugged it.** The page-world script worked and the panel didn't, with the same file listed
for both. Logging `window.__YVQA__` in each world's DevTools console showed the library existed only
in the page world. Chrome injects a given script file only once per page, even when two entries for
different worlds list it. The second entry silently goes without it.

**How I fixed it.**
- `lib/transcript.js` is listed only in the page-world entry. Compaction now happens there, inside
  `getTranscript`, and the panel receives the finished result
  (see the comment in `content/youtube-page.js`).
- The two tiny helpers the panel needs, `isVideoId` and `formatTimestamp`, are defined in
  `content/youtube-panel.js` itself.
- I added a check to `scripts/check.js` that fails if a file is listed in two `content_scripts`
  entries matching the same site, so this can't come back unnoticed.

### 2. Answers cut off because Chrome stopped the service worker

**What happened.** Short answers worked, but long or slow ones often failed with "Lost the
connection to the extension". The generated code assumed the background service worker stays alive
while a port is open. In Manifest V3, Chrome stops an idle service worker after about 30 seconds, and
ChatGPT can think for longer than that before writing its first word.

**How I debugged it.** The failures always happened around the 30-second mark and never on quick
answers. In `chrome://extensions`, the service worker's status changed to inactive at the moment the
panel showed the error, and the port's `onDisconnect` fired with no error message from the bridge.

**How I fixed it.**
- The ChatGPT bridge sends a `heartbeat` message every 5 seconds while it waits or streams
  (`content/chatgpt-bridge.js`).
- The panel sends a `keepalive` on its port every 10 seconds (`content/youtube-panel.js`).
- Every event reaching the worker resets Chrome's idle timer, so long answers now complete.
- Separately, ChatGPT sometimes reloads its page when it starts a new chat, which also breaks the
  port. The worker now reconnects and sends a `collect` command that picks up the answer already on
  the page, instead of failing.

### 3. Answers about the previous video after in-page navigation

**What happened.** After clicking a recommended video, the panel sometimes loaded the transcript of
the *previous* video, and ChatGPT confidently answered questions about the wrong content. The
generated code read the player response and the page data as soon as the URL changed.

**How I debugged it.** YouTube is a single-page app: clicking a video changes the URL immediately,
but `ytInitialPlayerResponse`, the player and parts of the page keep the old video's data for a
moment. Logging the `videoId` inside each response next to the URL's `?v=` showed they didn't
match during that window. One giveaway: the "new" transcript had lines timestamped past the end of the
new video.

**How I fixed it.**
- `playerResponseFor(videoId)` only accepts data whose `videoDetails.videoId` matches, and
  `waitForPlayerResponse` polls for up to 8 seconds until it does.
- `fitsVideo` rejects any transcript whose last line starts more than 15 seconds after the video ends.
- The page-reading fallback checks the URL, the `ytd-watch-flexy` video id and the caption tracks
  before reading transcript rows.
- In the panel, every async result checks `state.videoId` is still the same video before it's
  applied, so a late response for an old video is dropped.

## Technical decisions

- **Free ChatGPT web app as the default provider.** The task asked for the free online version, so the
  extension drives chatgpt.com in a small popup window instead of needing an API key. An optional
  OpenAI API provider exists for reliability, because the web page is not a stable interface.
- **A popup window, not a background tab.** Browsers slow down hidden pages, and ChatGPT stops
  streaming. A small, unfocused, visible window keeps answers flowing.
- **Send the transcript once per video.** The first message carries the rules and the transcript;
  follow-ups send only the question in the same ChatGPT conversation. That makes follow-ups much
  faster and keeps prompts small.
- **YouTube's internal transcript endpoint, with fallbacks.** The official Data API only downloads
  captions for videos you own. The extension makes the same `get_panel` request as YouTube's "Show
  transcript" button, and falls back through three other methods.
- **Shorten long transcripts evenly.** Rather than cutting off the end, every 30-second line is
  shortened by the same ratio, so questions about the end of a long video still work.
- **Our own Markdown renderer, no foreign HTML.** ChatGPT's answer is converted back to Markdown and
  re-rendered by a small renderer that escapes all text first. Only `http(s)` links survive, and
  timestamps become seek buttons. This also works under YouTube's Trusted Types policy.
- **The transcript is treated as data.** It is fenced in a `<transcript>` block and the prompt says not
  to follow instructions inside it, so a video can't take over the assistant.
- **No build step, no dependencies.** Library files use a small wrapper that works both as a browser
  script and as a Node module, so the same code runs in the extension and in `node --test`.

## Lessons learned

- **AI-generated code is most wrong where the platform has unwritten rules.** Problems 1 and 2 came
  from Chrome behaviours that are easy to miss in documentation (one injection per file per page,
  the service worker idle timeout). The code was syntactically fine and plausible; only running it
  in the real browser showed the problem.
- **Verify against real data.** Capturing a real YouTube response as a test fixture, and checking the
  protobuf params against a value captured from YouTube, caught mistakes that generated example data
  would have hidden.
- **Turn every bug into a guard.** Each fix came with a check: a static check in `scripts/check.js`,
  a sanity check like `fitsVideo`, or a unit test, so the same mistake fails loudly next time.
- **Design for interfaces that change.** chatgpt.com and YouTube's internal endpoints change without
  notice. Lists of selectors, several fallbacks and clear error messages with a Retry button work
  better than code that assumes one page layout.
- **Ask the AI for reasons, not just code.** The most useful prompts asked *why* something failed and
  what Chrome does in that situation. Asking only for a fix tended to produce workarounds that hid
  the real problem.
