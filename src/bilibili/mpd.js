function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildRepresentationXml({ stream, mediaType, streamUrl }) {
  const mimeType = mediaType === 'audio' ? 'audio/mp4' : 'video/mp4';
  const bandwidth =
    mediaType === 'audio'
      ? Math.max(1, stream.bandwidth || stream.averageBitrate * 1000 || 64000)
      : Math.max(1, stream.bandwidth || 500000);
  const codecs = stream.codec || (mediaType === 'audio' ? 'mp4a.40.2' : 'avc1.64001f');

  if (!stream.initRange || !stream.indexRange) {
    throw new Error(`Stream ${stream.id} 缺少 SegmentBase initRange/indexRange`);
  }

  let extraAttrs = '';
  if (mediaType === 'video') {
    if (stream.width > 0) extraAttrs += ` width="${stream.width}"`;
    if (stream.height > 0) extraAttrs += ` height="${stream.height}"`;
    if (stream.mpdFrameRate) extraAttrs += ` frameRate="${escapeXml(stream.mpdFrameRate)}"`;
  }

  const [initStart, initEnd] = stream.initRange;
  const [indexStart, indexEnd] = stream.indexRange;
  const repId = `${mediaType}-${stream.id}-${stream.index}`;

  return [
    `    <AdaptationSet contentType="${mediaType}" mimeType="${mimeType}" subsegmentAlignment="true">`,
    `      <Representation id="${escapeXml(repId)}" bandwidth="${bandwidth}" codecs="${escapeXml(codecs)}"${extraAttrs}>`,
    `        <BaseURL>${escapeXml(streamUrl)}</BaseURL>`,
    `        <SegmentBase indexRange="${indexStart}-${indexEnd}">`,
    `          <Initialization range="${initStart}-${initEnd}"/>`,
    `        </SegmentBase>`,
    `      </Representation>`,
    `    </AdaptationSet>`,
  ].join('\n');
}

/**
 * Generates an MPEG-DASH isoff-on-demand:2011 MPD XML combining selected video & audio tracks
 * for browser dash.js playback (ported from PipePipeClient's BiliBiliDashManifest).
 */
export function buildDashMpdXml({ durationSeconds, videoStream, videoUrl, audioStream, audioUrl }) {
  const duration = Math.max(1, Math.round(Number(durationSeconds) || 1));
  const adaptationSets = [];

  if (videoStream && videoUrl) {
    adaptationSets.push(
      buildRepresentationXml({ stream: videoStream, mediaType: 'video', streamUrl: videoUrl })
    );
  }
  if (audioStream && audioUrl) {
    adaptationSets.push(
      buildRepresentationXml({ stream: audioStream, mediaType: 'audio', streamUrl: audioUrl })
    );
  }

  if (adaptationSets.length === 0) {
    throw new Error('MPD 生成失败：既没有视频流也没有音频流');
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" minBufferTime="PT1.5S" mediaPresentationDuration="PT${duration}S">`,
    `  <Period duration="PT${duration}S">`,
    ...adaptationSets,
    '  </Period>',
    '</MPD>',
  ].join('\n');
}
