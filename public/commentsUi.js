import { defaultTranslate } from './i18n.js?v=3';

/**
 * Full-size view of a comment's pictures inside the page, so clicking one does not open a new tab.
 * Esc, a click outside the picture or the close button close it; the arrow keys and buttons step through
 * the pictures of the same comment.
 */
function openImageLightbox(sources, startIndex, closeLabel) {
  const urls = sources.filter(Boolean);
  if (urls.length === 0) return;
  let index = Math.max(0, Math.min(startIndex, urls.length - 1));

  const root = document.createElement('div');
  root.className = 'image-lightbox';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');

  const img = document.createElement('img');
  img.className = 'image-lightbox-img';
  img.referrerPolicy = 'no-referrer';
  img.alt = '';

  const makeButton = (cls, text, label) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `image-lightbox-btn ${cls}`;
    b.textContent = text;
    if (label) b.setAttribute('aria-label', label);
    return b;
  };
  const closeBtn = makeButton('image-lightbox-close', '✕', closeLabel);
  const prevBtn = makeButton('image-lightbox-prev', '‹');
  const nextBtn = makeButton('image-lightbox-next', '›');
  prevBtn.hidden = nextBtn.hidden = urls.length < 2;
  root.append(img, closeBtn, prevBtn, nextBtn);

  function show(i) {
    index = (i + urls.length) % urls.length;
    img.src = urls[index];
  }
  function close() {
    document.removeEventListener('keydown', onKey, true);
    root.remove();
  }
  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (urls.length > 1 && e.key === 'ArrowLeft') {
      show(index - 1);
    } else if (urls.length > 1 && e.key === 'ArrowRight') {
      show(index + 1);
    }
  }

  root.addEventListener('click', (e) => {
    if (e.target === img) return;
    if (e.target === prevBtn) show(index - 1);
    else if (e.target === nextBtn) show(index + 1);
    else close();
  });
  document.addEventListener('keydown', onKey, true);
  show(index);
  document.body.appendChild(root);
  closeBtn.focus();
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Appends text into targetEl, replacing Bilibili `[token]` emotes with `<img>` tags safely.
 */
function appendRichCommentText(targetEl, text, emotes) {
  const raw = String(text || '');
  if (!raw || !emotes || typeof emotes !== 'object') {
    if (raw) targetEl.appendChild(document.createTextNode(raw));
    return;
  }

  const tokens = Object.keys(emotes)
    .filter((token) => token && /^https:\/\//i.test(emotes[token]?.url || ''))
    .sort((a, b) => b.length - a.length);
  if (tokens.length === 0) {
    targetEl.appendChild(document.createTextNode(raw));
    return;
  }

  const re = new RegExp(tokens.map(escapeRegExp).join('|'), 'g');
  let lastIndex = 0;
  let match;
  while ((match = re.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      targetEl.appendChild(document.createTextNode(raw.slice(lastIndex, match.index)));
    }
    const token = match[0];
    const info = emotes[token];
    const img = document.createElement('img');
    img.className = `comment-emote ${Number(info.size) === 2 ? 'comment-emote-lg' : 'comment-emote-sm'}`;
    img.src = info.url;
    img.alt = token;
    img.title = info.title || token;
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    targetEl.appendChild(img);
    lastIndex = re.lastIndex;
  }

  if (lastIndex < raw.length) {
    targetEl.appendChild(document.createTextNode(raw.slice(lastIndex)));
  }
}

function renderCommentText(targetEl, text, emotes) {
  const raw = String(text || '');
  const hasValidEmote =
    emotes &&
    typeof emotes === 'object' &&
    Object.keys(emotes).some((token) => token && raw.includes(token) && /^https:\/\//i.test(emotes[token]?.url || ''));

  if (!hasValidEmote) {
    targetEl.textContent = raw;
    return;
  }

  targetEl.textContent = '';
  appendRichCommentText(targetEl, raw, emotes);
}

/**
 * Manages the comment list UI and sub-reply expansion.
 */
export function createCommentsController({
  elements,
  state,
  formatCount,
  formatUnixTime,
  t = defaultTranslate,
}) {
  let lastStatusKey = '';

  function createCommentElement(item, { sessionId, isSubReply = false } = {}) {
    const row = document.createElement('div');
    row.className = isSubReply ? 'sub-reply-item' : 'comment-item';

    const avatar = document.createElement('img');
    avatar.className = 'comment-avatar';
    avatar.referrerPolicy = 'no-referrer';
    avatar.loading = 'lazy';
    avatar.alt = '';
    avatar.src = item.author?.avatarUrl || '';

    const body = document.createElement('div');
    body.className = 'comment-body';

    const authorRow = document.createElement('div');
    authorRow.className = 'comment-author-row';

    const author = document.createElement('span');
    author.className = 'comment-author';
    author.textContent = item.author?.name || 'BiliBili';
    authorRow.appendChild(author);

    if (item.author?.level > 0) {
      const lvl = document.createElement('span');
      lvl.className = 'comment-level';
      lvl.textContent = `LV${item.author.level}`;
      authorRow.appendChild(lvl);
    }
    if (item.isTop) {
      const topBadge = document.createElement('span');
      topBadge.className = 'comment-badge comment-badge-top';
      topBadge.textContent = t('comments.badgeTop');
      authorRow.appendChild(topBadge);
    }
    if (item.isHeartedByUploader) {
      const heartBadge = document.createElement('span');
      heartBadge.className = 'comment-badge comment-badge-heart';
      heartBadge.textContent = t('comments.badgeHeart');
      authorRow.appendChild(heartBadge);
    }

    const textEl = document.createElement('p');
    textEl.className = 'comment-text';
    renderCommentText(textEl, item.text, item.emotes);

    const originalEl = document.createElement('div');
    originalEl.className = 'comment-translation hidden';

    body.append(authorRow, textEl, originalEl);

    if (Array.isArray(item.pictures) && item.pictures.length > 0) {
      const pics = document.createElement('div');
      pics.className = 'comment-pictures';
      const pictureSources = item.pictures.map((p) => p.src);
      item.pictures.forEach((pic, picIndex) => {
        const link = document.createElement('a');
        link.href = pic.src;
        link.target = '_blank';
        link.rel = 'noreferrer';
        // A plain click opens the picture in the page; modified clicks keep the normal link behaviour.
        link.addEventListener('click', (e) => {
          if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          openImageLightbox(pictureSources, picIndex, t('common.close'));
        });
        const img = document.createElement('img');
        img.referrerPolicy = 'no-referrer';
        img.loading = 'lazy';
        img.src = pic.src;
        img.alt = '';
        link.appendChild(img);
        pics.appendChild(link);
      });
      body.appendChild(pics);
    }

    const metaRow = document.createElement('div');
    metaRow.className = 'comment-meta-row';

    const timeSpan = document.createElement('span');
    timeSpan.textContent = formatUnixTime(item.ctime);
    const likeSpan = document.createElement('span');
    likeSpan.textContent = `👍 ${formatCount(item.likeCount)}`;
    metaRow.append(timeSpan, likeSpan);

    const originalText = item.originalText || '';
    if (item.hasOfficialTranslation && originalText && originalText !== item.text) {
      const toggleOrigBtn = document.createElement('button');
      toggleOrigBtn.type = 'button';
      toggleOrigBtn.className = 'btn-link';
      toggleOrigBtn.textContent = t('comments.viewOriginal');
      toggleOrigBtn.addEventListener('click', () => {
        const isHidden = originalEl.classList.contains('hidden');
        if (isHidden) {
          originalEl.textContent = '';
          const template = t('comments.originalPrefix', { text: '\u0000' });
          const [prefix, suffix] = template.split('\u0000');
          if (prefix) originalEl.appendChild(document.createTextNode(prefix));
          appendRichCommentText(originalEl, originalText, item.emotes);
          if (suffix) originalEl.appendChild(document.createTextNode(suffix));
          originalEl.classList.remove('hidden');
          toggleOrigBtn.textContent = t('comments.hideOriginal');
        } else {
          originalEl.classList.add('hidden');
          toggleOrigBtn.textContent = t('comments.viewOriginal');
        }
      });
      metaRow.appendChild(toggleOrigBtn);
    }

    let repliesBox = null;
    if (!isSubReply && item.hasReplies) {
      const toggleRepliesBtn = document.createElement('button');
      toggleRepliesBtn.type = 'button';
      toggleRepliesBtn.className = 'btn-link';
      toggleRepliesBtn.textContent = t('comments.viewReplies', { count: item.replyCount });

      let loadedPn = 0;
      let expanded = false;
      toggleRepliesBtn.addEventListener('click', async () => {
        if (expanded && repliesBox) {
          expanded = false;
          repliesBox.classList.add('hidden');
          toggleRepliesBtn.textContent = t('comments.viewReplies', { count: item.replyCount });
          return;
        }
        expanded = true;
        if (repliesBox && loadedPn > 0) {
          repliesBox.classList.remove('hidden');
          toggleRepliesBtn.textContent = t('comments.hideReplies');
          return;
        }
        if (!repliesBox) {
          repliesBox = document.createElement('div');
          repliesBox.className = 'sub-replies-box';
          body.appendChild(repliesBox);
        }
        await loadSubReplies({
          sessionId,
          root: item.rpid,
          pn: 1,
          container: repliesBox,
          onLoaded: (nextPn) => {
            loadedPn = nextPn;
            toggleRepliesBtn.textContent = t('comments.hideReplies');
          },
        });
      });
      metaRow.appendChild(toggleRepliesBtn);
    }

    body.appendChild(metaRow);
    row.append(avatar, body);
    return row;
  }

  async function loadSubReplies({ sessionId, root, pn, container, onLoaded }) {
    const existingAction = container.querySelector('.sub-reply-actions');
    if (existingAction) existingAction.remove();

    const loadingHint = document.createElement('div');
    loadingHint.className = 'comments-status';
    loadingHint.textContent = t('comments.loadingReplies');
    container.appendChild(loadingHint);

    try {
      const res = await fetch(
        `/api/comment-replies?session=${encodeURIComponent(sessionId)}&root=${encodeURIComponent(root)}&pn=${pn}&lang=${encodeURIComponent(state.siteLang)}`
      );
      const json = await res.json();
      loadingHint.remove();
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      for (const sub of json.items) {
        const subEl = createCommentElement(sub, { sessionId, isSubReply: true });
        container.appendChild(subEl);
      }
      if (json.hasMore) {
        const actions = document.createElement('div');
        actions.className = 'sub-reply-actions';
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'btn-link';
        moreBtn.textContent = t('comments.loadRepliesMore');
        moreBtn.addEventListener('click', () =>
          loadSubReplies({ sessionId, root, pn: pn + 1, container, onLoaded })
        );
        actions.appendChild(moreBtn);
        container.appendChild(actions);
      }
      onLoaded?.(pn);
    } catch (err) {
      loadingHint.textContent = t('comments.repliesLoadFailed', { error: err.message });
    }
  }

  async function loadComments(sessionId, { sort = state.commentSort, append = false } = {}) {
    state.commentSort = sort;
    for (const tab of elements.commentSortTabs) {
      const isActive = tab.dataset.commentSort === sort;
      tab.classList.toggle('active', isActive);
      tab.setAttribute('aria-selected', String(isActive));
    }

    elements.commentsError.classList.add('hidden');
    elements.commentsLoadMoreBtn.disabled = true;
    if (!append) {
      elements.commentsList.innerHTML = '';
      state.commentNextOffset = '';
      state.commentIsEnd = false;
      elements.commentsLoadMoreBtn.classList.add('hidden');
    }
    lastStatusKey = 'comments.loading';
    elements.commentsStatusText.textContent = t(lastStatusKey);

    try {
      const query = new URLSearchParams({
        session: sessionId,
        sort,
        lang: state.siteLang,
      });
      if (append && state.commentNextOffset) {
        query.set('offset', state.commentNextOffset);
      }
      const res = await fetch(`/api/comments?${query.toString()}`);
      if (res.status === 404) {
        lastStatusKey = 'comments.restartRequired';
        elements.commentsStatusText.textContent = t(lastStatusKey);
        return;
      }
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      if (!state.data || state.data.sessionId !== sessionId) return;

      if (!append && json.totalCount > 0) {
        elements.commentsTotalCount.textContent = formatCount(json.totalCount);
      } else if (!append) {
        elements.commentsTotalCount.textContent = String(json.items.length);
      }

      for (const item of json.items) {
        const el = createCommentElement(item, { sessionId });
        elements.commentsList.appendChild(el);
      }

      state.commentNextOffset = json.nextOffset || '';
      state.commentIsEnd = Boolean(json.isEnd || !state.commentNextOffset);
      if (!state.commentIsEnd) {
        elements.commentsLoadMoreBtn.classList.remove('hidden');
        elements.commentsLoadMoreBtn.disabled = false;
        lastStatusKey = '';
        elements.commentsStatusText.textContent = '';
      } else {
        elements.commentsLoadMoreBtn.classList.add('hidden');
        lastStatusKey = elements.commentsList.children.length > 0 ? 'comments.allLoaded' : 'comments.empty';
        elements.commentsStatusText.textContent = t(lastStatusKey);
      }
    } catch (err) {
      elements.commentsError.textContent = t('comments.loadFailed', { error: err.message });
      elements.commentsError.classList.remove('hidden');
      lastStatusKey = '';
      elements.commentsStatusText.textContent = '';
      if (append && !state.commentIsEnd) {
        elements.commentsLoadMoreBtn.disabled = false;
      }
    }
  }

  function resetComments() {
    elements.commentsList.innerHTML = '';
    elements.commentsTotalCount.textContent = '0';
    lastStatusKey = '';
  }

  function refreshI18n() {
    if (lastStatusKey && elements.commentsStatusText) {
      elements.commentsStatusText.textContent = t(lastStatusKey);
    }
  }

  for (const tab of elements.commentSortTabs) {
    tab.addEventListener('click', () => {
      if (!state.data) return;
      const sort = tab.dataset.commentSort === 'newest' ? 'newest' : 'top';
      if (sort === state.commentSort && elements.commentsList.children.length > 0) return;
      loadComments(state.data.sessionId, { sort, append: false });
    });
  }

  elements.commentsLoadMoreBtn.addEventListener('click', () => {
    if (!state.data || state.commentIsEnd) return;
    loadComments(state.data.sessionId, { sort: state.commentSort, append: true });
  });

  return {
    loadComments,
    resetComments,
    refreshI18n,
  };
}
