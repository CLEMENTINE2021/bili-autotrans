/**
 * The controls drawn over the video: play/pause, seek bar, volume, fullscreen, auto-hiding, keyboard
 * shortcuts and the blurred "ambient" backdrop sampled from the current frame.
 */
import { formatDuration } from './format.js';
import { eventCameFrom } from './popMenus.js';

/**
 * @param {{
 *   elements: object,
 *   t: Function,
 *   getDuration: () => number,        fallback duration from the video metadata
 *   menus: ReturnType<import('./popMenus.js').createPopMenus>,
 *   onStageResize: () => void,        called after entering or leaving fullscreen
 *   showError: (message: string) => void,
 * }} deps
 */
export function createPlayerHud({ elements, t, getDuration: getFallbackDuration, menus, onStageResize, showError }) {
  const video = elements.videoPlayer;
  const stage = elements.videoStage;
  let hudHideTimer = null;
  let clickPlayTimer = null;
  let isScrubbing = false;

  const isPlaying = () => !video.paused && !video.ended;
  const getDuration = () =>
    Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Number(getFallbackDuration()) || 0;

  const canHideHud = () => isPlaying() && !isScrubbing && !menus.isHudMenuOpen();
  const revealHud = () => {
    stage.classList.remove('hud-hidden');
    clearTimeout(hudHideTimer);
    hudHideTimer = null;
    if (canHideHud()) {
      hudHideTimer = setTimeout(() => {
        if (canHideHud()) stage.classList.add('hud-hidden');
      }, 2500);
    }
  };

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await stage.requestFullscreen?.();
    } catch (err) {
      showError(t('player.fullscreenError', { error: err.message }));
    }
  }

  const togglePlayPause = () => {
    if (isPlaying()) video.pause();
    else video.play().catch(() => {});
  };

  const syncPlayPause = () => {
    const playing = isPlaying();
    elements.playPauseBtn.classList.toggle('is-playing', playing);
    elements.playPauseBtn.setAttribute('aria-label', playing ? t('player.pause') : t('player.play'));
    stage.classList.toggle('paused', !playing);
    revealHud();
  };

  const syncTime = () => {
    const duration = getDuration();
    const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    elements.timeDisplay.textContent = `${formatDuration(cur)} / ${formatDuration(duration)}`;
    if (duration <= 0) return;
    if (!isScrubbing) {
      const pct = Math.max(0, Math.min(100, (cur / duration) * 100));
      elements.playerSeekFill.style.width = `${pct}%`;
      elements.playerSeekInput.value = String(Math.round(pct * 10));
    }
    if (video.buffered?.length > 0) {
      const bufEnd = video.buffered.end(video.buffered.length - 1);
      elements.playerSeekBuffered.style.width = `${Math.max(0, Math.min(100, (bufEnd / duration) * 100))}%`;
    }
  };

  const syncVolume = () => {
    const effective = video.muted ? 0 : video.volume;
    elements.volumeRange.value = String(effective);
    const muted = effective <= 0.01;
    elements.muteBtn.textContent = muted ? t('player.unmute') : t('player.mute');
    elements.muteBtn.classList.toggle('active', muted);
    elements.volumeValue.textContent = `${Math.round(effective * 100)}%`;
    elements.hudVolumeBtn.textContent = muted ? t('player.muted') : t('player.volume');
    elements.hudVolumeBtn.classList.toggle('active', muted);
  };

  const syncFullscreen = () => {
    const isFs = Boolean(document.fullscreenElement);
    elements.stageFullscreenBtn.classList.toggle('is-fullscreen', isFs);
    elements.stageFullscreenBtn.setAttribute('aria-label', isFs ? t('player.exitFullscreen') : t('player.fullscreen'));
    onStageResize();
    revealHud();
  };

  elements.playPauseBtn.addEventListener('click', togglePlayPause);
  elements.stageFullscreenBtn.addEventListener('click', toggleFullscreen);
  elements.muteBtn.addEventListener('click', () => {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 0.75;
    revealHud();
  });

  elements.volumeRange.addEventListener('input', () => {
    const val = Number.parseFloat(elements.volumeRange.value);
    if (Number.isFinite(val)) {
      video.volume = val;
      video.muted = val <= 0.001;
    }
    revealHud();
  });

  elements.playerSeekInput.addEventListener('input', () => {
    isScrubbing = true;
    const duration = getDuration();
    const pct = (Number(elements.playerSeekInput.value) || 0) / 10;
    elements.playerSeekFill.style.width = `${pct}%`;
    if (duration > 0) {
      elements.timeDisplay.textContent = `${formatDuration((pct / 100) * duration)} / ${formatDuration(duration)}`;
    }
    revealHud();
  });

  elements.playerSeekInput.addEventListener('change', () => {
    const duration = getDuration();
    const ratio = (Number(elements.playerSeekInput.value) || 0) / 1000;
    if (duration > 0) video.currentTime = Math.max(0, Math.min(duration, duration * ratio));
    isScrubbing = false;
    revealHud();
  });

  stage.addEventListener('mousemove', revealHud);
  stage.addEventListener('mouseleave', () => {
    if (canHideHud()) stage.classList.add('hud-hidden');
  });

  // Single click toggles play; double click toggles fullscreen.
  stage.addEventListener('click', (e) => {
    if (eventCameFrom(e, '#playerControlsOverlay')) return;
    if (menus.isHudMenuOpen()) {
      menus.closeHudMenus();
      return;
    }
    revealHud();
    clearTimeout(clickPlayTimer);
    clickPlayTimer = setTimeout(() => {
      clickPlayTimer = null;
      togglePlayPause();
    }, 180);
  });

  stage.addEventListener('dblclick', (e) => {
    if (eventCameFrom(e, '#playerControlsOverlay')) return;
    clearTimeout(clickPlayTimer);
    clickPlayTimer = null;
    toggleFullscreen();
  });

  document.addEventListener('fullscreenchange', async () => {
    // Keep danmaku/HUD visible if the browser fullscreens the bare <video>.
    if (document.fullscreenElement === video && stage.requestFullscreen) {
      try {
        await document.exitFullscreen();
        await stage.requestFullscreen();
      } catch {
        // ignore fallback failure
      }
      return;
    }
    syncFullscreen();
  });

  /** Player shortcuts. The caller only forwards keys while the player is shown and no text field has focus. */
  function handleKeydown(e) {
    if (e.key === 'Escape' && menus.isHudMenuOpen()) {
      menus.closeHudMenus();
      return;
    }
    const k = e.key.toLowerCase();
    if (k === ' ' || k === 'k') {
      if (e.target.tagName === 'BUTTON') return;
      e.preventDefault();
      togglePlayPause();
    } else if (k === 'f') {
      e.preventDefault();
      toggleFullscreen();
    } else if (k === 'm') {
      e.preventDefault();
      elements.muteBtn.click();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const dur = Number.isFinite(video.duration) ? video.duration : Infinity;
      const delta = e.key === 'ArrowLeft' ? -5 : 5;
      video.currentTime = Math.max(0, Math.min(dur, (video.currentTime || 0) + delta));
      revealHud();
    }
  }

  video.addEventListener('play', syncPlayPause);
  video.addEventListener('pause', syncPlayPause);
  video.addEventListener('ended', syncPlayPause);
  video.addEventListener('timeupdate', syncTime);
  video.addEventListener('progress', syncTime);
  video.addEventListener('loadedmetadata', syncTime);
  video.addEventListener('volumechange', syncVolume);

  const ambientCtx = elements.ambientCanvas.getContext('2d', { willReadFrequently: false });
  let ambientTimer = null;
  const paintAmbient = () => {
    if (video.readyState < 2) return;
    try {
      ambientCtx.drawImage(video, 0, 0, elements.ambientCanvas.width, elements.ambientCanvas.height);
    } catch {
      // ignore frames that cannot be sampled
    }
  };
  const syncAmbient = () => {
    clearInterval(ambientTimer);
    ambientTimer = null;
    paintAmbient();
    if (isPlaying()) ambientTimer = setInterval(paintAmbient, 400);
  };
  video.addEventListener('play', syncAmbient);
  video.addEventListener('pause', syncAmbient);
  video.addEventListener('seeked', paintAmbient);
  video.addEventListener('loadeddata', paintAmbient);
  video.addEventListener('emptied', () => {
    clearInterval(ambientTimer);
    ambientCtx.clearRect(0, 0, elements.ambientCanvas.width, elements.ambientCanvas.height);
  });

  syncPlayPause();
  syncTime();
  syncVolume();
  syncFullscreen();
  return {
    handleKeydown,
    toggleFullscreen,
    refresh: () => {
      syncPlayPause();
      syncVolume();
      syncFullscreen();
    },
  };
}
