import {
  CUSTOM_KIND_PREFIX,
  MAX_FEED_TABS,
  RANKING_PARTITIONS,
  loadTabs,
  newTabId,
  normalizeTab,
  parseKeywordList,
  saveTabs,
} from './feedTabs.js?v=1';

/**
 * Custom home tabs: the tab buttons, the "+" / edit buttons and the editor dialog.
 * `onSelect(kind)` is called when the user picks, creates or edits a tab, or deletes the active one ('recommended').
 */
export function createFeedTabsUi({ elements, t, onSelect, confirmFn = (msg) => window.confirm(msg) }) {
  let tabs = loadTabs();
  let activeKind = 'recommended';
  let editingId = '';

  const kindOf = (tab) => `${CUSTOM_KIND_PREFIX}${tab.id}`;

  function getTab(kind) {
    if (!String(kind).startsWith(CUSTOM_KIND_PREFIX)) return null;
    const id = String(kind).slice(CUSTOM_KIND_PREFIX.length);
    return tabs.find((tab) => tab.id === id) || null;
  }

  function render(kind = activeKind) {
    activeKind = kind;
    elements.customFeedTabs.innerHTML = '';
    for (const tab of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-tab';
      btn.dataset.feedKind = kindOf(tab);
      btn.setAttribute('role', 'tab');
      btn.textContent = tab.name;
      btn.addEventListener('click', () => onSelect(kindOf(tab)));
      elements.customFeedTabs.appendChild(btn);
    }
    elements.addFeedTabBtn.classList.toggle('hidden', tabs.length >= MAX_FEED_TABS);
    elements.editFeedTabBtn.classList.toggle('hidden', !getTab(kind));
  }

  function fillPartitions() {
    elements.feedTabPartition.innerHTML = '';
    for (const p of RANKING_PARTITIONS) {
      const opt = document.createElement('option');
      opt.value = String(p.rid);
      opt.textContent = p.label;
      elements.feedTabPartition.appendChild(opt);
    }
  }

  function syncSourceRows() {
    const search = elements.feedTabSource.value === 'search';
    elements.feedTabRankingRow.classList.toggle('hidden', search);
    elements.feedTabSearchRow.classList.toggle('hidden', !search);
  }

  function showError(message) {
    elements.feedTabError.textContent = message || '';
    elements.feedTabError.classList.toggle('hidden', !message);
  }

  function openEditor(tab = null) {
    editingId = tab?.id || '';
    showError('');
    elements.feedTabModalTitle.textContent = t(tab ? 'feedTabs.titleEdit' : 'feedTabs.titleNew');
    elements.feedTabName.value = tab?.name || '';
    elements.feedTabSource.value = tab?.source || 'ranking';
    elements.feedTabPartition.value = String(tab?.rid ?? 0);
    elements.feedTabKeyword.value = tab?.keyword || '';
    elements.feedTabOrder.value = tab?.order || 'totalrank';
    elements.feedTabExclude.value = (tab?.filters.exclude || []).join(', ');
    const numberText = (n) => (n > 0 ? String(n) : '');
    elements.feedTabMinDuration.value = numberText(tab?.filters.minDurationMin);
    elements.feedTabMaxDuration.value = numberText(tab?.filters.maxDurationMin);
    elements.feedTabMinViews.value = numberText(tab?.filters.minViews);
    elements.feedTabDeleteBtn.classList.toggle('hidden', !tab);
    syncSourceRows();
    elements.feedTabModal.classList.remove('hidden');
    elements.feedTabName.focus();
  }

  function closeEditor() {
    elements.feedTabModal.classList.add('hidden');
  }

  function submit(event) {
    event.preventDefault();
    const source = elements.feedTabSource.value === 'search' ? 'search' : 'ranking';
    const keyword = elements.feedTabKeyword.value.trim();
    if (source === 'search' && !keyword) {
      showError(t('feedTabs.needKeyword'));
      return;
    }
    const existing = tabs.find((tab) => tab.id === editingId);
    const tab = normalizeTab({
      id: existing?.id || newTabId(),
      name: elements.feedTabName.value.trim() || (source === 'search' ? keyword : t('feedTabs.defaultName')),
      source,
      rid: Number(elements.feedTabPartition.value) || 0,
      keyword,
      order: elements.feedTabOrder.value,
      filters: {
        exclude: parseKeywordList(elements.feedTabExclude.value),
        minDurationMin: elements.feedTabMinDuration.value,
        maxDurationMin: elements.feedTabMaxDuration.value,
        minViews: elements.feedTabMinViews.value,
      },
    });
    if (!tab) return;
    tabs = existing ? tabs.map((x) => (x.id === tab.id ? tab : x)) : [...tabs, tab];
    saveTabs(tabs);
    closeEditor();
    render(kindOf(tab));
    onSelect(kindOf(tab));
  }

  function remove() {
    const tab = tabs.find((x) => x.id === editingId);
    if (!tab || !confirmFn(t('feedTabs.deleteConfirm', { name: tab.name }))) return;
    tabs = tabs.filter((x) => x.id !== tab.id);
    saveTabs(tabs);
    closeEditor();
    if (activeKind === kindOf(tab)) {
      render('recommended');
      onSelect('recommended');
    } else {
      render(activeKind);
    }
  }

  fillPartitions();
  elements.addFeedTabBtn.addEventListener('click', () => openEditor());
  elements.editFeedTabBtn.addEventListener('click', () => {
    const tab = getTab(activeKind);
    if (tab) openEditor(tab);
  });
  elements.feedTabSource.addEventListener('change', syncSourceRows);
  elements.feedTabForm.addEventListener('submit', submit);
  elements.feedTabDeleteBtn.addEventListener('click', remove);
  elements.feedTabCloseBtn.addEventListener('click', closeEditor);
  elements.feedTabModal.addEventListener('click', (e) => {
    if (e.target === elements.feedTabModal) closeEditor();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !elements.feedTabModal.classList.contains('hidden')) closeEditor();
  });

  render();
  return { render, getTab, openEditor };
}
