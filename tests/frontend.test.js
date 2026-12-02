import assert from 'node:assert/strict';
import test from 'node:test';

import { formatDuration, isVideoInput } from '../public/format.js';
import {
  codecLabel,
  compareVideoStreams,
  pickDefaultAudioIndex,
  pickDefaultVideoIndex,
  pickStreamForResolution,
} from '../public/streamSelection.js';

const stream = (index, id, codecFamily, { fps = 30, bandwidth = 1000, playable = true } = {}) => ({
  index,
  id,
  codecFamily,
  fps,
  bandwidth,
  playable,
  resolution: `${id}P`,
});
const playable = (s) => s.playable;

test('formatDuration and isVideoInput', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(65.9), '1:05');
  assert.equal(formatDuration(3725), '1:02:05');
  assert.equal(formatDuration('bad'), '0:00');
  assert.equal(isVideoInput('BV1xx411c7mD'), true);
  assert.equal(isVideoInput('av170001'), true);
  assert.equal(isVideoInput('https://www.bilibili.com/video/BV1xx411c7mD'), true);
  assert.equal(isVideoInput('b23.tv/abc'), true);
  assert.equal(isVideoInput('火锅 测评'), false);
  assert.equal(isVideoInput('BV is cool'), false);
});

test('default video stream is the highest playable resolution, then fps, then the most compatible codec', () => {
  const streams = [
    stream(0, 80, 'hevc'),
    stream(1, 80, 'avc'),
    stream(2, 116, 'av1', { fps: 60, playable: false }),
    stream(3, 80, 'av1', { fps: 60 }),
    stream(4, 64, 'avc'),
  ];
  assert.equal(pickDefaultVideoIndex(streams, playable), 3, '1080P60 beats 1080P30; the unplayable higher resolution is skipped');
  assert.equal(pickDefaultVideoIndex([stream(0, 64, 'avc', { playable: false })], playable), 0, 'falls back when nothing plays');
  assert.equal(pickDefaultVideoIndex([], playable), -1);
  assert.deepEqual(
    [stream(0, 80, 'hevc'), stream(1, 80, 'avc'), stream(2, 80, 'av1')].sort(compareVideoStreams).map((s) => s.codecFamily),
    ['avc', 'av1', 'hevc']
  );
});

test('default audio is the highest bitrate the browser can play', () => {
  const audio = [
    { index: 0, bandwidth: 128, playable: true },
    { index: 1, bandwidth: 2000, playable: false },
    { index: 2, bandwidth: 320, playable: true },
  ];
  assert.equal(pickDefaultAudioIndex(audio, playable), 2);
});

test('switching resolution keeps the current codec when that resolution has it', () => {
  const streams = [stream(0, 80, 'avc'), stream(1, 80, 'hevc'), stream(2, 64, 'avc'), stream(3, 64, 'hevc')];
  assert.equal(pickStreamForResolution(streams, 64, 'hevc', playable).index, 3);
  assert.equal(pickStreamForResolution(streams, 64, 'vp9', playable).index, 2, 'otherwise the best one');
  assert.equal(codecLabel('hevc'), 'HEVC (H.265)');
  assert.equal(codecLabel('xyz'), 'XYZ');
});
