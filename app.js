'use strict';

/* ============================================================
   FIREBASE CONFIG
   Firebase Console (console.firebase.google.com) で
   プロジェクト設定 > マイアプリ から取得した値を貼り付けてください
   ============================================================ */
const FIREBASE_CONFIG = {
  apiKey:            'AIzaSyAlVzWR8x6YNz-HDog8_Hd8ylnwGXrMwnE',
  authDomain:        'darts-practice-ae2c8.firebaseapp.com',
  projectId:         'darts-practice-ae2c8',
  storageBucket:     'darts-practice-ae2c8.firebasestorage.app',
  messagingSenderId: '69157967154',
  appId:             '1:69157967154:web:26be8961f308f2495b732b',
};

/* ============================================================
   STORAGE
   ============================================================ */
const Storage = (() => {
  const KEY = 'darts_records_v1';
  const DELETED_KEY = 'darts_deleted_v1';

  function getAll() {
    try {
      return JSON.parse(localStorage.getItem(KEY) || '[]');
    } catch {
      return [];
    }
  }

  // 常に新しい日付順で保存する（後から過去日を記録しても順番が崩れないように）
  function saveAll(records) {
    const sorted = [...records].sort((a, b) => b.date.localeCompare(a.date));
    localStorage.setItem(KEY, JSON.stringify(sorted));
  }

  // 削除の印。クラウドへ伝わるまで残し、削除した記録が同期で復活するのを防ぐ
  function getDeleted() {
    try { return JSON.parse(localStorage.getItem(DELETED_KEY) || '[]'); } catch { return []; }
  }
  function setDeleted(list) { localStorage.setItem(DELETED_KEY, JSON.stringify(list)); }
  function markDeleted(record) {
    const mark = { id: record.id, date: record.date, deleted: true, updatedAt: new Date().toISOString() };
    setDeleted(getDeleted().filter(d => d.id !== record.id).concat(mark));
    return mark;
  }

  function add(record) {
    const records = getAll();
    records.unshift(record);
    saveAll(records);
  }

  function update(id, data) {
    const records = getAll();
    const idx = records.findIndex(r => r.id === id);
    if (idx === -1) return false;
    records[idx] = { ...records[idx], ...data, updatedAt: new Date().toISOString() };
    saveAll(records);
    return true;
  }

  // 削除の印を返す
  function remove(id) {
    const record = getById(id);
    if (!record) return null;
    saveAll(getAll().filter(r => r.id !== id));
    return markDeleted(record);
  }

  function getById(id) {
    return getAll().find(r => r.id === id) || null;
  }

  // 同一日付の重複レコードを1件にマージして保存する。マージが発生した場合 true を返す
  function deduplicate() {
    const records = getAll();
    const byDate = {};
    records.forEach(r => {
      if (!byDate[r.date]) byDate[r.date] = [];
      byDate[r.date].push(r);
    });

    let changed = false;
    const result = [];

    Object.keys(byDate).sort().reverse().forEach(date => {
      // どの端末でも同じ記録が残るように順番を固定する
      const recs = byDate[date].sort((a, b) =>
        (a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id));
      if (recs.length === 1) { result.push(recs[0]); return; }

      changed = true;

      // COUNT-UP: 全ゲームを結合
      const allCuGames = recs.flatMap(r => r.countUp?.games || []);

      // 01: 全ゲームを結合
      const allZo = recs.flatMap(r => r.zeroOne || []);

      // クリケット: 全ラウンドを結合（旧オブジェクト形式も配列に統一）
      const allRounds = recs.flatMap(r => Calc.cpRounds(r.cricketPractice));
      const mergedCp = allRounds.length ? allRounds : null;

      // ROTATION: 全セッションを結合（同じidは1件に）
      const allRot = [...new Map(recs.flatMap(r => r.rotationPractice || []).map(s => [s.id, s])).values()];

      // 練習時間: 合算
      const totalMin = recs.reduce((s, r) => s + (Number(r.practiceMinutes) || 0), 0);

      // メモ: 空でないものを結合
      const memos = recs.map(r => r.memo).filter(Boolean);

      const merged = {
        ...recs[0],
        countUp:         allCuGames.length ? { games: allCuGames } : null,
        zeroOne:         allZo.length ? allZo : null,
        cricketPractice: mergedCp,
        rotationPractice: allRot.length ? allRot : null,
        practiceMinutes: totalMin,
        memo:            memos.join(' / '),
        updatedAt:       new Date().toISOString(),
      };
      result.push(merged);
      recs.slice(1).forEach(markDeleted);   // まとめた側を消さないと同期のたびに二重に足される
    });

    if (changed) saveAll(result);
    return changed;
  }

  return { getAll, saveAll, add, update, remove, getById, deduplicate, getDeleted, setDeleted };
})();

/* ============================================================
   CLOUD (Firebase Firestore sync)
   ============================================================ */
const Cloud = (() => {
  let db = null;
  let auth = null;
  let ready = false;

  function isConfigured() {
    return Boolean(FIREBASE_CONFIG.apiKey);
  }

  function init() {
    if (!isConfigured()) return;
    try {
      if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
      db   = firebase.firestore();
      auth = firebase.auth();
      db.enablePersistence().catch(() => {});
      ready = true;
    } catch (e) {
      console.error('Firebase init:', e);
    }
  }

  function onAuthChange(cb) {
    if (!ready) return;
    auth.onAuthStateChanged(cb);
  }

  function signIn() {
    if (!ready) return Promise.reject();
    return auth.signInWithPopup(new firebase.auth.GoogleAuthProvider());
  }

  function signOut() {
    if (!ready) return Promise.reject();
    return auth.signOut();
  }

  function getUser() {
    return ready ? auth.currentUser : null;
  }

  function col(uid) {
    return db.collection(`users/${uid}/records`);
  }

  async function saveRecord(uid, record) {
    if (!ready || !uid) return;
    try { await col(uid).doc(record.id).set(record); } catch (e) { console.error('Cloud.save:', e); }
  }

  // クラウドとローカルを双方向マージ（updatedAt の新しい方を正とする。削除の印も同じ扱い）
  // 増減した件数を返す。失敗したときは null
  async function syncAll(uid) {
    if (!ready || !uid) return null;
    try {
      const snap  = await col(uid).get();
      const cloud = snap.docs.map(d => d.data());

      // ここから saveAll までは await を挟まない（同期中に保存した記録を上書きしないため）
      const local = Storage.getAll();
      const marks = Storage.getDeleted();
      const newer = (a, b) => (a.updatedAt || '') > (b.updatedAt || '');
      const merged = {};
      [...marks, ...local, ...cloud].forEach(r => {
        const cur = merged[r.id];
        if (!cur || newer(r, cur)) merged[r.id] = r;
      });
      const all  = Object.values(merged);
      const live = all.filter(r => !r.deleted);
      Storage.saveAll(live);

      // クラウドにない or より新しいものをアップロード
      const cloudById = Object.fromEntries(cloud.map(r => [r.id, r]));
      await Promise.all(all
        .filter(r => !cloudById[r.id] || newer(r, cloudById[r.id]))
        .map(r => col(uid).doc(r.id).set(r)));

      // 伝え終わった削除の印だけ片付ける
      Storage.setDeleted(Storage.getDeleted().filter(d =>
        !marks.some(m => m.id === d.id && m.updatedAt === d.updatedAt)));
      return live.length - local.length;
    } catch (e) {
      console.error('Cloud.syncAll:', e);
      return null;
    }
  }

  return { isConfigured, init, onAuthChange, signIn, signOut, getUser, saveRecord, syncAll };
})();

/* ============================================================
   TIMER
   ============================================================ */
const Timer = (() => {
  let interval  = null;
  let startedAt = null;   // 計測中の開始時刻。画面ロック中も進むよう時刻の差で計算する
  let elapsed   = 0;      // 停止済みの合計（ミリ秒）
  let added     = 0;      // 練習時間欄へ加算済みの分数

  const total = () => elapsed + (startedAt ? Date.now() - startedAt : 0);

  function render() {
    const sec = Math.floor(total() / 1000);
    document.getElementById('timer-display').textContent = `${pad(Math.floor(sec / 60))}:${pad(sec % 60)}`;
    const btn = document.getElementById('timer-toggle');
    btn.textContent = startedAt ? '⏸ 停止' : '▶ 開始';
    btn.className   = `timer-btn timer-btn--${startedAt ? 'stop' : 'start'}`;
    document.querySelectorAll('.cm-clock').forEach(el => {
      el.textContent = sec || startedAt ? document.getElementById('timer-display').textContent : '';
    });
  }

  function start() {
    if (startedAt) return;
    startedAt = Date.now();
    interval  = setInterval(render, 1000);
    render();
    KeepAwake.update();
    FormDraft.save();
  }

  function stop() {
    if (!startedAt) return;
    clearInterval(interval);
    elapsed   = total();
    startedAt = null;
    render();
    KeepAwake.update();
    // 再開後の停止では、前回からの増加分だけを足す
    const minutes = elapsed >= 1000 ? Math.max(1, Math.round(elapsed / 60000)) : 0;
    const field   = document.getElementById('f-minutes');
    if (minutes > added) {
      field.value = (Number(field.value) || 0) + minutes - added;
      added = minutes;
    }
    FormDraft.save();
  }

  function reset() {
    clearInterval(interval);
    startedAt = null;
    elapsed   = 0;
    added     = 0;
    render();
    KeepAwake.update();
  }

  function getState() { return { elapsed, startedAt, added }; }

  // 読み込み直したときの復元。長く放置されていた場合は、最後に操作した時点で止める
  function restore(st, savedAt) {
    if (!st) return;
    const stale = st.startedAt && Date.now() - savedAt > 60 * 60 * 1000;
    elapsed = st.elapsed + (stale ? savedAt - st.startedAt : 0);
    added   = st.added;
    if (st.startedAt && !stale) {
      startedAt = st.startedAt;
      interval  = setInterval(render, 1000);
    }
    render();
    KeepAwake.update();
  }

  function toggle()   { startedAt ? stop() : start(); }
  function isActive() { return startedAt !== null; }

  return { toggle, stop, reset, isActive, getState, restore };
})();

/* ============================================================
   KEEP AWAKE（計測中・練習画面の表示中は画面を消さない）
   ============================================================ */
const KeepAwake = (() => {
  let lock    = null;
  let pending = false;

  const isOpen = id => !document.getElementById(id).classList.contains('hidden');
  const wanted = () => Timer.isActive() || isOpen('rot-mode') || isOpen('count-mode');

  async function update() {
    if (!('wakeLock' in navigator) || pending) return;
    if (!wanted()) { lock?.release(); lock = null; return; }
    if (lock || document.visibilityState !== 'visible') return;
    pending = true;
    try {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    } catch { /* 省電力モードなどで拒否された場合は通常どおり消灯する */ }
    pending = false;
    if (!wanted()) { lock?.release(); lock = null; }
  }

  // 別のアプリから戻ると解除されているので取り直す
  document.addEventListener('visibilitychange', update);
  return { update };
})();

/* ============================================================
   FORM DRAFT（保存前の入力を端末に残す）
   ============================================================ */
const FormDraft = (() => {
  const KEY = 'darts_form_draft_v1';
  let paused = false;

  function get() { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } }
  function clear() { localStorage.removeItem(KEY); }

  function save() {
    if (paused || State.screen !== 'record') return;
    const count = CricketCountMode.getState();
    if (formContents() === State.formSnapshot && !Timer.isActive() && !count) { clear(); return; }
    const val = id => document.getElementById(id).value;
    localStorage.setItem(KEY, JSON.stringify({
      savedAt: Date.now(), editId: State.editId,
      date: val('f-date'), minutes: val('f-minutes'), memo: val('f-memo'),
      cu: getCuGames(), zo: getZoGames(), rounds: getCricketRounds(), rotations: State.rotations,
      timer: Timer.getState(), count,
    }));
  }

  function restore() {
    const d = get();
    if (!d) return;
    paused = true;
    ['countup-games', 'zeroone-games', 'cricket-rounds'].forEach(id => { document.getElementById(id).innerHTML = ''; });
    State.cricketRounds = [];
    State.rotations     = d.rotations;
    document.getElementById('f-date').value    = d.date;
    document.getElementById('f-minutes').value = d.minutes;
    document.getElementById('f-memo').value    = d.memo;
    d.cu.forEach(g => addCuGame(g.score));
    d.zo.forEach(g => addZoGame(g.type, g.average));
    d.rounds.forEach(r => addCricketRound(r));
    Timer.restore(d.timer, d.savedAt);
    renderRotationForm();
    updateTotalCalc();
    if (d.count) CricketCountMode.resume(d.count);
    paused = false;
    save();
    showToast('入力の続きを開きました');
  }

  return { get, clear, save, restore };
})();

/* ============================================================
   GOALS
   ============================================================ */
const Goals = (() => {
  const KEY = 'darts_goals_v1';
  function get() {
    try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; }
  }
  function save(g) { localStorage.setItem(KEY, JSON.stringify(g)); }
  return { get, save };
})();

function saveGoal(key, value) {
  const g = Goals.get();
  const n = Number(value);
  if (!value || isNaN(n) || n <= 0) delete g[key];
  else g[key] = n;
  Goals.save(g);
  const el = document.getElementById(`goal-prog-${key}`);
  if (el) el.innerHTML = n > 0 ? buildGoalProgress(key, n) : '';
}

function buildGoalProgress(key, goalVal) {
  const stats = Calc.monthlyStats(Storage.getAll(), Utils.currentYM());
  let current = null, unit = '', fixed = 1, lowerBetter = false;

  if (key === 'cuScore')  { current = stats?.cuAvg ?? null;                        unit = 'pts'; }
  if (key === 'zo501Avg') { current = stats?.zoStats?.['501']?.avgAvg ?? null;     unit = '';    }
  if (key === 'mDays')    { current = stats?.days ?? null;                          unit = '日';  fixed = 0; }
  if (key.startsWith('cricket_')) {
    const n = key.replace('cricket_', '');
    current = stats?.cricketAvg?.[n] ?? null;
    unit = '投'; lowerBetter = true;
  }
  if (key.startsWith('rot_')) {
    const n = key.replace('rot_', '');
    current = stats ? RotCalc.mpr(n === 'total' ? stats.rotTotal : stats.rotation[n]) : null;
    fixed = 2;
  }

  if (current === null) return `<p class="goal-no-data">今月の記録がまだありません</p>`;

  const fmt      = v => (fixed ? Number(v).toFixed(fixed) : v) + unit;
  const pct      = lowerBetter
    ? (current <= goalVal ? 100 : Math.min(100, (goalVal / current) * 100))
    : Math.min(100, (current / goalVal) * 100);
  const achieved = lowerBetter ? current <= goalVal : pct >= 100;

  return `
    <div class="goal-bar-wrap">
      <div class="goal-bar${achieved ? ' goal-bar--done' : ''}" style="width:${pct.toFixed(1)}%"></div>
    </div>
    <span class="goal-pct">${achieved ? '達成 ' : ''}${fmt(current)} / 目標 ${fmt(goalVal)}</span>`;
}

function buildCricketGoalItem(n) {
  const key     = `cricket_${n}`;
  const goalVal = Goals.get()[key];
  return `
    <div class="goal-cricket-cell">
      <div class="goal-cricket-num">${n}</div>
      <div class="goal-input-wrap">
        <input type="number" class="goal-input goal-input--sm"
               value="${goalVal || ''}" placeholder="-"
               step="any" inputmode="decimal"
               oninput="saveGoal('${key}', this.value)">
        <span class="goal-unit">投</span>
      </div>
      <div id="goal-prog-${key}">${goalVal ? buildGoalProgress(key, goalVal) : ''}</div>
    </div>`;
}

function buildRotGoalItem(n) {
  const key     = `rot_${n}`;
  const goalVal = Goals.get()[key];
  return `
    <div class="goal-cricket-cell">
      <div class="goal-cricket-num">${n === 'total' ? '全体' : n}</div>
      <div class="goal-input-wrap">
        <input type="number" class="goal-input goal-input--sm"
               value="${goalVal || ''}" placeholder="-"
               min="0" max="9" step="any" inputmode="decimal"
               aria-label="ROTATION ${n === 'total' ? '全体' : n} 目標MPR"
               oninput="saveGoal('${key}', this.value)">
      </div>
      <div id="goal-prog-${key}">${goalVal ? buildGoalProgress(key, goalVal) : ''}</div>
    </div>`;
}

function buildGoalItem(key, label, unit, placeholder) {
  const goalVal = Goals.get()[key];
  return `
    <div class="goal-item">
      <div class="goal-header">
        <span class="goal-label">${label}</span>
        <div class="goal-input-wrap">
          <input type="number" class="goal-input" value="${goalVal || ''}"
                 placeholder="${placeholder}" step="any" inputmode="decimal"
                 oninput="saveGoal('${key}', this.value)">
          <span class="goal-unit">${unit}</span>
        </div>
      </div>
      <div id="goal-prog-${key}">${goalVal ? buildGoalProgress(key, goalVal) : ''}</div>
    </div>`;
}

/* ============================================================
   NUMPAD
   ============================================================ */
const NumPad = (() => {
  let currentInput = null;
  let currentValue = '';
  let allowDecimal = false;
  let limit        = null;

  function open(inputEl, opts = {}) {
    currentInput = inputEl;
    currentValue = String(inputEl.value || '');
    allowDecimal = !!opts.decimal;
    limit        = opts.max || null;

    document.getElementById('numpad-label').textContent = opts.label || '入力';
    updateDisplay();

    const dotKey = document.getElementById('numpad-dot');
    if (dotKey) dotKey.disabled = !allowDecimal;

    document.getElementById('numpad-overlay').classList.remove('hidden');
    inputEl.blur();
  }

  function close() {
    document.getElementById('numpad-overlay').classList.add('hidden');
    currentInput = null;
    currentValue = '';
  }

  function updateDisplay() {
    document.getElementById('numpad-display').textContent = currentValue || '-';
  }

  function press(key) {
    if (key === 'C') {
      currentValue = '';
    } else if (key === '⌫') {
      currentValue = currentValue.slice(0, -1);
    } else if (key === '.') {
      if (!allowDecimal) return;
      if (!currentValue) { currentValue = '0.'; }
      else if (!currentValue.includes('.')) { currentValue += '.'; }
    } else {
      if (currentValue.length < 6) currentValue += key;
    }
    updateDisplay();
  }

  function confirm() {
    if (limit && Number(currentValue) > limit) {
      showToast(`${limit}以下で入力してください`, 'error');
      return;
    }
    if (currentInput) {
      currentInput.value = currentValue;
      currentInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    close();
  }

  function init() {
    const keys = ['7','8','9','4','5','6','1','2','3','.','0','⌫'];
    const grid = document.getElementById('numpad-grid');
    grid.innerHTML = keys.map(k => {
      const id  = k === '.' ? ' id="numpad-dot"' : '';
      const cls = k === '⌫' ? ' numpad-key--del' : k === '.' ? ' numpad-key--dot' : '';
      return `<button type="button" class="numpad-key${cls}"${id} data-key="${k}">${k}</button>`;
    }).join('');

    grid.addEventListener('click', e => {
      const btn = e.target.closest('[data-key]');
      if (btn) press(btn.dataset.key);
    });

    document.getElementById('numpad-clear').addEventListener('click', () => press('C'));
    document.getElementById('numpad-confirm').addEventListener('click', confirm);
    document.getElementById('numpad-backdrop').addEventListener('click', close);
  }

  return { open, close, press, confirm, init };
})();

/* ============================================================
   CRICKET COUNT MODE
   ============================================================ */
const CricketCountMode = (() => {
  let roundId  = null;
  let numIndex = 0;
  let log      = [];     // 投げた順に { i: ナンバーの位置, c: カウント }
  let timer    = null;   // 10カウント後の自動送り

  const $      = id => document.getElementById(id);
  const isLast = () => numIndex === CRICKET_NUMS.length - 1;

  function countOf(i) {
    const mine = log.filter(t => t.i === i);
    return { throws: mine.length, hits: mine.reduce((n, t) => n + t.c, 0) };
  }

  function open(rid) {
    roundId  = rid;
    numIndex = 0;
    log      = [];
    show();
  }

  function show() {
    $('count-mode').classList.remove('hidden');
    KeepAwake.update();
    render();
  }

  function render() {
    const n = CRICKET_NUMS[numIndex];
    const { throws, hits } = countOf(numIndex);
    const done = hits >= 10;

    $('cm-number').textContent   = n;
    $('cm-progress').textContent = `${numIndex + 1} / ${CRICKET_NUMS.length}`;
    $('cm-status').textContent   = done ? `${throws}投で10カウント！` : `${throws}投　${hits}/10`;
    $('cm-status').className     = `cm-status${done ? ' cm-status--done' : ''}`;
    ['cm-miss', 'cm-hit-s', 'cm-hit-d'].forEach(id => { $(id).disabled = done; });
    $('cm-hit-t').disabled  = done || n === 'Bull';   // Bull にトリプルはない
    $('cm-undo').disabled   = log.length === 0;
    $('cm-next').textContent = isLast() ? '終了する' : '次のナンバーへ →';
  }

  function push(c) {
    if (countOf(numIndex).hits >= 10) return;
    log.push({ i: numIndex, c });
    render();
    FormDraft.save();
    if (countOf(numIndex).hits >= 10 && !isLast()) timer = setTimeout(next, 1200);
  }

  function undo() {
    clearTimeout(timer);
    const last = log.pop();
    if (!last) return;
    numIndex = last.i;
    render();
    FormDraft.save();
  }

  function next() {
    clearTimeout(timer);
    if (isLast()) { finish(); return; }
    numIndex++;
    render();
    FormDraft.save();
  }

  function finish() {
    clearTimeout(timer);
    CRICKET_NUMS.forEach((n, i) => {
      const { throws, hits } = countOf(i);
      const input = $(`${roundId}-${n}`);
      if (!throws || !input) return;
      const done = hits >= 10;
      if (done) input.value = throws;   // 10カウント未達を入れると「最少投数」が不正に良くなる
      const info = $(`cnt-${roundId}-${n}`);
      info.textContent = done ? '' : `途中 ${hits}/10`;
    });
    roundId = null;
    log     = [];
    $('count-mode').classList.add('hidden');
    KeepAwake.update();
    updateCricketCalc();
    updateTotalCalc();
  }

  // 読み込み直しからの復元用。round は何番目の回か
  function getState() {
    return roundId ? { round: State.cricketRounds.indexOf(roundId), numIndex, log } : null;
  }
  function resume(st) {
    roundId = State.cricketRounds[st.round];
    if (!roundId) return;
    numIndex = st.numIndex;
    log      = st.log;
    show();
  }

  function init() {
    $('cm-miss').addEventListener('click', () => push(0));
    $('cm-hit-s').addEventListener('click', () => push(1));
    $('cm-hit-d').addEventListener('click', () => push(2));
    $('cm-hit-t').addEventListener('click', () => push(3));
    $('cm-undo').addEventListener('click', undo);
    $('cm-next').addEventListener('click', next);
    $('cm-close').addEventListener('click', finish);
  }

  return { open, resume, getState, init };
})();

/* ============================================================
   UTILS
   ============================================================ */
const Utils = {
  genId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  },

  today() {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  },

  formatDate(s) {
    if (!s) return '-';
    const d = new Date(s + 'T00:00:00');
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  },

  formatDateShort(s) {
    if (!s) return '-';
    const d = new Date(s + 'T00:00:00');
    return `${d.getMonth() + 1}/${d.getDate()}`;
  },

  formatMonthLabel(ym) {
    const [y, m] = ym.split('-');
    return `${y}年${parseInt(m)}月`;
  },

  formatMinutes(min) {
    if (!min) return '-';
    const h = Math.floor(min / 60);
    const m = min % 60;
    if (h === 0) return `${m}分`;
    return m > 0 ? `${h}時間${m}分` : `${h}時間`;
  },

  yearMonth(date) {
    return date ? date.slice(0, 7) : '';
  },

  currentYM() {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  },

  prevYM(ym) {
    const [y, m] = ym.split('-').map(Number);
    const d = new Date(y, m - 2, 1);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  },

  nextYM(ym) {
    const [y, m] = ym.split('-').map(Number);
    const d = new Date(y, m, 1);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  },

  avg(arr) {
    if (!arr || !arr.length) return null;
    return arr.reduce((a, b) => a + b, 0) / arr.length;
  },

  fixed1(n) {
    return n === null || n === undefined ? null : Math.round(n * 10) / 10;
  },

  esc(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
};

function pad(n) { return String(n).padStart(2, '0'); }

/* ============================================================
   CALCULATIONS
   ============================================================ */
const CRICKET_NUMS = ['20', '19', '18', '17', '16', '15', 'Bull'];

const Calc = {
  cuDarts(games) {
    return (games || []).length * 24;
  },

  cuBest(games) {
    if (!games || !games.length) return null;
    return Math.max(...games.map(g => Number(g.score) || 0));
  },

  cuAvg(games) {
    if (!games || !games.length) return null;
    return Utils.avg(games.map(g => Number(g.score) || 0));
  },

  zoDarts(games) {
    return (games || []).reduce((s, g) => s + (Number(g.darts) || 0), 0);
  },

  // cricketPractice は配列形式 [{20:18,...}, ...] を想定。旧オブジェクト形式も許容
  cpRounds(cp) {
    if (!cp) return [];
    return Array.isArray(cp) ? cp : [cp];
  },

  cricketDarts(cp) {
    return this.cpRounds(cp).reduce((total, round) =>
      total + Object.values(round).reduce((s, v) => s + (Number(v) || 0), 0), 0);
  },

  totalDarts(r) {
    return this.cuDarts(r.countUp?.games) + this.zoDarts(r.zeroOne) + this.cricketDarts(r.cricketPractice) + RotCalc.darts(r.rotationPractice);
  },

  // Average throws per number across a set of records (all rounds)
  cricketAverages(records) {
    const sums = {}, counts = {};
    CRICKET_NUMS.forEach(n => { sums[n] = 0; counts[n] = 0; });
    records.forEach(r => {
      this.cpRounds(r.cricketPractice).forEach(round => {
        CRICKET_NUMS.forEach(n => {
          const v = Number(round[n]);
          if (v > 0) { sums[n] += v; counts[n]++; }
        });
      });
    });
    const out = {};
    CRICKET_NUMS.forEach(n => {
      out[n] = counts[n] > 0 ? sums[n] / counts[n] : null;
    });
    return out;
  },

  // Best (minimum) throws per number across records (all rounds)
  cricketBests(records) {
    const bests = {};
    CRICKET_NUMS.forEach(n => { bests[n] = null; });
    records.forEach(r => {
      this.cpRounds(r.cricketPractice).forEach(round => {
        CRICKET_NUMS.forEach(n => {
          const v = Number(round[n]);
          if (v > 0 && (bests[n] === null || v < bests[n])) bests[n] = v;
        });
      });
    });
    return bests;
  },

  // Filter by last N days (null = all)
  filterDays(records, days) {
    if (days === null) return records;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - (days - 1));   // 今日を含めて days 日
    const cutoffStr = `${cutoff.getFullYear()}-${pad(cutoff.getMonth() + 1)}-${pad(cutoff.getDate())}`;
    return records.filter(r => r.date >= cutoffStr);
  },

  // Monthly stats object
  monthlyStats(records, ym) {
    const filtered = records.filter(r => Utils.yearMonth(r.date) === ym);
    if (!filtered.length) return null;

    const days = new Set(filtered.map(r => r.date)).size;
    const totalMinutes = filtered.reduce((s, r) => s + (Number(r.practiceMinutes) || 0), 0);
    const totalDarts = filtered.reduce((s, r) => s + this.totalDarts(r), 0);

    const allCuScores = filtered.flatMap(r => (r.countUp?.games || []).map(g => Number(g.score) || 0));
    const cuBest = allCuScores.length ? Math.max(...allCuScores) : null;
    const cuAvg  = allCuScores.length ? Utils.avg(allCuScores) : null;

    const zoStats = {};
    ['301', '501', '701'].forEach(type => {
      const games = filtered.flatMap(r => (r.zeroOne || []).filter(g => g.type === type));
      zoStats[type] = {
        minDarts: games.length ? Math.min(...games.map(g => Number(g.darts))) : null,
        avgAvg:   games.length ? Utils.avg(games.map(g => Number(g.average))) : null,
      };
    });

    return {
      ym, days, totalMinutes, totalDarts,
      cuBest, cuAvg,
      zoStats,
      cricketAvg: this.cricketAverages(filtered),
      rotation:   RotCalc.byNum(RotCalc.sessions(filtered)),
      rotTotal:   RotCalc.total(RotCalc.sessions(filtered)),
      memos: filtered.filter(r => r.memo).map(r => ({ date: r.date, memo: r.memo })),
    };
  },

  // All-time personal bests
  allBests(records) {
    const cuScores = records.flatMap(r => (r.countUp?.games || []).map(g => Number(g.score) || 0));
    const cuSessionAvgs = records.map(r => this.cuAvg(r.countUp?.games)).filter(v => v !== null);

    const zoBests = {}, zoAvgBests = {};
    ['301', '501', '701'].forEach(type => {
      const games = records.flatMap(r => (r.zeroOne || []).filter(g => g.type === type));
      zoBests[type]    = games.length ? Math.min(...games.map(g => Number(g.darts)))   : null;
      zoAvgBests[type] = games.length ? Math.max(...games.map(g => Number(g.average))) : null;
    });

    // Monthly aggregates for monthly bests
    const months = [...new Set(records.map(r => Utils.yearMonth(r.date)).filter(Boolean))];
    const mDays    = months.map(m => new Set(records.filter(r => Utils.yearMonth(r.date) === m).map(r => r.date)).size);
    const mDarts   = months.map(m => records.filter(r => Utils.yearMonth(r.date) === m).reduce((s, r) => s + this.totalDarts(r), 0));
    const mMinutes = months.map(m => records.filter(r => Utils.yearMonth(r.date) === m).reduce((s, r) => s + (Number(r.practiceMinutes) || 0), 0));

    return {
      cuBest:       cuScores.length    ? Math.max(...cuScores) : null,
      cuAvgBest:    cuSessionAvgs.length ? Math.max(...cuSessionAvgs) : null,
      zoBests,
      zoAvgBests,
      cricketBests: this.cricketBests(records),
      rotBests:     RotCalc.bests(records),
      mBestDays:    mDays.length    ? Math.max(...mDays)    : null,
      mBestDarts:   mDarts.length   ? Math.max(...mDarts)   : null,
      mBestMinutes: mMinutes.length ? Math.max(...mMinutes) : null,
    };
  },
};

/* ============================================================
   APP STATE
   ============================================================ */
const State = {
  screen:        'home',
  editId:        null,
  rankPeriod:    '30',
  monthlyYM:     Utils.currentYM(),
  prevBests:     null,
  submitting:    false,
  cricketRounds: [],
  rotations:     [],
  formSnapshot:  '',
  recordKind:    null,
  boardSource:   null,   // クリケット: rot / ten
  zoType:        null,   // 01: 301 / 501 / 701
};

/* ============================================================
   NAVIGATION
   ============================================================ */

// 記録画面へ遷移する。当日の記録が既にある場合は編集モードへ誘導する
function goToRecord() {
  const draft = FormDraft.get();
  if (draft) {
    navigate('record', { editId: Storage.getById(draft.editId)?.id, restore: true });
    return;
  }
  const existing = Storage.getAll().find(r => r.date === Utils.today());
  if (existing) {
    showToast('本日の記録があります。編集モードで開きます');
    navigate('record', { editId: existing.id });
  } else {
    navigate('record');
  }
}

function navigate(screen, opts = {}) {
  document.querySelectorAll('.screen').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(el => el.classList.remove('active'));

  const screenEl = document.getElementById(`screen-${screen}`);
  if (!screenEl) return;
  screenEl.classList.add('active');

  const navBtn = document.querySelector(`.nav-btn[data-screen="${screen}"]`);
  if (navBtn) navBtn.classList.add('active');

  if (screen !== 'record') State.screen = screen;

  switch (screen) {
    case 'home':     renderHome();                    break;
    case 'record':   initRecordForm(opts.editId || null, opts.restore); break;
    case 'history':  renderHistory();                 break;
    case 'best':     renderBest();                    break;
    case 'ranking':  renderRanking();                 break;
    case 'monthly':  renderMonthly();                 break;
  }
}

/* ============================================================
   TOAST
   ============================================================ */
let toastTimer = null;
function showToast(msg, type = 'success') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = `toast${type === 'error' ? ' error' : ''}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

/* ============================================================
   CELEBRATION
   ============================================================ */
function showCelebration(details) {
  const el = document.getElementById('celebration');
  document.getElementById('cel-detail').textContent = details.join('　/　');
  el.classList.remove('hidden');
}

/* ============================================================
   HOME SCREEN
   ============================================================ */
function renderHome() {
  const records = Storage.getAll();
  const ym = Utils.currentYM();

  const stats  = Calc.monthlyStats(records, ym);
  const prev   = Calc.monthlyStats(records, Utils.prevYM(ym));
  const bests  = Calc.allBests(records);
  const now    = new Date();
  const today  = `${now.getMonth() + 1}月${now.getDate()}日（${'日月火水木金土'[now.getDay()]}）`;
  const last   = records[0] ? `前回の練習 ${Utils.formatDateShort(records[0].date)}` : '最初の練習を記録しましょう';

  const figure = (label, value, unit, note = '') => `
    <div class="figure">
      <div class="figure-label">${label}</div>
      <div class="figure-value">${value ?? '-'}${value === null ? '' : `<small>${unit}</small>`}</div>
      ${note ? `<div class="figure-note">${note}</div>` : ''}
    </div>`;
  const prevNote = v => (prev ? `前月 ${v.toLocaleString()}` : '');
  const report = renderHomeReport(stats, prev);

  document.getElementById('home-content').innerHTML = `
    <div class="home-top"><strong>${today}</strong><span>${last}</span></div>
    <div id="home-board"></div>
    <button class="btn-primary btn-large" id="btn-today">${FormDraft.get() ? '入力の続きを開く' : '今日の練習を記録する'}</button>

    <h2 class="section-heading">今月</h2>
    <div class="figures">
      ${figure('練習日数', stats?.days ?? 0, '日', prevNote(prev?.days))}
      ${figure('練習時間', stats?.totalMinutes ?? 0, '分', prevNote(prev?.totalMinutes))}
      ${figure('総投擲数', (stats?.totalDarts ?? 0).toLocaleString(), '投', prevNote(prev?.totalDarts))}
    </div>
    ${report ? `<div class="home-report">${report}</div>` : ''}

    <h2 class="section-heading">自己ベスト</h2>
    <div class="figures">
      ${figure('COUNT-UP', bests.cuBest, '')}
      ${figure('501 最少', bests.zoBests['501'], '投')}
      ${figure('ROTATION', bests.rotBests.total === null ? null : rotFmt(bests.rotBests.total), '')}
    </div>
  `;

  renderHomeView();
  document.getElementById('btn-today').addEventListener('click', () => goToRecord());
}

/* --- ホーム上部。クリケット / COUNT-UP / 01 を切り替える --- */
const HOME_VIEW_KEY = 'darts_home_view_v1';
const HOME_VIEWS = {
  cricket: { label: 'クリケット', played: r => r.rotationPractice?.length || r.cricketPractice },
  cu:      { label: 'COUNT-UP',   played: r => r.countUp?.games?.length },
  zo:      { label: '01',         played: r => r.zeroOne?.length },
};

// 前回選んだ種目。まだ選んでいなければ、最後に練習した種目
function homeView() {
  const saved = localStorage.getItem(HOME_VIEW_KEY);
  if (HOME_VIEWS[saved]) return saved;
  for (const r of Storage.getAll()) {
    const v = Object.keys(HOME_VIEWS).find(k => HOME_VIEWS[k].played(r));
    if (v) return v;
  }
  return 'cricket';
}

function setHomeView(v) {
  localStorage.setItem(HOME_VIEW_KEY, v);
  renderHomeView();
}

function renderHomeView() {
  const records = Storage.getAll();
  const view = homeView();
  const body = {
    cricket: () => homeBoardHtml(records.filter(r => Utils.yearMonth(r.date) === Utils.currentYM())),
    cu:      () => homeCountUpHtml(records),
    zo:      () => homeZeroOneHtml(records),
  }[view]();
  document.getElementById('home-board').innerHTML = `
    <div class="period-tabs home-tabs">
      ${Object.entries(HOME_VIEWS).map(([k, v]) =>
        `<button type="button" class="period-tab ${k === view ? 'active' : ''}" aria-pressed="${k === view}" onclick="setHomeView('${k}')">${v.label}</button>`).join('')}
    </div>${body}`;
}

function homeCountUpHtml(records) {
  return homeTrendHtml({
    games: [...records].reverse().flatMap(r => (r.countUp?.games || []).map(g => ({ date: r.date, value: Number(g.score) || 0 }))),
    label: 'COUNT-UP 平均スコア', digits: 0, avgDigits: 1,
    empty: 'COUNT-UPを記録すると、スコアの推移が出ます',
  });
}

function homeZeroOneHtml(records) {
  const games = [...records].reverse().flatMap(r => (r.zeroOne || []).map(g => ({ type: g.type, date: r.date, value: Number(g.average) || 0, darts: Number(g.darts) })));
  const types = ['301', '501', '701'].filter(t => games.some(g => g.type === t));
  const type  = types.includes(State.zoType) ? State.zoType : games[games.length - 1]?.type;
  const mine  = games.filter(g => g.type === type);
  const tabs  = types.length > 1
    ? `<div class="board-tabs">${types.map(t =>
        `<button type="button" aria-pressed="${t === type}" onclick="setZoType('${t}')">${t}</button>`).join('')}</div>`
    : '';
  return homeTrendHtml({
    games: mine, label: type ? `${type} 3投平均` : '01 3投平均', digits: 1, avgDigits: 1, tabs,
    extra: mine.length ? ['最少投数', `${Math.min(...mine.map(g => g.darts))}<small>投</small>`] : null,
    empty: '01ゲームを記録すると、3投平均の推移が出ます',
  });
}

function setZoType(t) {
  State.zoType = t;
  renderHomeView();
}

// 今月の平均を大きく出し、その下に直近10ゲームの棒グラフを並べる
function homeTrendHtml({ games, label, digits, avgDigits, tabs = '', extra = null, empty }) {
  const head = `<div class="board-head"><span>今月の${label}</span>${tabs}</div>`;
  if (!games.length) return `${head}<p class="board-empty">${empty}</p>`;

  const ym     = Utils.currentYM();
  const avgOf  = m => Utils.avg(games.filter(g => Utils.yearMonth(g.date) === m).map(g => g.value));
  const cur    = avgOf(ym), prev = avgOf(Utils.prevYM(ym));
  const best   = Math.max(...games.map(g => g.value));
  const recent = games.slice(-10);
  const top    = Math.max(...recent.map(g => g.value));
  const topAt  = recent.findIndex(g => g.value === top);
  const span   = recent.length > 1 ? `直近${recent.length}ゲーム` : '直近のゲーム';

  return `${head}
    <div class="trend-head">
      <div class="trend-main">${cur === null ? '-' : cur.toFixed(avgDigits)}<small>${prev === null ? '' : `前月 ${prev.toFixed(avgDigits)}`}</small></div>
      <div class="figure"><div class="figure-label">自己ベスト</div><div class="trend-sub">${best.toFixed(digits)}</div></div>
      ${extra ? `<div class="figure"><div class="figure-label">${extra[0]}</div><div class="trend-sub">${extra[1]}</div></div>` : ''}
    </div>
    <div class="trend-bars">
      ${recent.map((g, i) => {
        const v = g.value.toFixed(digits);
        const text = `${Utils.formatDateShort(g.date)}　${v}`;
        return `<button type="button" class="trend-col ${i === topAt ? 'top' : ''}" aria-label="${text}" data-text="${text}" onclick="showTrendValue(this)">
          <span class="trend-val">${i === topAt || i === recent.length - 1 ? v : ''}</span>
          <span class="trend-bar" style="height:${top ? (g.value / top * 100).toFixed(1) : 0}%"></span>
        </button>`;
      }).join('')}
    </div>
    <div class="trend-foot"><span>${span}（右が最新）</span><span id="trend-readout" aria-live="polite">棒をタップで日付とスコア</span></div>`;
}

function showTrendValue(btn) {
  document.querySelectorAll('.trend-col').forEach(b => b.classList.toggle('picked', b === btn));
  document.getElementById('trend-readout').textContent = btn.dataset.text;
}

/* --- ホームのボード。実際の配列の上で、クリケットナンバーを成績のよい順に明るくする --- */
const BOARD_ORDER = [20, 1, 18, 4, 13, 6, 10, 15, 2, 17, 3, 19, 7, 16, 8, 11, 14, 9, 12, 5];

function homeBoardHtml(records) {
  const by  = RotCalc.byNum(RotCalc.sessions(records));
  const avg = Calc.cricketAverages(records);
  const sources = {
    rot: { label: 'ROTATION', unit: 'MPR', digits: 2, higher: true,
           val: n => RotCalc.mpr(by[n]) },
    ten: { label: '10カウント', unit: '平均投数', digits: 1, higher: false,
           val: n => avg[n] },
  };
  const usable = Object.keys(sources).filter(k => CRICKET_NUMS.some(n => sources[k].val(n) !== null));
  const key    = usable.includes(State.boardSource) ? State.boardSource : usable[0];
  const src    = sources[key] || sources.rot;

  const nums  = CRICKET_NUMS.filter(n => src.val(n) !== null);
  const score = n => (src.higher ? 1 : -1) * src.val(n);
  const lo    = Math.min(...nums.map(score)), hi = Math.max(...nums.map(score));
  const level = n => (hi > lo ? (score(n) - lo) / (hi - lo) : 1);   // 0=苦手 1=得意
  const mix   = t => `rgb(${[[66, 255], [38, 112], [24, 26]].map(([a, b]) => Math.round(a + (b - a) * t)).join(',')})`;
  const has   = n => nums.includes(n);

  const C = 160;
  const pt = (r, deg) => {
    const a = deg * Math.PI / 180;
    return `${(C + r * Math.sin(a)).toFixed(1)} ${(C - r * Math.cos(a)).toFixed(1)}`;
  };
  const ring = (i, r0, r1) =>
    `M${pt(r0, i * 18 - 9)}L${pt(r1, i * 18 - 9)}A${r1} ${r1} 0 0 1 ${pt(r1, i * 18 + 9)}L${pt(r0, i * 18 + 9)}A${r0} ${r0} 0 0 0 ${pt(r0, i * 18 - 9)}Z`;
  const text = (r, deg, str, cls, dark) => {
    const [x, y] = pt(r, deg).split(' ');
    return `<text x="${x}" y="${y}" class="${cls}${dark ? ' on-light' : ''}">${str}</text>`;
  };

  let svg = '';
  BOARD_ORDER.forEach((num, i) => {
    const n   = String(num);
    const lit = has(n);
    const bed = lit ? mix(level(n)) : (i % 2 ? '#121214' : '#1c1c1f');
    const thin = lit ? mix(Math.min(1, level(n) + 0.18)) : (i % 2 ? '#1f1f23' : '#2a2a2f');
    svg += `<path d="${ring(i, 33, 132)}" fill="${bed}"/><path d="${ring(i, 72, 80)}${ring(i, 124, 132)}" fill="${thin}"/>`;
    svg += text(147, i * 18, n, CRICKET_NUMS.includes(n) ? 'bd-num bd-num--on' : 'bd-num');
    if (lit) svg += text(102, i * 18, src.val(n).toFixed(src.digits), 'bd-val', level(n) > 0.45);
  });
  const bull = has('Bull');
  svg += `<circle cx="${C}" cy="${C}" r="32" fill="${bull ? mix(level('Bull')) : '#1c1c1f'}"/>`;
  svg += text(0, 0, bull ? src.val('Bull').toFixed(src.digits) : 'Bull', 'bd-val', bull && level('Bull') > 0.45);

  const sorted = [...nums].sort((a, b) => score(b) - score(a));
  const caption = nums.length
    ? `<dl class="board-key">
         <div><dt>得意</dt><dd>${sorted[0]}</dd></div>
         <div><dt>苦手</dt><dd>${sorted.slice(Math.max(Math.ceil(sorted.length / 2), sorted.length - 3)).reverse().join('<i></i>') || '-'}</dd></div>
       </dl>`
    : '<p class="board-empty">クリケットの練習を記録すると、得意なナンバーほど明るく光ります</p>';
  const tabs = usable.length > 1
    ? `<div class="board-tabs">${usable.map(k =>
        `<button type="button" aria-pressed="${k === key}" onclick="setBoardSource('${k}')">${sources[k].label}</button>`).join('')}</div>`
    : '';

  return `
    <div class="board-head">
      <span>今月の${src.label} ${src.unit}</span>${tabs}
    </div>
    <svg class="board" viewBox="0 0 320 320" role="img"
         aria-label="${sorted.map(n => `${n} ${src.val(n).toFixed(src.digits)}`).join('、') || 'まだ記録がありません'}">${svg}</svg>
    ${caption}`;
}

function setBoardSource(k) {
  State.boardSource = k;
  renderHomeView();
}

function renderHomeReport(stats, prev) {
  if (!stats) return '';

  const row = (label, cur, prevVal, unit = '', fixed = 0, lowerBetter = false) => {
    if (cur === null || cur === undefined) return '';
    const fmt = v => v === null ? '-' : (fixed ? Number(v).toFixed(fixed) : v) + unit;
    let cmpHtml = '';
    if (prevVal !== null && prevVal !== undefined) {
      const diff = cur - prevVal;
      const better = lowerBetter ? diff < 0 : diff > 0;
      const sign = diff >= 0 ? '+' : '';
      const cls = diff === 0 ? 'cmp-neu' : (better ? 'cmp-pos' : 'cmp-neg');
      const diffFmt = fixed ? Math.abs(diff).toFixed(fixed) : Math.abs(diff);
      cmpHtml = ` <span class="${cls}">(前月 ${diff >= 0 ? '+' : '-'}${diffFmt}${unit})</span>`;
    }
    return `<div class="detail-row"><span class="d-label">${label}</span><span class="d-value">${fmt(cur)}${cmpHtml}</span></div>`;
  };

  return `
    ${row('COUNT-UP最高', stats.cuBest,    prev?.cuBest,        'pts')}
    ${row('ROTATION MPR', RotCalc.mpr(stats.rotTotal), prev ? RotCalc.mpr(prev.rotTotal) : null, '', 2)}
    ${['301', '501', '701'].map(t =>
      row(`${t} 最少投数`, stats.zoStats[t].minDarts, prev?.zoStats[t]?.minDarts, '投', 0, true)).join('')}
  `.trim();
}

/* ============================================================
   RECORD FORM
   ============================================================ */
const RECORD_KIND_KEY = 'darts_record_kind_v1';

// 選んだ種目の入力欄だけを出す
function selectKind(kind) {
  State.recordKind = kind;
  document.querySelectorAll('[data-kind]').forEach(el => el.classList.toggle('hidden', el.dataset.kind !== kind));
  document.querySelectorAll('[data-kind-btn]').forEach(el => el.setAttribute('aria-pressed', el.dataset.kindBtn === kind));
}

function initialKind(record) {
  const saved = localStorage.getItem(RECORD_KIND_KEY) || 'rot';
  if (!record) return saved;
  const has = { rot: record.rotationPractice?.length, ten: record.cricketPractice, cu: record.countUp?.games?.length, zo: record.zeroOne?.length };
  return has[saved] ? saved : Object.keys(has).find(k => has[k]) || saved;
}

function initRecordForm(editId, restore) {
  // 開き直しの途中で下書きを上書きしないよう、先に画面の状態を外す
  State.screen = null;
  Timer.reset();
  State.editId = editId;
  State.cricketRounds = [];
  State.rotations = editId ? [...(Storage.getById(editId)?.rotationPractice || [])] : [];
  renderRotationForm();

  document.getElementById('record-title').textContent = editId ? '練習記録を編集' : '練習を記録する';
  document.getElementById('f-date').value = Utils.today();
  document.getElementById('f-minutes').value = '';
  document.getElementById('f-memo').value = '';

  document.getElementById('countup-games').innerHTML = '';
  document.getElementById('zeroone-games').innerHTML = '';
  document.getElementById('cricket-rounds').innerHTML = '';

  updateCuCalc();
  updateZoCalc();
  updateCricketCalc();
  updateTotalCalc();

  if (editId) {
    const r = Storage.getById(editId);
    if (r) {
      document.getElementById('f-date').value    = r.date;
      document.getElementById('f-minutes').value = r.practiceMinutes || '';
      document.getElementById('f-memo').value    = r.memo || '';

      (r.countUp?.games || []).forEach(g => addCuGame(g.score));
      (r.zeroOne || []).forEach(g => addZoGame(g.type, g.average));

      // 旧オブジェクト形式・新配列形式どちらも対応
      Calc.cpRounds(r.cricketPractice).forEach(round => addCricketRound(round));

      updateCuCalc();
      updateZoCalc();
      updateCricketCalc();
      updateTotalCalc();
    }
  }
  State.formSnapshot = formContents();
  State.screen = 'record';
  selectKind(initialKind(editId && Storage.getById(editId)));
  document.querySelector('#screen-record .screen-content').scrollTop = 0;
  if (restore) FormDraft.restore();
}

// 未保存の入力があるか（開いた時点の内容と比べる）
function formContents() {
  return JSON.stringify([
    ...['f-date', 'f-minutes', 'f-memo'].map(id => document.getElementById(id).value),
    getCuGames(), getZoGames(), getCricketPractice(), State.rotations.map(s => s.id),
  ]);
}

function hasUnsavedInput() {
  return State.screen === 'record' &&
    (formContents() !== State.formSnapshot || Timer.isActive() ||
     !document.getElementById('rot-mode').classList.contains('hidden') ||
     !document.getElementById('count-mode').classList.contains('hidden'));
}

function canLeaveForm() {
  if (!hasUnsavedInput()) return true;
  if (!confirm('保存していない入力があります。破棄して移動しますか？')) return false;
  Timer.reset();
  FormDraft.clear();
  return true;
}

/* --- COUNT-UP --- */
function addCuGame(scoreVal = '') {
  const rows  = document.querySelectorAll('#countup-games .game-row');
  const num   = rows.length + 1;
  const id    = `cu-${Utils.genId()}`;

  const row = document.createElement('div');
  row.className = 'game-row';
  row.id = id;
  row.innerHTML = `
    <span class="game-num">${num}</span>
    <input type="text" class="input-score" placeholder="スコア"
           readonly
           value="${Utils.esc(String(scoreVal || ''))}"
           oninput="updateCuCalc(); updateTotalCalc()"
           onclick="NumPad.open(this, {label:'COUNT-UP スコア', max:1440})">
    <button type="button" class="btn-remove" onclick="removeCuGame('${id}')">✕</button>
  `;
  document.getElementById('countup-games').appendChild(row);
  updateCuCalc();
}

function removeCuGame(id) {
  const row = document.getElementById(id);
  if (row) row.remove();
  renumberRows('countup-games');
  updateCuCalc();
  updateTotalCalc();
}

function getCuGames() {
  return Array.from(document.querySelectorAll('#countup-games .game-row')).map(row => {
    const v = Number(row.querySelector('input').value);
    return { score: v };
  }).filter(g => g.score > 0);
}

function updateCuCalc() {
  const games = getCuGames();
  const el    = document.getElementById('countup-calc');
  if (!games.length) {
    el.innerHTML = '<span class="calc-placeholder">ゲームを追加してください</span>';
    return;
  }
  const totalDarts = games.length * 24;
  const best = Math.max(...games.map(g => g.score));
  const avg  = Utils.avg(games.map(g => g.score));
  el.innerHTML = `
    ゲーム数: <span class="calc-value">${games.length}回</span>
    投擲数: <span class="calc-value">${totalDarts}投</span><br>
    最高: <span class="calc-value">${best}pts</span>
    平均: <span class="calc-value">${avg !== null ? avg.toFixed(1) : '-'}pts</span>
  `;
}

/* --- 01 --- */
function addZoGame(type = '501', avg = '') {
  const rows = document.querySelectorAll('#zeroone-games .game-row');
  const num  = rows.length + 1;
  const id   = `zo-${Utils.genId()}`;

  const makeOption = (v, label) => `<option value="${v}" ${type === v ? 'selected' : ''}>${label}</option>`;

  const row = document.createElement('div');
  row.className = 'game-row';
  row.id = id;
  row.innerHTML = `
    <span class="game-num">${num}</span>
    <select class="input-type" onchange="updateZoGame('${id}'); updateZoCalc()">
      ${makeOption('301','301')}
      ${makeOption('501','501')}
      ${makeOption('701','701')}
    </select>
    <span class="input-label">3投平均</span>
    <input type="text" class="input-avg" placeholder="0.0"
           readonly
           value="${Utils.esc(String(avg || ''))}"
           oninput="updateZoGame('${id}'); updateZoCalc()"
           onclick="NumPad.open(this, {label:'3投の平均点', decimal:true, max:180})">
    <span class="zo-est" id="zo-est-${id}">≈ - 投</span>
    <button type="button" class="btn-remove" onclick="removeZoGame('${id}')">✕</button>
  `;
  document.getElementById('zeroone-games').appendChild(row);
  updateZoGame(id);
  updateZoCalc();
}

function updateZoGame(id) {
  const row = document.getElementById(id);
  if (!row) return;
  const type = row.querySelector('.input-type').value;
  const avg  = Number(row.querySelector('.input-avg').value) || 0;
  const est  = document.getElementById(`zo-est-${id}`);
  if (est) est.textContent = avg > 0 ? `≈ ${Math.round(Number(type) / avg * 3)} 投` : '≈ - 投';
  updateTotalCalc();
}

function removeZoGame(id) {
  const row = document.getElementById(id);
  if (row) row.remove();
  renumberRows('zeroone-games');
  updateZoCalc();
  updateTotalCalc();
}

function getZoGames() {
  return Array.from(document.querySelectorAll('#zeroone-games .game-row')).map(row => {
    const type    = row.querySelector('.input-type').value;
    const average = Number(row.querySelector('.input-avg').value) || 0;
    const darts   = average > 0 ? Math.round(Number(type) / average * 3) : 0;
    return { type, average, darts };
  }).filter(g => g.average > 0);
}

function updateZoCalc() {
  const games = getZoGames();
  const el    = document.getElementById('zeroone-calc');
  if (!games.length) {
    el.innerHTML = '<span class="calc-placeholder">ゲームを追加してください</span>';
    return;
  }
  const total = Calc.zoDarts(games);
  el.innerHTML = `
    ゲーム数: <span class="calc-value">${games.length}回</span>
    合計投擲数: <span class="calc-value">${total}投</span>
  `;
}

/* --- CRICKET --- */
function addCricketRound(data = {}) {
  const roundId = `cr-${Utils.genId()}`;
  State.cricketRounds.push(roundId);

  const container = document.getElementById('cricket-rounds');
  const roundNum  = State.cricketRounds.length;

  const div = document.createElement('div');
  div.className = 'cricket-round';
  div.id = roundId;
  div.innerHTML = `
    <div class="cricket-round-header">
      <span class="cricket-round-label">${roundNum}回目</span>
      <div class="cricket-round-actions">
        <button type="button" class="btn-count-start" onclick="CricketCountMode.open('${roundId}')">▶ カウント開始</button>
        <button type="button" class="btn-remove" onclick="removeCricketRound('${roundId}')">✕</button>
      </div>
    </div>
    <div class="cricket-grid">
      ${CRICKET_NUMS.map(n => `
        <div class="cricket-item">
          <label>${n}</label>
          <input type="text" id="${roundId}-${n}" placeholder="-"
                 readonly
                 value="${data[n] || ''}"
                 oninput="updateCricketCalc(); updateTotalCalc()"
                 onclick="NumPad.open(this, {label:'${n}'})">
          <span class="cnt-info" id="cnt-${roundId}-${n}"></span>
        </div>`).join('')}
    </div>`;
  container.appendChild(div);
  updateCricketCalc();
}

function removeCricketRound(roundId) {
  document.getElementById(roundId)?.remove();
  State.cricketRounds = State.cricketRounds.filter(id => id !== roundId);
  document.querySelectorAll('#cricket-rounds .cricket-round').forEach((el, i) => {
    el.querySelector('.cricket-round-label').textContent = `${i + 1}回目`;
  });
  updateCricketCalc();
  updateTotalCalc();
}

// 空欄の回も含めた入力内容
function getCricketRounds() {
  return State.cricketRounds.map(id => {
    const round = {};
    CRICKET_NUMS.forEach(n => {
      const v = Number(document.getElementById(`${id}-${n}`)?.value);
      if (v > 0) round[n] = v;
    });
    return round;
  });
}

function getCricketPractice() {
  const rounds = getCricketRounds().filter(r => Object.keys(r).length);
  return rounds.length ? rounds : null;
}

function updateCricketCalc() {
  const cp = getCricketPractice();
  const el = document.getElementById('cricket-calc');
  if (!cp) {
    el.innerHTML = '<span class="calc-placeholder">「1回分を追加」から始めてください</span>';
    return;
  }
  const totalDarts  = Calc.cricketDarts(cp);
  const totalRounds = cp.length;
  const numCount    = new Set(cp.flatMap(r => Object.keys(r))).size;
  el.innerHTML = `
    回数: <span class="calc-value">${totalRounds}回</span>
    入力ナンバー: <span class="calc-value">${numCount}種</span>
    投擲数: <span class="calc-value">${totalDarts}投</span>
  `;
}

/* --- TOTAL --- */
function updateTotalCalc() {
  const cuDarts = getCuGames().length * 24;
  const zoDarts = Calc.zoDarts(getZoGames());
  const cpDarts = Calc.cricketDarts(getCricketPractice());
  const rotDarts = RotCalc.darts(State.rotations);
  const total   = cuDarts + zoDarts + cpDarts + rotDarts;

  document.querySelector('.total-darts').innerHTML = `${total.toLocaleString()}<span class="total-unit"> 投</span>`;
  document.getElementById('bd-countup').textContent = cuDarts;
  document.getElementById('bd-zeroone').textContent = zoDarts;
  document.getElementById('bd-cricket').textContent = cpDarts;
  document.getElementById('bd-rotation').textContent = rotDarts;

  const note = (kind, n, unit) => { document.getElementById(`kind-note-${kind}`).textContent = n ? `${n}${unit}` : ''; };
  const waiting = RotDraft.all().filter(d => !State.rotations.some(s => s.id === d.id)).length;
  note('cu',  getCuGames().length, 'ゲーム');
  note('zo',  getZoGames().length, 'ゲーム');
  note('ten', (getCricketPractice() || []).length, '回');
  note('rot', State.rotations.length, '回');
  if (waiting) document.getElementById('kind-note-rot').textContent = '途中あり';
  FormDraft.save();
}

function renumberRows(containerId) {
  document.querySelectorAll(`#${containerId} .game-row`).forEach((row, i) => {
    row.querySelector('.game-num').textContent = i + 1;
  });
}

/* ============================================================
   FORM SUBMIT
   ============================================================ */
function handleFormSubmit(e) {
  e.preventDefault();
  if (State.submitting) return;

  const date = document.getElementById('f-date').value;
  if (!date) { showToast('練習日を入力してください', 'error'); return; }

  Timer.stop();   // 計測中のまま保存しても時間が入るように
  const practiceMinutes = Number(document.getElementById('f-minutes').value) || 0;
  const memo = document.getElementById('f-memo').value.trim();
  const cuGames = getCuGames();
  const zoGames = getZoGames();
  const cp      = getCricketPractice();

  if (!cuGames.length && !zoGames.length && !cp && !State.rotations.length && !practiceMinutes && !memo) {
    showToast('何か入力してください', 'error');
    return;
  }

  State.submitting = true;
  const now = new Date().toISOString();

  // Snapshot bests before save
  const allBefore = Calc.allBests(Storage.getAll());

  const record = {
    id: State.editId || Utils.genId(),
    date,
    practiceMinutes,
    memo,
    countUp:         cuGames.length ? { games: cuGames } : null,
    zeroOne:         zoGames.length ? zoGames : null,
    cricketPractice: cp,
    rotationPractice: State.rotations.length ? State.rotations : null,
    createdAt:       State.editId ? (Storage.getById(State.editId)?.createdAt || now) : now,
    updatedAt:       now,
  };

  // 編集中に元の記録が同期で消えていた場合も、入力内容は失わず保存する
  if (!State.editId || !Storage.update(State.editId, record)) {
    Storage.add(record);
  }

  RotDraft.remove(State.rotations.map(s => s.id));

  const syncUid = Cloud.getUser()?.uid;
  if (syncUid) Cloud.saveRecord(syncUid, record);

  // Check PBs after save
  const allAfter = Calc.allBests(Storage.getAll());
  const pbs = detectPBs(allBefore, allAfter);

  showToast(State.editId ? '記録を更新しました ✓' : '記録を保存しました！ ✓');

  if (pbs.length) {
    setTimeout(() => showCelebration(pbs), 600);
  }

  Timer.reset();
  FormDraft.clear();
  State.editId    = null;
  State.submitting = false;
  navigate('home');
}

function detectPBs(before, after) {
  const pbs = [];

  if (after.cuBest !== null && (before.cuBest === null || after.cuBest > before.cuBest)) {
    pbs.push(`COUNT-UP最高: ${after.cuBest}pts`);
  }

  ['301', '501', '701'].forEach(t => {
    const n = after.zoBests[t], o = before.zoBests[t];
    if (n !== null && (o === null || n < o)) pbs.push(`${t}最少: ${n}投`);
  });

  CRICKET_NUMS.forEach(n => {
    const nv = after.cricketBests[n], ov = before.cricketBests[n];
    if (nv !== null && (ov === null || nv < ov)) pbs.push(`${n}最少: ${nv}投`);
  });

  const rn = after.rotBests.total, ro = before.rotBests.total;
  if (rn !== null && (ro === null || rn > ro)) pbs.push(`ROTATION MPR: ${rotFmt(rn)}`);

  return pbs;
}

/* ============================================================
   HISTORY SCREEN
   ============================================================ */
function renderHistory() {
  const records = Storage.getAll();
  const el = document.getElementById('history-content');

  if (!records.length) {
    el.innerHTML = `<div class="empty-state"><p>練習記録がまだありません<br>ホームから記録を追加してください</p></div>`;
    return;
  }

  // Group by year-month
  const groups = {};
  records.forEach(r => {
    const k = Utils.yearMonth(r.date);
    if (!groups[k]) groups[k] = [];
    groups[k].push(r);
  });

  let html = '';
  Object.keys(groups).sort().reverse().forEach(ym => {
    html += `<div class="history-month-header">${Utils.formatMonthLabel(ym)}</div>`;
    groups[ym].forEach(r => {
      const total   = Calc.totalDarts(r);
      const cuBest  = Calc.cuBest(r.countUp?.games);
      const zoMin   = r.zeroOne?.length ? Math.min(...r.zeroOne.map(g => Number(g.darts))) : null;

      const stats = [
        r.practiceMinutes ? `<strong>${Utils.formatMinutes(r.practiceMinutes)}</strong>` : '',
        total > 0         ? `<strong>${total.toLocaleString()}投</strong>` : '',
        cuBest !== null   ? `C-UP <strong>${cuBest}pts</strong>` : '',
        zoMin  !== null   ? `01 <strong>${zoMin}投</strong>` : '',
        r.rotationPractice?.length ? `ROTATION <strong>${rotFmt(RotCalc.mpr(RotCalc.total(r.rotationPractice)))}</strong>` : '',
      ].filter(Boolean).map(s => `<span>${s}</span>`).join('');

      html += `
        <div class="history-item" onclick="showDetail('${r.id}')">
          <div class="history-date">${Utils.formatDate(r.date)}</div>
          <div class="history-stats">${stats || '<span style="color:var(--text-muted)">記録なし</span>'}</div>
          ${r.memo ? `<div class="history-memo">${Utils.esc(r.memo)}</div>` : ''}
        </div>`;
    });
  });

  el.innerHTML = html;
}

/* ============================================================
   DETAIL MODAL
   ============================================================ */
let pendingDeleteId = null;

function showDetail(id) {
  const r = Storage.getById(id);
  if (!r) return;

  const total  = Calc.totalDarts(r);
  const cuGames = r.countUp?.games || [];

  let html = `<div class="detail-title">${Utils.formatDate(r.date)}</div>`;

  // Basic info
  html += `<div class="detail-section"><h3>基本情報</h3>`;
  html += detailRow('練習時間', Utils.formatMinutes(r.practiceMinutes));
  html += detailRow('総投擲数', `${total.toLocaleString()}投`);
  html += `</div>`;

  if (r.memo) {
    html += `<div class="memo-box">${Utils.esc(r.memo)}</div><br>`;
  }

  // COUNT-UP
  if (cuGames.length) {
    const best = Calc.cuBest(cuGames);
    const avg  = Calc.cuAvg(cuGames);
    html += `<div class="detail-section"><h3>COUNT-UP</h3>`;
    html += detailRow('ゲーム数',  `${cuGames.length}回`);
    html += detailRow('投擲数',    `${cuGames.length * 24}投`);
    html += detailRow('最高スコア', `${best}pts`);
    html += detailRow('平均スコア', `${avg !== null ? avg.toFixed(1) : '-'}pts`);
    html += `<div class="game-tags">`;
    cuGames.forEach((g, i) => {
      html += `<span class="game-tag">${i+1}G: <strong>${g.score}</strong>pts</span>`;
    });
    html += `</div></div>`;
  }

  // 01
  if (r.zeroOne?.length) {
    html += `<div class="detail-section"><h3>01ゲーム</h3>`;
    r.zeroOne.forEach((g, i) => {
      html += detailRow(`${i+1}G: ${g.type}`, `3投平均 ${g.average} / ${g.darts}投`);
    });
    html += detailRow('合計投擲数', `${Calc.zoDarts(r.zeroOne)}投`);
    html += `</div>`;
  }

  // Cricket
  if (r.cricketPractice) {
    const rounds = Calc.cpRounds(r.cricketPractice);
    html += `<div class="detail-section"><h3>10カウント練習</h3>`;
    rounds.forEach((round, i) => {
      if (rounds.length > 1) {
        html += `<div style="font-size:12px;color:var(--text-muted);font-weight:700;margin:10px 0 6px">${i + 1}回目</div>`;
      }
      html += `<div class="detail-cricket">`;
      CRICKET_NUMS.forEach(n => {
        if (round[n]) {
          html += `<div class="detail-cricket-item"><div class="dc-num">${n}</div><div class="dc-val">${round[n]}</div></div>`;
        }
      });
      html += `</div>`;
    });
    html += `<div style="margin-top:8px;font-size:14px;color:var(--text-secondary)">合計: <span style="color:var(--accent);font-weight:600">${Calc.cricketDarts(r.cricketPractice)}投</span></div>`;
    html += `</div>`;
  }

  // ROTATION
  (r.rotationPractice || []).forEach((s, i, list) => {
    html += `<div class="detail-section"><h3>ROTATION${list.length > 1 ? ` ${i + 1}` : ''}</h3>${rotSessionHtml(s)}</div>`;
  });

  document.getElementById('modal-body').innerHTML = html;
  document.getElementById('modal-edit').onclick = () => {
    const draft = FormDraft.get();
    if (draft && draft.editId !== id && !confirm('入力途中の別の記録があります。破棄して編集しますか？')) return;
    if (draft && draft.editId !== id) FormDraft.clear();
    closeModal();
    navigate('record', { editId: id, restore: Boolean(FormDraft.get()) });
  };
  document.getElementById('modal-delete').onclick = () => openConfirm(id);
  document.getElementById('modal-close').onclick = closeModal;
  document.getElementById('modal-overlay').onclick = closeModal;

  document.getElementById('modal').classList.remove('hidden');
}

function detailRow(label, value) {
  return `<div class="detail-row"><span class="d-label">${label}</span><span class="d-value">${value}</span></div>`;
}

function closeModal() {
  document.getElementById('modal').classList.add('hidden');
}

function openConfirm(id) {
  pendingDeleteId = id;
  document.getElementById('confirm-modal').classList.remove('hidden');
}

function closeConfirm() {
  pendingDeleteId = null;
  document.getElementById('confirm-modal').classList.add('hidden');
}

/* ============================================================
   BEST RECORDS SCREEN
   ============================================================ */
function renderBest() {
  const records = Storage.getAll();
  const b = Calc.allBests(records);
  const el = document.getElementById('best-content');

  const val = (v, unit = '', fixed = 0) => {
    if (v === null || v === undefined) return `<span class="best-val no-data">-</span>`;
    const display = fixed > 0 ? Number(v).toFixed(fixed) : Number.isInteger(v) ? v : Number(v).toFixed(fixed);
    return `<span class="best-val">${display}${unit}</span>`;
  };

  el.innerHTML = `
    <div class="best-group">
      <h3>COUNT-UP</h3>
      ${bestItem('最高スコア', val(b.cuBest, 'pts'))}
      ${bestItem('平均スコア最高（1セッション）', val(b.cuAvgBest, 'pts', 1))}
    </div>

    <div class="best-group">
      <h3>01ゲーム 最少投数</h3>
      ${['301','501','701'].map(t => bestItem(t, val(b.zoBests[t], '投'))).join('')}
    </div>

    <div class="best-group">
      <h3>01ゲーム 最高 3投平均</h3>
      ${['301','501','701'].map(t => bestItem(t, val(b.zoAvgBests[t], '', 1))).join('')}
    </div>

    <div class="best-group">
      <h3>クリケット 10カウント最少投数</h3>
      ${CRICKET_NUMS.map(n => bestItem(n, val(b.cricketBests[n], '投'))).join('')}
    </div>

    <div class="best-group">
      <h3>ROTATION 最高MPR（完走した練習）</h3>
      ${bestItem('全体', val(b.rotBests.total, '', 2))}
      ${CRICKET_NUMS.map(n => bestItem(n, val(b.rotBests[n], '', 2))).join('')}
    </div>

    <div class="best-group">
      <h3>月間ベスト</h3>
      ${bestItem('最多練習日数', val(b.mBestDays, '日'))}
      ${bestItem('最多投擲数', b.mBestDarts !== null ? `<span class="best-val">${b.mBestDarts.toLocaleString()}投</span>` : `<span class="best-val no-data">-</span>`)}
      ${bestItem('最多練習時間', val(b.mBestMinutes, '分'))}
    </div>

    <div class="best-group goals-group">
      <h3>目標設定（今月）</h3>
      <p class="goals-hint">今月の平均実績と比較します</p>
      ${buildGoalItem('cuScore',  'COUNT-UP 平均スコア', 'pts', '例: 500')}
      ${buildGoalItem('zo501Avg', '501 3投平均',         '',    '例: 60.0')}
      ${buildGoalItem('mDays',    '月間練習日数',         '日',  '例: 20')}
      <div class="goal-cricket-header">クリケット 平均投数目標（少ないほど達成）</div>
      <div class="goal-cricket-grid">
        ${CRICKET_NUMS.map(n => buildCricketGoalItem(n)).join('')}
      </div>
      <div class="goal-cricket-header">ROTATION MPR目標（高いほど達成）</div>
      <div class="goal-cricket-grid">
        ${['total', ...CRICKET_NUMS].map(n => buildRotGoalItem(n)).join('')}
      </div>
    </div>
  `;
}

function bestItem(label, valueHtml) {
  return `<div class="best-item"><span class="best-label">${label}</span>${valueHtml}</div>`;
}

/* ============================================================
   RANKING SCREEN
   ============================================================ */
function renderRanking() {
  const el = document.getElementById('ranking-content');
  el.innerHTML = `
    <div class="period-tabs">
      <button class="period-tab ${State.rankPeriod === '7'   ? 'active' : ''}" onclick="setRankPeriod('7')">過去7日</button>
      <button class="period-tab ${State.rankPeriod === '30'  ? 'active' : ''}" onclick="setRankPeriod('30')">過去30日</button>
      <button class="period-tab ${State.rankPeriod === 'all' ? 'active' : ''}" onclick="setRankPeriod('all')">全期間</button>
    </div>
    <div id="ranking-body">${renderRankingBody()}</div>
  `;
}

function setRankPeriod(p) {
  State.rankPeriod = p;
  document.getElementById('ranking-body').innerHTML = renderRankingBody();
  document.querySelectorAll('.period-tab').forEach(btn => {
    btn.classList.toggle('active', btn.textContent.includes(p === 'all' ? '全期間' : `過去${p}日`));
  });
}

function renderRankingBody() {
  const all    = Storage.getAll();
  const days   = State.rankPeriod === 'all' ? null : parseInt(State.rankPeriod);
  const recs   = Calc.filterDays(all, days);
  const avgs   = Calc.cricketAverages(recs);
  const hasData = CRICKET_NUMS.filter(n => avgs[n] !== null);
  const rotHtml = rotStatsHtml(recs);

  if (!hasData.length) {
    if (rotHtml) return rotHtml;
    return '<div class="empty-state"><p>この期間のデータがありません</p></div>';
  }

  const order = [...hasData].sort((a, b) => avgs[a] - avgs[b]);
  const max   = Math.max(...order.map(n => avgs[n]));

  return `
    <div class="rank-table">
      <div class="rank-table-title">10カウント 平均投数（少ないほど得意）</div>
      ${order.map((n, i) => `
        <div class="rank-row">
          <div class="rank-num r${i + 1}">${i + 1}</div>
          <div class="rank-name">${n}</div>
          <div class="rank-bar"><span style="width:${(avgs[n] / max * 100).toFixed(1)}%"></span></div>
          <div class="rank-score">${avgs[n].toFixed(1)}<small>投</small></div>
        </div>`).join('')}
    </div>` + rotHtml;
}

/* ============================================================
   MONTHLY REPORT SCREEN
   ============================================================ */
function renderMonthly() {
  const ym = State.monthlyYM;
  const el = document.getElementById('monthly-content');
  const records = Storage.getAll();
  const stats   = Calc.monthlyStats(records, ym);
  const prev    = Calc.monthlyStats(records, Utils.prevYM(ym));

  const monthLabel = Utils.formatMonthLabel(ym);

  const cmp = (cur, prevVal, unit = '', fixed = 0, lowerBetter = false) => {
    if (cur === null || cur === undefined) return '<span style="color:var(--text-muted)">-</span>';
    const fmt = v => v === null ? '-' : (fixed ? Number(v).toFixed(fixed) : v) + unit;
    if (prevVal === null || prevVal === undefined) return `<span style="color:var(--accent)">${fmt(cur)}</span>`;
    const diff   = cur - prevVal;
    const better = lowerBetter ? diff < 0 : diff > 0;
    const sign   = diff >= 0 ? '+' : '';
    const cls    = diff === 0 ? 'cmp-neu' : (better ? 'cmp-pos' : 'cmp-neg');
    const dAbs   = Math.abs(diff);
    const dFmt   = fixed ? dAbs.toFixed(fixed) : dAbs;
    return `<span style="color:var(--text-primary)">${fmt(cur)}</span> <span class="${cls}">(前月 ${diff >= 0 ? '+' : '-'}${dFmt}${unit})</span>`;
  };

  let html = `
    <div class="month-nav">
      <button class="month-nav-btn" onclick="changeMonth(-1)">◀</button>
      <h2>${monthLabel}</h2>
      <button class="month-nav-btn" onclick="changeMonth(1)">▶</button>
    </div>`;

  if (!stats) {
    html += `<div class="empty-state"><p>この月の記録はありません</p></div>`;
    el.innerHTML = html;
    return;
  }

  // Cricket improvement
  const improvements = CRICKET_NUMS
    .filter(n => stats.cricketAvg[n] !== null && prev !== null && prev.cricketAvg[n] !== null)
    .map(n => ({ n, diff: prev.cricketAvg[n] - stats.cricketAvg[n] }))
    .sort((a, b) => b.diff - a.diff);
  const mostImproved = improvements.length && improvements[0].diff > 0 ? improvements[0] : null;
  const worstNum = CRICKET_NUMS.filter(n => stats.cricketAvg[n] !== null).sort((a, b) => stats.cricketAvg[b] - stats.cricketAvg[a])[0];

  html += `
    <div class="monthly-card">
      <h3>月間サマリー</h3>
      ${detailRow('練習日数',   cmp(stats.days,         prev?.days,         '日'))}
      ${detailRow('練習時間',   cmp(stats.totalMinutes, prev?.totalMinutes, '分'))}
      ${detailRow('総投擲数',   cmp(stats.totalDarts,   prev?.totalDarts,   '投'))}
      ${detailRow('COUNT-UP最高', cmp(stats.cuBest,     prev?.cuBest,       'pts'))}
      ${detailRow('COUNT-UP平均', cmp(stats.cuAvg,      prev?.cuAvg,        'pts', 1))}
    </div>

    <div class="monthly-card">
      <h3>01ゲーム</h3>
      ${['301','501','701'].map(type => `
        <div style="margin-bottom:8px">
          <div style="font-size:13px;color:var(--text-muted);font-weight:700;margin-bottom:2px">${type}</div>
          ${detailRow('最少投数', cmp(stats.zoStats[type].minDarts, prev?.zoStats[type]?.minDarts, '投', 0, true))}
          ${detailRow('3投平均',  cmp(stats.zoStats[type].avgAvg,   prev?.zoStats[type]?.avgAvg,   '', 1))}
        </div>`).join('')}
    </div>

    <div class="monthly-card">
      <h3>クリケットナンバー別平均投数</h3>
      ${CRICKET_NUMS.map(n => stats.cricketAvg[n] !== null
        ? detailRow(n, cmp(stats.cricketAvg[n], prev?.cricketAvg?.[n], '投', 1, true))
        : ''
      ).join('')}
      ${mostImproved ? `<div class="highlight-box highlight-good">最も改善したナンバー: <strong>${mostImproved.n}</strong>（${mostImproved.diff.toFixed(1)}投改善）</div>` : ''}
      ${worstNum ? `<div class="highlight-box highlight-bad" style="margin-top:8px">最も苦手だったナンバー: <strong>${worstNum}</strong>（平均 ${stats.cricketAvg[worstNum].toFixed(1)}投）</div>` : ''}
    </div>
  `;

  if (stats.rotTotal.throws) {
    const m = RotCalc.mpr;
    html += `
      <div class="monthly-card">
        <h3>ROTATION MPR</h3>
        ${detailRow('全体', cmp(m(stats.rotTotal), prev ? m(prev.rotTotal) : null, '', 2))}
        ${CRICKET_NUMS.filter(n => stats.rotation[n]).map(n =>
          detailRow(n, cmp(m(stats.rotation[n]), prev ? m(prev.rotation[n]) : null, '', 2))).join('')}
      </div>`;
  }

  if (stats.memos.length) {
    html += `<div class="monthly-card"><h3>メモ一覧</h3>`;
    stats.memos.forEach(m => {
      html += `
        <div style="margin-bottom:12px;padding-bottom:12px;border-bottom:1px solid var(--border)">
          <div style="font-size:12px;color:var(--accent);margin-bottom:4px;font-weight:600">${Utils.formatDate(m.date)}</div>
          <div style="font-size:14px;color:var(--text-secondary);line-height:1.6">${Utils.esc(m.memo)}</div>
        </div>`;
    });
    html += `</div>`;
  }

  el.innerHTML = html;
}

function changeMonth(delta) {
  State.monthlyYM = delta < 0 ? Utils.prevYM(State.monthlyYM) : Utils.nextYM(State.monthlyYM);
  renderMonthly();
}

/* ============================================================
   SYNC BAR
   ============================================================ */
function renderSyncBar(user) {
  const bar  = document.getElementById('sync-bar');
  const text = document.getElementById('sync-status-text');
  const btn  = document.getElementById('sync-login-btn');
  if (!Cloud.isConfigured()) return;
  bar.classList.remove('hidden');
  if (user) {
    text.innerHTML = user.photoURL
      ? `<img src="${Utils.esc(user.photoURL)}" class="sync-avatar" referrerpolicy="no-referrer"> ${Utils.esc(user.displayName || user.email)}`
      : Utils.esc(user.displayName || user.email || 'ログイン中');
    btn.textContent = 'ログアウト';
    btn.className   = 'sync-btn sync-btn--out';
    btn.onclick = () => Cloud.signOut().then(() => showToast('ログアウトしました'));
  } else {
    text.textContent = 'Googleアカウントで同期';
    btn.textContent  = 'ログイン';
    btn.className    = 'sync-btn sync-btn--in';
    btn.onclick = () => Cloud.signIn().catch(() => showToast('ログインに失敗しました', 'error'));
  }
}

/* ============================================================
   INIT
   ============================================================ */
function init() {
  // カスタムUI初期化
  NumPad.init();
  CricketCountMode.init();
  RotationMode.init();

  // Firebase初期化・認証状態の監視
  Cloud.init();
  Cloud.onAuthChange(async user => {
    renderSyncBar(user);
    if (user) {
      const added = await Cloud.syncAll(user.uid);
      if (added === null) {
        showToast('同期できませんでした。記録はこの端末に保存されています', 'error');
        return;
      }
      showToast(added > 0 ? `クラウドから${added}件を取得しました` : '同期完了 ✓');
      if (hasUnsavedInput()) return;   // 入力中の画面は作り直さない
      const merged = Storage.deduplicate();
      if (State.screen === 'record') {
        const id = Storage.getById(State.editId)?.id || Storage.getAll().find(r => r.date === Utils.today())?.id;
        navigate('record', { editId: id });
      } else {
        navigate(State.screen);
      }
      if (merged) await Cloud.syncAll(user.uid);
    }
  });

  // 起動時: 同一日付の重複レコードをマージ
  if (Storage.deduplicate()) {
    showToast('同じ日付の記録をまとめました');
  }

  // Nav buttons
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const screen = btn.dataset.screen;
      if (!canLeaveForm()) return;
      // 記録タブは当日重複チェックを挟む
      if (screen === 'record') {
        goToRecord();
      } else {
        navigate(screen);
      }
    });
  });

  // Timer
  document.getElementById('timer-toggle').addEventListener('click', () => Timer.toggle());
  document.getElementById('timer-reset').addEventListener('click',  () => Timer.reset());

  // Record back button
  document.getElementById('record-back').addEventListener('click', () => {
    if (!canLeaveForm()) return;
    navigate(State.editId ? 'history' : 'home');
  });

  // Form — textarea以外でのEnterキーによる誤送信を防ぐ
  document.getElementById('practice-form').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') {
      e.preventDefault();
    }
  });
  document.getElementById('practice-form').addEventListener('submit', handleFormSubmit);
  document.getElementById('practice-form').addEventListener('input', () => FormDraft.save());
  document.querySelectorAll('[data-kind-btn]').forEach(btn => btn.addEventListener('click', () => {
    selectKind(btn.dataset.kindBtn);
    localStorage.setItem(RECORD_KIND_KEY, btn.dataset.kindBtn);
  }));
  document.getElementById('add-countup-game').addEventListener('click', () => {
    addCuGame();
    document.querySelector('#countup-games .game-row:last-child .input-score').click();
  });
  document.getElementById('add-zeroone-game').addEventListener('click', () => {
    const types = document.querySelectorAll('#zeroone-games .input-type');
    addZoGame(types.length ? types[types.length - 1].value : '501');   // 直前と同じ種別で始める
    document.querySelector('#zeroone-games .game-row:last-child .input-avg').click();
  });
  document.getElementById('add-cricket-round').addEventListener('click', () => { addCricketRound(); updateTotalCalc(); });

  // Delete confirm
  document.getElementById('confirm-yes').addEventListener('click', () => {
    if (pendingDeleteId) {
      const delId = pendingDeleteId;
      const mark  = Storage.remove(delId);
      const delUid = Cloud.getUser()?.uid;
      if (delUid && mark) Cloud.saveRecord(delUid, mark);
      closeConfirm();
      closeModal();
      showToast('記録を削除しました');
      renderHistory();
    }
  });
  document.getElementById('confirm-no').addEventListener('click', closeConfirm);
  document.getElementById('confirm-overlay').addEventListener('click', closeConfirm);

  // Celebration dismiss
  document.getElementById('celebration').addEventListener('click', () => {
    document.getElementById('celebration').classList.add('hidden');
  });

  // Initial render
  navigate('home');
}

document.addEventListener('DOMContentLoaded', init);
