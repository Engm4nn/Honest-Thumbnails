// Runs on youtube.com. Finds thumbnails, asks the worker about the ones on screen, draws badges.
//
// Two things can be known about a thumbnail, and they are kept apart throughout:
//   - `detected`: OpenAI's watermark check came back positive. Drawn as "Verified AI".
//   - `score`:    how AI-made Gemini judged the image to look, 0-100. A high score is drawn as
//                 "Likely AI"; every score also decides which thumbnail is checked first.
// The queues live here, not in the worker, because Chrome may stop the worker at any moment.
(() => {
  'use strict';

  const L = globalThis.HonestThumbnails;
  if (!L) return;

  const MIN_WIDTH = 120; // ignore chapter previews and other tiny copies
  const COMPACT_BELOW = 160; // narrow thumbnails get the short badge
  const DWELL_MS = 500; // a thumbnail must stay on screen this long before anything is sent for it
  const MAX_FAILURES = 2; // soft failures per video per page view
  const REASK_MS = 5000; // paused with no end time (no key, switched off), or after an error
  const MAX_HOLD_MS = 30000; // never sleep longer on a pause: the user may have changed settings
  const SCORE_SETTLE_MS = 1500; // ask for scores once no new thumbnail has turned up for this long
  const ORDER_WAIT_MAX_MS = 10000; // the longest a check waits for scores to order the queue by
  const SCORE_REASK_MAX_MS = 60000;
  const RECONCILE_MS = 200;
  const BADGE_CLASS = 'ht-badge';
  // Anything that links to or sits inside a Short.
  const SHORTS_SELECTOR = [
    'a[href^="/shorts/"]',
    'a[href*="youtube.com/shorts/"]',
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
    'ytd-reel-item-renderer',
    'ytd-rich-shelf-renderer[is-shorts]',
    'ytd-reel-shelf-renderer',
  ].join(',');

  const BADGES = {
    verified: {
      full: '✓ Verified AI',
      short: '✓ AI',
      label: 'Verified AI: OpenAI’s watermark was found in this thumbnail.',
    },
    likely: {
      full: 'Likely AI',
      short: 'AI?',
      label: 'Likely AI: Gemini estimates this thumbnail may be AI-generated. It can be wrong.',
    },
  };

  /**
   * id -> {
   *   check: 'new' | 'looking' | 'unchecked' | 'checked' | 'failed',   the watermark check
   *   detected, model, failures,
   *   scoring: 'none' | 'asked' | 'done',                         the Gemini score
   *   score,                                                      number, or undefined
   * }
   */
  const videos = new Map();
  /** img -> video id it currently shows */
  const tracked = new Map();
  /** img -> its badge element */
  const badges = new Map();
  /** img -> performance.now() when it came on screen */
  const visibleSince = new Map();

  let dead = false;
  let reconcileTimer = 0;
  let lookupBusy = false;
  let lookupTimer = 0;

  // The check queue.
  let checking = false;
  let checkHoldUntil = 0;
  let checkTimer = 0;
  let served = 0; // checks answered by the API since this page was loaded
  let orderWaitSince = 0;

  // The score queue. `scoringOn` and `likelyAt` come from the worker with its replies.
  let scoringOn = false;
  let likelyAt = L.DEFAULTS.likelyAt;
  let scoresKnown = false; // has any video been given a score or been asked about?
  let scoreBusy = false;
  let scoreHoldUntil = 0;
  let scoreTimer = 0;

  function alive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (error) {
      return false;
    }
  }

  // Rejects when the worker was stopped mid-request or the extension was reloaded.
  function send(message) {
    if (!alive()) {
      teardown();
      return Promise.reject(new Error('extension is gone'));
    }
    return chrome.runtime.sendMessage(message);
  }

  // The worker says, with every reply and whenever a setting or key changes, whether scores
  // may be asked for, from which score a thumbnail counts as "likely", and whether scores may be
  // shown at all (not once the Gemini key is gone).
  function noteWorkerState(state) {
    if (!state) return;
    let repaint = false;
    if (state.showScores === false && scoresKnown) {
      for (const video of videos.values()) {
        video.score = undefined;
        video.scoring = 'none';
      }
      scoresKnown = false;
      repaint = true;
    }
    if (typeof state.likelyAt === 'number' && state.likelyAt !== likelyAt) {
      likelyAt = state.likelyAt;
      repaint = true;
    }
    if (repaint) {
      for (const [img, id] of tracked) paint(img, id);
    }
    if (typeof state.scoring === 'boolean' && state.scoring !== scoringOn) {
      scoringOn = state.scoring;
      if (scoringOn) scheduleScores(0);
    }
  }

  // Thumbnails that are on screen and have been for DWELL_MS, each video once, with where they
  // are. `soonest` is how long until the next one that is still dwelling qualifies.
  function onScreen(wanted) {
    const now = performance.now();
    const found = new Map(); // id -> { video, top, left, since }
    let soonest = Infinity;
    for (const [img, since] of visibleSince) {
      const id = tracked.get(img);
      const video = id && videos.get(id);
      if (!video || !wanted(video)) continue;
      const age = now - since;
      if (age < DWELL_MS) {
        soonest = Math.min(soonest, DWELL_MS - age);
        continue;
      }
      if (found.has(id)) continue;
      const rect = img.getBoundingClientRect();
      found.set(id, { video, top: rect.top, left: rect.left, since });
    }
    return { found, soonest };
  }

  // ---- finding thumbnails -------------------------------------------------------------------

  const visibility = new IntersectionObserver(
    (entries) => {
      const now = performance.now();
      for (const entry of entries) {
        const shown =
          entry.isIntersecting && entry.intersectionRatio >= 0.5 && entry.boundingClientRect.width >= MIN_WIDTH;
        if (!shown) visibleSince.delete(entry.target);
        else if (!visibleSince.has(entry.target)) visibleSince.set(entry.target, now);
      }
      scheduleCheck(DWELL_MS);
      scheduleScores(DWELL_MS);
    },
    { threshold: [0, 0.5] },
  );

  // Shorts are skipped. Their thumbnail is nearly always a frame of the video, and the vertical
  // crop on screen is not the image that could be checked, so a check would mostly be wasted.
  function isShort(img) {
    return L.isShortsThumbUrl(img.src || img.currentSrc) || Boolean(img.closest(SHORTS_SELECTOR));
  }

  function track(img, id) {
    tracked.set(img, id);
    visibility.observe(img);
    if (!videos.has(id)) {
      videos.set(id, { check: 'new', detected: false, model: null, failures: 0, scoring: 'none', score: undefined });
    }
  }

  function untrack(img) {
    tracked.delete(img);
    visibleSince.delete(img);
    visibility.unobserve(img);
    removeBadge(img);
  }

  // One pass over every <img> on the page. Matching on the image address instead of YouTube's
  // component names keeps this working when the layout changes, and handles nodes YouTube
  // reuses for another video.
  function reconcile() {
    reconcileTimer = 0;
    if (dead) return;
    if (!alive()) {
      teardown();
      return;
    }

    const seen = new Set();
    for (const img of document.images) {
      const id = L.videoIdFromThumbUrl(img.src || img.currentSrc);
      if (!id) continue;
      // Asked on every pass, not just the first: the link that marks a Short can arrive after
      // the image does, and then an image already tracked has to be dropped again.
      if (isShort(img)) continue;
      seen.add(img);
      if (tracked.get(img) === id) continue;
      if (tracked.has(img)) untrack(img);
      track(img, id);
    }
    for (const img of [...tracked.keys()]) {
      if (!seen.has(img)) untrack(img);
    }

    for (const [img, id] of tracked) paint(img, id);

    // A badge we no longer account for (YouTube cloned or moved a node) must not linger.
    const ours = new Set(badges.values());
    for (const stray of [...document.getElementsByClassName(BADGE_CLASS)]) {
      if (!ours.has(stray)) stray.remove();
    }

    requestLookup();
    scheduleCheck(0);
    scheduleScores(0);
  }

  function scheduleReconcile() {
    if (dead || reconcileTimer) return;
    reconcileTimer = setTimeout(reconcile, RECONCILE_MS);
  }

  // ---- badges -------------------------------------------------------------------------------

  // The element the badge is attached to. Preferably the nearest ancestor YouTube has already
  // positioned and that frames the image, because then nothing of YouTube's is restyled. No
  // badge at all is better than one that moves the page around.
  function hostFor(img) {
    const box = img.getBoundingClientRect();
    let element = img.parentElement;
    for (let depth = 0; element && depth < 4; depth += 1, element = element.parentElement) {
      if (getComputedStyle(element).position === 'static') continue;
      const rect = element.getBoundingClientRect();
      const frames =
        rect.left <= box.left + 4 &&
        rect.top <= box.top + 4 &&
        rect.right >= box.right - 4 &&
        rect.bottom >= box.bottom - 4 &&
        rect.width <= box.width * 1.5 &&
        rect.height <= box.height * 1.5;
      if (frames) return element;
      break;
    }
    // Otherwise turn the image's own wrapper into the frame, but only when that cannot change
    // anything: wrapper and image both in normal flow, and the wrapper exactly image-sized.
    const parent = img.parentElement;
    if (!parent) return null;
    if (getComputedStyle(parent).position !== 'static' || getComputedStyle(img).position !== 'static') return null;
    const rect = parent.getBoundingClientRect();
    if (Math.abs(rect.width - box.width) > 8 || Math.abs(rect.height - box.height) > 8) return null;
    parent.classList.add('ht-host');
    return parent;
  }

  function removeBadge(img) {
    const badge = badges.get(img);
    if (!badge) return;
    if (badge.parentElement) badge.parentElement.classList.remove('ht-host');
    badge.remove();
    badges.delete(img);
  }

  // Which badge a video gets. A positive watermark check always wins; a negative one does not
  // take "likely" away, because OpenAI only recognises its own images.
  function badgeKind(video) {
    if (video.detected) return 'verified';
    return L.isLikely(video.score, likelyAt) ? 'likely' : null;
  }

  function paint(img, id) {
    const video = videos.get(id);
    const kind = video ? badgeKind(video) : null;
    if (!kind) {
      removeBadge(img);
      return;
    }
    const existing = badges.get(img);
    const compact = img.clientWidth < COMPACT_BELOW;
    if (
      existing &&
      existing.isConnected &&
      existing.dataset.htId === id &&
      existing.dataset.htKind === kind &&
      existing.parentElement &&
      existing.parentElement.contains(img)
    ) {
      existing.classList.toggle('ht-badge--compact', compact);
      return;
    }
    removeBadge(img);

    const host = hostFor(img);
    if (!host) return;

    const text = BADGES[kind];
    const badge = document.createElement('span');
    badge.className = BADGE_CLASS + ' ht-badge--' + kind;
    badge.classList.toggle('ht-badge--compact', compact);
    badge.dataset.htId = id;
    badge.dataset.htKind = kind;
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', text.label);

    const full = document.createElement('span');
    full.className = 'ht-badge__full';
    full.textContent = text.full;
    const short = document.createElement('span');
    short.className = 'ht-badge__short';
    short.textContent = text.short;
    badge.append(full, short);

    host.appendChild(badge);
    badges.set(img, badge);
  }

  function paintVideo(id) {
    for (const [img, trackedId] of tracked) {
      if (trackedId === id) paint(img, id);
    }
  }

  // ---- what is already known ----------------------------------------------------------------

  function requestLookup() {
    if (dead || lookupBusy) return;
    const ids = [];
    for (const [id, video] of videos) {
      if (video.check !== 'new') continue;
      ids.push(id);
      if (ids.length >= 100) break;
    }
    if (!ids.length) return;

    lookupBusy = true;
    for (const id of ids) videos.get(id).check = 'looking';

    send({ type: 'lookup', ids }).then(
      (reply) => {
        lookupBusy = false;
        const results = (reply && reply.results) || {};
        const scores = (reply && reply.scores) || {};
        for (const id of ids) {
          const video = videos.get(id);
          const hit = results[id];
          if (hit) {
            video.check = 'checked';
            video.detected = Boolean(hit.detected);
            video.model = hit.model || null;
          } else {
            video.check = 'unchecked';
          }
          // A remembered score, or the remembered fact that asking brought nothing.
          if (id in scores) {
            video.scoring = 'done';
            if (typeof scores[id] === 'number') video.score = scores[id];
            scoresKnown = true;
          }
          paintVideo(id);
        }
        noteWorkerState(reply);
        requestLookup();
        scheduleCheck(0);
        scheduleScores(0);
      },
      () => {
        lookupBusy = false;
        for (const id of ids) {
          if (videos.get(id).check === 'looking') videos.get(id).check = 'new';
        }
        clearTimeout(lookupTimer);
        if (!dead) lookupTimer = setTimeout(requestLookup, REASK_MS);
      },
    );
  }

  // ---- scores: one request for the thumbnails on screen -------------------------------------

  // A thumbnail still needs a score when it has never been asked about and is not verified.
  // While its lookup is under way nothing is sent: the lookup may bring the score.
  function wantsScore(video) {
    return video.scoring === 'none' && video.check !== 'new' && video.check !== 'looking' && !video.detected;
  }

  function scheduleScores(delayMs) {
    if (dead) return;
    clearTimeout(scoreTimer);
    scoreTimer = setTimeout(requestScores, Math.max(0, delayMs));
  }

  function requestScores() {
    if (dead || !scoringOn || scoreBusy) return;
    // Nothing is sent from a tab nobody is looking at.
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    if (now < scoreHoldUntil) {
      scheduleScores(scoreHoldUntil - now);
      return;
    }

    const { found, soonest } = onScreen(wantsScore);
    if (!found.size) {
      if (Number.isFinite(soonest)) scheduleScores(soonest + SCORE_SETTLE_MS);
      return;
    }

    // One request should cover the screen, not one per row as YouTube loads them. So wait until
    // thumbnails have stopped arriving, unless a full batch is already there.
    let lastArrival = 0;
    for (const entry of found.values()) lastArrival = Math.max(lastArrival, entry.since + DWELL_MS);
    const settleIn = Number.isFinite(soonest) ? soonest + SCORE_SETTLE_MS : SCORE_SETTLE_MS - (performance.now() - lastArrival);
    if (found.size < L.SCORING_BATCH && settleIn > 0) {
      scheduleScores(settleIn);
      return;
    }

    // Thumbnails waiting for a check go first: the order of that queue is what scores are
    // needed for soonest. Then top to bottom.
    const ids = [...found.entries()]
      .sort((a, b) => Number(b[1].video.check === 'unchecked') - Number(a[1].video.check === 'unchecked') || a[1].top - b[1].top)
      .slice(0, L.SCORING_BATCH)
      .map(([id]) => id);
    askForScores(ids);
  }

  // Whatever comes back, a thumbnail that has been sent is never sent again from this page.
  function askForScores(ids) {
    scoreBusy = true;
    scoresKnown = true;
    for (const id of ids) videos.get(id).scoring = 'asked';

    const settle = (reply) => {
      scoreBusy = false;
      if (dead) return;
      const status = reply && reply.status;
      const scores = (reply && reply.scores) || {};
      // 'ok' and 'error' mean the attempt is spent. 'paused' and 'off' mean nothing was sent
      // for these, so they may be asked about again later.
      const spent = status === 'ok' || status === 'error';
      for (const id of ids) {
        const video = videos.get(id);
        if (!video) continue;
        if (typeof scores[id] === 'number') {
          video.score = scores[id];
          video.scoring = 'done';
          paintVideo(id);
        } else {
          video.scoring = spent ? 'done' : 'none';
        }
      }

      const now = Date.now();
      if (status === 'off') scoringOn = false;
      if (status === 'paused') {
        const until = typeof reply.retryAt === 'number' ? reply.retryAt : now + SCORE_REASK_MAX_MS;
        scoreHoldUntil = Math.min(Math.max(until, now + 1000), now + SCORE_REASK_MAX_MS);
      } else if (reply && reply.called) {
        scoreHoldUntil = now + L.SCORING_GAP_MS; // the worker would refuse anything sooner
      }
      scheduleCheck(0);
      scheduleScores(0);
    };
    send({ type: 'score', ids }).then(settle, () => settle({ status: 'error' }));
  }

  // ---- checks: one thumbnail at a time ------------------------------------------------------

  const awaitsCheck = (video) => video.check === 'unchecked';

  // The next thumbnail to check: the one with the highest score when `byScore` (a thumbnail
  // without a score counts as the middle), and otherwise, or among equals, the top-most.
  function nextCandidate(byScore) {
    const { found, soonest } = onScreen(awaitsCheck);
    let best = null;
    let bestPriority = -Infinity;
    let bestPosition = Infinity;
    for (const [id, entry] of found) {
      const position = entry.top * 10000 + entry.left;
      const priority = byScore ? L.priorityOf(entry.video.score) : 0;
      if (priority > bestPriority || (priority === bestPriority && position < bestPosition)) {
        bestPriority = priority;
        bestPosition = position;
        best = { id, scored: typeof entry.video.score === 'number' };
      }
    }
    return { id: best ? best.id : null, scored: Boolean(best && best.scored), waitMs: soonest };
  }

  // How long the next check should wait for scores to order the queue by (0 = pick now). It
  // waits only while scores for queued thumbnails are on their way, only when nothing scored is
  // there to pick meanwhile, and never for long.
  function orderHoldOff() {
    const { found } = onScreen(awaitsCheck);
    let scored = false;
    let unscored = false;
    for (const { video } of found.values()) {
      if (typeof video.score === 'number') scored = true;
      else if (video.scoring !== 'done') unscored = true;
    }
    const coming = unscored && (scoreBusy || scoreHoldUntil - Date.now() <= L.SCORING_GAP_MS);
    if (!coming || scored) {
      orderWaitSince = 0;
      return 0;
    }
    if (!orderWaitSince) orderWaitSince = Date.now();
    return Date.now() - orderWaitSince >= ORDER_WAIT_MAX_MS ? 0 : 250;
  }

  function scheduleCheck(delayMs) {
    if (dead) return;
    clearTimeout(checkTimer);
    checkTimer = setTimeout(checkNext, Math.max(0, delayMs));
  }

  async function checkNext() {
    if (dead || checking) return;
    // Nothing is checked in a tab nobody is looking at.
    if (document.visibilityState !== 'visible') return;

    const now = Date.now();
    if (now < checkHoldUntil) {
      scheduleCheck(checkHoldUntil - now);
      return;
    }

    // With scores available, thumbnails go by score, except every fifth check, which goes top
    // to bottom so the popup can show whether the order finds more. `order` is only reported.
    let order;
    if (scoringOn) {
      const holdOff = orderHoldOff();
      if (holdOff > 0) {
        scheduleCheck(holdOff);
        return;
      }
      order = L.isControlPick(served) ? 'control' : 'byScore';
    }

    const { id, waitMs, scored } = nextCandidate(order === 'byScore');
    if (!id) {
      if (Number.isFinite(waitMs)) scheduleCheck(waitMs);
      return;
    }
    // "By score" is only claimed when a score actually decided the pick. Before the scores have
    // arrived, or with scoring paused, the pick was top to bottom after all.
    if (order === 'byScore' && !scored) order = undefined;

    checking = true;
    let reply;
    try {
      reply = await send({ type: 'check', id, order });
    } catch (error) {
      reply = { status: 'error' };
    }
    checking = false;
    if (dead) return;
    noteWorkerState(reply);

    const video = videos.get(id);
    const after = Date.now();
    if (reply && reply.status === 'ok') {
      video.check = 'checked';
      video.detected = Boolean(reply.detected);
      video.model = reply.model || null;
      paintVideo(id);
      if (reply.served) served += 1;
      const nextAt = typeof reply.nextAt === 'number' ? reply.nextAt : after + L.MIN_GAP_MS;
      checkHoldUntil = reply.cached ? after : Math.min(Math.max(nextAt, after), after + MAX_HOLD_MS);
    } else if (reply && reply.status === 'paused') {
      const until = typeof reply.retryAt === 'number' ? reply.retryAt : after + REASK_MS;
      checkHoldUntil = Math.min(Math.max(until, after + 250), after + MAX_HOLD_MS);
    } else {
      video.failures += 1;
      if (video.failures > MAX_FAILURES || (reply && reply.permanent)) video.check = 'failed';
      checkHoldUntil = after + REASK_MS;
    }
    scheduleCheck(checkHoldUntil - Date.now());
  }

  // ---- lifecycle ----------------------------------------------------------------------------

  const mutations = new MutationObserver(scheduleReconcile);

  function onVisibilityChange() {
    if (document.visibilityState !== 'visible') return;
    scheduleCheck(0);
    scheduleScores(0);
  }

  // The worker pushes its state when the user changes a setting or a key in the popup.
  function onWorkerMessage(message) {
    if (message && message.type === 'state') noteWorkerState(message);
  }

  // After the extension is reloaded or removed this script is orphaned: clean up after it.
  function teardown() {
    if (dead) return;
    dead = true;
    clearTimeout(checkTimer);
    clearTimeout(scoreTimer);
    clearTimeout(reconcileTimer);
    clearTimeout(lookupTimer);
    mutations.disconnect();
    visibility.disconnect();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.removeEventListener('yt-navigate-finish', scheduleReconcile);
    try {
      chrome.runtime.onMessage.removeListener(onWorkerMessage);
    } catch (error) {
      // The extension is already gone; there is nothing to remove the listener from.
    }
    for (const img of [...badges.keys()]) removeBadge(img);
    tracked.clear();
    visibleSince.clear();
  }

  mutations.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'srcset'],
  });
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('yt-navigate-finish', scheduleReconcile);
  chrome.runtime.onMessage.addListener(onWorkerMessage);
  reconcile();
})();
