// The toolbar popup: settings, the two keys, and what the extension is doing right now.
// It reads and writes storage directly; the worker picks changes up from storage events.
(() => {
  'use strict';

  const L = globalThis.HonestThumbnails;
  const { STORE, VERDICT_PREFIX, SCORE_PREFIX } = L;
  const LONG_WAIT_MS = 15000; // a wait between checks worth mentioning
  const $ = (id) => document.getElementById(id);
  const OPENAI_HINT = $('key-hint').textContent.trim();
  const GEMINI_HINT = $('gkey-hint').textContent.trim().replace(/\s+/g, ' ');

  let settings = L.normalizeSettings();
  let openaiKey = '';
  let geminiKey = '';
  let storedCheckRun = null;
  let storedScoringRun = null;

  // state -> [tone of the dot, text]. The text functions get (block, checkRun, now).
  const STATUS = {
    ok: ['ok', () => 'Scanning thumbnails as you browse YouTube.'],
    disabled: ['idle', () => 'Switched off. Nothing is sent anywhere.'],
    no_key: ['warn', () => 'Add an OpenAI key, a Gemini key, or both to start.'],
    gemini_only: ['ok', () => 'Scoring thumbnails with Gemini. Add an OpenAI key for “Verified AI”.'],
    auth: ['bad', () => 'OpenAI rejected this key. Remove it and save a working one.'],
    no_access: ['bad', () => 'This key’s organisation has no access to OpenAI’s Content Provenance API.'],
    no_credit: [
      'bad',
      () => 'OpenAI says this API account has no credit left. Add credit at platform.openai.com, then switch scanning off and on.',
    ],
    unexpected_response: [
      'bad',
      () => 'OpenAI answered in a format this version cannot read, so checking has stopped. Switch off and on to try again.',
    ],
    rate_limited: [
      'warn',
      (block, checkRun, now) => {
        const last = checkRun.last429 || {};
        let after = '';
        if (last.afterServed > 0) {
          after = ' after ' + last.afterServed + (last.afterServed === 1 ? ' check' : ' checks');
          if (last.overMs > 0) after += ' in ' + span(last.overMs);
        }
        // The pause may end before the slower pace allows the next check; show the later one.
        const resume = Math.max(block.retryAt, L.nextSlot({ ...checkRun, pause: null }, now));
        return 'OpenAI’s rate limit was hit' + after + '. Resuming at ' + clock(resume) + '.';
      },
    ],
    quota_empty: ['warn', (block) => 'OpenAI’s limit is used up for now. Next check at ' + clock(block.retryAt) + '.'],
    slowed: ['warn', (block) => 'Going slowly to stay under OpenAI’s limit. Next check at ' + clock(block.retryAt) + '.'],
    daily_cap: ['warn', () => 'Daily limit reached. Resumes tomorrow, or raise the limit below.'],
  };

  function span(ms) {
    if (ms < 90 * 1000) return Math.max(1, Math.round(ms / 1000)) + ' s';
    if (ms < 90 * 60 * 1000) return Math.round(ms / 60000) + ' min';
    return Math.round(ms / 3600000) + ' h';
  }

  // Seconds are only worth showing when the moment is close.
  function clock(ms) {
    const soon = ms - Date.now() < 2 * 60 * 1000;
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: soon ? '2-digit' : undefined });
  }

  // Which line of STATUS describes the checks right now.
  function checkState(block, checkRun, now) {
    if (!block) return 'ok';
    if (block.reason === 'no_key') return geminiKey ? 'gemini_only' : 'no_key';
    if (block.reason !== 'pacing') return block.reason;
    // The ordinary gap between two checks is not worth reporting; a long wait is.
    if (block.retryAt - now < LONG_WAIT_MS) return 'ok';
    const quota = L.liveQuota(checkRun, now);
    return quota && quota.remaining <= 0 ? 'quota_empty' : 'slowed';
  }

  // What has been learned about OpenAI's limit, and what OpenAI itself said, when there is
  // something to say.
  function paceNotes(state, checkRun, now) {
    const notes = [];
    const gapMs = L.gapOf(checkRun);
    if (gapMs > L.MIN_GAP_MS) notes.push('Now checking one thumbnail every ' + Math.round(gapMs / 1000) + ' s to stay under OpenAI’s limit.');
    const quota = L.liveQuota(checkRun, now);
    if (quota) {
      const of = quota.limit && quota.limit >= quota.remaining ? ' of ' + quota.limit : '';
      notes.push('OpenAI reports ' + quota.remaining + of + ' requests left.');
    }
    // The provider's own words are the most precise description of the problem there is.
    let said = '';
    if (state === 'rate_limited' || state === 'no_credit') said = (checkRun.last429 && checkRun.last429.message) || '';
    if (state === 'auth' || state === 'no_access') said = (checkRun.pause && checkRun.pause.message) || '';
    if (said) notes.push('OpenAI said: “' + said + '”');
    return notes;
  }

  // What Gemini's scoring is doing right now, and whether checking in its order finds more
  // watermarks than top to bottom does.
  function scoringText(now) {
    const scoringRun = L.rollScoringRun(storedScoringRun, now);
    const pause = scoringRun.pause;
    const said = pause && pause.message ? ' Google said: “' + pause.message + '”' : '';
    if (!settings.enabled) return 'Switched off: nothing is sent to Google.';
    if (pause && pause.reason === 'auth') return 'Google did not accept this key, so no new thumbnails are scored.' + said;
    if (pause) {
      const until = typeof pause.until === 'number' ? ' until ' + clock(pause.until) : '';
      return 'Scoring is paused' + until + '.' + said;
    }
    if (scoringRun.calls >= L.SCORING_DAILY_CALLS) {
      return 'Today’s ' + L.SCORING_DAILY_CALLS + ' requests to Gemini are used up. New “Likely AI” badges resume tomorrow.';
    }

    const { byScore, control } = scoringRun.stats;
    if (byScore.n || control.n) {
      return (
        'In Gemini’s order: watermark in ' + byScore.hits + ' of ' + byScore.n + ' checked. ' +
        'Top to bottom: ' + control.hits + ' of ' + control.n + '. ' +
        'Every fifth check goes top to bottom to keep this comparison fair.'
      );
    }
    const first = openaiKey ? ' and are checked first' : '';
    return 'Gemini scores the thumbnails you look at. High scores get “Likely AI”' + first + '.';
  }

  function render() {
    const now = Date.now();
    const checkRun = L.rollCheckRun(storedCheckRun, now);
    const block = L.blockReason(settings, Boolean(openaiKey), checkRun, now);
    const state = checkState(block, checkRun, now);

    const [tone, text] = STATUS[state] || STATUS.ok;
    $('status').dataset.tone = tone;
    $('status-text').textContent = text(block, checkRun, now);
    const notes = paceNotes(state, checkRun, now);
    $('pace').hidden = notes.length === 0;
    $('pace').textContent = notes.join(' ');

    $('enabled').checked = settings.enabled;
    $('checked').textContent = String(checkRun.checked);
    $('cap-label').textContent = 'of ' + settings.dailyCap;
    $('verified').textContent = String(checkRun.verified);

    $('key-form').hidden = Boolean(openaiKey);
    $('key-saved').hidden = !openaiKey;
    $('key-mask').textContent = L.maskKey(openaiKey);

    $('gkey-form').hidden = Boolean(geminiKey);
    $('gkey-saved').hidden = !geminiKey;
    $('gkey-mask').textContent = L.maskKey(geminiKey);
    if (geminiKey) $('scoring-text').textContent = scoringText(now);

    if (document.activeElement !== $('cap')) $('cap').value = String(settings.dailyCap);
    if (document.activeElement !== $('likely-at')) $('likely-at').value = String(settings.likelyAt);
  }

  function saveSettings(change) {
    settings = L.normalizeSettings({ ...settings, ...change });
    render();
    return chrome.storage.local.set({ [STORE.settings]: settings });
  }

  // Shows why a key was not saved, in place of the field's usual hint, for a few seconds.
  function refuse(hintId, message, usual) {
    const hint = $(hintId);
    hint.dataset.error = '1';
    hint.textContent = message;
    setTimeout(() => {
      delete hint.dataset.error;
      hint.textContent = usual;
    }, 5000);
  }

  // The typed key, or '' when the field is empty or holds something that cannot be a key.
  function typedKey(inputId) {
    const value = $(inputId).value.trim();
    if (value && !/\s/.test(value)) return value;
    $(inputId).focus();
    return '';
  }

  $('enabled').addEventListener('change', (event) => saveSettings({ enabled: event.target.checked }));

  $('cap').addEventListener('change', (event) => {
    saveSettings({ dailyCap: event.target.value });
    event.target.value = String(settings.dailyCap);
  });

  $('likely-at').addEventListener('change', (event) => {
    saveSettings({ likelyAt: event.target.value });
    event.target.value = String(settings.likelyAt);
  });

  $('key-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = typedKey('key');
    if (!value) return;
    $('key').value = '';
    // Anything saved here is sent to OpenAI, so a key of another service must not get in.
    // Google keys come in more than one format; OpenAI keys all start the same way.
    if (!/^sk-/.test(value)) {
      refuse('key-hint', 'OpenAI keys start with “sk-”. This one was not saved.', OPENAI_HINT);
      return;
    }
    openaiKey = value;
    render();
    chrome.storage.local.set({ [STORE.openaiKey]: value });
  });

  $('remove-key').addEventListener('click', () => {
    openaiKey = '';
    render();
    chrome.storage.local.remove(STORE.openaiKey);
    $('key').focus();
  });

  $('gkey-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = typedKey('gkey');
    if (!value) return;
    $('gkey').value = '';
    // An OpenAI key in this field would be sent to Google.
    if (/^sk-/.test(value)) {
      refuse('gkey-hint', 'That looks like an OpenAI key, not a Gemini key. It was not saved.', GEMINI_HINT);
      return;
    }
    geminiKey = value;
    render();
    chrome.storage.local.set({ [STORE.geminiKey]: value });
  });

  $('remove-gkey').addEventListener('click', () => {
    geminiKey = '';
    render();
    chrome.storage.local.remove(STORE.geminiKey);
    $('gkey').focus();
  });

  // Forgets every remembered verdict and score. Keys, settings and counters stay.
  $('clear').addEventListener('click', async () => {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((key) => key.startsWith(VERDICT_PREFIX) || key.startsWith(SCORE_PREFIX));
    if (keys.length) await chrome.storage.local.remove(keys);
    const button = $('clear');
    button.textContent = keys.length === 1 ? 'Cleared 1 entry' : 'Cleared ' + keys.length + ' entries';
    setTimeout(() => {
      button.textContent = 'Clear saved results';
    }, 2000);
  });

  function take(stored) {
    if (STORE.settings in stored) settings = L.normalizeSettings(stored[STORE.settings]);
    if (STORE.openaiKey in stored) openaiKey = typeof stored[STORE.openaiKey] === 'string' ? stored[STORE.openaiKey] : '';
    if (STORE.geminiKey in stored) geminiKey = typeof stored[STORE.geminiKey] === 'string' ? stored[STORE.geminiKey] : '';
    if (STORE.checkRun in stored) storedCheckRun = stored[STORE.checkRun] || null;
    if (STORE.scoringRun in stored) storedScoringRun = stored[STORE.scoringRun] || null;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const changed = {};
    for (const name of Object.values(STORE)) {
      if (changes[name]) changed[name] = changes[name].newValue;
    }
    if (!Object.keys(changed).length) return;
    take(changed);
    render();
  });

  chrome.storage.local.get(Object.values(STORE)).then((stored) => {
    take(stored);
    render();
    // A pause that ends, or midnight passing, changes the status without any storage write.
    setInterval(render, 2000);
  });
})();
