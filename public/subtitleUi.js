import { defaultTranslate } from './i18n.js?v=3';
import {
  doesSubtitleTrackMatchLang,
  resolveTargetLanguage,
  scoreSubtitleTrackMatch,
} from './langDetect.js?v=5';
import { SubtitleRenderer, findActiveSubtitles, formatVttTimestamp } from './subtitleRenderer.js?v=9';

const ASR_SELECT_VALUE = '__asr__';

/**
 * Coordinates Bilibili native subtitle fetching, switching between native tracks and local
 * SenseVoice ASR, machine translation controls, timeline inspection, VTT export,
 * and the 3-module Blueprint node graph wires.
 */
export function createSubtitleController({
  elements,
  state,
  savePrefs,
  warmupTranslator,
  updateTranslatorTooltip,
  openModelManager,
  notify = () => {},
  t = defaultTranslate,
}) {
  let activeTracks = [];
  let selectedLan = '';
  let selectedLanDoc = '';
  let lastOfficialLan = '';
  let manuallySelectedLan = '';
  let needLogin = false;
  let hasCookie = false;
  let siteLoggedIn = Boolean(state.siteLoggedIn);
  let isLoadingSubtitles = false;
  let subtitleLoadError = null;
  let timelineRows = [];
  let activeTimelineRow = null;
  let loadGeneration = 0;

  let asrState = 'idle';
  let asrSessionId = '';
  let asrPollTimer = null;
  let asrDownload = { active: false, percent: 0 };
  let asrProcessedSec = 0;
  let asrDurationSec = 0;
  let asrError = null;
  let asrErrorCode = null;
  let usingAsrSubtitles = false;
  // Session for which we already fell back to speech-to-text; the user may switch back without being overridden.
  let autoAsrSessionId = '';
  let announcedAsrKey = '';
  // "Not downloaded" and "not signed in" notices are shown once per page load.
  let asrModelNoticeShown = false;
  let loginNoticeShown = false;
  // Session whose automatic speech-to-text start should be followed by the "sign in" notice.
  let pendingLoginNoticeSession = '';
  let wireRafId = 0;

  const renderer = new SubtitleRenderer(elements.subtitleOverlay, elements.videoPlayer, {
    onTranslatorStatus: updateTranslatorTooltip,
    onTranslateError: (msg) => {
      const title = t('subtitle.translateHintTitle', { msg });
      if (elements.subtitleTranslateBtn) {
        elements.subtitleTranslateBtn.title = title;
      }
      if (elements.lmtTranslateToggleBtn) {
        elements.lmtTranslateToggleBtn.title = title;
      }
    },
    onProgress: () => {
      updateTimelineTranslationsAndStats();
      updateCurrentSubtitleBadge();
    },
  });

  function isSiteLoggedIn() {
    return Boolean(state.siteLoggedIn || siteLoggedIn || hasCookie);
  }

  function isAsrModelMissing() {
    return asrState === 'error' && asrErrorCode === 'MODEL_NOT_INSTALLED';
  }

  /** Called after a model was installed: restarts speech recognition that failed only because it was missing. */
  function handleModelInstalled(category) {
    if (category === 'asr' && usingAsrSubtitles && isAsrModelMissing()) {
      switchToAsrMode({ forceRestart: true });
    }
  }

  function isAsrBusy() {
    return asrState === 'downloading' || asrState === 'loading' || asrState === 'running';
  }

  function getTargetLangShortName() {
    const langObj = resolveTargetLanguage(state.siteLang);
    const localized = t(`lang.${langObj.code}`);
    if (localized && localized !== `lang.${langObj.code}`) return localized;
    return langObj.nativeName || langObj.label.split(' ')[0];
  }

  function formatAsrProgressLabel() {
    if (asrState === 'downloading') {
      return asrDownload?.percent > 0
        ? t('subtitle.asrProgressDownloadingPct', { percent: asrDownload.percent })
        : t('subtitle.asrProgressDownloading');
    }
    if (asrState === 'loading') {
      return t('subtitle.asrProgressLoading');
    }
    if (asrState === 'running') {
      const done = formatVttTimestamp(asrProcessedSec).slice(3, 8);
      const total = asrDurationSec > 0 ? ` / ${formatVttTimestamp(asrDurationSec).slice(3, 8)}` : '';
      return t('subtitle.asrProgressRunning', { done, total, count: renderer.items.length });
    }
    if (asrState === 'ready') {
      return t('subtitle.asrProgressReady', { count: renderer.items.length });
    }
    if (asrState === 'error') {
      if (asrErrorCode === 'MODEL_NOT_INSTALLED') return t('subtitle.asrModelMissing');
      return t('subtitle.asrProgressError', { error: asrError || t('subtitle.asrErrorGeneric') });
    }
    if (asrState === 'cancelled') {
      return t('subtitle.asrProgressCancelled');
    }
    return '';
  }

  function applyStatusState(el, ok = false) {
    if (!el) return;
    el.classList.toggle('is-ok', Boolean(ok));
    el.classList.toggle('is-bad', !ok);
  }

  function setHudOpt(btn, { text, active = false, disabled = false, title } = {}) {
    if (!btn) return;
    if (text !== undefined) btn.textContent = text;
    btn.classList.toggle('active', Boolean(active));
    btn.disabled = Boolean(disabled);
    if (title !== undefined) btn.title = title;
  }

  function setBlueprintSwitch(btn, { checked = false, disabled = false, label, title } = {}) {
    if (!btn) return;
    btn.classList.toggle('is-checked', Boolean(checked));
    btn.setAttribute('aria-checked', String(Boolean(checked)));
    btn.disabled = Boolean(disabled);
    if (label !== undefined) {
      const labelEl = btn.querySelector('.bp-toggle-label');
      if (labelEl) labelEl.textContent = label;
    }
    if (title !== undefined) btn.title = title;
  }

  function setMeterPercent(percent, active = false) {
    if (!elements.lmtMeterTrack || !elements.lmtMeterFill) return;
    const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    elements.lmtMeterTrack.classList.toggle('hidden', !active);
    elements.lmtMeterFill.style.width = `${clamped}%`;
  }

  function setPinState(pinEl, textEl, { ok = false, text, containerEl } = {}) {
    applyStatusState(pinEl, ok);
    if (containerEl) {
      applyStatusState(containerEl, ok);
    }
    if (textEl && text !== undefined) {
      textEl.textContent = text;
      if (pinEl) pinEl.title = text;
      if (containerEl) containerEl.title = text;
    }
  }

  function resolveSourceMeta() {
    if (!state.subtitleEnabled) {
      return { ok: false, pinText: t('subtitle.srcOff') };
    }
    if (usingAsrSubtitles) {
      if (renderer.items.length > 0 || isAsrBusy()) {
        return { ok: true, pinText: t('subtitle.srcAsrOk') };
      }
      if (asrState === 'error') {
        return { ok: false, pinText: t('subtitle.srcAsrErr') };
      }
      if (asrState === 'cancelled') {
        return { ok: false, pinText: t('subtitle.srcCancelled') };
      }
      return { ok: false, pinText: t('subtitle.srcAsrEmpty') };
    }
    if (isLoadingSubtitles && renderer.items.length === 0) {
      return { ok: false, pinText: t('subtitle.srcChecking') };
    }
    if (renderer.items.length > 0) {
      const langLabel = selectedLanDoc || selectedLan || t('subtitle.srcDefaultLang');
      return { ok: true, pinText: t('subtitle.srcNativeTrack', { lang: langLabel }) };
    }
    if (subtitleLoadError) {
      return { ok: false, pinText: t('subtitle.srcLoadFailed') };
    }
    if (activeTracks.length > 0) {
      return { ok: false, pinText: t('subtitle.srcNoContent') };
    }
    return { ok: false, pinText: t('subtitle.srcNoNative') };
  }

  function computeSubtitleStateMeta(stats) {
    const targetShort = getTargetLangShortName();

    if (!state.subtitleEnabled) {
      return {
        ok: false,
        label: t('subtitle.stateOff'),
        summary: t('subtitle.srcOff'),
      };
    }

    if (renderer.items.length === 0) {
      if (usingAsrSubtitles) {
        if (isAsrBusy()) {
          return {
            ok: true,
            label: t('subtitle.outAsrLabel'),
            summary: formatAsrProgressLabel(),
          };
        }
        if (asrState === 'error') {
          return {
            ok: false,
            label: t('subtitle.srcAsrErr'),
            summary: asrError
              ? t('subtitle.outAsrSummaryErr', { error: asrError })
              : t('subtitle.outAsrSummaryRetry'),
          };
        }
        if (asrState === 'cancelled') {
          return {
            ok: false,
            label: t('subtitle.srcCancelled'),
            summary: t('subtitle.outAsrSummaryCancelled'),
          };
        }
        return {
          ok: false,
          label: t('subtitle.outAsrNoSpeechLabel'),
          summary: t('subtitle.outAsrNoSpeechSummary'),
        };
      }
      if (isLoadingSubtitles) {
        return {
          ok: false,
          label: t('subtitle.outCheckingLabel'),
          summary: t('subtitle.outCheckingSummary'),
        };
      }
      if (subtitleLoadError) {
        return {
          ok: false,
          label: t('subtitle.srcLoadFailed'),
          summary: t('subtitle.outLoadFailedSummary', { error: subtitleLoadError }),
        };
      }
      const needSiteLogin = !isSiteLoggedIn() || needLogin;
      if (needSiteLogin && activeTracks.length === 0) {
        return {
          ok: false,
          label: t('subtitle.outNeedLoginLabel'),
          summary: t('subtitle.outNeedLoginSummary'),
        };
      }
      return {
        ok: false,
        label: activeTracks.length > 0 ? t('subtitle.srcNoContent') : t('subtitle.stateOff'),
        summary: t('subtitle.outNoNativeSummary'),
      };
    }

    const canTranslate = state.subtitleTranslateEnabled && stats.translatable > 0;
    if (usingAsrSubtitles) {
      if (canTranslate) {
        return {
          ok: true,
          label: t('subtitle.outAsrMtLabel'),
          summary: t('subtitle.outAsrMtSummary', { lang: targetShort }),
        };
      }
      return {
        ok: true,
        label: t('subtitle.outAsrOrigLabel'),
        summary: t('subtitle.outAsrOrigSummary'),
      };
    }

    const trackName = selectedLanDoc || selectedLan || t('subtitle.modeNative');
    if (canTranslate) {
      return {
        ok: true,
        label: t('subtitle.outNativeMtLabel'),
        summary: `${trackName} → ${targetShort}`,
      };
    }
    return {
      ok: true,
      label: t('subtitle.outNativeOrigLabel'),
      summary: t('subtitle.outNativeOrigSummary', { track: trackName }),
    };
  }

  function getNodePinPoint(pinEl, nodeEl, side, canvasRect) {
    if (!pinEl) return null;
    const socketRect = pinEl.getBoundingClientRect();
    if (socketRect.width === 0 && socketRect.height === 0) return null;
    const nodeRect = nodeEl?.getBoundingClientRect();
    const y = socketRect.top - canvasRect.top + socketRect.height / 2;
    if (!nodeRect || (nodeRect.width === 0 && nodeRect.height === 0)) {
      return { x: socketRect.left - canvasRect.left + socketRect.width / 2, y };
    }
    // Exit flush from source node border; stop 3px before target border so the open chevron tip ends cleanly outside the node card.
    const x = side === 'right'
      ? nodeRect.right - canvasRect.left - 1
      : nodeRect.left - canvasRect.left - 3;
    return { x, y };
  }

  function buildBlueprintWirePath(from, to, fromNodeEl, toNodeEl, canvasRect) {
    if (to.x > from.x + 4) {
      if (Math.abs(to.y - from.y) <= 1) {
        return `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} L ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;
      }
      const dx = Math.max(10, (to.x - from.x) * 0.55);
      return `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${(from.x + dx).toFixed(1)} ${from.y.toFixed(1)}, ${(to.x - dx).toFixed(1)} ${to.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;
    }
    const fromRect = fromNodeEl?.getBoundingClientRect();
    const toRect = toNodeEl?.getBoundingClientRect();
    const gapY = fromRect && toRect && toRect.top > fromRect.bottom
      ? (fromRect.bottom - canvasRect.top + toRect.top - canvasRect.top) / 2
      : (from.y + to.y) / 2;
    const marginX = 14;
    const midX = (from.x + to.x) / 2;
    return `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${(from.x + marginX).toFixed(1)} ${from.y.toFixed(1)}, ${(from.x + marginX).toFixed(1)} ${gapY.toFixed(1)}, ${midX.toFixed(1)} ${gapY.toFixed(1)} S ${(to.x - marginX).toFixed(1)} ${to.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;
  }

  function drawBlueprintWires() {
    wireRafId = 0;
    const canvas = elements.lmtBpCanvas;
    const svg = elements.lmtBpWires;
    if (!canvas || !svg) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    svg.setAttribute('viewBox', `0 0 ${rect.width} ${rect.height}`);
    const pairs = [
      [elements.lmtWireSrcTr, elements.lmtPinSourceOut, elements.lmtPinTranslateIn, elements.lmtStepSource, elements.lmtStepTranslate],
      [elements.lmtWireTrOut, elements.lmtPinTranslateOut, elements.lmtPinOutputIn, elements.lmtStepTranslate, elements.lmtStepOutput],
    ];
    for (const [pathEl, pinFrom, pinTo, nodeFrom, nodeTo] of pairs) {
      if (!pathEl) continue;
      const p1 = getNodePinPoint(pinFrom, nodeFrom, 'right', rect);
      const p2 = getNodePinPoint(pinTo, nodeTo, 'left', rect);
      if (!p1 || !p2) {
        pathEl.removeAttribute('d');
        continue;
      }
      pathEl.setAttribute('d', buildBlueprintWirePath(p1, p2, nodeFrom, nodeTo, rect));
    }
  }

  function scheduleWireRedraw() {
    if (wireRafId || typeof requestAnimationFrame !== 'function') return;
    wireRafId = requestAnimationFrame(drawBlueprintWires);
  }

  function findMatchingNativeTrack(langCode = state.siteLang) {
    let bestTrack = null;
    let bestScore = 0;
    for (const track of activeTracks) {
      const score = scoreSubtitleTrackMatch(track, langCode);
      if (score > bestScore) {
        bestScore = score;
        bestTrack = track;
      }
    }
    return bestTrack;
  }

  function isSelectedTrackMatchingSiteLang() {
    if (usingAsrSubtitles || !selectedLan) return false;
    const track = activeTracks.find((item) => item.lan === selectedLan) || { lan: selectedLan };
    return doesSubtitleTrackMatchLang(track, state.siteLang);
  }

  function updateCurrentSubtitleBadge(stats = renderer.getStats()) {
    const targetShort = getTargetLangShortName();
    const nativeMatched = isSelectedTrackMatchingSiteLang();

    // Step 1: Input source node
    const sourceMeta = resolveSourceMeta();
    setPinState(elements.lmtPinSourceOut, elements.lmtSourcePinText, {
      ok: sourceMeta.ok,
      text: sourceMeta.pinText,
      containerEl: elements.lmtSourcePins,
    });

    // Step 2: Translation node (active only when input source is producing output, translation is on, native track is not already in target language, and cues need translation)
    const trOn = Boolean(state.subtitleTranslateEnabled);
    const hasTranslatable = !nativeMatched && (renderer.items.length === 0 || stats.translatable > 0);
    const trOk = sourceMeta.ok && trOn && hasTranslatable;
    const trPinText = !trOn
      ? t('subtitle.stateOff')
      : !hasTranslatable
        ? t('subtitle.summaryNoNeed')
        : t('subtitle.pinTranslateTo', { lang: targetShort });
    setPinState(elements.lmtPinTranslateIn, null, { ok: sourceMeta.ok });
    setPinState(elements.lmtPinTranslateOut, elements.lmtTranslatePinText, {
      ok: trOk,
      text: trPinText,
      containerEl: elements.lmtTranslatePins,
    });
    const showMeter = trOk && renderer.items.length > 0 && stats.translatable > 0;
    setMeterPercent(showMeter ? (stats.translated / stats.translatable) * 100 : 0, showMeter);

    // Step 3: Output node
    const meta = computeSubtitleStateMeta(stats);
    setPinState(elements.lmtPinOutputIn, elements.lmtOutputPinText, {
      ok: meta.ok,
      text: meta.label,
      containerEl: elements.lmtOutputPins,
    });

    // Wires
    const wire1Ok = sourceMeta.ok;
    const wire2Ok = trOk;
    applyStatusState(elements.lmtWireSrcTr, wire1Ok);
    applyStatusState(elements.lmtWireTrOut, wire2Ok);
    scheduleWireRedraw();

    if (elements.subtitlesSummaryHint) {
      if (usingAsrSubtitles && isAsrBusy() && renderer.items.length === 0) {
        elements.subtitlesSummaryHint.textContent = t('subtitle.summaryAsrProgress', { progress: formatAsrProgressLabel() });
      } else if (stats.total > 0) {
        const progress = !trOn
          ? t('subtitle.summaryOrigDisplay')
          : stats.translatable > 0 && !nativeMatched
            ? t('subtitle.summaryProgress', { done: stats.translated, total: stats.translatable })
            : t('subtitle.summaryNoNeed');
        elements.subtitlesSummaryHint.textContent = `${meta.summary} · ${progress}`;
      } else {
        elements.subtitlesSummaryHint.textContent = meta.summary;
      }
    }

    if (elements.subtitlesTimelineHint) {
      if (renderer.items.length === 0) {
        elements.subtitlesTimelineHint.textContent = t('subtitle.timelineHintEmpty');
      } else if (!trOn) {
        elements.subtitlesTimelineHint.textContent = t('subtitle.timelineHintOriginal', { count: renderer.items.length });
      } else if (stats.translatable > 0 && !nativeMatched) {
        elements.subtitlesTimelineHint.textContent = t('subtitle.timelineHintTranslated', { done: stats.translated, total: stats.translatable });
      } else {
        elements.subtitlesTimelineHint.textContent = t('subtitle.timelineHintNoNeed', { count: renderer.items.length });
      }
    }
  }

  function closeNativeTrackMenu() {
    elements.lmtNativeTrackMenu?.classList.remove('open');
    elements.lmtNativeTrackBtn?.setAttribute('aria-expanded', 'false');
  }

  function formatTrackLabel(track) {
    return `${track.lanDoc || track.lan}${track.isAi ? ' (AI)' : ''}`;
  }

  function renderNativeTrackControls() {
    const list = elements.lmtNativeTrackList;
    const emptyEl = elements.lmtNativeTrackEmpty;
    const wrapEl = elements.lmtNativeTrackWrap;
    const triggerBtn = elements.lmtNativeTrackBtn;
    if (!list && !emptyEl && !triggerBtn) return;

    if (list) list.innerHTML = '';

    if (activeTracks.length === 0) {
      closeNativeTrackMenu();
      wrapEl?.classList.add('hidden');
      if (triggerBtn) {
        triggerBtn.textContent = '';
        triggerBtn.title = '';
        triggerBtn.disabled = true;
      }

      let hintText = t('subtitle.nativeEmpty');
      let isBad = false;
      if (isLoadingSubtitles) {
        hintText = t('subtitle.nativeLoading');
      } else if (subtitleLoadError) {
        hintText = t('subtitle.nativeError');
        isBad = true;
      } else if (!isSiteLoggedIn() || needLogin) {
        hintText = t('subtitle.nativeNeedLogin');
        isBad = true;
      }

      if (emptyEl) {
        emptyEl.classList.remove('hidden');
        emptyEl.classList.toggle('is-bad', isBad);
        emptyEl.textContent = hintText;
      } else if (list) {
        const hint = document.createElement('div');
        hint.className = 'hud-pop-label';
        if (isBad) hint.classList.add('is-bad');
        hint.textContent = hintText;
        list.appendChild(hint);
      }
      return;
    }

    emptyEl?.classList.add('hidden');
    wrapEl?.classList.remove('hidden');

    const activeTrack = (!usingAsrSubtitles && activeTracks.find((tr) => tr.lan === selectedLan)) || null;
    if (triggerBtn) {
      const label = activeTrack
        ? formatTrackLabel(activeTrack)
        : selectedLanDoc || formatTrackLabel(activeTracks[0]);
      triggerBtn.textContent = label;
      triggerBtn.title = label;
      triggerBtn.disabled = false;
    }

    if (!list) return;
    for (const track of activeTracks) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = !usingAsrSubtitles && selectedLan === track.lan;
      const label = formatTrackLabel(track);
      btn.className = `hud-opt${isSelected ? ' active' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(isSelected));
      btn.textContent = label;
      btn.title = isSelected
        ? t('subtitle.nativeCurrentTitle')
        : t('subtitle.nativeSwitchTitle', { label: track.lanDoc || track.lan });
      btn.addEventListener('click', () => {
        closeNativeTrackMenu();
        switchToNativeMode(track.lan, { manual: true });
      });
      list.appendChild(btn);
    }
  }

  function updateSourceModeControlsUi() {
    const inAsr = usingAsrSubtitles;
    if (inAsr) closeNativeTrackMenu();
    setHudOpt(elements.lmtModeNativeBtn, { active: !inAsr });
    elements.lmtModeNativeBtn?.setAttribute('aria-selected', String(!inAsr));
    setHudOpt(elements.lmtModeAsrBtn, { active: inAsr });
    elements.lmtModeAsrBtn?.setAttribute('aria-selected', String(inAsr));

    elements.lmtNativeSection?.classList.toggle('hidden', inAsr);
    elements.lmtAsrSection?.classList.toggle('hidden', !inAsr);

    if (elements.lmtAsrDetailLabel) {
      const busy = isAsrBusy();
      elements.lmtAsrDetailLabel.classList.toggle('is-bad', asrState === 'error');
      elements.lmtAsrDetailLabel.textContent = inAsr
        ? formatAsrProgressLabel() || t('subtitle.asrDesc')
        : t('subtitle.asrDesc');
      if (elements.lmtAsrRetryBtn) {
        elements.lmtAsrRetryBtn.classList.toggle('hidden', !inAsr || busy);
        elements.lmtAsrRetryBtn.textContent = isAsrModelMissing()
          ? t('subtitle.asrInstallModel')
          : asrState === 'error'
            ? t('subtitle.asrRetryError')
            : t('subtitle.asrRetry');
      }
    }

    elements.subtitleAsrBtn?.classList.remove('hidden');
    setHudOpt(elements.subtitleAsrBtn, {
      text: inAsr ? t('subtitle.hudSourceToNative') : t('subtitle.hudSourceToAsr'),
      active: inAsr,
    });
  }

  function updateSubtitleTrackSelect() {
    const select = elements.subtitleTrackSelect;
    if (!select) return;
    select.innerHTML = '';

    for (const track of activeTracks) {
      const opt = document.createElement('option');
      opt.value = track.lan;
      opt.textContent = t('subtitle.trackNativePrefix', {
        label: `${track.lanDoc || track.lan}${track.isAi ? ' (AI)' : ''}`,
      });
      select.appendChild(opt);
    }

    if (usingAsrSubtitles) {
      const asrOpt = document.createElement('option');
      asrOpt.value = ASR_SELECT_VALUE;
      asrOpt.textContent = t('subtitle.trackAsrOption');
      select.appendChild(asrOpt);
    }

    if (usingAsrSubtitles) {
      select.value = ASR_SELECT_VALUE;
      select.classList.remove('hidden');
    } else if (activeTracks.length > 0) {
      select.value = selectedLan || activeTracks[0].lan;
      select.classList.remove('hidden');
    } else {
      select.classList.add('hidden');
    }
  }

  function updateControlsUi() {
    const count = renderer.items.length;
    const hasSubtitles = count > 0;
    const stats = renderer.getStats();
    const nativeMatched = isSelectedTrackMatchingSiteLang();

    if (elements.subtitlesCount) {
      elements.subtitlesCount.textContent = String(count);
    }

    elements.subtitlesTimelineEmpty?.classList.toggle('hidden', hasSubtitles);
    elements.translateAllSubtitlesBtn?.classList.toggle('hidden', !hasSubtitles || nativeMatched || stats.translatable === 0);
    elements.exportSubtitlesVttBtn?.classList.toggle('hidden', !hasSubtitles);

    let subtitleText;
    let subtitleBtnActive = false;
    if (!state.subtitleEnabled) {
      subtitleText = t('subtitle.hudToggleOff');
    } else if (hasSubtitles) {
      subtitleText = t('subtitle.hudToggleTrack', { track: selectedLanDoc || selectedLan || t('subtitle.hudToggleOn') });
      subtitleBtnActive = true;
    } else if (usingAsrSubtitles) {
      if (isAsrBusy()) {
        subtitleText = t('subtitle.hudToggleAsrBusy');
        subtitleBtnActive = true;
      } else if (asrState === 'error') {
        subtitleText = t('subtitle.hudToggleAsrError');
      } else {
        subtitleText = t('subtitle.hudToggleNone');
      }
    } else if (isLoadingSubtitles) {
      subtitleText = t('subtitle.hudToggleChecking');
    } else if (subtitleLoadError) {
      subtitleText = t('subtitle.hudToggleFailed');
    } else if (!isSiteLoggedIn() || needLogin) {
      subtitleText = t('subtitle.hudToggleNeedLogin');
    } else {
      subtitleText = t('subtitle.hudToggleNone');
    }
    setHudOpt(elements.subtitleToggleBtn, {
      text: subtitleText,
      active: subtitleBtnActive,
      title: subtitleLoadError || t('subtitle.hudToggleTitle'),
    });
    setBlueprintSwitch(elements.lmtSubtitleEnableBtn, {
      checked: state.subtitleEnabled,
    });

    const trActive = Boolean(state.subtitleTranslateEnabled);
    setHudOpt(elements.subtitleTranslateBtn, {
      text: t('subtitle.hudTranslateToggle', { state: trActive ? t('common.on') : t('common.off') }),
      active: trActive,
    });
    setBlueprintSwitch(elements.lmtTranslateToggleBtn, {
      checked: trActive,
    });

    const bilingualTitle = trActive ? t('subtitle.bilingualTitle') : t('subtitle.bilingualNeedTranslateTitle');
    setHudOpt(elements.subtitleBilingualBtn, {
      active: state.subtitleBilingual,
      disabled: !trActive,
      title: bilingualTitle,
    });
    setBlueprintSwitch(elements.lmtBilingualBtn, {
      checked: state.subtitleBilingual,
      disabled: !trActive,
      title: bilingualTitle,
    });

    renderNativeTrackControls();
    updateSubtitleTrackSelect();
    updateSourceModeControlsUi();
    updateCurrentSubtitleBadge(stats);
    updateTimelineTranslationsAndStats();
  }

  function updateTimelineTranslationsAndStats() {
    const showTranslation = Boolean(state.subtitleTranslateEnabled) && !isSelectedTrackMatchingSiteLang();
    for (const row of timelineRows) {
      if (!row._trEl) continue;
      if (!showTranslation || !renderer.textNeedsTranslation(row._origText, state.siteLang)) {
        row._trEl.textContent = '';
        row._trEl.classList.add('hidden');
        continue;
      }
      const tr = renderer.getTranslation(row._origText, state.siteLang);
      if (tr && tr !== row._origText) {
        row._trEl.textContent = tr;
        row._trEl.classList.remove('hidden');
      } else {
        row._trEl.textContent = '';
        row._trEl.classList.add('hidden');
      }
    }
  }

  function highlightActiveTimelineRow() {
    if (!elements.videoPlayer || timelineRows.length === 0) {
      if (activeTimelineRow) {
        activeTimelineRow.classList.remove('active');
        activeTimelineRow = null;
      }
      return;
    }
    const currentTime = Number(elements.videoPlayer.currentTime) || 0;
    const activeCues = findActiveSubtitles(renderer.items, currentTime, renderer.maxCueDuration);
    const activeCue = activeCues.length > 0 ? activeCues[activeCues.length - 1] : null;
    const nextRow = activeCue ? timelineRows[activeCue.index] || null : null;
    if (nextRow === activeTimelineRow) return;
    if (activeTimelineRow) activeTimelineRow.classList.remove('active');
    activeTimelineRow = nextRow;
    if (activeTimelineRow) activeTimelineRow.classList.add('active');
  }

  function createTimelineRow(cue) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'subtitle-timeline-row';

    const timeEl = document.createElement('span');
    timeEl.className = 'subtitle-timeline-time';
    timeEl.textContent = formatVttTimestamp(cue.from).slice(0, 8);

    const textBox = document.createElement('span');
    textBox.className = 'subtitle-timeline-text';

    const trEl = document.createElement('span');
    trEl.className = 'subtitle-timeline-tr hidden';

    const origEl = document.createElement('span');
    origEl.className = 'subtitle-timeline-orig';
    origEl.textContent = cue.content;

    textBox.append(trEl, origEl);
    btn.append(timeEl, textBox);
    btn._origText = cue.content;
    btn._trEl = trEl;

    btn.addEventListener('click', () => {
      if (!elements.videoPlayer) return;
      elements.videoPlayer.currentTime = Math.max(0, cue.from);
      elements.videoPlayer.play().catch(() => {});
    });

    return btn;
  }

  function appendTimelineRows(newItems) {
    if (!elements.subtitlesTimelineList || !Array.isArray(newItems) || newItems.length === 0) return;
    const frag = document.createDocumentFragment();
    for (const cue of newItems) {
      const btn = createTimelineRow(cue);
      timelineRows.push(btn);
      frag.appendChild(btn);
    }
    elements.subtitlesTimelineList.appendChild(frag);
    updateTimelineTranslationsAndStats();
    highlightActiveTimelineRow();
  }

  function renderTimeline(items) {
    if (!elements.subtitlesTimelineList) return;
    elements.subtitlesTimelineList.innerHTML = '';
    timelineRows = [];
    activeTimelineRow = null;
    appendTimelineRows(items);
  }

  function stopAsrPolling() {
    if (asrPollTimer !== null) {
      clearTimeout(asrPollTimer);
      asrPollTimer = null;
    }
  }

  function cancelServerAsrIfRunning() {
    if (asrSessionId && isAsrBusy()) {
      const cancelSid = asrSessionId;
      fetch('/api/asr/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: cancelSid }),
      }).catch(() => {});
    }
  }

  function resetSubtitles() {
    announcedAsrKey = '';
    pendingLoginNoticeSession = '';
    loadGeneration += 1;
    stopAsrPolling();
    cancelServerAsrIfRunning();

    asrState = 'idle';
    asrSessionId = '';
    asrDownload = { active: false, percent: 0 };
    asrProcessedSec = 0;
    asrDurationSec = 0;
    asrError = null;
    asrErrorCode = null;
    usingAsrSubtitles = false;

    activeTracks = [];
    selectedLan = '';
    selectedLanDoc = '';
    lastOfficialLan = '';
    manuallySelectedLan = '';
    needLogin = false;
    hasCookie = Boolean(state.siteLoggedIn || siteLoggedIn);
    isLoadingSubtitles = false;
    subtitleLoadError = null;
    timelineRows = [];
    activeTimelineRow = null;
    renderer.setSourceLang('');
    renderer.setNativeMatchesTarget(false);
    renderer.setItems([]);
    if (elements.subtitlesTimelineList) {
      elements.subtitlesTimelineList.innerHTML = '';
    }
    updateControlsUi();
  }

  /** Tells the user once when speech-to-text cannot run: model missing, or any other failure. */
  function reportAsrProblem() {
    if (asrState !== 'error') return;
    const key = `${asrSessionId}:${asrErrorCode || ''}:${asrError || ''}`;
    if (announcedAsrKey === key) return;
    announcedAsrKey = key;
    if (asrErrorCode === 'MODEL_NOT_INSTALLED') {
      // Mentioned once per page load; the subtitle panel keeps showing an "Install model" button.
      if (asrModelNoticeShown) return;
      asrModelNoticeShown = true;
      notify({
        id: 'asr-problem',
        level: 'warn',
        text: t('subtitle.asrModelMissing'),
        onClick: () => openModelManager?.('asr'),
      });
      return;
    }
    notify({
      id: 'asr-problem',
      level: 'error',
      text: t('notice.asrFailed', { error: asrError || t('subtitle.asrErrorGeneric') }),
    });
  }

  function scheduleAsrPoll(sessionId, gen) {
    stopAsrPolling();
    asrPollTimer = setTimeout(async () => {
      asrPollTimer = null;
      if (gen !== loadGeneration || !state.data || state.data.sessionId !== sessionId) return;
      try {
        const res = await fetch(
          `/api/asr/status?session=${encodeURIComponent(sessionId)}&after=${renderer.items.length}`
        );
        const json = await res.json();
        if (gen !== loadGeneration || !state.data || state.data.sessionId !== sessionId) return;
        if (res.ok && json.ok && json.asr) {
          const a = json.asr;
          asrState = a.state || 'idle';
          asrDownload = a.download || { active: false, percent: 0 };
          asrProcessedSec = Number(a.processedSec) || 0;
          asrDurationSec = Number(a.durationSec) || 0;
          asrError = a.error || null;
          asrErrorCode = a.errorCode || null;
          if (Array.isArray(a.newItems) && a.newItems.length > 0) {
            renderer.appendItems(a.newItems);
            appendTimelineRows(a.newItems);
          }
          updateControlsUi();
          reportAsrProblem();
          if (isAsrBusy()) {
            scheduleAsrPoll(sessionId, gen);
          }
        }
      } catch {
        if (isAsrBusy()) {
          scheduleAsrPoll(sessionId, gen);
        }
      }
    }, 800);
  }

  async function startAsrTranscription({ forceRestart = false } = {}) {
    if (!state.data?.sessionId) return;
    const sessionId = state.data.sessionId;
    const gen = ++loadGeneration;
    stopAsrPolling();
    isLoadingSubtitles = false;
    subtitleLoadError = null;

    usingAsrSubtitles = true;
    selectedLan = 'asr-sensevoice';
    selectedLanDoc = t('subtitle.asrDocName');
    state.subtitleEnabled = true;
    savePrefs();
    renderer.setEnabled(true);
    renderer.setTranslateEnabled(state.subtitleTranslateEnabled);
    renderer.setBilingual(state.subtitleBilingual);
    renderer.setTargetLang(state.siteLang);
    renderer.setSourceLang('');
    renderer.setNativeMatchesTarget(false);
    renderer.setItems([]);
    renderTimeline([]);
    if (state.subtitleTranslateEnabled) {
      warmupTranslator();
    }

    asrSessionId = sessionId;
    asrState = 'loading';
    asrError = null;
    asrErrorCode = null;
    updateControlsUi();

    try {
      const res = await fetch('/api/asr/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: sessionId,
          ...(forceRestart ? { force: true } : {}),
        }),
      });
      const json = await res.json();
      if (gen !== loadGeneration || !state.data || state.data.sessionId !== sessionId) return;
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      const a = json.asr;
      asrState = a.state || 'loading';
      asrDownload = a.download || { active: false, percent: 0 };
      asrProcessedSec = Number(a.processedSec) || 0;
      asrDurationSec = Number(a.durationSec) || 0;
      asrError = a.error || null;
      asrErrorCode = a.errorCode || null;
      if (Array.isArray(a.newItems) && a.newItems.length > 0) {
        renderer.setItems(a.newItems);
        renderTimeline(a.newItems);
      }
      updateControlsUi();
      reportAsrProblem();
      // Only say "using local recognition" when it really started; a missing model has its own notice.
      if (pendingLoginNoticeSession === sessionId && asrState !== 'error' && !loginNoticeShown) {
        loginNoticeShown = true;
        notify({ id: 'asr-login', level: 'warn', text: t('subtitle.asrLoginHint') });
      }
      pendingLoginNoticeSession = '';
      if (isAsrBusy()) {
        scheduleAsrPoll(sessionId, gen);
      }
    } catch (err) {
      if (gen !== loadGeneration) return;
      asrState = 'error';
      asrError = err.message || t('subtitle.asrStartError');
      asrErrorCode = null;
      pendingLoginNoticeSession = '';
      updateControlsUi();
      reportAsrProblem();
    }
  }

  function switchToNativeMode(requestedLan = '', { manual = false } = {}) {
    if (!state.data?.sessionId) {
      usingAsrSubtitles = false;
      updateControlsUi();
      return;
    }
    const matchingSiteTrack = findMatchingNativeTrack(state.siteLang);
    const targetLan = requestedLan && requestedLan !== ASR_SELECT_VALUE
      ? requestedLan
      : matchingSiteTrack?.lan ||
        (activeTracks.some((tr) => tr.lan === lastOfficialLan)
          ? lastOfficialLan
          : activeTracks[0]?.lan || '');

    const wasAsr = usingAsrSubtitles;
    stopAsrPolling();
    cancelServerAsrIfRunning();
    asrSessionId = '';
    asrState = 'idle';
    asrDownload = { active: false, percent: 0 };
    asrProcessedSec = 0;
    asrDurationSec = 0;
    asrError = null;
    asrErrorCode = null;
    usingAsrSubtitles = false;

    if (requestedLan) {
      if (manual) manuallySelectedLan = requestedLan;
      state.subtitleEnabled = true;
      savePrefs();
      renderer.setEnabled(true);
    }

    if (wasAsr || (targetLan && targetLan !== selectedLan)) {
      loadSubtitles(state.data.sessionId, { lan: targetLan, manual });
      return;
    }
    renderer.setSourceLang(selectedLan);
    renderer.setNativeMatchesTarget(isSelectedTrackMatchingSiteLang());
    updateControlsUi();
  }

  function switchToAsrMode({ forceRestart = false } = {}) {
    if (!state.data?.sessionId) return;
    if (usingAsrSubtitles && !forceRestart && (isAsrBusy() || asrState === 'ready')) {
      return;
    }
    startAsrTranscription({ forceRestart });
  }

  async function loadSubtitles(sessionId, { lan = '', refresh = false, manual = false, autoAsr = true } = {}) {
    const gen = ++loadGeneration;
    if (manual && lan) {
      manuallySelectedLan = lan;
    } else if (!lan) {
      manuallySelectedLan = '';
    }
    isLoadingSubtitles = true;
    subtitleLoadError = null;
    updateControlsUi();

    try {
      let res;
      if (refresh) {
        res = await fetch('/api/subtitles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session: sessionId,
            lan,
            preferredLang: lan ? '' : state.siteLang,
            refresh: true,
          }),
        });
      } else {
        const q = new URLSearchParams({ session: sessionId });
        if (lan) q.set('lan', lan);
        else if (state.siteLang) q.set('preferredLang', state.siteLang);
        res = await fetch(`/api/subtitles?${q.toString()}`);
      }

      const json = await res.json();
      if (gen !== loadGeneration || !state.data || state.data.sessionId !== sessionId) {
        return;
      }
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }

      isLoadingSubtitles = false;
      subtitleLoadError = null;
      activeTracks = Array.isArray(json.tracks) ? json.tracks : [];
      selectedLan = json.selectedLan || '';
      selectedLanDoc = json.selectedLanDoc || '';
      if (selectedLan) {
        lastOfficialLan = selectedLan;
      }
      needLogin = Boolean(json.needLogin);
      hasCookie = Boolean(json.hasCookie);
      if (json.hasCookie) siteLoggedIn = true;
      usingAsrSubtitles = false;
      const items = Array.isArray(json.items) ? json.items : [];

      renderer.setEnabled(state.subtitleEnabled);
      renderer.setTranslateEnabled(state.subtitleTranslateEnabled);
      renderer.setBilingual(state.subtitleBilingual);
      renderer.setTargetLang(state.siteLang);
      renderer.setSourceLang(selectedLan);
      renderer.setNativeMatchesTarget(isSelectedTrackMatchingSiteLang());
      renderer.setItems(items);
      renderTimeline(items);
      updateControlsUi();

      if (
        state.subtitleEnabled &&
        state.subtitleTranslateEnabled &&
        !isSelectedTrackMatchingSiteLang() &&
        renderer.getStats().translatable > 0
      ) {
        warmupTranslator();
      }

      // A video without any native subtitle track falls back to local speech-to-text, once per video.
      // Skipped when the user has turned subtitles off, so the fallback never overrides that choice.
      if (
        autoAsr &&
        state.subtitleEnabled &&
        activeTracks.length === 0 &&
        !manual &&
        autoAsrSessionId !== sessionId
      ) {
        autoAsrSessionId = sessionId;
        pendingLoginNoticeSession = isSiteLoggedIn() ? '' : sessionId;
        switchToAsrMode();
      }
    } catch (err) {
      if (gen !== loadGeneration) return;
      isLoadingSubtitles = false;
      subtitleLoadError = err.message || t('subtitle.srcLoadFailed');
      updateControlsUi();
      notify({ id: 'subtitle-load', level: 'error', text: t('notice.subtitleFailed', { error: subtitleLoadError }) });
    }
  }

  function toggleSubtitleDisplay() {
    state.subtitleEnabled = !state.subtitleEnabled;
    renderer.setEnabled(state.subtitleEnabled);
    savePrefs();
    updateControlsUi();
    if (
      state.subtitleEnabled &&
      state.subtitleTranslateEnabled &&
      !isSelectedTrackMatchingSiteLang() &&
      renderer.getStats().translatable > 0
    ) {
      warmupTranslator();
    }
  }

  function toggleSourceMode() {
    if (usingAsrSubtitles) {
      switchToNativeMode();
    } else {
      switchToAsrMode();
    }
  }

  function toggleSubtitleTranslation() {
    state.subtitleTranslateEnabled = !state.subtitleTranslateEnabled;
    renderer.setTranslateEnabled(state.subtitleTranslateEnabled);
    savePrefs();
    updateControlsUi();
    if (
      state.subtitleTranslateEnabled &&
      state.subtitleEnabled &&
      !isSelectedTrackMatchingSiteLang() &&
      renderer.getStats().translatable > 0
    ) {
      warmupTranslator();
    }
  }

  function toggleBilingualMode() {
    state.subtitleBilingual = !state.subtitleBilingual;
    renderer.setBilingual(state.subtitleBilingual);
    savePrefs();
    updateControlsUi();
  }

  elements.videoPlayer?.addEventListener('timeupdate', highlightActiveTimelineRow);
  elements.lmtModeNativeBtn?.addEventListener('click', () => {
    if (usingAsrSubtitles) switchToNativeMode();
  });
  elements.lmtModeAsrBtn?.addEventListener('click', () => switchToAsrMode());
  elements.lmtAsrRetryBtn?.addEventListener('click', () => {
    if (isAsrModelMissing()) {
      openModelManager?.('asr');
      return;
    }
    switchToAsrMode({ forceRestart: true });
  });
  elements.subtitleAsrBtn?.addEventListener('click', toggleSourceMode);

  elements.subtitleToggleBtn?.addEventListener('click', toggleSubtitleDisplay);
  elements.lmtSubtitleEnableBtn?.addEventListener('click', toggleSubtitleDisplay);
  elements.subtitleTranslateBtn?.addEventListener('click', toggleSubtitleTranslation);
  elements.lmtTranslateToggleBtn?.addEventListener('click', toggleSubtitleTranslation);
  elements.subtitleBilingualBtn?.addEventListener('click', toggleBilingualMode);
  elements.lmtBilingualBtn?.addEventListener('click', toggleBilingualMode);

  elements.subtitleTrackSelect?.addEventListener('change', () => {
    const val = elements.subtitleTrackSelect.value;
    if (val === ASR_SELECT_VALUE) {
      switchToAsrMode();
      return;
    }
    switchToNativeMode(val, { manual: true });
  });

  elements.translateAllSubtitlesBtn?.addEventListener('click', async () => {
    const btn = elements.translateAllSubtitlesBtn;
    if (!btn || renderer.items.length === 0) return;
    if (!state.subtitleTranslateEnabled) {
      state.subtitleTranslateEnabled = true;
      renderer.setTranslateEnabled(true);
      savePrefs();
      updateControlsUi();
    }
    btn.disabled = true;
    btn.textContent = t('common.translating');
    warmupTranslator();
    try {
      await renderer.translateAllRemaining();
    } finally {
      btn.disabled = false;
      btn.textContent = t('subtitle.translateAll');
      updateControlsUi();
    }
  });

  elements.exportSubtitlesVttBtn?.addEventListener('click', () => {
    if (renderer.items.length === 0) return;
    const vtt = renderer.exportVtt();
    const blob = new Blob([vtt], { type: 'text/vtt;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const bvid = state.data?.bvid || 'bilibili';
    const langTag = state.subtitleTranslateEnabled && !isSelectedTrackMatchingSiteLang()
      ? state.siteLang
      : selectedLan || 'orig';
    a.download = `${bvid}-${langTag}.vtt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  elements.subtitlesPanel?.addEventListener('toggle', scheduleWireRedraw);
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', scheduleWireRedraw);
  }
  if (typeof ResizeObserver !== 'undefined') {
    const bpObserver = new ResizeObserver(scheduleWireRedraw);
    for (const el of [elements.lmtBpCanvas, elements.lmtStepSource, elements.lmtStepTranslate, elements.lmtStepOutput]) {
      if (el) bpObserver.observe(el);
    }
  }

  function setTargetLang(langCode) {
    renderer.setTargetLang(langCode);
    if (usingAsrSubtitles) {
      selectedLanDoc = t('subtitle.asrDocName');
      renderer.setNativeMatchesTarget(false);
      updateControlsUi();
      if (state.subtitleEnabled && state.subtitleTranslateEnabled && renderer.items.length > 0) {
        warmupTranslator();
      }
      return;
    }

    const sessionId = state.data?.sessionId;
    if (sessionId && activeTracks.length > 0) {
      const matchingTrack = findMatchingNativeTrack(langCode);
      if (matchingTrack) {
        if (matchingTrack.lan !== selectedLan) {
          loadSubtitles(sessionId, { lan: matchingTrack.lan });
          return;
        }
      } else if (!manuallySelectedLan) {
        const zhFallback = findMatchingNativeTrack('zh') || activeTracks.find((tr) => !tr.isAi) || activeTracks[0];
        if (zhFallback && zhFallback.lan !== selectedLan) {
          loadSubtitles(sessionId);
          return;
        }
      }
    }

    const nativeMatched = isSelectedTrackMatchingSiteLang();
    renderer.setNativeMatchesTarget(nativeMatched);
    updateControlsUi();
    if (
      state.subtitleEnabled &&
      state.subtitleTranslateEnabled &&
      !nativeMatched &&
      renderer.getStats().translatable > 0
    ) {
      warmupTranslator();
    }
  }

  function syncPrefsUi() {
    renderer.setEnabled(state.subtitleEnabled);
    renderer.setTranslateEnabled(state.subtitleTranslateEnabled);
    renderer.setBilingual(state.subtitleBilingual);
    renderer.setTargetLang(state.siteLang);
    if (usingAsrSubtitles) {
      selectedLanDoc = t('subtitle.asrDocName');
    }
    renderer.setSourceLang(selectedLan);
    renderer.setNativeMatchesTarget(isSelectedTrackMatchingSiteLang());
    updateControlsUi();
  }

  function setSiteLoginStatus(loggedIn) {
    siteLoggedIn = Boolean(loggedIn);
    updateControlsUi();
  }

  return {
    loadSubtitles,
    resetSubtitles,
    setTargetLang,
    syncPrefsUi,
    setSiteLoginStatus,
    isUsingAsr: () => usingAsrSubtitles,
    handleModelInstalled,
  };
}
