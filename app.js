'use strict';
/* 제자리 — 정리정돈 사진 비교 앱.
   구역·사진·기록은 이 브라우저 IndexedDB, API 키·모델은 localStorage에만 저장한다. 서버 없음. */

const DEFAULT_MODEL = 'gemini-3.8-flash';
const MAX_SIDE = 1280;          // 저장·전송하는 사진의 긴 변(px)
const REQ_TIMEOUT = 90000;      // 분석 요청 제한 시간(ms)
const API = 'https://generativelanguage.googleapis.com/v1beta';

const $ = (s) => document.querySelector(s);
const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- 저장소 (IndexedDB) ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('tidycam', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('zones', { keyPath: 'id' });
        d.createObjectStore('records', { keyPath: 'id' }).createIndex('zoneId', 'zoneId');
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req ? req.result : undefined);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('저장하지 못했어요'));
    });
  },
  all(store) { return this.tx(store, 'readonly', (s) => s.getAll()); },
  get(store, id) { return this.tx(store, 'readonly', (s) => s.get(id)); },
  put(store, v) { return this.tx(store, 'readwrite', (s) => s.put(v)); },
  del(store, id) { return this.tx(store, 'readwrite', (s) => s.delete(id)); },
  byZone(zoneId) { return this.tx('records', 'readonly', (s) => s.index('zoneId').getAll(zoneId)); },
  delZone(zoneId) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(['zones', 'records'], 'readwrite');
      t.objectStore('zones').delete(zoneId);
      const idx = t.objectStore('records').index('zoneId');
      idx.openKeyCursor(IDBKeyRange.only(zoneId)).onsuccess = (e) => {
        const c = e.target.result; if (!c) return;
        t.objectStore('records').delete(c.primaryKey); c.continue();
      };
      t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  },
  clear() {
    return new Promise((res, rej) => {
      const t = this.db.transaction(['zones', 'records'], 'readwrite');
      t.objectStore('zones').clear(); t.objectStore('records').clear();
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  },
};
async function save(store, v) {
  try { await DB.put(store, v); return true; }
  catch (e) {
    toast(e && e.name === 'QuotaExceededError' ? '폰 저장 공간이 부족해 저장하지 못했어요' : '저장하지 못했어요. 다시 시도해 주세요', 3500);
    return false;
  }
}

/* ---------- 사진 주소 (화면을 바꿀 때 한꺼번에 해제) ---------- */
let pageUrls = [];
function url(blob) {
  if (!blob) return '';
  const u = URL.createObjectURL(blob); pageUrls.push(u); return u;
}
function releaseUrls() { pageUrls.forEach((u) => URL.revokeObjectURL(u)); pageUrls = []; }

/* ---------- 작은 도구 ---------- */
function toast(msg, ms = 2400) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}
const pad = (n) => String(n).padStart(2, '0');
function fmtDate(ts, withTime = true) {
  const d = new Date(ts);
  const s = `${d.getMonth() + 1}월 ${d.getDate()}일`;
  return withTime ? `${s} ${pad(d.getHours())}:${pad(d.getMinutes())}` : s;
}
function canvasToJpeg(c) { return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85)); }
async function shrink(file) {
  let src, w, hgt;
  try {
    src = await createImageBitmap(file, { imageOrientation: 'from-image' }); w = src.width; hgt = src.height;
  } catch {
    src = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
    w = src.naturalWidth; hgt = src.naturalHeight;
  }
  const k = Math.min(1, MAX_SIDE / Math.max(w, hgt));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(hgt * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  if (src.close) src.close(); else if (src.src) URL.revokeObjectURL(src.src);
  return { blob: await canvasToJpeg(c), w: c.width, h: c.height };
}
const toB64 = (blob) => new Promise((res, rej) => {
  const f = new FileReader();
  f.onload = () => res(String(f.result).split(',')[1]);
  f.onerror = rej; f.readAsDataURL(blob);
});

/* ---------- 설정값 ---------- */
const Cfg = {
  get key() { return localStorage.getItem('tc_key') || ''; },
  set key(v) { localStorage.setItem('tc_key', v.trim()); },
  get model() { return localStorage.getItem('tc_model') || DEFAULT_MODEL; },
  set model(v) { localStorage.setItem('tc_model', (v || '').trim().replace(/^models\//, '') || DEFAULT_MODEL); },
  get opacity() { return +(localStorage.getItem('tc_opacity') || 45); },
  set opacity(v) { localStorage.setItem('tc_opacity', v); },
  get camId() { return localStorage.getItem('tc_cam') || ''; },
  set camId(v) { localStorage.setItem('tc_cam', v); },
};

/* ---------- 화면 이동과 뒤로 가기 ----------
   화면은 주소의 #/ 뒤로 구분한다( '' 홈, z/ID 구역, r/ID 기록, settings ).
   카메라·시트도 기록(history)에 한 칸씩 올려서 안드로이드 뒤로 가기가 앱을 닫지 않고 그것부터 닫게 한다. */
let curRoute = null, renderTok = 0;
const ovStack = []; let popWaiters = [];
const routeFromHash = () => location.hash.replace(/^#\/?/, '');

function render(route) {
  curRoute = route;
  const [a, b] = route.split('/');
  if (a === 'z' && b) return openZone(b);
  if (a === 'r' && b) return openRecord(b);
  if (a === 'settings') return renderSettings();
  return renderHome();
}
function go(route, { replace = false } = {}) {
  const d = history.state?.d || 0;
  const st = { route, ov: 0, d: replace ? d : d + 1 };
  history[replace ? 'replaceState' : 'pushState'](st, '', '#/' + route);
  render(route);
}
function goBack(fallback) {
  if ((history.state?.d || 0) > 0) history.back(); else go(fallback, { replace: true });
}
function pushOverlay(onClose) {
  history.pushState({ ...(history.state || {}), ov: ovStack.length + 1 }, '', location.href);
  ovStack.push(onClose);
}
function closeOverlay() {
  return new Promise((res) => { popWaiters.push(res); history.back(); });
}
window.addEventListener('popstate', (e) => {
  const s = e.state || { route: routeFromHash(), ov: 0, d: 0 };
  while (ovStack.length > (s.ov || 0)) { const f = ovStack.pop(); try { f(); } catch (err) { console.error(err); } }
  const route = s.route ?? routeFromHash();
  if (route !== curRoute) render(route);
  const w = popWaiters; popWaiters = []; w.forEach((f) => f());
});
function show(name) {
  releaseUrls();
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('hidden', v.id !== 'view-' + name));
  window.scrollTo(0, 0);
}

/* ---------- 아래에서 올라오는 시트 ---------- */
let sheetOnClose = null;
function openSheet(html, onClose = null) {
  $('#sheet').innerHTML = html;
  $('#sheet').classList.remove('hidden'); $('#sheet-bg').classList.remove('hidden');
  sheetOnClose = onClose;
  pushOverlay(hideSheet);
}
function hideSheet() {
  $('#sheet').classList.add('hidden'); $('#sheet-bg').classList.add('hidden');
  if (document.activeElement && $('#sheet').contains(document.activeElement)) document.activeElement.blur();
  const f = sheetOnClose; sheetOnClose = null; if (f) f();
}
function closeSheet() { return $('#sheet').classList.contains('hidden') ? Promise.resolve() : closeOverlay(); }
$('#sheet-bg').onclick = () => closeSheet();

function ask({ title, text = '', ok = '확인', danger = false }) {
  return new Promise((res) => {
    let v = false;
    openSheet(`<h3>${h(title)}</h3>${text ? `<p>${h(text)}</p>` : ''}
      <div class="stack"><button id="ask-ok" class="${danger ? 'danger solid' : 'primary'}">${h(ok)}</button>
      <button id="ask-no" class="secondary">취소</button></div>`, () => res(v));
    $('#ask-ok').onclick = () => { v = true; closeSheet(); };
    $('#ask-no').onclick = () => closeSheet();
  });
}
function askText({ title, text = '', value = '', placeholder = '', ok = '확인', chips = [] }) {
  return new Promise((res) => {
    let v = null;
    openSheet(`<h3>${h(title)}</h3>${text ? `<p>${h(text)}</p>` : ''}
      <form id="ask-form" autocomplete="off">
        <input id="ask-input" type="text" maxlength="20" enterkeyhint="done" placeholder="${h(placeholder)}" value="${h(value)}">
        ${chips.length ? `<div class="chips">${chips.map((c) => `<button type="button" data-n="${h(c)}">${h(c)}</button>`).join('')}</div>` : ''}
        <div class="stack"><button class="primary" type="submit">${h(ok)}</button></div>
      </form>`, () => res(v));
    const inp = $('#ask-input');
    $('#sheet').querySelectorAll('.chips button').forEach((b) => (b.onclick = () => { inp.value = b.dataset.n; inp.focus(); }));
    $('#ask-form').onsubmit = (e) => {
      e.preventDefault();
      const t = inp.value.trim();
      if (!t) { toast('이름을 적어 주세요'); inp.focus(); return; }
      v = t.slice(0, 20); closeSheet();
    };
    setTimeout(() => inp.focus(), 280);
  });
}

/* ---------- 홈 ---------- */
async function renderHome() {
  const tok = ++renderTok;
  const [zones, recs] = await Promise.all([DB.all('zones'), DB.all('records')]);
  if (tok !== renderTok) return;
  show('home');
  zones.sort((a, b) => a.created - b.created);
  $('#key-banner').classList.toggle('hidden', !!Cfg.key || !zones.length);
  $('#home-empty').classList.toggle('hidden', zones.length > 0);
  const list = $('#zone-list'); list.innerHTML = '';
  zones.forEach((z) => {
    const mine = recs.filter((r) => r.zoneId === z.id);
    const last = mine.reduce((m, r) => Math.max(m, r.at), 0);
    const el = document.createElement('button');
    el.className = 'zone-card';
    el.innerHTML = `<div class="thumb"><img alt="" src="${url(z.ref)}"></div>
      <div class="meta"><b>${h(z.name)}</b><small>${mine.length ? `기록 ${mine.length}건 · ${fmtDate(last, false)}` : '아직 비교 전'}</small></div>`;
    el.onclick = () => go('z/' + z.id);
    list.appendChild(el);
  });
}
$('#home-settings').onclick = () => go('settings');
$('#banner-go').onclick = () => go('settings');
$('#add-zone').onclick = async () => {
  const name = await askText({
    title: '새 구역', text: '치우고 싶은 자리 하나를 골라 이름을 붙여 주세요.', placeholder: '예: 책상 위',
    ok: '다 치운 모습 찍으러 가기', chips: ['책상 위', '주방 상판', '거실 테이블', '현관', '침대 옆'],
  });
  if (!name) return;
  const shot = await openCamera({ title: `${name} · 제자리 사진`, hint: '다 치운 상태에서, 나중에도 같은 자리에 서서 찍을 수 있는 각도로 찍어 주세요.' });
  if (!shot) return;
  const z = { id: uid(), name, ref: shot, created: Date.now() };
  if (!(await save('zones', z))) return;
  toast('제자리 사진을 저장했어요');
  go('z/' + z.id);
};

/* ---------- 구역 ---------- */
async function openZone(id) {
  const tok = ++renderTok;
  const z = await DB.get('zones', id);
  if (tok !== renderTok) return;
  if (!z) return go('', { replace: true });
  const recs = (await DB.byZone(id)).sort((a, b) => b.at - a.at);
  if (tok !== renderTok) return;
  show('zone');
  $('#zone-title').textContent = z.name;
  $('#zone-ref').src = url(z.ref);
  const box = $('#zone-records'); box.innerHTML = '';
  if (!recs.length) box.innerHTML = '<p class="rec-empty">아직 비교한 기록이 없어요. 어질러졌을 때 위 버튼으로 찍어 보세요.</p>';
  recs.forEach((r) => {
    const el = document.createElement('button'); el.className = 'rec';
    const n = r.analysis?.items?.length || 0, done = (r.done || []).length;
    let sum = !r.analysis ? '분석 전' : n ? `벗어난 물건 ${n}개${done ? ` · ${Math.min(done, n)}개 치움` : ''}` : '모두 제자리';
    el.innerHTML = `<div class="pics"><img alt="" src="${url(r.before)}">
      ${r.after ? `<img alt="" src="${url(r.after)}">` : '<div class="todo">치운 뒤</div>'}</div>
      <div class="txt"><b>${fmtDate(r.at)}</b><small>${sum}</small>${r.after ? '<span class="tag">전후 완료</span>' : ''}</div>`;
    el.onclick = () => go('r/' + r.id);
    box.appendChild(el);
  });
}
const zoneIdNow = () => curRoute.split('/')[1];
$('#zone-back').onclick = () => goBack('');
$('#zone-compare').onclick = async () => {
  const z = await DB.get('zones', zoneIdNow()); if (!z) return;
  const shot = await openCamera({ title: z.name, overlay: z.ref, hint: '반투명한 제자리 사진과 가구 선이 겹치게 맞춘 뒤 찍어 주세요.' });
  if (!shot) return;
  const r = { id: uid(), zoneId: z.id, at: Date.now(), ref: z.ref, before: shot, after: null, afterAt: null, analysis: null, done: [] };
  if (!(await save('records', r))) return;
  pendingRun = r.id;
  go('r/' + r.id);
};
$('#zone-menu').onclick = () => {
  const zid = zoneIdNow();
  openSheet(`<h3>구역 관리</h3><div class="stack">
    <button id="m-rename" class="secondary">이름 바꾸기</button>
    <button id="m-reref" class="secondary">제자리 사진 다시 찍기</button>
    <button id="m-del" class="danger">이 구역과 기록 삭제</button></div>`);
  $('#m-rename').onclick = async () => {
    await closeSheet();
    const z = await DB.get('zones', zid);
    const n = await askText({ title: '이름 바꾸기', value: z.name, ok: '바꾸기' });
    if (n && n !== z.name) { z.name = n; if (await save('zones', z)) openZone(zid); }
  };
  $('#m-reref').onclick = async () => {
    await closeSheet();
    const z = await DB.get('zones', zid);
    const shot = await openCamera({ title: `${z.name} · 새 제자리 사진`, overlay: z.ref, hint: '다 치운 상태에서 찍어 주세요. 지난 기록은 그때의 제자리 사진과 함께 남아요.' });
    if (!shot) return;
    z.ref = shot;
    if (await save('zones', z)) { openZone(zid); toast('제자리 사진을 바꿨어요'); }
  };
  $('#m-del').onclick = async () => {
    await closeSheet();
    const z = await DB.get('zones', zid);
    if (!(await ask({ title: `“${z.name}” 구역을 지울까요?`, text: '제자리 사진과 전후 기록이 모두 지워지고 되돌릴 수 없어요.', ok: '삭제', danger: true }))) return;
    await DB.delZone(zid); toast('구역을 지웠어요'); goBack('');
  };
};

/* ---------- 기록(비교 결과) ---------- */
let pendingRun = null;
const view = { rid: null, tab: 'before', busy: false };
async function openRecord(id) {
  const tok = ++renderTok;
  const r = await DB.get('records', id);
  const z = r && await DB.get('zones', r.zoneId);
  if (tok !== renderTok) return;
  if (!r || !z) return go('', { replace: true });
  if (!r.ref) r.ref = z.ref; // 이전 판에서 만든 기록
  if (!r.done) r.done = [];
  show('result');
  if (view.rid !== id) { view.rid = id; view.tab = 'before'; }
  $('#result-title').textContent = z.name;
  $('#result-date').textContent = fmtDate(r.at);
  $('#result-back').onclick = () => goBack('z/' + z.id);
  const run = pendingRun === id; pendingRun = null;
  paintShots(r);
  if (run && !r.analysis) runAnalysis(r, z); else paintResult(r, z);
}
function paintShots(r) {
  const urls = { ref: url(r.ref), before: url(r.before), after: r.after ? url(r.after) : '' };
  const tabs = [['ref', '제자리'], ['before', '치우기 전'], ...(r.after ? [['after', '치운 뒤']] : [])];
  if (!urls[view.tab]) view.tab = 'before';
  const paint = () => {
    $('#res-tabs').innerHTML = tabs.map(([k, t]) => `<button role="tab" aria-selected="${k === view.tab}" data-k="${k}">${t}</button>`).join('');
    $('#res-img').src = urls[view.tab];
    $('#res-img').alt = tabs.find((t) => t[0] === view.tab)[1] + ' 사진';
    paintMarks(r);
  };
  $('#res-tabs').onclick = (e) => { const b = e.target.closest('button'); if (b) { view.tab = b.dataset.k; paint(); } };
  paint();
}
function paintMarks(r) {
  const box = $('#res-marks');
  const items = view.tab === 'before' && r.analysis?.items || [];
  box.innerHTML = items.map((it, i) => {
    const b = it.box; if (!b) return '';
    const x = (b[1] + b[3]) / 20, y = (b[0] + b[2]) / 20;
    return `<span class="mark${(r.done || []).includes(i) ? ' done' : ''}" style="left:${x}%;top:${y}%">${i + 1}</span>`;
  }).join('');
}
function paintResult(r, z) {
  const body = $('#res-body');
  const a = r.analysis, done = r.done || [];
  let html = '';
  if (a) {
    const n = a.items.length;
    html += `<div class="res-card"><p class="summary">${h(a.summary || (n ? `벗어난 물건이 ${n}개 있어요` : '제자리에 잘 있어요'))}</p>
      ${n ? `<div class="progress"><i style="width:${(Math.min(done.length, n) / n) * 100}%"></i></div><small class="prog-txt">${n}개 중 ${Math.min(done.length, n)}개 제자리로</small>` : ''}</div>`;
    if (a.first_task) {
      html += `<div class="res-card first"><h3>먼저 할 5분 일</h3><p>${h(a.first_task)}</p>${r.after ? '' : '<div id="timer-box"></div>'}</div>`;
    }
    if (n) {
      html += `<div class="res-card"><h3>제자리에서 벗어난 물건 <span class="dim">· 치우면 눌러서 표시</span></h3>` +
        a.items.map((it, i) => `<button class="item${done.includes(i) ? ' done' : ''}" data-i="${i}">
          <span class="num">${done.includes(i) ? '✓' : i + 1}</span>
          <span class="it-txt"><b>${h(it.item)}</b><span>지금: ${h(it.where_now)}</span><span class="to">제자리: ${h(it.where_should_be)}</span></span>
        </button>`).join('') + '</div>';
    }
  } else if (!Cfg.key) {
    html += `<div class="res-card"><p class="summary">AI 키를 넣으면 바로 분석해요</p>
      <p class="hint">사진은 저장해 두었어요. 설정에서 무료 Gemini 키를 넣고 돌아오면 됩니다.</p>
      <button class="primary" id="go-set">설정 열기</button></div>`;
  } else {
    html += `<div class="res-card"><p class="summary">아직 분석하지 않았어요</p>
      <p class="hint">제자리 사진과 비교해 벗어난 물건을 찾아요.</p><button id="b-run" class="primary">AI로 분석하기</button></div>`;
  }
  html += '<div class="res-actions">';
  if (!r.after) {
    html += `<button id="b-after" class="${a ? 'primary' : 'secondary'}">다 치웠어요 · 치운 뒤 사진 남기기</button>`;
  } else {
    html += `<div class="res-card done-card"><b>전후 기록 완료</b><small>치운 뒤 ${fmtDate(r.afterAt || r.at)} · 위에서 “치운 뒤”를 눌러 비교해 보세요</small></div>
      <button id="b-after" class="link-btn">치운 뒤 사진 다시 찍기</button>`;
  }
  if (a) html += '<button id="b-run" class="link-btn">다시 분석하기</button>';
  html += '<button id="b-del" class="link-btn">이 기록 삭제</button></div>';
  body.innerHTML = html;

  if ($('#go-set')) $('#go-set').onclick = () => go('settings');
  if ($('#b-run')) $('#b-run').onclick = () => runAnalysis(r, z);
  body.querySelectorAll('.item').forEach((b) => (b.onclick = async () => {
    const i = +b.dataset.i; const set = new Set(r.done || []);
    set.has(i) ? set.delete(i) : set.add(i);
    r.done = [...set].sort((x, y) => x - y);
    await save('records', r);
    if (navigator.vibrate) navigator.vibrate(12);
    const y = window.scrollY; paintResult(r, z); paintMarks(r); window.scrollTo(0, y);
  }));
  $('#b-after').onclick = async () => {
    const shot = await openCamera({ title: `${z.name} · 치운 뒤`, overlay: r.ref, hint: '제자리 사진에 맞춰 같은 각도로 찍어 주세요.' });
    if (!shot) return;
    r.after = shot; r.afterAt = Date.now();
    if (!(await save('records', r))) return;
    stopTimer();
    view.tab = 'after';
    if (curRoute === 'r/' + r.id) { releaseUrls(); paintShots(r); paintResult(r, z); window.scrollTo(0, 0); }
    toast('전후 기록에 남겼어요');
  };
  $('#b-del').onclick = async () => {
    if (!(await ask({ title: '이 기록을 지울까요?', text: '사진과 분석 결과가 지워지고 되돌릴 수 없어요.', ok: '삭제', danger: true }))) return;
    await DB.del('records', r.id); toast('기록을 지웠어요'); goBack('z/' + z.id);
  };
  paintTimer(r.id);
}
async function runAnalysis(r, z) {
  if (!Cfg.key) return paintResult(r, z);
  if (view.busy) return;
  view.busy = true;
  const here = () => curRoute === 'r/' + r.id;
  $('#res-body').innerHTML = `<div class="loading"><div class="spin"></div><div>제자리 사진과 비교하는 중…</div><small>보통 10~30초 걸려요</small></div>`;
  try {
    r.analysis = await analyze(r.ref, r.before);
    r.done = [];
    await save('records', r);
    if (here()) { paintResult(r, z); paintMarks(r); }
  } catch (e) {
    if (here()) {
      $('#res-body').innerHTML = `<div class="res-card"><p class="summary">분석하지 못했어요</p><p class="hint">${h(e.message)}</p>
        <button class="primary" id="b-retry">다시 시도</button><button class="link-btn" id="b-skip">나중에 하기</button></div>`;
      $('#b-retry').onclick = () => runAnalysis(r, z);
      $('#b-skip').onclick = () => paintResult(r, z);
    }
  } finally { view.busy = false; }
}

/* ---------- 5분 타이머 ---------- */
const timer = { end: 0, rid: null, id: 0, lock: null };
function startTimer(rid) {
  timer.end = Date.now() + 5 * 60 * 1000; timer.rid = rid;
  clearInterval(timer.id); timer.id = setInterval(tickTimer, 500);
  if (navigator.wakeLock) navigator.wakeLock.request('screen').then((l) => (timer.lock = l)).catch(() => {});
  paintTimer(rid);
}
function stopTimer() {
  clearInterval(timer.id); timer.end = 0; timer.rid = null;
  if (timer.lock) { timer.lock.release().catch(() => {}); timer.lock = null; }
}
function tickTimer() {
  const left = timer.end - Date.now();
  if (left <= 0) {
    const rid = timer.rid; stopTimer();
    if (navigator.vibrate) navigator.vibrate([250, 120, 250]);
    toast('5분 끝! 치운 뒤 사진을 남겨 보세요', 4000);
    paintTimer(rid);
    return;
  }
  const el = $('#timer-left');
  if (el) el.textContent = `${Math.floor(left / 60000)}:${pad(Math.floor(left / 1000) % 60)}`;
}
function paintTimer(rid) {
  const box = $('#timer-box'); if (!box || curRoute !== 'r/' + rid) return;
  if (timer.end && timer.rid === rid) {
    box.innerHTML = `<div class="timer"><span id="timer-left">5:00</span><button id="timer-stop" class="pill-w ghost">멈추기</button></div>`;
    $('#timer-stop').onclick = () => { stopTimer(); paintTimer(rid); };
    tickTimer();
  } else {
    box.innerHTML = `<button id="timer-go" class="pill-w">5분 타이머 시작</button>`;
    $('#timer-go').onclick = () => startTimer(rid);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && timer.end && navigator.wakeLock && (!timer.lock || timer.lock.released)) {
    navigator.wakeLock.request('screen').then((l) => (timer.lock = l)).catch(() => {});
  }
});

/* ---------- Gemini ---------- */
const PROMPT = `방 사진 두 장을 비교합니다. 첫 번째는 사용자가 다 치워 둔 "제자리" 기준 사진, 두 번째는 지금 사진입니다. 촬영 각도나 밝기가 조금 달라도 같은 공간입니다.
할 일: 기준 사진과 비교해 제자리를 벗어난 물건만 찾습니다.
규칙:
- 두 사진에서 분명히 보이는 차이만 적습니다. 흐리거나 가려져 확신이 없는 것, 각도·밝기·그림자 차이로 달라 보이는 것, 사람과 반려동물은 적지 않습니다.
- 기준 사진에 없던 물건이 생긴 것, 기준 사진의 물건이 다른 곳으로 옮겨진 것을 찾습니다.
- 물건은 최대 7개, 치웠을 때 달라 보이는 정도가 큰 순서로 적습니다.
- item: 물건 이름(짧게, 예: "검은 가방"). where_now: 지금 있는 곳. where_should_be: 있어야 할 곳. 모두 짧은 한국어로 씁니다.
- where_should_be는 기준 사진에서 그 물건이 실제로 있던 자리를 씁니다. 기준 사진에 없던 물건이면 "기준 사진에 없던 물건, 원래 두는 곳으로"라고 씁니다.
- box_2d: 두 번째(지금) 사진에서 그 물건의 위치 [ymin, xmin, ymax, xmax], 0~1000 정수.
- first_task: 5분 안에 끝낼 수 있으면서 효과가 가장 큰 일 하나를 한 문장으로 씁니다. 벗어난 물건이 없으면 빈 문자열.
- summary: 한 문장. 벗어난 물건이 없으면 "제자리에 잘 있어요"처럼 짧게 씁니다.
- 사진에 보이지 않는 것을 지어내지 않습니다.`;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          item: { type: 'STRING' }, where_now: { type: 'STRING' }, where_should_be: { type: 'STRING' },
          box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
        },
        required: ['item', 'where_now', 'where_should_be'],
      },
    },
    first_task: { type: 'STRING' },
  },
  required: ['summary', 'items', 'first_task'],
};

class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

async function apiFetch(path, opts = {}, key = Cfg.key) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), REQ_TIMEOUT);
  let resp;
  try {
    resp = await fetch(API + path, { ...opts, signal: ctl.signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key } });
  } catch (e) {
    throw new ApiError(e.name === 'AbortError' ? '응답이 너무 오래 걸려요. 인터넷 연결을 확인하고 다시 시도해 주세요.' : '인터넷에 연결되지 않았거나 구글 서버에 닿지 못했어요.', 0);
  } finally { clearTimeout(t); }
  if (!resp.ok) {
    let msg = ''; try { msg = (await resp.json()).error?.message || ''; } catch {}
    const s = resp.status;
    if ((s === 400 || s === 401 || s === 403) && /api key|API_KEY/i.test(msg)) throw new ApiError('API 키가 올바르지 않아요. 설정에서 키를 다시 붙여 넣어 주세요.', s);
    if (s === 403) throw new ApiError('이 키로는 쓸 수 없어요. AI Studio에서 키를 새로 만들어 보세요.', s);
    if (s === 404) throw new ApiError(`모델 “${Cfg.model}”을 찾지 못했어요. 설정에서 “저장하고 연결 확인”을 눌러 모델을 다시 골라 주세요.`, s);
    if (s === 429) throw new ApiError('무료 사용 한도에 닿았어요. 1분쯤 뒤에 다시 하거나, 하루 한도라면 내일 다시 해 주세요.', s);
    if (s >= 500) throw new ApiError('구글 서버가 지금 바빠요. 잠시 뒤 다시 시도해 주세요.', s);
    throw new ApiError(`요청이 실패했어요 (${s}). ${msg}`.trim(), s);
  }
  return resp.json();
}
async function generate(parts, withSchema, model = Cfg.model, key = Cfg.key) {
  const body = { contents: [{ role: 'user', parts }], generationConfig: { temperature: 0.2 } };
  if (withSchema) Object.assign(body.generationConfig, { responseMimeType: 'application/json', responseSchema: SCHEMA });
  const data = await apiFetch(`/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', body: JSON.stringify(body) }, key);
  const cand = data.candidates?.[0];
  const text = (cand?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('');
  if (!text) {
    if (data.promptFeedback?.blockReason || cand?.finishReason === 'SAFETY') throw new ApiError('AI가 이 사진은 분석하지 않겠다고 했어요. 다른 각도로 다시 찍어 보세요.', 0);
    throw new ApiError('AI가 답을 주지 않았어요. 다시 시도해 주세요.', 0);
  }
  return text;
}
/* 이 키로 쓸 수 있는 Flash 모델 목록. 좋은 것(정식판, 높은 버전, lite 아님)부터. */
async function listFlashModels(key = Cfg.key) {
  const data = await apiFetch('/models?pageSize=200', {}, key);
  const ver = (n) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((n) => /^gemini-.*flash/.test(n) && !/(image|tts|audio|live|thinking-exp|embedding|8b)/.test(n))
    .sort((a, b) => (/-lite/.test(a) - /-lite/.test(b)) || (/(preview|exp)/.test(a) - /(preview|exp)/.test(b)) || (ver(b) - ver(a)) || a.length - b.length);
}
async function analyze(refBlob, nowBlob) {
  const [a, b] = await Promise.all([toB64(refBlob), toB64(nowBlob)]);
  const parts = [
    { text: PROMPT },
    { text: '[첫 번째: 제자리 기준 사진]' }, { inline_data: { mime_type: 'image/jpeg', data: a } },
    { text: '[두 번째: 지금 사진]' }, { inline_data: { mime_type: 'image/jpeg', data: b } },
  ];
  let text;
  try { text = await generate(parts, true); }
  catch (e) {
    if (e.status !== 404) throw e;
    // 모델 이름이 바뀌었으면 쓸 수 있는 Flash 모델로 한 번 바꿔 다시 한다.
    let models = []; try { models = await listFlashModels(); } catch {}
    if (!models.length || models[0] === Cfg.model) throw e;
    Cfg.model = models[0]; toast(`모델을 ${models[0]}(으)로 바꿨어요`, 3000);
    text = await generate(parts, true);
  }
  let j;
  try { j = JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, '')); }
  catch { throw new ApiError('AI 답을 읽지 못했어요. 다시 시도해 주세요.', 0); }
  const okBox = (bx) => Array.isArray(bx) && bx.length === 4 && bx.every((v) => Number.isFinite(+v)) ? bx.map((v) => Math.max(0, Math.min(1000, +v))) : null;
  const items = (Array.isArray(j.items) ? j.items : []).slice(0, 7)
    .map((x) => ({ item: String(x.item || '').trim(), where_now: String(x.where_now || '').trim(), where_should_be: String(x.where_should_be || '').trim(), box: okBox(x.box_2d) }))
    .filter((x) => x.item);
  return { summary: String(j.summary || '').trim(), items, first_task: items.length ? String(j.first_task || '').trim() : '', model: Cfg.model, at: Date.now() };
}

/* ---------- 설정 ---------- */
function renderSettings() {
  ++renderTok;
  show('settings');
  $('#api-key').value = Cfg.key; $('#model').value = Cfg.model;
  $('#api-key').type = 'password'; $('#key-toggle').textContent = '보기'; setMsg('');
  const known = JSON.parse(localStorage.getItem('tc_models') || '[]');
  fillModels(known.length ? known : [DEFAULT_MODEL]);
  $('#storage-info').textContent = '';
  if (navigator.storage?.estimate) {
    Promise.all([navigator.storage.estimate(), navigator.storage.persisted ? navigator.storage.persisted() : false]).then(([e, p]) => {
      $('#storage-info').textContent = `쓰는 공간 약 ${Math.max(0.1, e.usage / 1048576).toFixed(1)}MB${p ? ' · 자동 삭제 방지 켜짐' : ''}`;
    }).catch(() => {});
  }
}
function fillModels(list) { $('#model-list').innerHTML = list.map((m) => `<option value="${h(m)}">`).join(''); }
function setMsg(t, cls = '') { const m = $('#key-msg'); m.textContent = t; m.className = 'msg ' + cls; }
$('#settings-back').onclick = () => goBack('');
$('#key-toggle').onclick = () => { const i = $('#api-key'); const p = i.type === 'password'; i.type = p ? 'text' : 'password'; $('#key-toggle').textContent = p ? '가리기' : '보기'; };
$('#key-save').onclick = async () => {
  const key = $('#api-key').value.trim();
  if (!key) { Cfg.key = ''; return setMsg('키를 먼저 붙여 넣어 주세요', 'err'); }
  Cfg.key = key; Cfg.model = $('#model').value;
  const btn = $('#key-save'); btn.disabled = true;
  setMsg('키를 확인하는 중…');
  try {
    let models = [];
    try { models = await listFlashModels(key); } catch (e) { if (e.status && e.status !== 404) throw e; }
    if (models.length) {
      localStorage.setItem('tc_models', JSON.stringify(models)); fillModels(models);
      if (!models.includes(Cfg.model)) { Cfg.model = models.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : models[0]; $('#model').value = Cfg.model; }
    }
    setMsg(`모델 ${Cfg.model}로 시험하는 중…`);
    await generate([{ text: '“ok”라고만 답하세요.' }], false);
    setMsg(`연결됐어요. ${Cfg.model} 모델로 분석해요.`, 'ok');
  } catch (e) { setMsg(e.message, 'err'); }
  finally { btn.disabled = false; }
};
$('#wipe').onclick = async () => {
  if (!(await ask({ title: '모든 데이터를 지울까요?', text: '구역, 사진, 기록이 모두 지워지고 되돌릴 수 없어요. API 키는 남아요.', ok: '모두 지우기', danger: true }))) return;
  await DB.clear(); toast('모두 지웠어요'); go('', { replace: true });
};

/* ---------- 카메라 ----------
   화면에 보이는 틀(cam-frame)을 실제 촬영되는 영상과 같은 비율로 맞춘다.
   그래서 보이는 그대로 찍히고, 겹쳐 보는 제자리 사진도 찍힐 범위와 정확히 겹친다. */
const cam = { open: false, stream: null, token: 0, reviewing: false, blob: null, result: null, resolve: null, overlay: false, refAR: 0 };
const video = $('#cam-video');

function openCamera({ title = '', overlay = null, hint = '' } = {}) {
  return new Promise((resolve) => {
    Object.assign(cam, { open: true, reviewing: false, blob: null, result: null, resolve, overlay: !!overlay, refAR: 0 });
    $('#camera').classList.remove('hidden'); document.body.classList.add('no-scroll');
    $('#cam-title').textContent = title;
    $('#cam-hint').textContent = hint; cam.hint = hint;
    $('#cam-frozen').classList.add('hidden'); $('#cam-review').classList.add('hidden'); $('#cam-controls').classList.remove('hidden');
    $('#cam-switch').classList.add('hidden');
    const ov = $('#cam-overlay');
    if (overlay) {
      ov.onload = () => { cam.refAR = ov.naturalWidth / ov.naturalHeight; checkTurn(); };
      ov.src = url(overlay); ov.classList.remove('hidden');
      $('#cam-opacity').value = Cfg.opacity; ov.style.opacity = Cfg.opacity / 100;
      $('#cam-opacity-wrap').classList.remove('hidden'); $('#cam-grid').classList.add('hidden');
    } else {
      ov.removeAttribute('src'); ov.classList.add('hidden');
      $('#cam-opacity-wrap').classList.add('hidden'); $('#cam-grid').classList.remove('hidden');
    }
    setFrameAR(3 / 4);
    pushOverlay(camClosed);
    startStream();
  });
}
function camClosed() {
  cam.open = false; cam.token++;
  stopStream();
  $('#camera').classList.add('hidden'); document.body.classList.remove('no-scroll');
  const r = cam.resolve; cam.resolve = null; if (r) r(cam.result);
}
function stopStream() {
  if (cam.stream) cam.stream.getTracks().forEach((t) => t.stop());
  cam.stream = null; video.srcObject = null;
}
function setFrameAR(ar) { if (ar > 0) $('#cam-frame').style.setProperty('--ar', ar); }
function camMsg(text, retry = false) {
  const m = $('#cam-msg');
  if (!text) { m.classList.add('hidden'); m.innerHTML = ''; return; }
  m.innerHTML = `<p>${h(text)}</p>${retry ? '<button id="cam-retry" class="cam-pill accent">카메라 다시 켜기</button>' : ''}`;
  m.classList.remove('hidden');
  if (retry) $('#cam-retry').onclick = () => startStream();
}
function checkTurn() {
  if (!cam.overlay || !cam.refAR || !video.videoWidth || cam.reviewing) return;
  const refLand = cam.refAR > 1, nowLand = video.videoWidth > video.videoHeight;
  $('#cam-hint').textContent = refLand === nowLand ? cam.hint
    : `제자리 사진은 폰을 ${refLand ? '가로' : '세로'}로 들고 찍었어요. 폰을 ${refLand ? '가로' : '세로'}로 돌려 맞춰 주세요.`;
  $('#cam-hint').classList.toggle('warn', refLand !== nowLand);
}
async function startStream() {
  const tok = ++cam.token;
  stopStream(); camMsg('');
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    camMsg('이 주소에서는 실시간 카메라가 켜지지 않아요. https 주소로 열어 주세요.\n지금은 아래 “앨범”으로 사진을 골라도 돼요.');
    return;
  }
  const size = { width: { ideal: 1920 }, height: { ideal: 1440 } };
  const tries = [];
  if (Cfg.camId) tries.push({ ...size, deviceId: { exact: Cfg.camId } });
  tries.push({ ...size, facingMode: { ideal: 'environment' } }, { facingMode: { ideal: 'environment' } }, true);
  let stream = null, err = null;
  for (const v of tries) {
    try { stream = await navigator.mediaDevices.getUserMedia({ video: v, audio: false }); break; }
    catch (e) { err = e; if (e.name === 'NotAllowedError' || e.name === 'SecurityError') break; }
    if (tok !== cam.token) return;
  }
  if (tok !== cam.token || !cam.open) { if (stream) stream.getTracks().forEach((t) => t.stop()); return; }
  if (!stream) {
    const n = err?.name;
    camMsg(n === 'NotAllowedError' || n === 'SecurityError'
      ? '카메라 권한이 꺼져 있어요.\n주소창 왼쪽 아이콘 → 권한 → 카메라 “허용”으로 바꾼 뒤 아래 버튼을 눌러 주세요.\n“앨범”으로 사진을 골라도 돼요.'
      : n === 'NotReadableError' || n === 'AbortError'
        ? '다른 앱이 카메라를 쓰고 있어요. 그 앱을 닫고 다시 켜 주세요.'
        : n === 'NotFoundError' ? '이 기기에서 카메라를 찾지 못했어요. “앨범”으로 사진을 골라 주세요.'
          : '카메라를 켜지 못했어요. 다시 켜 보거나 “앨범”으로 사진을 골라 주세요.', n !== 'NotFoundError');
    return;
  }
  cam.stream = stream;
  const track = stream.getVideoTracks()[0];
  track.onended = () => { if (cam.open && cam.stream === stream && !document.hidden) camMsg('카메라가 멈췄어요.', true); };
  video.srcObject = stream;
  try { await video.play(); } catch {}
  if (tok !== cam.token) return;
  // 뒤쪽 카메라가 여러 개인 폰에서만 바꾸기 버튼을 보인다.
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    $('#cam-switch').classList.toggle('hidden', cams.length < 2 || cam.reviewing);
  } catch {}
}
video.addEventListener('loadedmetadata', onVideoSize);
video.addEventListener('resize', onVideoSize);
function onVideoSize() {
  if (!video.videoWidth || cam.reviewing) return;
  setFrameAR(video.videoWidth / video.videoHeight); checkTurn();
}
$('#cam-switch').onclick = async () => {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    if (cams.length < 2) return;
    const cur = cam.stream?.getVideoTracks()[0]?.getSettings().deviceId;
    const i = cams.findIndex((d) => d.deviceId === cur);
    const next = cams[(i + 1) % cams.length];
    Cfg.camId = next.deviceId;
    await startStream();
    toast(`카메라 ${(i + 1) % cams.length + 1} / ${cams.length} · 다음에도 이 카메라로 켜요`);
  } catch { toast('카메라를 바꾸지 못했어요'); }
};
document.addEventListener('visibilitychange', () => {
  if (!cam.open) return;
  if (document.hidden) { cam.token++; stopStream(); }
  else if (!cam.reviewing) startStream();
});
$('#cam-opacity').oninput = (e) => { $('#cam-overlay').style.opacity = e.target.value / 100; Cfg.opacity = e.target.value; };
$('#cam-close').onclick = () => closeOverlay();
$('#cam-shutter').onclick = async () => {
  if (!cam.stream || !video.videoWidth) return toast('카메라가 아직 준비되지 않았어요');
  const k = Math.min(1, MAX_SIDE / Math.max(video.videoWidth, video.videoHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(video.videoWidth * k); c.height = Math.round(video.videoHeight * k);
  c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
  if (navigator.vibrate) navigator.vibrate(15);
  review(await canvasToJpeg(c), c.width / c.height);
};
$('#cam-file').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try { const s = await shrink(f); review(s.blob, s.w / s.h); }
  catch { toast('사진을 읽지 못했어요. 다른 사진을 골라 주세요'); }
};
function review(blob, ar) {
  if (!cam.open) return;
  cam.blob = blob; cam.reviewing = true; camMsg('');
  cam.token++; stopStream(); // 확인하는 동안 카메라를 끈다(배터리·발열)
  setFrameAR(ar);
  const fr = $('#cam-frozen'); fr.src = url(blob); fr.classList.remove('hidden');
  $('#cam-overlay').classList.add('hidden'); $('#cam-grid').classList.add('hidden'); $('#cam-switch').classList.add('hidden');
  $('#cam-opacity-wrap').classList.add('hidden');
  $('#cam-controls').classList.add('hidden'); $('#cam-review').classList.remove('hidden');
  $('#cam-hint').textContent = '이 사진으로 할까요?'; $('#cam-hint').classList.remove('warn');
}
$('#cam-retake').onclick = () => {
  cam.blob = null; cam.reviewing = false;
  $('#cam-frozen').classList.add('hidden'); $('#cam-review').classList.add('hidden'); $('#cam-controls').classList.remove('hidden');
  if (cam.overlay) { $('#cam-overlay').classList.remove('hidden'); $('#cam-opacity-wrap').classList.remove('hidden'); }
  else $('#cam-grid').classList.remove('hidden');
  $('#cam-hint').textContent = cam.hint;
  startStream();
};
$('#cam-use').onclick = () => { cam.result = cam.blob; closeOverlay(); };

/* ---------- 시작 ---------- */
(async function init() {
  try { await DB.open(); }
  catch {
    document.body.innerHTML = '<p style="padding:30px;line-height:1.6">이 브라우저에서는 사진을 저장할 수 없어요.<br>시크릿(비공개) 창이라면 일반 창으로 다시 열어 주세요.</p>';
    return;
  }
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  const route = routeFromHash();
  history.replaceState({ route, ov: 0, d: history.state?.d || 0 }, '', '#/' + route);
  render(route);
})();
