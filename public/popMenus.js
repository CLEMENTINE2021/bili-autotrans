/**
 * Pop-up menus: the header menus (language, other settings) and the HUD menus inside the video
 * (quality / speed / subtitles / danmaku). Each HUD list mirrors a hidden <select>, so stream and subtitle
 * code keeps driving the <select> and the menu re-renders from it.
 */
import {
  codecLabel,
  compareCodecRank,
  compareVideoStreams,
  isStreamPlayable,
  pickStreamForResolution,
} from './streamSelection.js';

export function eventCameFrom(e, selector) {
  return e.composedPath().some((el) => el instanceof Element && el.matches(selector));
}

/**
 * @param {{ elements: object, t: Function, getPlayback: () => { data: object|null, selectedVideoIdx: number } }} deps
 */
export function createPopMenus({ elements, t, getPlayback }) {
  const hudMenuRenderers = [];

  function isHudMenuOpen() {
    return Boolean(document.querySelector('.hud-menu.open'));
  }

  function showHudPage(pop, page) {
    for (const el of pop.querySelectorAll('[data-hud-page]')) {
      el.classList.toggle('hidden', el.dataset.hudPage !== page);
    }
  }

  function closeHudMenus() {
    for (const menu of elements.hudMenus) {
      menu.classList.remove('open');
      const pop = menu.querySelector('.hud-pop');
      if (pop.querySelector('[data-hud-page]')) showHudPage(pop, 'main');
    }
  }

  function closeHeaderPopMenus() {
    for (const menu of elements.headerPopMenus) {
      menu.classList.remove('open');
      menu.querySelector('.header-pop-trigger')?.setAttribute('aria-expanded', 'false');
      // A menu with sub-pages reopens on its first page.
      const pop = menu.querySelector('.hud-pop');
      if (pop?.querySelector('[data-hud-page]')) showHudPage(pop, 'main');
    }
  }

  function isHeaderPopMenuOpen() {
    return Array.from(elements.headerPopMenus).some((menu) => menu.classList.contains('open'));
  }

  function closeAllPopMenus() {
    closeHudMenus();
    closeHeaderPopMenus();
  }

  function shortOptionLabel(select, fallback) {
    const opt = select.options[select.selectedIndex];
    if (!opt) return fallback;
    const suffix = t('common.unsupportedSuffix');
    let label = opt.textContent.split(' · ')[0].replace(/（不支持）$/, '');
    if (suffix && label.endsWith(suffix)) label = label.slice(0, -suffix.length);
    return label;
  }

  function updateHudTriggers() {
    const speed = elements.speedSelect.value;
    elements.hudSpeedBtn.textContent = speed === '1' ? t('player.speed') : `${speed}x`;
    elements.hudDanmakuHint.textContent =
      `${shortOptionLabel(elements.danmakuOpacitySelect, '')} · ${shortOptionLabel(elements.danmakuDensitySelect, '')}`;
    elements.hudSubtitleHint.textContent = t('subtitle.hudSizeHint', {
      size: shortOptionLabel(elements.subtitleSizeSelect, ''),
    });
    elements.hudSubtitleBtn.classList.toggle('active', elements.subtitleToggleBtn.classList.contains('active'));
  }

  // Quality menu: resolutions on the main page, codecs of the current resolution on the advanced page.
  // Both drive the hidden #videoTrackSelect.
  function selectVideoStream(stream) {
    if (!stream || stream.index === getPlayback().selectedVideoIdx) return;
    elements.videoTrackSelect.value = String(stream.index);
    elements.videoTrackSelect.dispatchEvent(new Event('change'));
  }

  function createHudOption(label, { active = false, disabled = false, title = '', onPick }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `hud-opt${active ? ' active' : ''}`;
    btn.textContent = label;
    btn.title = title || label;
    btn.disabled = disabled;
    btn.addEventListener('click', onPick);
    return btn;
  }

  function renderQualityMenu() {
    const { data, selectedVideoIdx } = getPlayback();
    const current = data?.videoStreams.find((s) => s.index === selectedVideoIdx) || null;
    const locked = !data || data.deliveryMode !== 'dash';
    elements.resolutionList.innerHTML = '';
    elements.codecList.innerHTML = '';

    if (data) {
      const unsupportedSuffix = t('common.unsupportedSuffix');
      const byResolution = new Map();
      for (const s of [...data.videoStreams].sort(compareVideoStreams)) {
        if (!byResolution.has(s.id)) byResolution.set(s.id, s);
      }
      for (const [id, s] of byResolution) {
        const playable = data.videoStreams.some((x) => x.id === id && isStreamPlayable(x));
        elements.resolutionList.appendChild(createHudOption(`${s.resolution}${playable ? '' : unsupportedSuffix}`, {
          active: current?.id === id,
          disabled: locked,
          onPick: () => {
            if (current?.id !== id) {
              selectVideoStream(pickStreamForResolution(data.videoStreams, id, current?.codecFamily));
            }
            closeHudMenus();
          },
        }));
      }

      const sameResolution = current ? data.videoStreams.filter((s) => s.id === current.id).sort(compareCodecRank) : [];
      for (const s of sameResolution) {
        const supported = isStreamPlayable(s);
        elements.codecList.appendChild(createHudOption(`${codecLabel(s.codecFamily)}${supported ? '' : unsupportedSuffix}`, {
          active: s.index === current.index,
          disabled: locked || !supported,
          title: `${s.codec} · ${Math.round(s.bandwidth / 1000)} kbps`,
          onPick: () => {
            selectVideoStream(s);
            closeHudMenus();
          },
        }));
      }
    }

    elements.hudQualityBtn.textContent = current ? current.resolution.split(' ')[0] : t('player.quality');
    elements.hudCodecHint.textContent = current ? codecLabel(current.codecFamily).split(' ')[0] : '';
  }

  function mirrorSelectInto(section) {
    const select = document.getElementById(section.dataset.mirror);
    const list = section.querySelector('.hud-opt-list');
    const closeOnPick = section.hasAttribute('data-close-on-pick');
    // A menu that holds several lists (data-keep-trigger) keeps its own button label.
    const hostTrigger = section.hasAttribute('data-keep-trigger')
      ? null
      : section.closest('.header-pop-menu')?.querySelector('.header-pop-trigger');

    // Update highlight in place. Rebuilding the buttons on every pick would detach
    // the clicked element mid-click, and the stage would treat it as a video click.
    const syncActive = () => {
      for (const btn of list.children) {
        const isSelected = btn.dataset.value === select.value;
        btn.classList.toggle('active', isSelected);
        btn.setAttribute('aria-selected', String(isSelected));
        btn.disabled = select.disabled;
      }
      if (hostTrigger) {
        const selectedOpt = select.options[select.selectedIndex];
        hostTrigger.textContent = selectedOpt ? selectedOpt.dataset.shortLabel || selectedOpt.textContent : '';
        hostTrigger.disabled = Boolean(select.disabled);
      }
      section.classList.toggle('hidden', select.options.length === 0 || select.classList.contains('hidden'));
      updateHudTriggers();
    };

    const rebuild = () => {
      list.innerHTML = '';
      for (const opt of select.options) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hud-opt';
        btn.setAttribute('role', 'option');
        btn.dataset.value = opt.value;
        btn.textContent = opt.textContent;
        btn.title = opt.title || opt.textContent;
        btn.addEventListener('click', () => {
          if (select.value !== opt.value) {
            select.value = opt.value;
            select.dispatchEvent(new Event('change'));
          }
          if (closeOnPick) closeAllPopMenus();
        });
        list.appendChild(btn);
      }
      syncActive();
    };

    new MutationObserver((mutations) => {
      if (mutations.some((m) => m.type === 'childList')) rebuild();
      else syncActive();
    }).observe(select, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'disabled'],
    });
    select.addEventListener('change', syncActive);
    hudMenuRenderers.push(rebuild);
  }

  function refreshHudMenus() {
    for (const render of hudMenuRenderers) render();
  }

  function setupHeaderPopMenus() {
    for (const menu of elements.headerPopMenus) {
      const trigger = menu.querySelector('.header-pop-trigger');
      if (!trigger) continue;
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = !menu.classList.contains('open');
        closeAllPopMenus();
        menu.classList.toggle('open', willOpen);
        trigger.setAttribute('aria-expanded', String(willOpen));
      });
    }

    document.addEventListener('click', (e) => {
      if (!eventCameFrom(e, '.header-pop-menu')) closeHeaderPopMenus();
    });
  }

  function setupHudMenus() {
    for (const section of document.querySelectorAll('.hud-pop-section[data-mirror]')) {
      mirrorSelectInto(section);
    }
    new MutationObserver(updateHudTriggers).observe(elements.subtitleToggleBtn, {
      attributes: true,
      attributeFilter: ['class'],
    });

    for (const menu of elements.hudMenus) {
      const trigger = menu.querySelector('.hud-menu-trigger');
      const pop = menu.querySelector('.hud-pop');
      trigger.addEventListener('click', () => {
        const willOpen = !menu.classList.contains('open');
        closeAllPopMenus();
        if (!willOpen) return;
        // Keep the popup inside the (possibly small) video stage.
        pop.style.maxHeight = `${Math.max(120, elements.videoStage.clientHeight - 70)}px`;
        menu.classList.add('open');
        elements.videoStage.classList.remove('hud-hidden');
      });
    }

    for (const btn of document.querySelectorAll('[data-hud-goto]')) {
      btn.addEventListener('click', () => showHudPage(btn.closest('.hud-pop'), btn.dataset.hudGoto));
    }

    document.addEventListener('click', (e) => {
      if (!eventCameFrom(e, '.hud-menu')) closeHudMenus();
    });
  }

  return {
    isHudMenuOpen,
    closeHudMenus,
    closeHeaderPopMenus,
    isHeaderPopMenuOpen,
    closeAllPopMenus,
    renderQualityMenu,
    refreshHudMenus,
    setup() {
      setupHeaderPopMenus();
      setupHudMenus();
    },
  };
}
