'use strict';

/* ============================================================
   ROTATION
   1人で4人分を順番に投げる。3投ごとに次のナンバーへ移る。

   session = {
     id, rounds,
     sets: [{ nums: ['20','19','18','Bull'] }, ...],
     log:  'SMT...'   // 全投を投げた順に並べた文字列（M=ミス S D T）
   }
   何投目かだけでセット・ラウンド・ナンバーが決まるため log は文字列1本で足りる。
   （Firestore は配列の入れ子を保存できないので、その回避も兼ねる）
   ============================================================ */
const ROT_PLAYERS = 4;
const ROT_DARTS   = 3;
const ROT_MARKS   = { M: 0, S: 1, D: 2, T: 3 };

/* --- 計算 --- */
const RotCalc = {
  setSize(s) { return s.rounds * ROT_PLAYERS * ROT_DARTS; },
  size(s)    { return s.sets.length * this.setSize(s); },
  isDone(s)  { return s.log.length >= this.size(s); },

  // i 投目（0始まり）の位置
  pos(s, i) {
    const inSet = i % this.setSize(s);
    const turn  = Math.floor(inSet / ROT_DARTS);
    const set   = Math.floor(i / this.setSize(s));
    const player = turn % ROT_PLAYERS;
    return {
      set, player,
      round: Math.floor(turn / ROT_PLAYERS),
      dart:  inSet % ROT_DARTS,
      num:   s.sets[set]?.nums[player],
    };
  },

  empty() { return { throws: 0, marks: 0, M: 0, S: 0, D: 0, T: 0 }; },

  addThrow(st, c) {
    st.throws++;
    st.marks += ROT_MARKS[c];
    st[c]++;
  },

  mpr(st)  { return st && st.throws ? st.marks / st.throws * ROT_DARTS : null; },
  rate(st) { return st && st.throws ? (st.throws - st.M) / st.throws * 100 : null; },

  // 複数セッションをナンバー別に集計
  byNum(sessions) {
    const out = {};
    sessions.forEach(s => {
      for (let i = 0; i < s.log.length; i++) {
        const n = this.pos(s, i).num;
        this.addThrow(out[n] || (out[n] = this.empty()), s.log[i]);
      }
    });
    return out;
  },

  total(sessions) {
    const st = this.empty();
    sessions.forEach(s => { for (const c of s.log) this.addThrow(st, c); });
    return st;
  },

  // セット・プレイヤー別。rounds はラウンドごとのマーク数
  bySlot(s) {
    const out = s.sets.map(set => set.nums.map(num => ({ num, st: this.empty(), rounds: [] })));
    for (let i = 0; i < s.log.length; i++) {
      const p = this.pos(s, i);
      const slot = out[p.set][p.player];
      this.addThrow(slot.st, s.log[i]);
      slot.rounds[p.round] = (slot.rounds[p.round] || 0) + ROT_MARKS[s.log[i]];
    }
    return out;
  },

  sessions(records) { return records.flatMap(r => r.rotationPractice || []); },
  darts(list)       { return (list || []).reduce((n, s) => n + s.log.length, 0); },

  // 自己ベストは最後まで投げ切った練習だけを対象にする
  bests(records) {
    const best = { total: null };
    CRICKET_NUMS.forEach(n => { best[n] = null; });
    const put = (k, v) => { if (v !== null && (best[k] === null || v > best[k])) best[k] = v; };
    this.sessions(records).filter(s => this.isDone(s)).forEach(s => {
      put('total', this.mpr(this.total([s])));
      const by = this.byNum([s]);
      CRICKET_NUMS.forEach(n => put(n, this.mpr(by[n])));
    });
    return best;
  },
};

const rotFmt = v => (v === null || v === undefined ? '-' : v.toFixed(2));
const rotPct = v => (v === null || v === undefined ? '-' : `${Math.round(v)}%`);

/* --- 途中経過の保存（記録を保存するまで端末に残す） --- */
const RotDraft = (() => {
  const KEY = 'darts_rotation_drafts_v1';
  function all() {
    try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; }
  }
  function write(list) { localStorage.setItem(KEY, JSON.stringify(list)); }
  function put(s) {
    const list = all();
    const i = list.findIndex(d => d.id === s.id);
    if (i === -1) list.push(s); else list[i] = s;
    write(list);
  }
  function remove(ids) { write(all().filter(d => !ids.includes(d.id))); }
  return { all, put, remove };
})();

/* --- 設定（前回の内容を覚える） --- */
const RotConfig = (() => {
  const KEY = 'darts_rotation_config_v1';
  const DEFAULT_SETS = [['20', '19', '18', 'Bull'], ['17', '16', '15', 'Bull']];
  const MAX_SETS = 4;
  let cfg = null;

  function load() {
    try { cfg = JSON.parse(localStorage.getItem(KEY)); } catch { cfg = null; }
    if (!cfg?.sets?.length) cfg = { rounds: 10, sets: DEFAULT_SETS.map(nums => ({ nums: [...nums] })) };
  }
  function get() { if (!cfg) load(); return cfg; }
  function save() { localStorage.setItem(KEY, JSON.stringify(cfg)); render(); }

  function setRounds(d) { get().rounds = Math.min(30, Math.max(1, cfg.rounds + d)); save(); }
  function setSets(d) {
    const sets = get().sets;
    if (d > 0 && sets.length < MAX_SETS) sets.push({ nums: [...DEFAULT_SETS[sets.length % 2]] });
    if (d < 0 && sets.length > 1) sets.pop();
    save();
  }
  function setNum(si, pi, v) { get().sets[si].nums[pi] = v; save(); }

  function render() {
    const c  = get();
    const el = document.getElementById('rot-config');
    const step = (label, val, fn) => `
      <div class="rot-step">
        <span class="rot-step-label">${label}</span>
        <button type="button" aria-label="${label}を減らす" onclick="${fn}(-1)">−</button>
        <strong>${val}</strong>
        <button type="button" aria-label="${label}を増やす" onclick="${fn}(1)">＋</button>
      </div>`;
    el.innerHTML = `
      <div class="rot-steps">
        ${step('セット', c.sets.length, 'RotConfig.setSets')}
        ${step('ラウンド', c.rounds, 'RotConfig.setRounds')}
      </div>
      ${c.sets.map((set, si) => `
        <div class="rot-set-row">
          <span class="rot-set-label">${si + 1}セット目</span>
          ${set.nums.map((n, pi) => `
            <select aria-label="${si + 1}セット目 P${pi + 1}" onchange="RotConfig.setNum(${si}, ${pi}, this.value)">
              ${CRICKET_NUMS.map(v => `<option ${v === n ? 'selected' : ''}>${v}</option>`).join('')}
            </select>`).join('')}
        </div>`).join('')}
      <div class="rot-total">合計 ${c.sets.length * c.rounds * ROT_PLAYERS * ROT_DARTS}投</div>`;
  }
  return { get, setRounds, setSets, setNum, render };
})();

/* --- 結果の表（終了画面・詳細で共用） --- */
function rotTable(head, rows) {
  return `<div class="rot-table-wrap"><table class="rot-table">
    <thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>`;
}

function rotStatRow(label, st) {
  return [label, `<strong>${rotFmt(RotCalc.mpr(st))}</strong>`, rotPct(RotCalc.rate(st)), st.S, st.D, label === 'Bull' ? '-' : st.T];
}

function rotSessionHtml(s) {
  const total  = RotCalc.total([s]);
  const by     = RotCalc.byNum([s]);
  const slots  = RotCalc.bySlot(s);
  const thrown = slots.map(set => set.filter(x => x.st.throws));
  const head   = ['No.', 'MPR', '命中率', 'S', 'D', 'T'];

  let html = `
    <div class="rot-summary">
      <div><span>MPR</span><strong>${rotFmt(RotCalc.mpr(total))}</strong></div>
      <div><span>命中率</span><strong>${rotPct(RotCalc.rate(total))}</strong></div>
      <div><span>投数</span><strong>${total.throws}<small>/${RotCalc.size(s)}</small></strong></div>
    </div>`;

  thrown.forEach((set, si) => {
    if (!set.length) return;
    html += `<div class="rot-sub">${si + 1}セット目</div>` + rotTable(head, set.map(x => rotStatRow(x.num, x.st)));
  });

  // 複数の枠で投げたナンバー（Bull など）は合計も出す
  const repeated = CRICKET_NUMS.filter(n => thrown.flat().filter(x => x.num === n).length > 1);
  if (repeated.length) {
    html += `<div class="rot-sub">セット合計</div>` + rotTable(head, repeated.map(n => rotStatRow(n, by[n])));
  }

  html += `<details class="rot-details"><summary>ラウンドごとのマーク数</summary>`;
  thrown.forEach((set, si) => {
    if (!set.length) return;
    const n = Math.max(...set.map(x => x.rounds.length));
    html += `<div class="rot-sub">${si + 1}セット目</div>` + rotTable(
      ['R', ...set.map(x => x.num)],
      Array.from({ length: n }, (_, r) => [r + 1, ...set.map(x => x.rounds[r] ?? '-')]));
  });
  return html + `</details>`;
}

/* --- 全画面の入力モード --- */
const RotationMode = (() => {
  let s = null;
  const $ = id => document.getElementById(id);

  function start() {
    const c = RotConfig.get();
    open({ id: Utils.genId(), rounds: c.rounds, sets: c.sets.map(x => ({ nums: [...x.nums] })), log: '' });
  }

  function resume(id) {
    const d = RotDraft.all().find(x => x.id === id);
    if (d) open(d);
  }

  function open(session) {
    s = session;
    $('rot-mode').classList.remove('hidden');
    KeepAwake.update();
    RotCalc.isDone(s) ? showResult() : showPlay();
  }

  function push(c) {
    if (!s || RotCalc.isDone(s)) return;
    const before = RotCalc.pos(s, s.log.length);
    if (c === 'T' && before.num === 'Bull') return;
    s.log += c;
    RotDraft.put(s);
    if (RotCalc.isDone(s)) { showResult(); return; }
    renderPlay();
  }

  function undo() {
    if (!s || !s.log) return;
    s.log = s.log.slice(0, -1);
    s.log ? RotDraft.put(s) : RotDraft.remove([s.id]);
    showPlay();
  }

  function showPlay() {
    $('rot-play').classList.remove('hidden');
    $('rot-result').classList.add('hidden');
    renderPlay();
  }

  function renderPlay() {
    const i = s.log.length;
    const p = RotCalc.pos(s, i);
    const slots = RotCalc.bySlot(s)[p.set];
    const mark = c => (c === 'M' ? '×' : c);

    $('rot-progress').textContent = `セット ${p.set + 1}/${s.sets.length}　R ${p.round + 1}/${s.rounds}`;
    $('rot-players').innerHTML = slots.map((x, pi) => `
      <div class="rot-player ${pi === p.player ? 'active' : ''}">
        <span>P${pi + 1}</span><strong>${x.num}</strong><small>${rotFmt(RotCalc.mpr(x.st))}</small>
      </div>`).join('');

    const num = $('rot-number');
    if (num.dataset.turn !== String(i - p.dart)) {   // ナンバーが変わったら動きで知らせる
      num.dataset.turn = i - p.dart;
      num.classList.remove('rot-pop');
      void num.offsetWidth;
      num.classList.add('rot-pop');
    }
    num.textContent = p.num;

    const cur = s.log.slice(i - p.dart);
    $('rot-darts').innerHTML = [0, 1, 2].map(k =>
      `<span class="${cur[k] ? 'filled' : ''}">${cur[k] ? mark(cur[k]) : k + 1}</span>`).join('');

    const turnStart = i - p.dart;
    if (turnStart > 0) {
      const last = s.log.slice(turnStart - ROT_DARTS, turnStart);
      const marks = [...last].reduce((n, c) => n + ROT_MARKS[c], 0);
      const head = p.set > 0 && i === p.set * RotCalc.setSize(s) ? `${p.set + 1}セット目スタート！　` : '';
      $('rot-last').textContent = `${head}直前 ${RotCalc.pos(s, turnStart - 1).num}： ${[...last].map(mark).join(' ')}（${marks}マーク）`;
    } else {
      $('rot-last').textContent = '3投ごとに次のナンバーへ進みます';
    }

    $('rot-t').disabled    = p.num === 'Bull';
    $('rot-undo').disabled = i === 0;
  }

  function showResult() {
    $('rot-play').classList.add('hidden');
    $('rot-result').classList.remove('hidden');
    const done = RotCalc.isDone(s);
    $('rot-progress').textContent = done ? '練習完了' : '途中結果';
    $('rot-result-body').innerHTML = rotSessionHtml(s);
    $('rot-result-body').scrollTop = 0;
    $('rot-continue').textContent = done ? '1投戻す' : '練習に戻る';
  }

  // 途中なら結果画面へ。1投も投げていない、または結果画面からなら閉じる
  function exit() {
    if (s.log && !$('rot-play').classList.contains('hidden')) showResult();
    else close();
  }

  function close() {
    s = null;
    $('rot-mode').classList.add('hidden');
    KeepAwake.update();
    renderRotationForm();
    updateTotalCalc();
  }

  function addToForm() {
    State.rotations = State.rotations.filter(x => x.id !== s.id).concat(s);
    close();
    showToast('追加しました。「保存する」で記録されます');
  }

  function init() {
    $('rot-start').addEventListener('click', start);
    $('rot-miss').addEventListener('click', () => push('M'));
    $('rot-s').addEventListener('click', () => push('S'));
    $('rot-d').addEventListener('click', () => push('D'));
    $('rot-t').addEventListener('click', () => push('T'));
    $('rot-undo').addEventListener('click', undo);
    $('rot-close').addEventListener('click', exit);
    $('rot-continue').addEventListener('click', () => (RotCalc.isDone(s) ? undo() : showPlay()));
    $('rot-add').addEventListener('click', addToForm);
  }

  return { init, resume };
})();

/* --- 記録フォーム内の表示 --- */
function renderRotationForm() {
  RotConfig.render();
  const card = (s, label, btns) => `
    <div class="cricket-round rot-card">
      <div>
        <div class="cricket-round-label">${label}</div>
        <div class="rot-card-stat">MPR <strong>${rotFmt(RotCalc.mpr(RotCalc.total([s])))}</strong>　${s.log.length}/${RotCalc.size(s)}投</div>
      </div>
      <div class="cricket-round-actions">${btns}</div>
    </div>`;

  const added  = State.rotations.map(s => s.id);
  const drafts = RotDraft.all().filter(d => !added.includes(d.id));

  document.getElementById('rot-list').innerHTML =
    drafts.map(d => card(d, '未保存の練習', `
      <button type="button" class="btn-count-start" onclick="RotationMode.resume('${d.id}')">${RotCalc.isDone(d) ? '結果を見る' : '▶ 再開'}</button>
      <button type="button" class="btn-remove" aria-label="破棄" onclick="discardRotationDraft('${d.id}')">✕</button>`)).join('') +
    State.rotations.map((s, i) => card(s, `ROTATION ${i + 1}`, `
      <button type="button" class="btn-remove" aria-label="外す" onclick="removeRotation('${s.id}')">✕</button>`)).join('');
}

function discardRotationDraft(id) {
  if (!confirm('この未保存の練習を破棄しますか？')) return;
  RotDraft.remove([id]);
  renderRotationForm();
  updateTotalCalc();
}

function removeRotation(id) {
  State.rotations = State.rotations.filter(s => s.id !== id);
  renderRotationForm();
  updateTotalCalc();
}

/* --- ランキング画面：ナンバー別スタッツと推移 --- */
function rotStatsHtml(records) {
  const list = records
    .flatMap(r => (r.rotationPractice || []).map(s => ({ date: r.date, s })))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!list.length) return '';

  const by   = RotCalc.byNum(list.map(x => x.s));
  const nums = CRICKET_NUMS.filter(n => by[n]).sort((a, b) => RotCalc.mpr(by[b]) - RotCalc.mpr(by[a]));

  const recent = list.slice(-5).map(x => ({ ...x, by: RotCalc.byNum([x.s]) }));
  const trend  = CRICKET_NUMS.filter(n => recent.some(x => x.by[n]))
    .map(n => [n, ...recent.map(x => rotFmt(RotCalc.mpr(x.by[n])))]);
  trend.push(['全体', ...recent.map(x => `<strong>${rotFmt(RotCalc.mpr(RotCalc.total([x.s])))}</strong>`)]);

  return `
    <div class="rank-table">
      <div class="rank-table-title">ROTATION ナンバー別（MPRが高い順）</div>
      ${rotTable(['No.', 'MPR', '命中率', 'S', 'D', 'T'], nums.map(n => rotStatRow(n, by[n])))}
    </div>
    <div class="rank-table">
      <div class="rank-table-title">ROTATION 直近${recent.length}回のMPR推移</div>
      ${rotTable(['No.', ...recent.map(x => Utils.formatDateShort(x.date))], trend)}
    </div>`;
}
