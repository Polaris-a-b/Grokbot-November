/* Grokbot — front end. Plain JS, no build step.
   All API text is inserted via textContent (never innerHTML). */
(() => {
  'use strict';

  const API_TIMEOUT_MS = 45000; // server caps its routes at ~35s; leave headroom
  const KEYS = {
    prefs: 'grokbot.prefs.v1',
    history: 'grokbot.history.v1',
    auto: 'grokbot.automate.v1',
  };
  const DEFAULT_PLACE = {
    lat: 43.6532,
    lng: -79.3832,
    label: 'Nathan Phillips Square, Toronto',
    address: 'Nathan Phillips Square, Toronto',
  };
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  const LOADING_LINES = {
    decide: [
      'Stirring the pot…',
      'Peeking in the fridge…',
      'Asking {ai} what smells good…',
      'Tasting for salt…',
      'Remembering what you had this week…',
      'Almost ready, sweetheart…',
    ],
    recipe: [
      'Fetching my recipe box…',
      'Writing it all down for you…',
      'Measuring with my heart…',
      'Double-checking the oven temp…',
    ],
    places: [
      'Calling around the neighborhood…',
      'Reading the reviews so you don\'t have to…',
      'Checking who\'s open…',
      'Finding you a good table…',
    ],
  };

  const OOPS_LINES = [
    'Oops, the pot boiled over — try again?',
    'Well, that one burned. Let me try again?',
    'The kitchen got a little smoky — one more go?',
  ];

  const SOURCE_LABELS = {
    grok: 'Grok',
    'grok-web': 'Grok (searched the web)',
    claude: 'Claude',
    'claude-web': 'Claude (searched the web)',
    themealdb: 'TheMealDB',
    google: 'Google Places',
    openstreetmap: 'OpenStreetMap',
    demo: 'the demo pantry',
  };

  // ---------- tiny helpers ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  /** el('div', {class:'x', text:'hi', attrs:{...}, on:{click}}, ...children) */
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = String(v);
      else if (k === 'on') for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
      else if (k === 'attrs') for (const [a, av] of Object.entries(v)) { if (av != null && av !== false) node.setAttribute(a, av === true ? '' : String(av)); }
      else node[k] = v;
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  const store = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode etc. */ }
    },
  };

  const str = (v, fallback = '') => (typeof v === 'string' ? v.trim() : v == null ? fallback : String(v).trim()) || fallback;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null));
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const todayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  function safeUrl(u) {
    if (typeof u !== 'string' || !u) return null;
    try {
      const parsed = new URL(u, location.href);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
    } catch { return null; }
  }

  function money(n) {
    const v = num(n);
    if (v == null) return null;
    return '$' + (Number.isInteger(v) ? v : v.toFixed(2));
  }

  function scrollIntoViewNice(node) {
    if (!node) return;
    node.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'start' });
  }

  // ---------- API ----------
  async function api(path, body, { timeout = API_TIMEOUT_MS, signal } = {}) {
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeout);
    const onOuterAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    try {
      const res = await fetch(path, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      let data = null;
      try { data = await res.json(); } catch { /* not JSON */ }
      if (!res.ok) {
        const err = new Error((data && typeof data.error === 'string' && data.error) || `The kitchen said ${res.status}.`);
        err.status = res.status;
        throw err;
      }
      if (!data || typeof data !== 'object') throw new Error('The kitchen sent back an empty plate.');
      return data;
    } catch (e) {
      if (e && e.name === 'AbortError') {
        const err = new Error(timedOut ? 'That took longer than a Sunday roast. Mind trying again?' : 'Cancelled.');
        err.aborted = !timedOut;
        err.timedOut = timedOut;
        throw err;
      }
      if (e instanceof TypeError) {
        throw new Error('I couldn\'t reach the kitchen. Is the server running?');
      }
      throw e;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
  }

  // ---------- shared UI bits ----------
  function potLoader(kind, { small = false } = {}) {
    const tpl = $('#pot-template');
    const node = tpl.content.firstElementChild.cloneNode(true);
    if (small) node.classList.add('small');
    const line = $('[data-role="line"]', node);
    const lines = (LOADING_LINES[kind] || LOADING_LINES.decide)
      .map((l) => l.replace('{ai}', aiName() || 'Mama'));
    let i = 0;
    line.textContent = lines[0];
    const iv = setInterval(() => {
      if (!node.isConnected) { clearInterval(iv); return; }
      i = (i + 1) % lines.length;
      line.textContent = lines[i];
    }, 2200);
    return node;
  }

  function oopsBox(err, onRetry, extra) {
    const box = el('div', { class: 'oops', attrs: { role: 'alert' } },
      el('span', { class: 'oops-emoji', text: '🫕', attrs: { 'aria-hidden': 'true' } }),
      el('p', { class: 'hand-note big', text: pick(OOPS_LINES) }),
      err && err.message ? el('p', { class: 'muted small', text: err.message }) : null,
      extra || null,
      onRetry ? el('button', { type: 'button', class: 'btn btn-primary', text: 'Try again', on: { click: onRetry } }) : null,
    );
    return box;
  }

  function toast(message, ms = 4200) {
    const shelf = $('#toasts');
    const t = el('div', { class: 'toast', text: message });
    shelf.append(t);
    while (shelf.children.length > 3) shelf.firstElementChild.remove();
    setTimeout(() => {
      t.classList.add('leaving');
      setTimeout(() => t.remove(), reducedMotion.matches ? 0 : 320);
    }, ms);
  }

  function setSource(source, what) {
    const s = str(source);
    if (!s) return;
    const note = $('#source-note');
    const label = SOURCE_LABELS[s.toLowerCase()];
    note.replaceChildren(
      `Last ${what} came from `,
      el('code', { text: s }),
      label && label.toLowerCase() !== s.toLowerCase() ? ` (${label})` : '',
      '.',
    );
  }

  /** A small note when the AI is up but this particular answer fell back to demo data. */
  function fallbackNote(source) {
    if (str(source).toLowerCase() !== 'demo' || !serverStatus.ai) return null;
    return el('p', { class: 'fallback-note', text: `(${aiName()} was busy — this one's from the demo pantry)` });
  }

  // ---------- weather (only when we already know where you are) ----------
  const WEATHER_TTL_MS = 20 * 60 * 1000;
  let weatherCache = null; // {key, at, promise}

  function describeWeatherCode(c) {
    if (c === 0) return 'clear skies';
    if (c === 1 || c === 2) return 'partly cloudy';
    if (c === 3) return 'overcast';
    if (c === 45 || c === 48) return 'fog';
    if (c >= 51 && c <= 57) return 'drizzle';
    if ((c >= 61 && c <= 67) || (c >= 80 && c <= 82)) return 'rain';
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return 'snow';
    if (c >= 95 && c <= 99) return 'thunderstorms';
    return '';
  }

  async function fetchWeatherText(lat, lng) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lng.toFixed(3)}&current=temperature_2m,weather_code`;
      const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) return null;
      const data = await res.json();
      const cur = data && data.current;
      const temp = cur ? num(cur.temperature_2m) : null;
      if (temp == null) return null;
      const code = num(cur.weather_code);
      const desc = code == null ? '' : describeWeatherCode(code);
      return `${Math.round(temp)}°C${desc ? `, ${desc}` : ''}`;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resolves to a short weather string, or null. Never prompts for location. */
  function getWeather() {
    const c = state.coords;
    if (!c || c.from === 'default' || !Number.isFinite(c.lat) || !Number.isFinite(c.lng)) return Promise.resolve(null);
    const key = `${c.lat.toFixed(2)},${c.lng.toFixed(2)}`;
    if (weatherCache && weatherCache.key === key && Date.now() - weatherCache.at < WEATHER_TTL_MS) return weatherCache.promise;
    const promise = fetchWeatherText(c.lat, c.lng);
    weatherCache = { key, at: Date.now(), promise };
    promise.then((w) => { if (!w && weatherCache && weatherCache.promise === promise) weatherCache = null; });
    return promise;
  }

  // ---------- state ----------
  const state = {
    dish: null,           // {name, cuisine, emoji, why, searchTerm, estCostCook, estCostOut, source}
    alternatives: [],     // [{name, cuisine, emoji}]
    exclude: [],          // session-only re-roll exclusions
    coords: null,         // {lat, lng, label?, address?, from: 'device'|'manual'|'default'}
    servings: 2,
    recipeLoadedFor: null,
    placesLoadedFor: null,
    seq: { decide: 0, recipe: 0, places: 0 },
    ctrl: { decide: null, recipe: null, places: null },
  };

  // ---------- status badge ----------
  const serverStatus = { ai: null, grok: null, places: null, model: null, grokError: null };
  const aiName = () => ({ grok: 'Grok', claude: 'Claude' })[serverStatus.ai] || null;

  async function loadStatus() {
    const badge = $('#mode-badge');
    const text = $('#mode-text');
    try {
      const s = await api('/api/status', null, { timeout: 8000 });
      serverStatus.grok = s.grok === true;
      serverStatus.ai = ['grok', 'claude'].includes(s.ai) ? s.ai : null;
      serverStatus.places = s.places === true;
      serverStatus.model = str(s.model) || null;
      serverStatus.grokError = str(s.grokError) || null;
      if (serverStatus.ai) {
        badge.dataset.mode = 'grok';
        text.textContent = `Cooking with ${aiName()}`;
        const genLabel = $('label[for="mode-generate"]');
        if (genLabel) genLabel.textContent = `${aiName()} writes a recipe`;
        if (serverStatus.model) badge.title = `Model: ${serverStatus.model}`;
      } else {
        badge.dataset.mode = 'demo';
        text.textContent = 'Demo kitchen';
        badge.title = serverStatus.grokError
          ? `Grok unavailable: ${serverStatus.grokError}`
          : 'Running on demo data — no AI key set';
      }
    } catch {
      badge.dataset.mode = 'offline';
      text.textContent = 'Kitchen\'s closed (server unreachable)';
    }
  }

  // ---------- preferences ----------
  const form = $('#prefs-form');

  function currentMeal() {
    const r = $('input[name="meal"]:checked');
    return r ? r.value : (new Date().getHours() < 15 ? 'lunch' : 'dinner');
  }

  function setMeal(meal) {
    const r = $(`#meal-${meal}`);
    if (r) r.checked = true;
    updateMealCopy();
  }

  function updateMealCopy() {
    const meal = currentMeal();
    $('#mama-note').textContent = meal === 'lunch'
      ? 'Sit down, sweetheart — I\'ve got lunch figured out.'
      : 'Sit down, sweetheart — I\'ve got dinner figured out.';
  }

  function readPrefs() {
    const budgetEl = $('input[name="budget"]:checked');
    return {
      meal: currentMeal(),
      cravings: $('#cravings').value.trim(),
      diet: $$('input[name="diet"]:checked').map((c) => c.value),
      avoid: $('#avoid').value.trim(),
      budget: budgetEl ? Number(budgetEl.value) : 2,
      timeMinutes: Number($('#time').value) || 30,
      pantry: $('#pantry').value.trim(),
    };
  }

  function savePrefs() {
    const p = readPrefs();
    delete p.meal; // meal is chosen by the clock each visit
    store.set(KEYS.prefs, p);
  }

  function updateTimeOutput() {
    const range = $('#time');
    const v = Number(range.value);
    const label = v >= 60 ? `${Math.floor(v / 60)} hr${v % 60 ? ` ${v % 60} min` : ''}` : `${v} min`;
    $('#time-out').textContent = label;
    range.setAttribute('aria-valuetext', label);
    const pct = ((v - Number(range.min)) / (Number(range.max) - Number(range.min))) * 100;
    range.style.setProperty('--fill', `${pct}%`);
  }

  function loadPrefs() {
    const p = store.get(KEYS.prefs, {}) || {};
    if (typeof p.cravings === 'string') $('#cravings').value = p.cravings;
    if (typeof p.avoid === 'string') $('#avoid').value = p.avoid;
    if (typeof p.pantry === 'string') $('#pantry').value = p.pantry;
    const diet = Array.isArray(p.diet) ? p.diet : [];
    $$('input[name="diet"]').forEach((c) => { c.checked = diet.includes(c.value); });
    const budget = [1, 2, 3, 4].includes(p.budget) ? p.budget : 2;
    $(`#budget-${budget}`).checked = true;
    const t = num(p.timeMinutes);
    $('#time').value = t != null && t >= 15 && t <= 90 ? t : 30;
    updateTimeOutput();
    setMeal(new Date().getHours() < 15 ? 'lunch' : 'dinner');
  }

  form.addEventListener('input', (e) => {
    if (e.target.id === 'time') updateTimeOutput();
    savePrefs();
  });
  form.addEventListener('change', (e) => {
    if (e.target.name === 'meal') updateMealCopy();
    savePrefs();
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    decide({ fromUser: true });
  });

  // ---------- history ----------
  function loadHistory() {
    const h = store.get(KEYS.history, []);
    return Array.isArray(h) ? h.filter((x) => x && typeof x.dish === 'string' && typeof x.date === 'string') : [];
  }

  function recentHistory() {
    const cutoff = Date.now() - WEEK_MS;
    return loadHistory().filter((h) => {
      const t = Date.parse(h.date);
      return Number.isFinite(t) && t >= cutoff;
    });
  }

  function recentDishNames() {
    return recentHistory().map((h) => h.dish);
  }

  function saveToHistory(choice, extra = {}) {
    if (!state.dish) return false;
    const now = new Date();
    const entry = {
      dish: state.dish.name,
      emoji: state.dish.emoji,
      cuisine: state.dish.cuisine,
      date: now.toISOString(),
      choice,
      ...extra,
    };
    const today = todayKey(now);
    const list = loadHistory().filter((h) => !(h.dish === entry.dish && todayKey(new Date(h.date)) === today));
    list.unshift(entry);
    store.set(KEYS.history, list.slice(0, 40));
    renderHistory();
    return true;
  }

  function renderHistory() {
    const list = $('#history-list');
    const items = recentHistory().slice(0, 14);
    list.replaceChildren(...items.map((h) => {
      const d = new Date(h.date);
      const isToday = todayKey(d) === todayKey();
      const day = isToday ? 'Today' : d.toLocaleDateString(undefined, { weekday: 'short' });
      const how = h.choice === 'out'
        ? (h.place ? `eaten out at ${h.place}` : 'eaten out')
        : 'cooked at home';
      return el('li', { class: 'history-item' },
        el('span', { class: 'history-day', text: day }),
        el('span', { class: 'history-dish' },
          h.emoji ? el('span', { text: `${h.emoji} `, attrs: { 'aria-hidden': 'true' } }) : null,
          h.dish),
        el('span', { class: 'history-how', text: (h.choice === 'out' ? '🚗 ' : '🍳 ') + how }),
      );
    }));
    $('#history-empty').hidden = items.length > 0;
    $('#history-clear').hidden = items.length === 0;
  }

  $('#history-clear').addEventListener('click', () => {
    store.set(KEYS.history, []);
    renderHistory();
    toast('Fresh tablecloth — history cleared.');
  });

  // ---------- decide ----------
  const reveal = $('#reveal');
  const decideBtn = $('#decide-btn');

  function setDecideBusy(busy) {
    decideBtn.setAttribute('aria-busy', String(busy));
    reveal.setAttribute('aria-busy', String(busy));
    $('span:last-child', decideBtn).textContent = busy ? 'Thinking…' : (state.dish ? 'Decide again' : 'Decide for me');
  }

  function normalizeDish(d) {
    const name = str(d && d.name);
    if (!name) return null;
    return {
      name,
      cuisine: str(d.cuisine),
      emoji: str(d.emoji, '🍽️'),
      why: str(d.why),
      searchTerm: str(d.searchTerm, name.toLowerCase()),
      estCostCook: num(d.estCostCook),
      estCostOut: num(d.estCostOut),
    };
  }

  async function decide({ fromUser = false, auto = false } = {}) {
    const seq = ++state.seq.decide;
    if (state.ctrl.decide) state.ctrl.decide.abort();
    const ctrl = new AbortController();
    state.ctrl.decide = ctrl;

    setDecideBusy(true);
    reveal.replaceChildren(potLoader('decide'));
    hideChoices();
    if (fromUser && window.innerWidth < 960) scrollIntoViewNice(reveal);

    const prefs = readPrefs();
    const recent = Array.from(new Set([...recentDishNames(), ...state.exclude])).slice(0, 25);

    try {
      // only if a location is already known from the Eat-out flow; never prompts
      const weather = await getWeather();
      if (seq !== state.seq.decide) return null;
      const body = { ...prefs, recent };
      if (weather) body.weather = weather;
      const data = await api('/api/decide', body, { signal: ctrl.signal });
      if (seq !== state.seq.decide) return null;
      const dish = normalizeDish(data.dish);
      if (!dish) throw new Error('Grokbot came back without a dish name.');
      dish.source = str(data.source) || null;
      state.dish = dish;
      state.alternatives = (Array.isArray(data.alternatives) ? data.alternatives : [])
        .map((a) => ({ name: str(a && a.name), cuisine: str(a && a.cuisine), emoji: str(a && a.emoji, '🍽️') }))
        .filter((a) => a.name && a.name.toLowerCase() !== dish.name.toLowerCase())
        .slice(0, 2);
      setSource(data.source, 'dish');
      renderDish({ focus: fromUser && !auto });
      return dish;
    } catch (err) {
      if (seq !== state.seq.decide || err.aborted) return null;
      reveal.replaceChildren(oopsBox(err, () => decide({ fromUser: true })));
      return null;
    } finally {
      if (seq === state.seq.decide) {
        state.ctrl.decide = null;
        setDecideBusy(false);
      }
    }
  }

  function renderDish({ focus = false } = {}) {
    const d = state.dish;
    if (!d) return;
    const meal = currentMeal();
    const kicker = meal === 'lunch' ? 'For lunch today, you\'re having…' : 'Tonight, you\'re having…';

    const costs = [];
    const cook = money(d.estCostCook);
    const out = money(d.estCostOut);
    if (cook) costs.push(el('span', { class: 'cost' }, el('span', { attrs: { 'aria-hidden': 'true' }, text: '🍳' }), 'Cook it for about ', el('strong', { text: cook }), ' a serving'));
    if (out) costs.push(el('span', { class: 'cost' }, el('span', { attrs: { 'aria-hidden': 'true' }, text: '🚗' }), 'Eat out for about ', el('strong', { text: out }), ' each, tip in'));

    const title = el('h2', { class: 'dish-name', id: 'dish-name', text: d.name, attrs: { tabindex: '-1' } });

    const altButtons = state.alternatives.map((a, idx) =>
      el('button', {
        type: 'button',
        class: 'alt-chip',
        attrs: { 'aria-label': `Switch to ${a.name}${a.cuisine ? ` (${a.cuisine})` : ''}` },
        on: { click: () => swapToAlternative(idx) },
      }, el('span', { text: a.emoji, attrs: { 'aria-hidden': 'true' } }), a.name));

    const card = el('article', { class: 'dish-card', attrs: { 'aria-labelledby': 'dish-name' } },
      el('div', { class: 'dish-top' },
        el('div', { class: 'dish-plate', attrs: { 'aria-hidden': 'true' } }, el('span', { class: 'dish-emoji', text: d.emoji })),
        el('div', {},
          el('p', { class: 'dish-kicker', text: kicker }),
          title,
          d.cuisine ? el('span', { class: 'cuisine-tag', text: d.cuisine }) : null,
        ),
      ),
      d.why ? el('p', { class: 'dish-why', text: d.why }) : null,
      // costs are null after swapping to an alternative — then no cost row at all
      costs.length ? el('div', { class: 'costs' }, costs) : null,
      fallbackNote(d.source),
      el('div', { class: 'alts-row' },
        altButtons.length ? el('span', { class: 'alts-label', text: 'Or maybe…' }) : null,
        altButtons,
        el('button', {
          type: 'button',
          class: 'btn btn-ghost reroll',
          on: { click: reroll },
        }, el('span', { text: '🎲', attrs: { 'aria-hidden': 'true' } }), 'Something else'),
      ),
    );

    reveal.replaceChildren(card);
    showChoices();
    if (focus) {
      title.focus({ preventScroll: true });
    }
  }

  function swapToAlternative(idx) {
    const alt = state.alternatives[idx];
    if (!alt || !state.dish) return;
    const prev = state.dish;
    state.dish = {
      ...prev,
      name: alt.name,
      cuisine: alt.cuisine,
      emoji: alt.emoji,
      why: `Alright, alright — ${alt.name} it is.`,
      searchTerm: alt.name.toLowerCase(),
      // the estimates belonged to the previous dish; alternatives come without any,
      // unless this is the original pick being swapped back in
      estCostCook: alt.estCostCook ?? null,
      estCostOut: alt.estCostOut ?? null,
    };
    // the old pick becomes an alternative, so you can change your mind back
    state.alternatives[idx] = {
      name: prev.name, cuisine: prev.cuisine, emoji: prev.emoji,
      estCostCook: prev.estCostCook ?? null, estCostOut: prev.estCostOut ?? null,
    };
    renderDish({ focus: true });
  }

  function reroll() {
    if (state.dish && !state.exclude.includes(state.dish.name)) state.exclude.push(state.dish.name);
    decide({ fromUser: true });
  }

  // ---------- choices ----------
  const chooseCook = $('#choose-cook');
  const chooseOut = $('#choose-out');
  const cookPanel = $('#cook-panel');
  const outPanel = $('#out-panel');

  function showChoices() {
    $('#choices').hidden = false;
    // a new dish means old recipe / restaurants are stale
    state.recipeLoadedFor = null;
    state.placesLoadedFor = null;
    $('#recipe-out').replaceChildren();
    $('#restaurants-out').replaceChildren();
    openPanel(null);
  }

  function hideChoices() {
    $('#choices').hidden = true;
    openPanel(null);
    state.seq.recipe++; state.seq.places++;
    if (state.ctrl.recipe) state.ctrl.recipe.abort();
    if (state.ctrl.places) state.ctrl.places.abort();
  }

  function openPanel(which) {
    cookPanel.hidden = which !== 'cook';
    outPanel.hidden = which !== 'out';
    chooseCook.setAttribute('aria-expanded', String(which === 'cook'));
    chooseOut.setAttribute('aria-expanded', String(which === 'out'));
  }

  chooseCook.addEventListener('click', () => {
    if (!state.dish) return;
    openPanel('cook');
    scrollIntoViewNice(cookPanel);
    if (state.recipeLoadedFor !== state.dish.name) fetchRecipe();
  });

  chooseOut.addEventListener('click', () => {
    if (!state.dish) return;
    openPanel('out');
    scrollIntoViewNice(outPanel);
    if (state.placesLoadedFor !== state.dish.name) startEatOut();
  });

  // ---------- cook it ----------
  const servingsOut = $('#servings');
  function setServings(n) {
    state.servings = Math.max(1, Math.min(12, n));
    servingsOut.textContent = String(state.servings);
    $('#serv-minus').disabled = state.servings <= 1;
    $('#serv-plus').disabled = state.servings >= 12;
  }
  $('#serv-minus').addEventListener('click', () => setServings(state.servings - 1));
  $('#serv-plus').addEventListener('click', () => setServings(state.servings + 1));
  $('#recipe-btn').addEventListener('click', () => fetchRecipe());
  $$('input[name="recipe-mode"]').forEach((r) => r.addEventListener('change', () => { $('#recipe-btn').textContent = 'Write it down'; }));

  async function fetchRecipe() {
    if (!state.dish) return;
    const out = $('#recipe-out');
    const btn = $('#recipe-btn');
    const seq = ++state.seq.recipe;
    if (state.ctrl.recipe) state.ctrl.recipe.abort();
    const ctrl = new AbortController();
    state.ctrl.recipe = ctrl;

    const prefs = readPrefs();
    const modeEl = $('input[name="recipe-mode"]:checked');
    const body = {
      dish: state.dish.name,
      mode: modeEl ? modeEl.value : 'generate',
      diet: prefs.diet,
      timeMinutes: prefs.timeMinutes,
      pantry: prefs.pantry,
      servings: state.servings,
    };
    const dishAtStart = state.dish.name;

    btn.disabled = true;
    out.setAttribute('aria-busy', 'true');
    out.replaceChildren(potLoader('recipe', { small: true }));
    try {
      const data = await api('/api/recipe', body, { signal: ctrl.signal });
      if (seq !== state.seq.recipe) return;
      if (!data.recipe || typeof data.recipe !== 'object') throw new Error('The recipe card came back blank.');
      out.replaceChildren(...[fallbackNote(data.source), renderRecipe(data.recipe, dishAtStart)].filter(Boolean));
      state.recipeLoadedFor = dishAtStart;
      btn.textContent = 'Write me another';
      setSource(data.source, 'recipe');
    } catch (err) {
      if (seq !== state.seq.recipe || err.aborted) return;
      out.replaceChildren(oopsBox(err, () => fetchRecipe()));
    } finally {
      if (seq === state.seq.recipe) {
        btn.disabled = false;
        out.setAttribute('aria-busy', 'false');
        state.ctrl.recipe = null;
      }
    }
  }

  let recipeUid = 0;
  function renderRecipe(r, dishName) {
    const uid = ++recipeUid;
    const title = str(r.title, dishName);
    const servings = num(r.servings);
    const time = num(r.timeMinutes);
    const image = safeUrl(r.image);
    const source = safeUrl(r.sourceUrl);
    const ingredients = Array.isArray(r.ingredients) ? r.ingredients : [];
    const steps = Array.isArray(r.steps) ? r.steps.map((s) => str(s)).filter(Boolean) : [];
    const tips = Array.isArray(r.tips) ? r.tips.map((s) => str(s)).filter(Boolean) : [];

    const meta = el('p', { class: 'recipe-meta' },
      time != null ? el('span', {}, el('span', { text: '⏲ ', attrs: { 'aria-hidden': 'true' } }), `${time} min`) : null,
      servings != null ? el('span', {}, el('span', { text: '🍽 ', attrs: { 'aria-hidden': 'true' } }), `Serves ${servings}`) : null,
      ingredients.length ? el('span', {}, el('span', { text: '🧺 ', attrs: { 'aria-hidden': 'true' } }), `${ingredients.length} ingredients`) : null,
    );

    const ingList = el('ul', { class: 'ingredients' }, ingredients.map((ing, i) => {
      const item = typeof ing === 'string' ? ing : str(ing && ing.item);
      const qty = typeof ing === 'object' && ing ? str(ing.qty) : '';
      if (!item) return null;
      const id = `ing-${uid}-${i}`;
      return el('li', {},
        el('label', { attrs: { for: id } },
          el('input', { type: 'checkbox', id }),
          el('span', {}, qty ? el('span', { class: 'qty', text: `${qty} ` }) : null, item),
        ));
    }));

    const cookBtn = el('button', { type: 'button', class: 'btn btn-primary' },
      el('span', { text: '🍳', attrs: { 'aria-hidden': 'true' } }), 'We\'re cooking this!');
    cookBtn.addEventListener('click', () => {
      if (saveToHistory('cook')) {
        cookBtn.disabled = true;
        cookBtn.replaceChildren('On the table ✓');
        toast(`Wonderful. ${dishName} it is — I'll remember that.`);
      }
    });

    const img = image ? el('img', { class: 'recipe-img', src: image, alt: `Photo of ${title}`, loading: 'lazy' }) : null;
    if (img) img.addEventListener('error', () => img.remove());

    return el('article', { class: 'recipe-card', attrs: { 'aria-labelledby': `recipe-title-${uid}` } },
      el('h3', { class: 'recipe-title', id: `recipe-title-${uid}`, text: title }),
      meta,
      img,
      ingList.childElementCount ? el('h4', { text: 'You\'ll need' }) : null,
      ingList.childElementCount ? ingList : null,
      steps.length ? el('h4', { text: 'How to make it' }) : null,
      steps.length ? el('ol', { class: 'steps' }, steps.map((s) => el('li', { text: s }))) : null,
      tips.length ? el('h4', { text: 'A few tips from me' }) : null,
      tips.length ? el('ul', { class: 'tips' }, tips.map((t) => el('li', { text: t }))) : null,
      el('div', { class: 'recipe-actions' },
        cookBtn,
        source ? el('a', { class: 'source-link', href: source, target: '_blank', rel: 'noopener noreferrer', text: 'See the original recipe ↗' }) : null,
      ),
    );
  }

  // ---------- eat out ----------
  const locLine = $('#location-line');
  const locForm = $('#loc-form');
  const addressInput = $('#address');

  function getDeviceLocation() {
    return new Promise((resolve) => {
      if (!('geolocation' in navigator)) { resolve({ error: 'unavailable' }); return; }
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      // belt and braces: some browsers never call back if the prompt is ignored
      const guard = setTimeout(() => finish({ error: 'timeout' }), 15000);
      navigator.geolocation.getCurrentPosition(
        (pos) => { clearTimeout(guard); finish({ lat: pos.coords.latitude, lng: pos.coords.longitude }); },
        (err) => { clearTimeout(guard); finish({ error: err && err.code === 1 ? 'denied' : 'unavailable' }); },
        { enableHighAccuracy: false, timeout: 12000, maximumAge: 10 * 60 * 1000 },
      );
    });
  }

  async function lookupAddress(address) {
    const data = await api('/api/geocode', { address }, { timeout: 15000 });
    if (!data || !Number.isFinite(data.lat) || !Number.isFinite(data.lng)) {
      throw new Error('I couldn\'t place that address on the map.');
    }
    return data;
  }

  async function labelCoords(lat, lng) {
    try {
      const data = await api('/api/geocode', { lat, lng }, { timeout: 12000 });
      return {
        lat, lng,
        label: str(data.label) || 'you',
        address: str(data.address) || addressInput.value || '',
      };
    } catch {
      return { lat, lng, label: 'you', address: '' };
    }
  }

  function setAddressField(place) {
    if (!place) return;
    addressInput.value = str(place.address) || str(place.label) || addressInput.value;
  }

  function renderLocationLine() {
    const c = state.coords;
    if (!c) { locLine.textContent = 'Asking where you are…'; return; }
    const changeBtn = el('button', {
      type: 'button', class: 'link-btn', text: locForm.hidden ? 'Change' : 'Hide',
      on: { click: () => { locForm.hidden = !locForm.hidden; renderLocationLine(); if (!locForm.hidden) addressInput.focus(); } },
      attrs: { 'aria-expanded': String(!locForm.hidden), 'aria-controls': 'loc-form' },
    });
    const label = str(c.label);
    const where = c.from === 'device'
      ? (label && label !== 'you' ? `Looking near you (${label}).` : 'Looking near you (from your device).')
      : c.from === 'manual'
        ? `Looking near ${label || 'that address'}.`
        : `Looking near ${label || 'downtown Toronto'} (the default spot).`;
    locLine.replaceChildren(el('span', { text: '📍', attrs: { 'aria-hidden': 'true' } }), where, changeBtn);
  }

  let locating = false;
  async function startEatOut() {
    if (locating) return;
    if (!state.coords) {
      locating = true;
      locLine.textContent = 'Asking where you are… (your browser may pop up a question)';
      const out = $('#restaurants-out');
      out.replaceChildren(potLoader('places', { small: true }));
      const res = await getDeviceLocation();
      if (res.error) {
        state.coords = { ...DEFAULT_PLACE, from: 'default' };
        setAddressField(DEFAULT_PLACE);
        $('#loc-note').textContent = res.error === 'denied'
          ? 'No location permission — that\'s alright. I\'m assuming Nathan Phillips Square in Toronto; type another address if you like.'
          : 'I couldn\'t find where you are, so I\'m assuming Nathan Phillips Square in Toronto. Type another address if you like.';
        locForm.hidden = false;
      } else {
        const place = await labelCoords(res.lat, res.lng);
        state.coords = { ...place, from: 'device' };
        setAddressField(place);
        getWeather(); // warm the cache for the next decide (silent, best-effort)
      }
      locating = false;
    }
    renderLocationLine();
    fetchRestaurants();
  }

  locForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const address = str(addressInput.value);
    if (!address) {
      toast('Type an address or neighbourhood, dear — something like "Queen & Spadina, Toronto".');
      addressInput.focus();
      return;
    }
    const btn = locForm.querySelector('button[type="submit"]');
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Finding…';
    try {
      const place = await lookupAddress(address);
      state.coords = { ...place, from: 'manual' };
      setAddressField(place);
      getWeather(); // warm the cache for the next decide (silent, best-effort)
      $('#loc-note').textContent = `Got it — ${place.label}. Change the address any time.`;
      renderLocationLine();
      fetchRestaurants();
    } catch (err) {
      toast(err.message || 'I couldn\'t find that address.');
      addressInput.focus();
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  });

  $('#restaurants-btn').addEventListener('click', () => (state.coords ? fetchRestaurants() : startEatOut()));
  $('#radius').addEventListener('change', () => { if (state.coords && !outPanel.hidden) fetchRestaurants(); });
  $('#open-now').addEventListener('change', () => { if (state.coords && !outPanel.hidden) fetchRestaurants(); });

  function formatDistance(m) {
    const meters = num(m);
    if (meters == null) return null;
    const mi = meters / 1609.344;
    const km = meters / 1000;
    const miS = mi < 0.1 ? '<0.1' : mi.toFixed(mi < 10 ? 1 : 0);
    const kmS = km < 0.1 ? '<0.1' : km.toFixed(km < 10 ? 1 : 0);
    return `${miS} mi (${kmS} km)`;
  }

  async function fetchRestaurants() {
    if (!state.dish || !state.coords) return;
    const out = $('#restaurants-out');
    const btn = $('#restaurants-btn');
    const seq = ++state.seq.places;
    if (state.ctrl.places) state.ctrl.places.abort();
    const ctrl = new AbortController();
    state.ctrl.places = ctrl;

    const dishAtStart = state.dish.name;
    const body = {
      dish: state.dish.name,
      searchTerm: state.dish.searchTerm || state.dish.name.toLowerCase(),
      lat: state.coords.lat,
      lng: state.coords.lng,
      budget: readPrefs().budget,
      radiusMeters: Number($('#radius').value) || 3000,
      openNow: $('#open-now').checked,
    };

    btn.disabled = true;
    out.setAttribute('aria-busy', 'true');
    out.replaceChildren(potLoader('places', { small: true }));
    try {
      const data = await api('/api/restaurants', body, { signal: ctrl.signal });
      if (seq !== state.seq.places) return;
      const list = Array.isArray(data.restaurants) ? data.restaurants.filter((r) => r && str(r.name)) : [];
      out.replaceChildren(...[fallbackNote(data.source), renderRestaurants(list, dishAtStart, body)].filter(Boolean));
      state.placesLoadedFor = dishAtStart;
      btn.textContent = 'Look again';
      setSource(data.source, 'list of restaurants');
    } catch (err) {
      if (seq !== state.seq.places || err.aborted) return;
      out.replaceChildren(oopsBox(err, () => fetchRestaurants()));
    } finally {
      if (seq === state.seq.places) {
        btn.disabled = false;
        out.setAttribute('aria-busy', 'false');
        state.ctrl.places = null;
      }
    }
  }

  function renderRestaurants(list, dishName, query) {
    if (!list.length) {
      return el('div', { class: 'oops' },
        el('span', { class: 'oops-emoji', text: '🤷‍♀️', attrs: { 'aria-hidden': 'true' } }),
        el('p', { class: 'hand-note big', text: `Hmm, nobody close by is making ${dishName} right now.` }),
        el('p', { class: 'muted', text: query.openNow ? 'Try a bigger radius, or uncheck "Open now"?' : 'Try a bigger radius — or maybe this one\'s a cook-at-home night.' }),
      );
    }
    const km = query.radiusMeters / 1000;
    return el('div', {},
      el('p', { class: 'list-note', text: `${list.length} spot${list.length === 1 ? '' : 's'} for ${dishName} within ${km} km, best first.` }),
      el('ol', { class: 'place-list' }, list.map((r, i) => {
        const rating = num(r.rating);
        const reviews = num(r.reviews);
        const price = num(r.priceLevel);
        const dist = formatDistance(r.distanceMeters);
        const maps = safeUrl(r.mapsUrl);
        const name = str(r.name);

        const meta = el('p', { class: 'place-meta' },
          rating != null
            ? el('span', {},
              el('span', { class: 'stars', text: `★ ${rating.toFixed(1)}`, attrs: { 'aria-label': `Rated ${rating.toFixed(1)} out of 5` } }),
              reviews != null ? ` (${Math.round(reviews).toLocaleString()} review${reviews === 1 ? '' : 's'})` : '')
            : el('span', { text: 'No ratings yet' }),
          price != null && price >= 1 && price <= 4
            ? el('span', { class: 'price', text: '$'.repeat(price), attrs: { 'aria-label': `Price level ${price} of 4` } })
            : null,
          dist ? el('span', {}, el('span', { text: '📍 ', attrs: { 'aria-hidden': 'true' } }), dist) : null,
          r.openNow === true ? el('span', { class: 'pill pill-open', text: 'Open now' })
            : r.openNow === false ? el('span', { class: 'pill pill-closed', text: 'Closed' }) : null,
        );

        let link = null;
        if (maps) {
          link = el('a', {
            class: 'maps-link', href: maps, target: '_blank', rel: 'noopener noreferrer',
            attrs: { 'aria-label': `Open ${name} in Maps (opens in a new tab)` },
          }, 'Open in Maps ', el('span', { text: '↗', attrs: { 'aria-hidden': 'true' } }));
          link.addEventListener('click', () => {
            if (saveToHistory('out', { place: name })) toast(`Enjoy ${dishName} at ${name}, sweetheart. Bring me leftovers.`);
          });
        }

        return el('li', { class: 'place', attrs: { style: reducedMotion.matches ? null : `animation-delay:${i * 70}ms` } },
          el('span', { class: 'rank', text: String(i + 1), attrs: { 'aria-label': `Rank ${i + 1}` } }),
          el('h4', { class: 'place-name', text: name }),
          meta,
          str(r.address) ? el('p', { class: 'place-address', text: str(r.address) }) : null,
          str(r.why) ? el('p', { class: 'place-why', text: str(r.why) }) : null,
          link,
        );
      })),
    );
  }

  // ---------- automate it ----------
  const autoEnabled = $('#auto-enabled');
  const autoLunch = $('#auto-lunch');
  const autoDinner = $('#auto-dinner');
  const autoStatus = $('#auto-status');
  const autoPerm = $('#auto-perm');
  // A scheduled time fires only when the clock CROSSES it while this tab is open
  // (lastAutoCheck < target <= now). Never on page load. If the tab was asleep for
  // ages, a crossing older than this is considered stale and skipped.
  const AUTO_STALE_MS = 60 * 60 * 1000;
  let lastAutoCheck = null; // in memory only, so a reload never "catches up"

  const auto = Object.assign(
    { enabled: false, lunch: '11:30', dinner: '17:30', lastFired: {} },
    store.get(KEYS.auto, {}) || {},
  );
  delete auto.fired; // old format
  if (!auto.lastFired || typeof auto.lastFired !== 'object') auto.lastFired = {};

  const validTime = (t) => typeof t === 'string' && /^\d{2}:\d{2}$/.test(t);
  const toMinutes = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

  function formatClock(t) {
    const [h, m] = t.split(':').map(Number);
    const d = new Date(); d.setHours(h, m, 0, 0);
    return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }

  function saveAuto() {
    store.set(KEYS.auto, auto);
  }

  /** The Date at which `hhmm` falls on the calendar day of `base`. */
  function targetOn(base, hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    const d = new Date(base); d.setHours(h, m, 0, 0);
    return d;
  }

  function nextAutoText() {
    const now = new Date();
    const today = todayKey(now);
    const slots = ['lunch', 'dinner']
      .map((meal) => ({ meal, t: auto[meal], min: toMinutes(auto[meal]) }))
      .sort((a, b) => a.min - b.min);
    // upcoming today = still ahead on the clock and not already fired today
    const upcoming = slots.find((s) => auto.lastFired[s.meal] !== today && targetOn(now, s.t) > now);
    const next = upcoming || slots[0];
    const when = upcoming ? 'today' : 'tomorrow';
    return `On ✓ Next up: ${next.meal} at ${formatClock(next.t)} ${when}.`;
  }

  function renderAutoStatus() {
    autoEnabled.checked = !!auto.enabled;
    autoLunch.value = auto.lunch;
    autoDinner.value = auto.dinner;
    autoStatus.classList.toggle('on', !!auto.enabled);
    autoStatus.textContent = auto.enabled ? nextAutoText() : 'Off — flip the switch and I\'ll handle it.';
    renderPermNote();
  }

  function renderPermNote() {
    if (!('Notification' in window)) {
      autoPerm.hidden = false;
      autoPerm.textContent = 'This browser can\'t show notifications, so I\'ll leave a note right here on the page instead.';
      return;
    }
    if (Notification.permission === 'denied') {
      autoPerm.hidden = false;
      autoPerm.textContent = 'Notifications are blocked for this site, so I\'ll leave a note on the page instead. (You can allow them in your browser\'s site settings.)';
    } else if (auto.enabled && Notification.permission === 'default') {
      autoPerm.hidden = false;
      autoPerm.textContent = 'Allow notifications and I\'ll tap you on the shoulder even when this tab is in the background.';
    } else {
      autoPerm.hidden = true;
    }
  }

  async function ensureNotificationPermission() {
    if (!('Notification' in window)) return 'unsupported';
    if (Notification.permission !== 'default') return Notification.permission;
    try { return await Notification.requestPermission(); } catch { return Notification.permission; }
  }

  function notify(title, body) {
    toast(`${title}${body ? ` — ${body}` : ''}`, 7000);
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification(title, { body: body || '', tag: 'grokbot-decided' });
        n.onclick = () => { window.focus(); n.close(); };
      } catch { /* some platforms require a service worker; the toast still shows */ }
    }
  }

  let autoRunning = false;
  async function runAutoDecide(meal, { test = false } = {}) {
    if (autoRunning) return;
    autoRunning = true;
    try {
      setMeal(meal);
      const dish = await decide({ auto: true });
      const Meal = capitalize(meal);
      if (dish) {
        notify(`${Meal}'s decided: ${dish.emoji} ${dish.name}`, dish.why || (test ? 'Just a test — but it does sound good.' : ''));
      } else {
        notify(`${Meal} hit a snag`, 'The pot boiled over — open Grokbot and try again?');
      }
    } finally {
      autoRunning = false;
    }
  }

  function checkAuto() {
    const now = new Date();
    const prev = lastAutoCheck;
    lastAutoCheck = now.getTime();
    // first check after load only sets the baseline — a reload never fires
    if (prev == null || !auto.enabled) { renderAutoStatus(); return; }

    // the crossing may straddle midnight, so look at both calendar days
    const days = todayKey(new Date(prev)) === todayKey(now) ? [now] : [new Date(prev), now];
    let due = null;
    for (const meal of ['lunch', 'dinner']) {
      if (!validTime(auto[meal])) continue;
      for (const day of days) {
        const t = targetOn(day, auto[meal]);
        const ms = t.getTime();
        if (!(prev < ms && ms <= now.getTime())) continue;
        if (now.getTime() - ms > AUTO_STALE_MS) continue; // tab slept through it
        if (auto.lastFired[meal] === todayKey(t)) continue; // already done that day
        if (!due || ms > due.ms) due = { meal, ms, day: todayKey(t) };
      }
    }
    if (due) {
      auto.lastFired[due.meal] = due.day;
      saveAuto();
      runAutoDecide(due.meal); // one at a time: the most recent crossing wins
    }
    renderAutoStatus();
  }

  autoEnabled.addEventListener('change', async () => {
    auto.enabled = autoEnabled.checked;
    if (auto.enabled) {
      // times that already passed don't fire: only future crossings count
      lastAutoCheck = Date.now();
      saveAuto();
      renderAutoStatus();
      const perm = await ensureNotificationPermission();
      if (perm === 'granted') toast('Done. I\'ll decide every day and send you a note.');
      else toast('All set. I\'ll leave notes right here on the page.');
    } else {
      saveAuto();
      toast('Autopilot off. You\'re the chef again.');
    }
    renderAutoStatus();
  });

  function onTimeChange(meal, input) {
    if (!validTime(input.value)) return;
    auto[meal] = input.value;
    // changing the time re-arms today's slot if it's still ahead
    const now = new Date();
    if (targetOn(now, input.value) > now) delete auto.lastFired[meal];
    // don't let a time moved to just behind the clock count as a "crossing"
    lastAutoCheck = Math.max(lastAutoCheck || 0, now.getTime());
    saveAuto();
    renderAutoStatus();
  }
  autoLunch.addEventListener('change', () => onTimeChange('lunch', autoLunch));
  autoDinner.addEventListener('change', () => onTimeChange('dinner', autoDinner));

  $('#auto-test').addEventListener('click', async () => {
    await ensureNotificationPermission();
    renderPermNote();
    runAutoDecide(currentMeal(), { test: true });
  });

  // ---------- fresh start (handy before going on stage) ----------
  $('#fresh-start').addEventListener('click', () => {
    if (!window.confirm('Fresh start? This clears your preferences, this week\'s table and autopilot, then reloads.')) return;
    try {
      const doomed = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('grokbot.')) doomed.push(k);
      }
      doomed.forEach((k) => localStorage.removeItem(k));
    } catch { /* storage unavailable — nothing to clear */ }
    location.reload();
  });

  // ---------- boot ----------
  loadPrefs();
  setServings(2);
  renderHistory();
  if (!validTime(auto.lunch)) auto.lunch = '11:30';
  if (!validTime(auto.dinner)) auto.dinner = '17:30';
  checkAuto(); // sets the baseline only; never fires on load
  loadStatus();
  setInterval(checkAuto, 15000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkAuto(); });
})();
