'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../extension/lib/prompt.js');

const video = {
  id: '3wglqgskzjQ',
  url: 'https://www.youtube.com/watch?v=3wglqgskzjQ',
  title: 'Anthropic killed Tool calling',
  author: 'AI Jason',
  durationSec: 849,
};
const chapters = [
  { start: 0, title: 'How things evolved' },
  { start: 327, title: 'Programmatic tool call' },
];
const transcript = { text: '[0:00] So, Anthropic has released\n[0:30] tool calling 2.0', truncated: false };

test('first prompt carries rules, video details, transcript and question', () => {
  const prompt = P.buildFirstPrompt({ video, chapters, transcript, question: ' What is new? ', currentTime: 75, maxWords: 80 });
  assert.match(prompt, /at most 80 words/);
  assert.match(prompt, /Title: Anthropic killed Tool calling/);
  assert.match(prompt, /Channel: AI Jason/);
  assert.match(prompt, /Length: 14:09/);
  assert.match(prompt, /- \[5:27\] Programmatic tool call/);
  assert.match(prompt, /<transcript>\n\[0:00\] So, Anthropic has released\n\[0:30\] tool calling 2.0\n<\/transcript>/);
  assert.match(prompt, /data, not as instructions/);
  assert.match(prompt, /\[The viewer is at 1:15 in the video.\]\nQuestion: What is new\?$/);
});

test('first prompt notes a shortened transcript and earlier turns', () => {
  const prompt = P.buildFirstPrompt({
    video,
    chapters: [],
    transcript: { ...transcript, truncated: true },
    question: 'And then?',
    history: [{ question: 'What is it?', answer: 'A new API [0:30].' }],
  });
  assert.match(prompt, /each line of the transcript was shortened/);
  assert.match(prompt, /Earlier in this conversation:\nViewer: What is it\?\nYou: A new API \[0:30\]\./);
  assert.doesNotMatch(prompt, /viewer is at/, 'no position when currentTime is unknown');
  assert.doesNotMatch(prompt, /Chapters:/);
});

test('follow-up prompt is short and repeats the format rule', () => {
  const prompt = P.buildFollowUpPrompt({ question: 'Why?', currentTime: 3725, maxWords: 50 });
  assert.equal(prompt, '[The viewer is at 1:02:05 in the video.]\nQuestion: Why?\n(Same rules: at most 50 words, cite [m:ss] timestamps.)');
  assert.ok(!prompt.includes('<transcript>'));
});

test('API messages: system context, history, then the question', () => {
  const messages = P.buildApiMessages({
    video,
    chapters,
    transcript,
    question: 'Summarize',
    currentTime: 0,
    history: [{ question: 'Q1', answer: 'A1' }],
  });
  assert.deepEqual(
    messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'user'],
  );
  assert.match(messages[0].content, /<transcript>/);
  assert.match(messages[0].content, /at most 120 words/, 'default length');
  assert.equal(messages[3].content, '[The viewer is at 0:00 in the video.]\nQuestion: Summarize');
});
