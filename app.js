import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, onAuthStateChanged, signInAnonymously, signOut } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getDatabase, ref, get, set, update, remove, push, onValue, onDisconnect, serverTimestamp, runTransaction,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';
import { firebaseConfig } from './firebase-config.js';
import { maskBad, hasBad } from './badwords.js?v=1';
import KEYWORDS from './keywords.js';
import {
  ANIMALS, ACCESSORIES, SLOTS, animalOf, accOf, animalImg, accHtml, cleanLook, lookAccHtml, canWearAcc,
} from './animals.js?v=15';
import { createPlaza } from './plaza2d.js?v=15';
import { THEMES, DEFAULT_THEME, themeOf, themeImg } from './themes.js?v=3';
import { updateAds } from './ads.js?v=1';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const COUNTDOWN_MS = 3000;
const MAX_PLAYERS = 10;
const HOST_TIMEOUT_MS = 30 * 1000; // 방장이 이 시간 이상 연결이 끊기면 방장을 넘김

// ---------- 저장소 (실패해도 동작하도록) ----------
const ls = (() => { try { return localStorage; } catch { return null; } })();
const ss = (() => { try { return sessionStorage; } catch { return null; } })();
const store = {
  get(k, s = ls) { try { return s ? s.getItem(k) : null; } catch { return null; } },
  set(k, v, s = ls) { try { s && s.setItem(k, v); } catch {} },
  del(k, s = ls) { try { s && s.removeItem(k); } catch {} },
};
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
let playerId = null; // Firebase 익명 로그인의 uid (이 브라우저의 번호)
// 닉네임·캐릭터·테마는 서버가 아니라 이 브라우저에만 저장
const NICK_KEY = 'nr.nick';
const LOOK_KEY = 'nr.look';
const THEME_KEY = 'nr.theme';
let myNick = store.get(NICK_KEY) || '';
// 이 창(탭)의 번호: 같은 계정이 여러 창·기기에서 같은 방에 들어오면 마지막 창만 남김
const TAB_ID = newId();

// ---------- Firebase ----------
const firebaseApp = initializeApp(firebaseConfig);
const db = getDatabase(firebaseApp);
let clockOffset = 0; // 서버시간 - 내시간
onValue(ref(db, '.info/serverTimeOffset'), (s) => { clockOffset = s.val() || 0; });
const now = () => Date.now() + clockOffset;

const roomRef = (code, ...rest) => ref(db, ['rooms', code, ...rest].join('/'));

// ---------- 상태 ----------
let room = null; // { code, hostId, mode, timeLimitMin, state, round, start, target, startAt, players: [] }
let currentCode = null;
let unsubscribeRoom = null;
let arrivedAt = null; // '도착' 버튼 누른 시각 (서버 기준)
let lastPhase = null;

// ---------- 확장 프로그램 연동 ----------
// 확장 프로그램(extension/game.js)과 window.postMessage로 대화
const ext = { ready: false, race: null, sentKey: null, writtenKey: null };
const toExt = (type, data = {}) => window.postMessage({ source: 'nr-page', type, ...data }, location.origin);
window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.source !== 'nr-ext') return;
  const msg = e.data;
  if (msg.type === 'READY') {
    ext.ready = true;
    ext.version = msg.version;
    ext.race = msg.race;
    renderGuide();
    if (!extOk() && !ext.minWarned) { ext.minWarned = true; toast(extMsg(), 'warning'); }
    render();
    syncExt();
  } else if (msg.type === 'STATE') {
    ext.race = msg.race;
    onExtState();
  } else if (msg.type === 'CHAT_SEND') {
    // 나무위키 탭의 채팅창에서 보낸 메시지 (지금 레이스 중인 방에만)
    if (room && extRaceIsCurrent()) sendChat(msg.text);
  } else if (msg.type === 'ERROR') {
    console.warn('[확장 프로그램]', msg.message);
  }
});
// 확장 프로그램의 내용 스크립트가 늦게 준비될 수 있으니 응답이 올 때까지 몇 번 물어봄
[0, 300, 1000, 2500, 5000].forEach((ms) => setTimeout(() => { if (!ext.ready) toExt('PING'); }, ms));

// 자동 기록 확장 프로그램이 있어야 준비·시작·오늘의 챔피언 도전을 할 수 있음
const NEED_EXT_MSG = '자동 기록 확장 프로그램을 설치해야 게임에 참가할 수 있어요. 시작 화면의 \'자동 기록 확장 프로그램 설치\'를 참고해 주세요.';
// 확장 프로그램이 이 버전보다 낮으면 게임에 참가할 수 없음 (규칙이 바뀐 버전: 1.7.0 = '이전 문서로'는 막다른 문서에서만)
const EXT_MIN = '1.8.0';
const verGte = (a, b) => {
  const x = String(a || '0').split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return true;
};
// 자동 조종 브라우저(셀레니움 같은 봇)에서는 참가 불가
const BOT = navigator.webdriver === true;
const BOT_MSG = '자동 조종 브라우저(봇)에서는 게임에 참가할 수 없어요. 평소 쓰는 크롬으로 들어와 주세요.';
const extOk = () => !BOT && ext.ready && verGte(ext.version, EXT_MIN);
const OLD_EXT_MSG = `확장 프로그램을 새 버전(${EXT_MIN})으로 업데이트해야 게임에 참가할 수 있어요. 준비 막대의 '업데이트 방법'을 눌러 주세요.`;
const extMsg = () => (BOT ? BOT_MSG : ext.ready ? OLD_EXT_MSG : NEED_EXT_MSG);
// 준비한 사람의 확장 프로그램 버전이 충분한지 (예전 화면에서 준비한 사람은 버전이 없어서 '업데이트 필요')
const playerExtOk = (p) => typeof p?.ext === 'string' && verGte(p.ext, EXT_MIN);
const raceKey = () => (room ? `${room.code}/${room.round}` : null);
const extRaceIsCurrent = () => ext.race && room && ext.race.code === room.code && ext.race.round === room.round && ext.race.playerId === playerId;

// 게임 단계가 바뀔 때마다 확장 프로그램에 알림
function syncExt() {
  if (!ext.ready) return;
  const ph = phase();
  const racing = (ph === 'countdown' || ph === 'playing') && me()?.status === 'playing';
  const makeBoard = () => ({
    mode: room.mode,
    players: ranking(room).map((p) => ({
      id: p.id, name: p.name, status: p.status, me: p.id === playerId,
      clicks: p.clicks ?? null, elapsed: p.elapsed ?? null, leg: p.leg || 0, dq: !!p.dq, hints: p.hints || 0,
    })),
    total: targetsOf(room).length,
    // 힌트 카운트다운 (확장 프로그램 1.8.0부터 나무위키 화면에 표시). until은 내 PC 시계 기준
    wait: (() => {
      const w = hintWait();
      return w ? { until: w.until - clockOffset, who: w.who.map((p) => p.id), names: w.who.map((p) => p.name), winners: room.winners || 1 } : null;
    })(),
  });
  // 도착한 뒤 게임 페이지를 새로고침했으면 이어서 (판이 끝난 것을 알려줘야 나무위키 탭이 닫힘)
  if (!racing && !ext.sentKey && !ext.leftKey && extRaceIsCurrent()) ext.sentKey = raceKey();
  if (racing && ext.sentKey !== raceKey()) {
    ext.sentKey = raceKey();
    toExt('RACE', {
      race: {
        code: room.code, round: room.round, playerId, mode: room.mode,
        start: room.start, target: room.target, targets: targetsOf(room),
        startAt: room.startAt - clockOffset, // 내 PC 시계 기준으로 변환
      },
    });
  } else if (!racing && ext.sentKey) {
    // 판이 끝났거나 포기하면 기록 중지 (도착한 경우엔 판이 끝날 때까지 '도착!' 표시 유지)
    const inRound = ph === 'countdown' || ph === 'playing';
    if (!inRound || me()?.status !== 'finished') {
      ext.sentKey = null;
      ext.boardSent = null;
      ext.chatSent = null;
      ext.leftKey = inRound ? raceKey() : null; // 포기·실격으로 먼저 빠짐
      toExt('STOP', { ended: !inRound, board: makeBoard() });
      return;
    }
  }
  // 먼저 빠진 사람도 판이 끝나면 알려서 나무위키 탭이 닫히게 함 (확장 프로그램 1.10.0부터)
  if (ext.leftKey && ph === 'results') {
    if (ext.leftKey === raceKey()) toExt('STOP', { ended: true, board: makeBoard() });
    ext.leftKey = null;
  }
  // 나무위키 탭에 실시간 순위 보내기
  if (ext.sentKey && ext.sentKey === raceKey()) {
    const board = makeBoard();
    const json = JSON.stringify(board);
    if (ext.boardSent !== json) {
      ext.boardSent = json;
      toExt('BOARD', { code: room.code, round: room.round, board });
    }
    // 나무위키 탭 채팅창: 이번 판이 시작된 뒤의 대화 중 최근 5개 (시작할 땐 비어 있음)
    const chat = chatList()
      .filter((m) => typeof m.t === 'number' && m.t >= (room.startAt || 0))
      .slice(-5)
      .map((m) => ({ id: m.id, name: room.players.find((p) => p.id === m.pid)?.name || m.name || '', text: m.text, t: m.t, me: m.pid === playerId }));
    const chatJson = JSON.stringify(chat);
    if (ext.chatSent !== chatJson) {
      ext.chatSent = chatJson;
      toExt('CHAT', { code: room.code, round: room.round, chat });
    }
  }
}

// 확장 프로그램이 보낸 기록을 Firebase에 저장
function onExtState() {
  if (room?.state === 'playing') renderProgress();
  if (!extRaceIsCurrent() || me()?.status !== 'playing') return;
  const r = ext.race;
  const relay = room.mode === 'relay';
  // 예전 버전 확장 프로그램은 릴레이의 중간 목표를 모르므로 기록하지 않음
  if (relay && !Array.isArray(r.legT)) {
    if (!ext.oldWarned) { ext.oldWarned = true; toast('릴레이 모드는 확장 프로그램을 업데이트해야 기록돼요. (1.3.0 이상)', 'warning'); }
    return;
  }
  const key = `${raceKey()}/${r.steps.length}/${r.finished}/${r.leg}/${r.hints || 0}/${r.violations || 0}/${r.away || 0}/${!!r.dq}`;
  if (ext.writtenKey === key) return;
  const prevLeg = me()?.leg || 0;
  ext.writtenKey = key;
  const hints = r.hints || 0;
  const clicksMode = room.mode === 'clicks';
  const data = {
    auto: true,
    steps: r.steps,
    path: r.steps.map((s) => s.title),
    clicks: r.clicks + (clicksMode ? hints * HINT_CLICKS : 0),
    violations: r.violations,
    hints,
    returns: r.returns || 0,
    away: r.away || 0,
  };
  // 위반 3회 → 실격 (포기와 같이 처리하되 실격으로 표시)
  if (r.dq && !r.finished) {
    data.status = 'gaveup';
    data.dq = true;
  }
  if (relay) {
    data.leg = r.leg;
    data.legTimes = r.legT.map((t) => Math.max(0, t + clockOffset - room.startAt));
    const targets = targetsOf(room);
    if (!r.finished && r.leg > prevLeg) toast(`${r.leg}번째 목표 도착! 다음 목표: ${targets[r.leg]}`, 'success');
  }
  if (r.finished) {
    data.status = 'finished';
    data.elapsed = Math.max(0, r.finishT + clockOffset - room.startAt) + (clicksMode ? 0 : hints * HINT_MS);
  }
  update(roomRef(room.code, 'players', playerId), data).catch((e) => console.error(e));
  if (r.finished) toast('도착! 기록이 저장됐어요.', 'success');
  else if (data.dq) toast('규칙 위반 2회로 실격됐어요.', 'error');
}

// 힌트 페널티: 최소 클릭은 +3클릭, 타임어택·릴레이·오늘의 챔피언은 +30초
const HINT_MS = 30 * 1000;
const HINT_CLICKS = 3;
const hintPenaltyText = (mode, n) => (mode === 'clicks' ? `+${n * HINT_CLICKS}클릭` : `+${n * HINT_MS / 1000}초`);

// 도착한 사람을 기록(힌트 페널티 포함) 순으로
const podiumFinishers = () => room.players.filter((p) => p.status === 'finished').sort((a, b) => (a.elapsed || 0) - (b.elapsed || 0));
// 힌트 카운트다운: 설정한 등수(1~3등) 안에 힌트 페널티가 붙은 기록이 있으면,
// 그 기록(실제 도착 + 30초)만큼 시간이 지날 때까지 게임을 끝내지 않음 → 다른 사람이 그 안에 도착하면 앞설 수 있음
// 기다리는 중이면 { until(서버 시각), who(아직 확정 안 된 사람들) }, 아니면 null
function hintWait() {
  if (!room || room.state !== 'playing' || room.mode === 'clicks' || room.daily) return null;
  const k = room.winners || 1;
  const fin = podiumFinishers();
  if (fin.length < k) return null;
  const t = now() - room.startAt;
  const until = room.startAt + (fin[k - 1].elapsed || 0);
  if (now() >= until) return null;
  return { until, who: fin.slice(0, k).filter((p) => (p.elapsed || 0) > t) };
}
let hintWaitShown = null; // 이번 판에 안내 알림을 띄웠는지 (판 시작 시각)
function renderHintWait() {
  const box = $('#play-hintwait');
  const w = room?.state === 'playing' ? hintWait() : null;
  box.classList.toggle('hidden', !w);
  if (!w) return;
  const sec = Math.max(1, Math.ceil((w.until - now()) / 1000));
  const names = w.who.map((p) => `${esc(p.name)}님`).join(', ');
  const mine = w.who.some((p) => p.id === playerId);
  const status = me()?.status;
  const k = room.winners || 1;
  const place = k > 1 ? `${k}등 안에 들어요` : '이겨요';
  box.querySelector('.hw-sec').textContent = `${sec}초`;
  box.querySelector('.hw-msg').innerHTML = mine
    ? `힌트 페널티가 붙어서 아직 순위가 확정되지 않았어요. ${sec}초 안에 아무도 도착하지 못하면 순위가 그대로 확정돼요!`
    : status === 'playing'
      ? `${names}이 힌트를 쓰고 도착해서 기록에 페널티가 붙었어요. <b>${sec}초 안에 도착하면</b> 앞설 수 있어요! 못 하면 ${names}이 ${place}.`
      : `${names}이 힌트를 쓰고 도착했어요. 페널티 시간만큼 ${sec}초 뒤에 순위가 확정돼요.`;
  if (hintWaitShown !== room.startAt) {
    hintWaitShown = room.startAt;
    toast(mine ? '힌트 페널티 때문에 다른 사람에게 따라잡을 시간이 주어져요.' : `${w.who.map((p) => p.name).join(', ')}님이 힌트를 쓰고 도착했어요! ${sec}초 안에 도착하면 앞설 수 있어요.`, 'warning');
  }
}

function renderProgress() {
  const el = $('#play-progress');
  const r = extRaceIsCurrent() ? ext.race : null;
  if (!ext.ready || !r || me()?.status === 'waiting') { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  const last = r.steps[r.steps.length - 1];
  if (!last) {
    el.innerHTML = '위 버튼으로 나무위키를 열면 기록이 시작돼요.';
    return;
  }
  el.innerHTML = `<b>${r.clicks}클릭</b> · 지금 문서 <b>${esc(last.title)}</b>`
    + (r.hints ? `<br>💡 힌트 ${r.hints}회 (${hintPenaltyText(room.mode, r.hints)})` : '')
    + (r.violations ? `<br><span class="warn">규칙 위반 ${r.violations}/${r.maxStrikes || 2}회 (${r.maxStrikes || 2}회면 실격)</span>` : '')
    + (r.away ? `<br><span class="warn">다른 탭을 본 횟수 ${r.away}회</span>` : '');
}

const params = new URLSearchParams(location.search);
// 초대 링크(?room=ABCD)로 들어오면 '초대받은 방 참가하기' 버튼을 보여줌
const inviteCode = /^[A-Z0-9]{4}$/i.test(params.get('room') || '') ? params.get('room').toUpperCase() : null;
if (inviteCode) {
  $('#btn-invite').textContent = `초대받은 방 (${inviteCode}) 참가하기`;
  $('#btn-invite').classList.remove('hidden');
}

// ---------- 받은 데이터 정리 (보안) ----------
// 방 데이터는 참가자가 직접 쓰므로, 숫자여야 하는 칸에 글자(화면을 조작하는 코드 등)가 들어 있으면 버림
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const PLAYER_NUMS = ['clicks', 'hints', 'violations', 'returns', 'away', 'leg', 'elapsed', 'joinedAt', 'offlineSince', 'jumpAt'];
const PLAYER_BOOLS = ['dq', 'auto', 'online', 'ready'];
const PLAYER_STATUS = ['waiting', 'playing', 'finished', 'gaveup'];
function cleanPlayer(id, p) {
  const o = { ...p, id, name: maskBad(String(p.name ?? '')) };
  for (const k of PLAYER_NUMS) if (k in o && !isNum(o[k])) delete o[k];
  for (const k of PLAYER_BOOLS) if (k in o && typeof o[k] !== 'boolean') delete o[k];
  if ('status' in o && !PLAYER_STATUS.includes(o.status)) o.status = 'waiting';
  if ('ext' in o && (typeof o.ext !== 'string' || o.ext.length > 16)) delete o.ext;
  if ('sid' in o && (typeof o.sid !== 'string' || o.sid.length > 64)) delete o.sid;
  if ('legTimes' in o) o.legTimes = Array.isArray(o.legTimes) ? o.legTimes.filter(isNum) : [];
  if ('path' in o) o.path = Array.isArray(o.path) ? o.path.map((t) => String(t ?? '')) : [];
  if ('steps' in o) o.steps = Array.isArray(o.steps) ? o.steps.filter((s) => s && typeof s === 'object').map((s) => ({ ...s, title: String(s.title ?? '') })) : [];
  return o;
}
const ROOM_NUMS = ['round', 'startAt', 'endedAt', 'createdAt', 'winners', 'legs', 'timeLimitMin'];
function cleanRoom(v) {
  const o = { ...v };
  for (const k of ROOM_NUMS) if (k in o && !isNum(o[k])) delete o[k];
  if (isNum(o.winners)) o.winners = Math.min(3, Math.max(1, Math.round(o.winners)));
  for (const k of ['start', 'target']) if (k in o) o[k] = String(o[k] ?? '');
  if ('targets' in o) o.targets = Array.isArray(o.targets) ? o.targets.map((t) => String(t ?? '')) : null;
  return o;
}

// ---------- 유틸 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const namuUrl = (t) => 'https://namu.wiki/w/' + encodeURIComponent(t);
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim();
// 닉네임 최대 길이 (실시간 순위 상자에 한 줄로 보이도록)
const NICK_MAX = 8;
function fmtTime(ms) {
  if (ms == null) return '-';
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
const fmtTimePrecise = (ms) => (ms == null ? '-' : `${fmtTime(ms)}.${Math.floor((ms % 1000) / 100)}`);
let toastTimer;
// Ant Design의 message처럼 화면 위쪽에 잠깐 뜨는 알림
const icon = (id, cls = '') => `<svg class="ic ${cls}"><use href="#i-${id}"/></svg>`;
const MSG_ICON = { info: ['info', 'var(--color-primary)'], success: ['check', 'var(--color-success)'], warning: ['warn', 'var(--color-warning)'], error: ['close', 'var(--color-error)'] };
function toast(msg, kind = 'info') {
  const el = $('#toast');
  const [id, color] = MSG_ICON[kind] || MSG_ICON.info;
  el.innerHTML = `<svg class="ic" style="color:${color}"><use href="#i-${id}"/></svg><span>${esc(msg)}</span>`;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}
const modeLabel = (m) => ({ clicks: '최소 클릭', relay: '릴레이' }[m] || '타임어택');
const MODE_DESC = {
  time: '목표 문서에 가장 먼저 도착한 사람이 이기고, 그 순간 게임이 끝나요.',
  clicks: '가장 적은 클릭으로 도착한 사람이 이겨요. 클릭 수가 같으면 더 빨리 도착한 사람이 이겨요.',
  relay: '목표가 하나씩 공개돼요. 지금 목표에 도착해야 다음 목표가 나와요. 모든 목표를 가장 먼저 지나간 사람이 이기고, 그 순간 게임이 끝나요.',
};
const modeDesc = (m, winners = 1) => {
  const d = MODE_DESC[m] || MODE_DESC.time;
  return m !== 'clicks' && winners > 1 ? d.replace('그 순간 게임이 끝나요', `${winners}등까지 도착하면 게임이 끝나요`) : d;
};
// 이번 판의 목표 목록 (릴레이가 아니면 목표 1개)
const targetsOf = (r) => (Array.isArray(r?.targets) && r.targets.length ? r.targets : [r?.target]);
// 지금 쫓고 있는 목표 (릴레이는 도착한 만큼 다음 목표)
const legOf = (p) => Math.min(p?.leg || 0, targetsOf(room).length - 1);
const show = (screen) => {
  $$('.screen').forEach((el) => el.classList.toggle('hidden', el.id !== 'screen-' + screen));
  updateAds(screen);
};
const isHost = () => room?.hostId === playerId;
const me = () => room?.players.find((p) => p.id === playerId);

// 서로 다른 키워드 n+1개 (시작 1개 + 목표 n개). 지난 판의 시작/마지막 목표와는 겹치지 않게
function pickKeywords(prev, n = 1) {
  const avoid = new Set(prev ? [prev.start, prev.target] : []);
  const pool = KEYWORDS.filter((k) => !avoid.has(k));
  const picked = [];
  while (picked.length < n + 1) {
    const k = pool[Math.floor(Math.random() * pool.length)];
    if (!picked.includes(k)) picked.push(k);
  }
  const [start, ...targets] = picked;
  return { start, targets, target: targets[targets.length - 1] };
}

function ranking(r) {
  const players = r.players.filter((p) => p.status && p.status !== 'waiting');
  const finished = players.filter((p) => p.status === 'finished');
  finished.sort((a, b) => (r.mode === 'clicks' ? a.clicks - b.clicks || a.elapsed - b.elapsed : a.elapsed - b.elapsed));
  const rest = players.filter((p) => p.status !== 'finished');
  // 릴레이: 아직 못 끝낸 사람은 더 많은 목표를, 더 빨리 지난 사람이 앞
  if (r.mode === 'relay') {
    const lastT = (p) => (p.legTimes?.length ? p.legTimes[p.legTimes.length - 1] : Infinity);
    rest.sort((a, b) => (a.status === 'gaveup') - (b.status === 'gaveup') || (b.leg || 0) - (a.leg || 0) || lastT(a) - lastT(b));
  }
  return [...finished, ...rest];
}

// 지금 화면 단계: lobby / countdown / playing / results
function phase() {
  if (!room) return 'home';
  if (room.state === 'playing') return now() < room.startAt ? 'countdown' : 'playing';
  return room.state;
}

// ---------- 방 입장/퇴장 ----------
function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

function setHomeError(msg) { $('#home-error').textContent = msg || ''; }

// 방 데이터 + 정리용 활동 기록(roomIndex)을 함께 만듦
function createRoomData(code, data) {
  return update(ref(db), {
    [`rooms/${code}`]: data,
    [`roomIndex/${code}`]: { lastActive: serverTimestamp() },
  });
}

async function createRoom(name) {
  let code;
  for (let i = 0; i < 10; i++) {
    code = makeCode();
    if (!(await get(roomRef(code))).exists()) break;
  }
  await createRoomData(code, {
    hostId: playerId,
    mode: 'time',
    timeLimitMin: 0,
    state: 'lobby',
    round: 0,
    createdAt: serverTimestamp(),
    players: { [playerId]: { name, status: 'waiting', online: true, joinedAt: serverTimestamp(), char: myLook(), sid: TAB_ID } },
  });
  enterRoom(code);
}

// 같은 방에 같은 닉네임이 있으면 뒤에 번호를 붙임: 민수, 민수(2), 민수(3)
function uniqueName(players, name) {
  const used = new Set(Object.entries(players).filter(([id]) => id !== playerId).map(([, p]) => p?.name));
  let out = name;
  for (let i = 2; used.has(out); i++) out = `${name}(${i})`;
  return out;
}

const fullMsg = () => `방이 가득 찼어요. (최대 ${MAX_PLAYERS}명)`;
// 거의 동시에 들어와서 인원이 넘쳤으면 늦게 들어온 사람이 다시 나감
async function leaveIfOverfull(code) {
  const players = (await get(roomRef(code, 'players'))).val() || {};
  const mine = players[playerId]?.joinedAt;
  const before = Object.entries(players).filter(([id, p]) => id !== playerId && p?.name && (p.joinedAt || 0) <= mine).length;
  if (before < MAX_PLAYERS) return;
  await remove(roomRef(code, 'players', playerId));
  throw new Error(fullMsg());
}

async function joinRoom(code, name) {
  const snap = await get(roomRef(code));
  if (!snap.exists()) throw new Error('존재하지 않는 방 코드예요.');
  const players = snap.val().players || {};
  if (snap.val().kicked?.[playerId]) throw new Error('방장이 이 방에서 내보냈어요.');
  if (snap.val().closed) throw new Error('방장이 없앤 방이에요.');
  if (players[playerId]?.name) {
    const patch = { online: true, offlineSince: null, char: myLook(), sid: TAB_ID };
    if (name) patch.name = uniqueName(players, name);
    await update(roomRef(code, 'players', playerId), patch);
  } else {
    if (!name) throw new Error('닉네임을 입력해주세요.');
    if (Object.values(players).filter((p) => p?.name).length >= MAX_PLAYERS) throw new Error(fullMsg());
    // 게임 도중에 들어오면 'waiting'(관전) 상태로 있다가 다음 판부터 참가
    const record = { name: uniqueName(players, name), status: 'waiting', online: true, joinedAt: serverTimestamp(), char: myLook(), sid: TAB_ID };
    if (snap.val().locked && snap.val().hostId !== playerId) await joinLocked(code, record);
    else {
      try {
        await set(roomRef(code, 'players', playerId), record);
      } catch (e) {
        // 서버가 막으면 비밀번호가 걸린 방일 수 있음 → 비밀번호를 물어봄
        if (!/permission.denied/i.test(`${e?.code} ${e?.message}`)) throw e;
        await joinLocked(code, record);
      }
    }
    await leaveIfOverfull(code);
  }
  enterRoom(code);
}

// ---------- 방 비밀번호 (숫자 4자리) ----------
// 비밀번호는 roomPw/<코드>에 있고 방장만 읽을 수 있음. 들어오는 사람은 roomKeys/<코드>/<나>에 입력한 비밀번호를 쓰고,
// 서버 규칙이 둘이 같을 때만 방에 들어오게 함 (2초에 한 번만 시도 가능)
const ROOM_PW_RE = /^[0-9]{4}$/;
const ROOM_PW_GAP_MS = 2200;
let roomPwTriedAt = 0;
function askRoomPw(msg = '') {
  const dlg = $('#roompw-dialog');
  $('#roompw-input').value = '';
  $('#roompw-error').textContent = msg;
  dlg.showModal();
  $('#roompw-input').focus();
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; $('#roompw-form').removeEventListener('submit', onSubmit); dlg.removeEventListener('close', onClose); resolve(v); };
    const onSubmit = (e) => {
      if (e.submitter?.value !== 'ok') return;
      e.preventDefault();
      const pw = $('#roompw-input').value.trim();
      if (!ROOM_PW_RE.test(pw)) { $('#roompw-error').textContent = '숫자 4자리를 입력해 주세요.'; return; }
      finish(pw);
      dlg.close();
    };
    const onClose = () => { if (!dlg.open) finish(null); }; // 앞서 닫힌 창의 늦게 온 'close' 신호는 무시
    $('#roompw-form').addEventListener('submit', onSubmit);
    dlg.addEventListener('close', onClose);
  });
}
async function joinLocked(code, record) {
  let msg = '';
  for (;;) {
    const pw = await askRoomPw(msg);
    if (pw == null) throw new Error('비밀번호를 입력하지 않아서 방에 들어가지 않았어요.');
    // 너무 빨리 다시 시도하면 서버가 막으므로 잠깐 기다림
    const wait = roomPwTriedAt + ROOM_PW_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    roomPwTriedAt = Date.now();
    try {
      await update(ref(db), { [`roomKeys/${code}/${playerId}`]: { pw, at: serverTimestamp() }, [`rooms/${code}/players/${playerId}`]: record });
      return;
    } catch (e) {
      if (!/permission.denied/i.test(`${e?.code} ${e?.message}`)) throw e;
      msg = '비밀번호가 맞지 않아요. 다시 입력해 주세요.';
    }
  }
}
// 방장: 비밀번호 켜기·바꾸기·끄기
let roomPwShown = { code: null, pw: '' };
async function loadRoomPw() {
  if (!room || !isHost() || !room.locked) return;
  if (roomPwShown.code === room.code) return;
  roomPwShown = { code: room.code, pw: '' };
  const pw = (await get(ref(db, `roomPw/${room.code}`)).catch(() => null))?.val() || '';
  roomPwShown.pw = pw;
  if (document.activeElement !== $('#room-pw')) $('#room-pw').value = pw;
}
// 스위치를 켰지만 아직 저장하지 않은 상태 (입력칸만 열림)
let roomPwOpen = false;
function syncRoomLockUI() {
  if (!room) return;
  const host = isHost();
  const on = !!room.locked || (host && roomPwOpen);
  $('#room-lock').setAttribute('aria-checked', String(on));
  $('#room-pw-box').classList.toggle('hidden', !(host && on));
  if (!on && document.activeElement !== $('#room-pw')) $('#room-pw').value = '';
}
$('#room-lock').onclick = async () => {
  if (!isHost()) return;
  if (room.locked) {
    roomPwOpen = false;
    await update(ref(db), { [`rooms/${room.code}/locked`]: null, [`roomPw/${room.code}`]: null });
    roomPwShown = { code: null, pw: '' };
    $('#room-pw').value = '';
    toast('비밀번호를 껐어요. 이제 누구나 들어올 수 있어요.', 'info');
  } else {
    // 저장 전이면 켜고 끄기만 (입력칸 열기/닫기)
    roomPwOpen = !roomPwOpen;
    if (!roomPwOpen) $('#room-pw').value = '';
  }
  syncRoomLockUI();
  if (roomPwOpen && !room.locked) $('#room-pw').focus();
};
$('#room-pw-save').onclick = async () => {
  if (!isHost()) return;
  const pw = $('#room-pw').value.trim();
  if (!ROOM_PW_RE.test(pw)) { toast('비밀번호는 숫자 4자리로 정해 주세요.', 'warning'); return; }
  try {
    await update(ref(db), { [`roomPw/${room.code}`]: pw, [`rooms/${room.code}/locked`]: true });
    roomPwShown = { code: room.code, pw };
    toast(`비밀번호를 ${pw}(으)로 정했어요. 들어올 사람에게 알려 주세요.`, 'success');
  } catch (e) {
    toast(/permission.denied/i.test(`${e?.code} ${e?.message}`) ? '비밀번호를 저장하지 못했어요. 데이터베이스 규칙을 다시 게시했는지 확인해 주세요.' : e.message, 'error');
  }
};
$('#room-pw').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/[^0-9]/g, '').slice(0, 4); });
$('#roompw-input').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/[^0-9]/g, '').slice(0, 4); });

function enterRoom(code) {
  roomPwOpen = false;
  currentCode = code;
  store.set('nr.room', code, ss);
  history.replaceState(null, '', '?room=' + code);
  setupPresence();
  unsubscribeRoom?.();
  unsubscribeRoom = onValue(roomRef(code), (snap) => {
    const v = snap.val();
    if (v?.closed) {
      const byMe = v.hostId === playerId;
      leaveLocal();
      if (v.closed === 'idle') toast(`${IDLE_CLOSE_MIN}분 동안 게임을 시작하지 않아서 방이 닫혔어요.`, 'warning');
      else toast(byMe ? '방을 없앴어요.' : '방장이 방을 없앴어요.', byMe ? 'success' : 'warning');
      return;
    }
    // 같은 계정이 다른 창(또는 다른 기기)에서 이 방에 들어옴 → 이 창은 방에서 나감
    const sid = v?.players?.[playerId]?.sid;
    if (typeof sid === 'string' && sid !== TAB_ID) {
      leaveLocal();
      store.del('nr.room', ss);
      toast('같은 계정으로 다른 창(또는 다른 기기)에서 이 방에 들어와서, 이 창은 방에서 나왔어요. 한 계정은 한 창에서만 할 수 있어요.', 'warning');
      return;
    }
    const kicked = !!v?.kicked?.[playerId];
    if (!v || !v.players?.[playerId]?.name || kicked) {
      leaveLocal();
      toast(kicked ? '방장이 방에서 내보냈어요.' : v ? '방에서 나왔어요.' : '방이 사라졌어요.', 'warning');
      return;
    }
    const prevPhase = phase();
    room = {
      code,
      ...cleanRoom(v),
      // 이름이 없는 항목은 내보낸 사람의 연결 끊김 기록이 남은 것이므로 무시
      players: Object.entries(v.players || {}).filter(([, p]) => p?.name).map(([id, p]) => cleanPlayer(id, p)),
    };
    room.ghosts = Object.entries(v.players || {}).filter(([id, p]) => !p?.name || v.kicked?.[id]).map(([id]) => id);
    if (prevPhase === 'countdown' && phase() === 'playing') toast('출발! 링크만 타고 목표 문서까지 가세요.', 'success');
    if ((prevPhase === 'countdown' || prevPhase === 'playing') && phase() === 'results') showEnd();
    announceArrivals();
    submitDailyIfDone();
    render();
    maintain();
  });
}

// 게임이 끝나면 화면 가운데에 '게임 완료!' 알림
function showEnd() {
  const dlgEnd = $('#end-dialog');
  if (room.daily) {
    const mine = me();
    $('#end-winner').innerHTML = mine?.status === 'finished' ? `도전 완료! <b>${fmtTimePrecise(mine.elapsed)}</b>` : '도착하지 못했어요';
    const msg = dailyMsg.key === `${room.code}/${room.round}` ? dailyMsg.text : '기록을 확인하는 중…';
    $('#end-sub').textContent = mine?.status === 'finished' ? msg : '다시 도전해 보세요!';
    $('#end-podium').innerHTML = '';
    if (dlg.open) dlg.close();
    if (!$('#end-dialog').open) $('#end-dialog').showModal();
    return;
  }
  const finished = ranking(room).filter((p) => p.status === 'finished');
  const winner = finished[0];
  const myRank = finished.findIndex((p) => p.id === playerId) + 1;
  const score = (p) => (room.mode === 'clicks' ? `${p.clicks}클릭 · ${fmtTimePrecise(p.elapsed)}` : `${fmtTimePrecise(p.elapsed)} · ${p.clicks}클릭`);
  const mine = me();
  const myStage = mine?.status && mine.status !== 'finished' && room.mode === 'relay' ? `나는 ${mine.leg || 0}/${targetsOf(room).length}단계` : '';
  if (!winner) {
    $('#end-winner').textContent = '도착한 사람이 없어요';
    $('#end-sub').textContent = room.timeLimitMin ? '제한 시간이 끝났어요.' : '';
  } else if (myRank) {
    $('#end-winner').innerHTML = `축하해요! <b>${myRank}등</b>이에요 ${myRank === 1 ? '🎉' : '👏'}`;
    $('#end-sub').textContent = finished.length > 1 ? '' : score(winner);
  } else {
    $('#end-winner').innerHTML = `1등 <b>${esc(winner.name)}</b>`;
    $('#end-sub').textContent = finished.length > 1 ? myStage : [score(winner), myStage].filter(Boolean).join(' · ');
  }
  // 2명 이상 도착했으면 3등까지 순위 표시
  const medal = ['🥇', '🥈', '🥉'];
  $('#end-podium').innerHTML = finished.length > 1
    ? finished.slice(0, 3).map((p, i) => `<li class="${p.id === playerId ? 'me' : ''}"><span>${medal[i]}</span><span class="nm">${esc(p.name)}</span><span class="sc">${score(p)}</span></li>`).join('')
    : '';
  if (dlg.open) dlg.close();
  if (!dlgEnd.open) dlgEnd.showModal();
}

// 릴레이 단계 표시: 지난 목표는 초록 점, 지금 찾는 목표는 파란 테두리
function legDots(p, total) {
  const leg = p.status === 'finished' ? total : p.leg || 0;
  const dots = Array.from({ length: total }, (_, i) => `<i class="${i < leg ? 'on' : i === leg && p.status === 'playing' ? 'cur' : ''}"></i>`).join('');
  return `<span class="legs" title="${leg}/${total}단계">${dots}</span>`;
}

// 게임 화면에서도 다른 사람이 도착하면 알림
let arrivalsSeen = { key: null, ids: new Set() };
function announceArrivals() {
  const key = raceKey();
  const finished = room.players.filter((p) => p.status === 'finished');
  const legs = new Map(room.players.map((p) => [p.id, p.leg || 0]));
  if (arrivalsSeen.key !== key) {
    arrivalsSeen = { key, ids: new Set(finished.map((p) => p.id)), legs };
    return;
  }
  if (room.state !== 'playing') return;
  // 릴레이: 다른 사람이 중간 목표를 지나면 알림
  if (room.mode === 'relay') {
    const total = targetsOf(room).length;
    for (const p of room.players) {
      const leg = p.leg || 0;
      if (p.id !== playerId && p.status === 'playing' && leg > (arrivalsSeen.legs.get(p.id) || 0) && leg < total) {
        toast(`${p.name}님이 ${leg}번째 목표를 지났어요! (${leg}/${total})`, 'info');
      }
    }
    arrivalsSeen.legs = legs;
  }
  for (const p of finished) {
    if (arrivalsSeen.ids.has(p.id)) continue;
    arrivalsSeen.ids.add(p.id);
    if (p.id !== playerId) toast(`${p.name}님 도착! (${fmtTimePrecise(p.elapsed)} · ${p.clicks}클릭)`, 'success');
  }
}

// 접속 상태 표시: 연결이 끊기면 서버가 자동으로 online=false 처리
function setupPresence() {
  if (!currentCode) return;
  onDisconnect(roomRef(currentCode, 'players', playerId, 'online')).set(false);
  onDisconnect(roomRef(currentCode, 'players', playerId, 'offlineSince')).set(serverTimestamp());
}
onValue(ref(db, '.info/connected'), async (s) => {
  if (!s.val() || !currentCode) return;
  setupPresence();
  const snap = await get(roomRef(currentCode, 'players', playerId));
  if (snap.exists()) update(roomRef(currentCode, 'players', playerId), { online: true, offlineSince: null });
});

async function leaveRoom() {
  const code = currentCode;
  const r = room;
  leaveLocal();
  if (!code) return;
  const others = (r?.players || []).filter((p) => p.id !== playerId);
  if (others.length === 0) {
    await update(ref(db), { [`rooms/${code}`]: null, [`lobbies/${code}`]: null, [`roomIndex/${code}`]: null, [`roomPw/${code}`]: null, [`roomKeys/${code}`]: null });
    return;
  }
  const updates = { [`players/${playerId}`]: null };
  if (r.hostId === playerId) updates.hostId = (others.find((p) => p.online) || others[0]).id;
  await update(roomRef(code), updates);
}

function leaveLocal() {
  showReadyBar(false);
  unsubscribeRoom?.();
  unsubscribeRoom = null;
  if (currentCode) {
    onDisconnect(roomRef(currentCode, 'players', playerId, 'online')).cancel();
    onDisconnect(roomRef(currentCode, 'players', playerId, 'offlineSince')).cancel();
  }
  room = null;
  currentCode = null;
  store.del('nr.room', ss);
  history.replaceState(null, '', location.pathname);
  if ($('#arrive-dialog').open) $('#arrive-dialog').close();
  plaza?.pause();
  showHome();
}

// ---------- 방장 동작 ----------
function startRound() {
  if (!isHost()) return;
  if (!extOk()) { toast(extMsg(), 'warning'); return; }
  if (!room.daily && !allReady()) { toast(`아직 준비하지 않은 사람이 있어요: ${notReady().map((p) => p.name).join(', ')}`, 'warning'); return; }
  const relay = room.mode === 'relay';
  const picked = room.daily?.start ? { ...room.daily, target: room.daily.targets[room.daily.targets.length - 1] }
    : pickKeywords(room.round ? room : null, relay ? (room.legs || 2) : 1);
  const { start } = picked;
  let { target, targets } = picked;
  // 릴레이 '시작 문서로 돌아오기': 마지막 목표로 시작 문서를 한 번 더 넣음
  if (relay && room.roundTrip) { targets = [...targets, start]; target = start; }
  const updates = {
    state: 'playing',
    round: (room.round || 0) + 1,
    start,
    target,
    targets: relay ? targets : null,
    startAt: now() + COUNTDOWN_MS,
  };
  for (const p of room.players) {
    // 연결이 끊긴 사람은 이번 판에서 제외 (안 그러면 게임이 끝나지 않음)
    updates[`players/${p.id}/status`] = p.online ? 'playing' : 'waiting';
    updates[`players/${p.id}/elapsed`] = null;
    updates[`players/${p.id}/clicks`] = null;
    updates[`players/${p.id}/path`] = null;
    updates[`players/${p.id}/steps`] = null;
    updates[`players/${p.id}/violations`] = null;
    updates[`players/${p.id}/auto`] = null;
    updates[`players/${p.id}/leg`] = null;
    updates[`players/${p.id}/hints`] = null;
    updates[`players/${p.id}/dq`] = null;
    updates[`players/${p.id}/ready`] = null; // 새 판이 시작되면 준비가 풀림
    updates[`players/${p.id}/away`] = null;
    updates[`players/${p.id}/returns`] = null;
    updates[`players/${p.id}/legTimes`] = null;
  }
  update(roomRef(room.code), updates);
}

// 방장: 참가자 내보내기 (다시 들어오지 못하게 kicked에 기록)
function kickPlayer(id) {
  const p = room?.players.find((x) => x.id === id);
  if (!isHost() || !p || id === playerId) return;
  if (!confirm(`${p.name}님을 방에서 내보낼까요?`)) return;
  update(roomRef(room.code), { [`players/${id}`]: null, [`kicked/${id}`]: true })
    .then(() => toast(`${p.name}님을 내보냈어요.`, 'success'));
}
for (const sel of ['#lobby-players', '#play-players']) {
  $(sel).addEventListener('click', (e) => {
    const b = e.target.closest('[data-kick]');
    if (b) kickPlayer(b.dataset.kick);
  });
}

function endRound() {
  if (room?.state === 'playing') update(roomRef(room.code), { state: 'results', endedAt: serverTimestamp() });
}

// 누구나 실행해도 결과가 같은(멱등) 정리 작업: 라운드 종료, 방장 넘기기
// 방장은 시작 화면의 '열려 있는 방' 목록에 방 요약을 올림 (30초마다 갱신)
const LOBBY_BEAT_MS = 30 * 1000;
const LOBBY_FRESH_MS = 90 * 1000; // 이 시간 동안 갱신이 없으면 목록에서 숨김
let lobbySent = { key: null, at: 0 };
function publishLobby() {
  if (!room || !isHost()) return;
  const lobbyRef = ref(db, `lobbies/${room.code}`);
  if (room.public === false) {
    if (lobbySent.key !== 'hidden') { lobbySent = { key: 'hidden', at: Date.now() }; remove(lobbyRef).catch(() => {}); }
    return;
  }
  const host = room.players.find((p) => p.id === room.hostId);
  const summary = {
    name: host?.name || '',
    e: host ? charOf(host).e : '',
    a: host ? charOf(host).a : '',
    count: room.players.length,
    state: room.state,
    mode: room.mode,
    locked: room.locked ? true : null,
  };
  const key = JSON.stringify(summary);
  if (key === lobbySent.key && Date.now() - lobbySent.at < LOBBY_BEAT_MS) return;
  lobbySent = { key, at: Date.now() };
  set(lobbyRef, { ...summary, updatedAt: serverTimestamp() }).catch((e) => console.warn('[방 목록]', e.message));
}

// 게임을 시작하지 않고 30분이 지나면 방을 자동으로 닫음 (방을 만든 뒤, 또는 마지막 판이 끝난 뒤부터)
const IDLE_CLOSE_MIN = 30;
const IDLE_WARN_MIN = 5; // 닫히기 몇 분 전부터 안내
let idleClosing = null;
const idleSince = (r) => Math.max(r.createdAt || 0, r.startAt || 0, r.endedAt || 0);
function idleLeftMs() {
  if (!room || room.state === 'playing') return Infinity;
  const since = idleSince(room);
  if (!since) return Infinity;
  return since + IDLE_CLOSE_MIN * 60000 - now();
}
function checkIdle() {
  const left = idleLeftMs();
  // 안내: 닫히기 5분 전부터 대기실·결과 화면에
  const warn = left <= IDLE_WARN_MIN * 60000;
  const mins = Math.max(1, Math.ceil(left / 60000));
  $$('.idle-warn').forEach((el) => {
    el.classList.toggle('hidden', !warn);
    if (warn) el.querySelector('span').textContent = `${mins}분 안에 게임을 시작하지 않으면 방이 자동으로 닫혀요.`
      + (isHost() ? ' 게임을 시작하면 다시 30분이 늘어나요.' : ' 방장에게 시작해 달라고 말해 보세요!');
  });
  if (left <= 0 && isHost() && idleClosing !== room.code) {
    idleClosing = room.code;
    destroyRoom('idle').catch((e) => { console.warn('[자동 닫기]', e); idleClosing = null; });
  }
}

// 방장: 창을 닫고 나간 사람 정리 (캐릭터가 대기실에 남지 않게). 새로고침은 금방 다시 연결되니 여유를 둠
// 게임 중에는 지우지 않고, 1분 넘게 끊긴 사람만 '포기'로 바꿔서 판이 끝날 수 있게 함
const OFFLINE_LOBBY_MS = 15 * 1000;
const OFFLINE_PLAYING_MS = 60 * 1000;
function cleanupOffline() {
  if (!isHost()) return;
  const goneFor = (p) => (p.id !== playerId && !p.online && p.offlineSince ? now() - p.offlineSince : 0);
  const fix = {};
  for (const p of room.players) {
    if (room.state === 'lobby' && goneFor(p) > OFFLINE_LOBBY_MS) fix[`players/${p.id}`] = null;
    else if (room.state === 'playing' && p.status === 'playing' && goneFor(p) > OFFLINE_PLAYING_MS) fix[`players/${p.id}/status`] = 'gaveup';
  }
  if (Object.keys(fix).length) update(roomRef(room.code), fix).catch((e) => console.warn('[나간 사람 정리]', e.message));
}

let roomBeat = { code: null, at: 0 };
function maintain() {
  if (!room) return;
  publishLobby();
  checkIdle();
  // 방장이 1분마다 '마지막 활동 시각' 갱신 → 2시간 넘게 활동 없는 방은 자동 정리
  if (isHost() && (roomBeat.code !== room.code || Date.now() - roomBeat.at > 60 * 1000)) {
    roomBeat = { code: room.code, at: Date.now() };
    set(ref(db, `roomIndex/${room.code}`), { lastActive: serverTimestamp() }).catch(() => {});
  }
  cleanupOffline();
  if (isHost() && room.ghosts?.length) {
    const fix = {};
    for (const id of room.ghosts) fix[`players/${id}`] = null;
    update(roomRef(room.code), fix);
  }
  if (room.state === 'playing' && now() >= room.startAt) {
    const allDone = !room.players.some((p) => p.status === 'playing');
    const timeUp = room.timeLimitMin > 0 && now() >= room.startAt + room.timeLimitMin * 60000;
    // 타임어택·릴레이는 설정한 등수(1~3등)까지 순위가 확정되면 게임 종료
    // (힌트 페널티가 붙은 기록은 그 시간이 실제로 지나야 확정 → hintWait)
    const fin = room.mode !== 'clicks' ? podiumFinishers() : [];
    const winner = fin.length >= (room.winners || 1) && !hintWait();
    if (allDone || timeUp || winner) endRound();
  }
  const host = room.players.find((p) => p.id === room.hostId);
  const hostGone = !host || (!host.online && now() - (host.offlineSince || 0) > HOST_TIMEOUT_MS);
  if (hostGone) {
    // 접속 중인 사람 중 가장 먼저 들어온 사람이 방장을 이어받음
    const next = room.players.filter((p) => p.online).sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0))[0];
    if (next?.id === playerId) {
      const oldHost = room.hostId;
      runTransaction(roomRef(room.code, 'hostId'), (cur) => (cur === oldHost ? playerId : undefined));
    }
  }
}

// ---------- 시작 화면: 열려 있는 방 ----------
let lobbies = {};
let unsubLobbies = null;
let lobbyTimer = null;
function watchLobbies() {
  if (unsubLobbies) return;
  unsubLobbies = onValue(ref(db, 'lobbies'), (snap) => {
    lobbies = snap.val() || {};
    renderLobbies();
  }, (err) => {
    console.warn('[방 목록]', err.message);
    unsubLobbies = null;
    $('#open-rooms').innerHTML = '<li class="empty">방 목록을 불러오지 못했어요. 방 코드로 참가해 주세요.</li>';
  });
  lobbyTimer = setInterval(renderLobbies, 15000); // 오래된 방이 목록에서 사라지도록
}
function unwatchLobbies() {
  unsubLobbies?.();
  unsubLobbies = null;
  clearInterval(lobbyTimer);
}
const STATE_TAG = {
  lobby: '<span class="tag tag-success">대기 중</span>',
  playing: '<span class="tag tag-processing">게임 중</span>',
  results: '<span class="tag tag-warning">결과 보는 중</span>',
};
function renderLobbies() {
  const t = now();
  const all = Object.entries(lobbies);
  // 하루 넘게 방치된 항목은 정리
  for (const [code, l] of all) if (t - (l?.updatedAt || 0) > 24 * 3600 * 1000) remove(ref(db, `lobbies/${code}`)).catch(() => {});
  const open = all
    .filter(([, l]) => l && t - (l.updatedAt || 0) < LOBBY_FRESH_MS && l.count > 0)
    .sort(([, a], [, b]) => (a.state === 'lobby' ? 0 : 1) - (b.state === 'lobby' ? 0 : 1) || (b.updatedAt || 0) - (a.updatedAt || 0));
  $('#open-rooms-count').textContent = open.length ? `${open.length}개` : '';
  $('#open-rooms').innerHTML = open.length
    ? open.map(([code, l]) => {
      const full = l.count >= MAX_PLAYERS;
      const a = animalOf(l.a)?.id;
      const face = a
        ? `<span class="avatar avatar-animal"><img src="${animalImg(a, 'icon')}" alt="${animalOf(a).label}"></span>`
        : '<span class="avatar avatar-animal"></span>';
      return `<li>${face}`
        + `<div class="info"><span class="title">${l.locked ? '<span class="lock" title="비밀번호가 걸린 방">🔒</span>' : ''}${esc(maskBad(l.name || '이름 없음'))}님의 방</span>`
        + `<span class="meta">${STATE_TAG[l.state] || ''}<span class="tag">${esc(modeLabel(l.mode))}</span>${l.count}/${MAX_PLAYERS}명 · ${code}</span></div>`
        + `<button class="btn btn-primary" data-join="${esc(code)}" ${full ? 'disabled' : ''}>${full ? '가득 참' : '참가하기'}</button></li>`;
    }).join('')
    : '<li class="empty">지금 열려 있는 방이 없어요. 방을 만들어 보세요!</li>';
}
$('#open-rooms').addEventListener('click', (e) => {
  const b = e.target.closest('[data-join]');
  if (!b) return;
  const name = getName();
  if (name) guarded(b, () => joinRoom(b.dataset.join, name));
});

// ---------- 오늘의 챔피언 ----------
// 한국 시간 기준 날짜 (예: 2026-11-05)
const todayKey = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now()));
// 날짜로 정해지는 난수 → 같은 날엔 누구나 같은 문제
function seededPick(seed, n) {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const rand = () => {
    h = (h + 0x6D2B79F5) >>> 0;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [];
  while (out.length < n) {
    const k = KEYWORDS[Math.floor(rand() * KEYWORDS.length)];
    if (!out.includes(k)) out.push(k);
  }
  return out;
}
const dailyRef = (date, ...rest) => ref(db, ['daily', date, ...rest].join('/'));
// 오늘의 문제: 처음 본 사람이 DB에 고정 (키워드 목록이 바뀌어도 그날 문제는 그대로)
async function ensureDailyPuzzle(date) {
  const [start, t1, t2] = seededPick(`namu-race/${date}`, 3);
  const res = await runTransaction(dailyRef(date, 'puzzle'), (cur) => (cur ? undefined : { start, targets: [t1, t2] }));
  return res.snapshot.val();
}

let daily = { date: null, puzzle: null, best: {}, unsub: [] };
function watchDaily() {
  const date = todayKey();
  if (daily.date === date && daily.unsub.length) return;
  unwatchDaily();
  daily = { date, puzzle: null, best: {}, unsub: [] };
  $('#daily-date').textContent = date.replace(/^(\d+)-(\d+)-(\d+)$/, (_, y, m, d) => `${Number(m)}월 ${Number(d)}일`);
  ensureDailyPuzzle(date).catch((e) => console.warn('[오늘의 챔피언]', e.message));
  const fail = (e) => {
    console.warn('[오늘의 챔피언]', e.message);
    $('#daily-route').textContent = '오늘의 문제를 불러오지 못했어요.';
    $('#btn-daily').disabled = true;
  };
  daily.unsub.push(onValue(dailyRef(date, 'puzzle'), (s) => { daily.puzzle = s.val(); renderDaily(); }, fail));
  daily.unsub.push(onValue(dailyRef(date, 'best'), (s) => { daily.best = s.val() || {}; renderDaily(); }, fail));
}
function unwatchDaily() {
  daily.unsub.forEach((u) => u());
  daily.unsub = [];
}
function dailyRanking() {
  return Object.entries(daily.best || {})
    .filter(([, r]) => typeof r?.ms === 'number')
    .map(([id, r]) => ({ id, ...r }))
    .sort((a, b) => a.ms - b.ms || (a.at || 0) - (b.at || 0));
}
// 오늘의 챔피언 옆 캐릭터: 기록을 세울 때 쓰던 동물 (예전 기록은 이모지로 찾음)
function championFace(r) {
  const a = animalOf(r.a) || ANIMALS.find((x) => x.emoji === r.e) || animalOf('cat');
  return `<img class="face" src="${animalImg(a.id, 'icon')}" alt="${a.label}">`;
}
function renderDaily() {
  const pz = daily.puzzle;
  $('#btn-daily').disabled = !pz;
  const lock = `<span class="lock">${icon('lock')}공개 전</span>`;
  $('#daily-route').innerHTML = pz
    ? `<span>${esc(pz.start)}</span>${icon('right', 'sep')}${lock}${icon('right', 'sep')}${lock}`
    : '불러오는 중…';
  const list = dailyRanking();
  const medal = ['🥇', '🥈', '🥉'];
  $('#daily-top').innerHTML = list.length
    ? list.slice(0, 3).map((r, i) => `<li class="${r.id === playerId ? 'me' : ''}"><span class="md">${medal[i]}</span>`
      + `${championFace(r)}<span class="nm">${esc(maskBad(r.name))}</span><span class="tm">${fmtTimePrecise(r.ms)}</span></li>`).join('')
    : '<li class="empty">아직 기록이 없어요. 첫 챔피언이 되어 보세요!</li>';
  const myIdx = list.findIndex((r) => r.id === playerId);
  $('#daily-mine').textContent = myIdx >= 0 ? `내 최고 기록 ${fmtTimePrecise(list[myIdx].ms)} · ${list.length}명 중 ${myIdx + 1}등` : '';
}

// 도전하기: 나 혼자 쓰는 비공개 릴레이 방을 만들고 바로 시작
async function startDaily(name) {
  const date = todayKey();
  const pz = daily.puzzle?.start ? daily.puzzle : await ensureDailyPuzzle(date);
  let code;
  for (let i = 0; i < 10; i++) {
    code = makeCode();
    if (!(await get(roomRef(code))).exists()) break;
  }
  await createRoomData(code, {
    hostId: playerId,
    mode: 'relay',
    legs: 2,
    timeLimitMin: 0,
    state: 'lobby',
    round: 0,
    public: false,
    daily: { date, start: pz.start, targets: pz.targets },
    createdAt: serverTimestamp(),
    players: { [playerId]: { name, status: 'waiting', online: true, joinedAt: serverTimestamp(), char: myLook(), sid: TAB_ID } },
  });
  dailyAutoStart = code;
  enterRoom(code);
}
let dailyAutoStart = null;
let dailySubmitted = null;
let dailyMsg = { key: null, text: '' }; // 기록 저장 결과 (게임 완료 창에 표시)

// 내가 도착하면 오늘의 기록에 저장 (더 빠를 때만 갱신)
function submitDailyIfDone() {
  if (dailyAutoStart && room?.code === dailyAutoStart && room.state === 'lobby' && isHost()) {
    dailyAutoStart = null;
    startRound();
    return;
  }
  const my = me();
  if (!room?.daily || my?.status !== 'finished') return;
  const key = `${room.code}/${room.round}`;
  if (dailySubmitted === key) return;
  dailySubmitted = key;
  const setSub = (text) => {
    dailyMsg = { key, text };
    if ($('#end-dialog').open && room?.daily) $('#end-sub').textContent = text;
  };
  if (!my.auto) { setTimeout(() => setSub('수동 기록은 오늘의 챔피언 순위에 오르지 않아요. 확장 프로그램으로 도전해 주세요.'), 300); return; }
  if (my.violations) { setTimeout(() => setSub(`링크 클릭이 아닌 이동이 ${my.violations}번 있어서 순위에 오르지 않았어요.`), 300); return; }
  const ms = my.elapsed;
  let improved = false;
  let prev = null;
  runTransaction(dailyRef(room.daily.date, 'best', playerId), (cur) => {
    prev = cur?.ms ?? null;
    if (cur && typeof cur.ms === 'number' && cur.ms <= ms) { improved = false; return undefined; }
    improved = true;
    return { name: my.name, a: charOf(my).a, ms, clicks: my.clicks ?? null, at: serverTimestamp() };
  }).then(async () => {
    const snap = await get(dailyRef(room?.daily?.date || todayKey(), 'best'));
    const all = Object.entries(snap.val() || {}).map(([id, r]) => ({ id, ...r })).sort((a, b) => a.ms - b.ms);
    const rank = all.findIndex((r) => r.id === playerId) + 1;
    setSub(improved
      ? `${prev == null ? '첫 기록 저장!' : `기록 갱신! (이전 ${fmtTimePrecise(prev)})`} 오늘 ${all.length}명 중 ${rank}등`
      : `최고 기록 ${fmtTimePrecise(prev)}보다 느려서 갱신되지 않았어요. 지금 ${rank}등`);
  }).catch((e) => setSub(`기록을 저장하지 못했어요. (${e.message})`));
}

$('#btn-daily').onclick = (e) => {
  if (!extOk()) { toast(extMsg(), 'warning'); return; }
  const name = getName();
  if (name) guarded(e.currentTarget, () => startDaily(name));
};

// ---------- 홈 이벤트 ----------
function getName() {
  if (!playerId || !myNick) { setHomeError('닉네임을 먼저 입력해주세요.'); return null; }
  return myNick;
}
async function guarded(btn, fn) {
  btn.disabled = true;
  setHomeError('');
  try { await fn(); }
  catch (e) {
    console.error(e);
    setHomeError(/permission.denied/i.test(`${e.code} ${e.message}`) ?'데이터베이스 권한이 없어요. 규칙 설정을 확인해주세요.' : e.message || '오류가 발생했어요.');
  } finally { btn.disabled = false; }
}
$('#btn-create').onclick = (e) => {
  const name = getName();
  if (name) guarded(e.currentTarget, () => createRoom(name));
};
function joinInvite() {
  const name = getName();
  if (name && inviteCode) guarded($('#btn-invite'), () => joinRoom(inviteCode, name));
}
$('#btn-invite').onclick = joinInvite;

$$('.btn-leave').forEach((b) => (b.onclick = () => {
  const racing = room?.state === 'playing' && me()?.status === 'playing';
  if (confirm(racing ? '게임 중이에요. 나가면 이번 판 기록이 남지 않아요. 방에서 나갈까요?' : '방에서 나갈까요?')) leaveRoom();
}));
// 방장: 방 없애기 (모든 참가자가 방에서 나가고 방이 지워짐)
$$('.btn-destroy').forEach((b) => (b.onclick = () => {
  if (!isHost()) return;
  if (confirm('방을 없앨까요?\n모든 참가자가 방에서 나가게 되고, 되돌릴 수 없어요.')) destroyRoom().catch((e) => { console.error(e); toast('방을 없애지 못했어요.', 'error'); });
}));
async function destroyRoom(reason = 'host') {
  const code = currentCode;
  if (!code || !isHost()) return;
  // 먼저 '없앰' 표시 → 모든 참가자 화면이 방에서 나감, 그다음 방을 지움
  await update(ref(db), { [`rooms/${code}/closed`]: reason === 'idle' ? 'idle' : true, [`lobbies/${code}`]: null });
  // 다른 사람들이 '없앰' 표시를 받을 시간을 잠깐 준 뒤 지움
  await new Promise((r) => setTimeout(r, 1500));
  await update(ref(db), { [`rooms/${code}`]: null, [`roomIndex/${code}`]: null, [`roomPw/${code}`]: null, [`roomKeys/${code}`]: null });
}

// ---------- 로비 이벤트 ----------
$$('#mode-seg button').forEach((b) => (b.onclick = () => isHost() && update(roomRef(room.code), { mode: b.dataset.mode })));
$('#time-limit').onchange = (e) => isHost() && update(roomRef(room.code), { timeLimitMin: Number(e.target.value) });
$('#public-room').onclick = () => isHost() && update(roomRef(room.code), { public: room.public === false });
$('#winners').onchange = (e) => isHost() && update(roomRef(room.code), { winners: Number(e.target.value) });
$('#legs').onchange = (e) => isHost() && update(roomRef(room.code), { legs: Number(e.target.value) });
$('#round-trip').onclick = () => isHost() && update(roomRef(room.code), { roundTrip: !room.roundTrip });

// ---------- 준비(레디) ----------
// 방장이 아닌 접속 중인 사람이 모두 준비해야 방장이 게임을 시작할 수 있음. 새 판이 시작되면 준비가 풀림
const AUTO_READY_KEY = 'nr.autoReady';
const autoReady = () => store.get(AUTO_READY_KEY) === '1';
const mustReady = () => (room?.players || []).filter((p) => p.id !== room.hostId && p.online);
const notReady = () => mustReady().filter((p) => !p.ready || !playerExtOk(p));
const allReady = () => notReady().length === 0;
let readySending = false;
function setReady(on) {
  if (!room || !me() || isHost() || readySending) return;
  if (on && !extOk()) { if (ext.ready && !BOT) openExtUpdate(); else toast(extMsg(), 'warning'); return; }
  readySending = true;
  update(roomRef(room.code, 'players', playerId), { ready: on ? true : null, ext: on ? ext.version : null })
    .catch((e) => console.warn('[준비]', e.message))
    .finally(() => { readySending = false; });
}
function renderReady() {
  const ph = phase();
  if (!room || (ph !== 'lobby' && ph !== 'results')) return;
  const host = isHost();
  const my = me();
  // 자동 준비: 대기실·결과 화면에서 준비가 안 되어 있으면 바로 준비
  if (!host && my && !my.ready && autoReady() && extOk()) setReady(true);
  const need = mustReady();
  const waiting = notReady();
  const done = need.length - waiting.length;
  const ok = allReady();
  const bar = $('#ready-bar');
  showReadyBar(true);
  bar.querySelector('.ready-count').textContent = need.length ? `준비 ${done} / ${need.length}명` : '함께할 사람을 기다리는 중';
  const oldExt = !BOT && ext.ready && !extOk();
  bar.querySelector('.ready-update').classList.toggle('hidden', !oldExt);
  if (oldExt && !extUpdateShown) { extUpdateShown = true; setTimeout(openExtUpdate, 300); }
  if (!host && my?.ready && extOk() && my.ext !== ext.version) update(roomRef(room.code, 'players', playerId), { ext: ext.version }).catch(() => {});
  bar.querySelector('.ready-wait').textContent = !extOk() ? (BOT ? '자동 조종 브라우저(봇)에서는 참가할 수 없어요.' : ext.ready ? `버전 업데이트를 진행해 주세요. (지금 ${ext.version || '?'} → ${EXT_MIN} 이상 필요)` : '자동 기록 확장 프로그램이 있어야 참가할 수 있어요.')
    : waiting.length ? `아직: ${waiting.map((p) => (p.ready ? `${p.name}(업데이트 필요)` : p.name)).join(', ')}` : need.length ? '모두 준비 완료!' : '';
  bar.classList.toggle('no-ext', !extOk());
  bar.classList.toggle('all', need.length > 0 && ok);
  // 참가자: 준비 버튼 + 자동 준비
  const btn = bar.querySelector('.ready-btn');
  const on = !!my?.ready;
  btn.classList.toggle('hidden', host);
  bar.querySelector('.ready-auto').classList.toggle('hidden', host);
  btn.textContent = on ? '✓ 준비 완료' : extOk() ? '준비하기' : BOT ? '참가할 수 없어요' : ext.ready ? '확장 프로그램 업데이트 필요' : '확장 프로그램 필요';
  btn.title = on ? '한 번 더 누르면 준비를 취소해요' : extOk() ? '' : extMsg();
  btn.classList.toggle('btn-primary', !on);
  btn.classList.toggle('btn-success', on);
  bar.querySelector('.ready-auto-input').checked = autoReady();
  // 방장: 시작 버튼 (모두 준비해야 켜짐)
  const start = bar.querySelector('.ready-start');
  start.classList.toggle('hidden', !host);
  start.innerHTML = ph === 'lobby' ? `${icon('play')}게임 시작` : `${icon('redo')}${room.daily ? '다시 도전' : '다음 판'}`;
  start.disabled = !extOk() || (!ok && !room.daily);
  start.title = !extOk() ? extMsg() : start.disabled ? '모두 준비해야 시작할 수 있어요.' : '';
  // 방장: 모두 준비해야 시작 가능
  for (const id of ['#btn-start', '#btn-again']) {
    const b = $(id);
    if (!b) continue;
    b.disabled = host && (!extOk() || (!ok && !room.daily));
    b.title = !b.disabled ? '' : !extOk() ? extMsg() : '모두 준비해야 시작할 수 있어요.';
  }
}
function showReadyBar(on) {
  $('#ready-bar').classList.toggle('hidden', !on);
  document.body.classList.toggle('has-ready-bar', on);
}
$$('.ready-btn').forEach((b) => (b.onclick = () => setReady(!me()?.ready)));
$('#ready-bar .ready-start').onclick = () => startRound();
// 확장 프로그램 업데이트 안내 창 (예전 버전이면 방에 들어올 때 한 번 뜸, 준비 막대의 '업데이트 방법'으로 다시 열기)
let extUpdateShown = false;
function openExtUpdate() {
  const dlg = $('#ext-update-dialog');
  $('#ext-update-ver').textContent = ext.version || '알 수 없음';
  if (!dlg.open) dlg.showModal();
}
$('#ready-bar .ready-update').onclick = openExtUpdate;
$('#ext-update-reload').onclick = () => location.reload();
$$('.ready-auto-input').forEach((c) => (c.onchange = (e) => {
  store.set(AUTO_READY_KEY, e.target.checked ? '1' : '0');
  if (e.target.checked && me() && !me().ready) setReady(true);
  renderReady();
}));

$('#btn-start').onclick = startRound;
$('#btn-copy').onclick = async () => {
  const url = location.origin + location.pathname + '?room=' + room.code;
  try { await navigator.clipboard.writeText(url); toast('초대 링크를 복사했어요!', 'success'); }
  catch { prompt('이 링크를 복사해서 보내세요', url); }
};

// ---------- 대기실 광장 이벤트 ----------
$('#btn-char').onclick = (e) => {
  const open = $('#char-picker').classList.toggle('hidden') === false;
  e.currentTarget.setAttribute('aria-expanded', String(open));
  e.currentTarget.textContent = open ? '닫기' : '내 캐릭터 고르기';
};
$('#char-picker').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || b.disabled || !room || !me()) return;
  if (b.dataset.a) equip({ a: b.dataset.a });
  else if (b.dataset.acc) toggleAcc(b.dataset.acc);
});
let lastChatAt = 0;
$('#chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#chat-input');
  if (sendChat(input.value)) input.value = '';
});
// 채팅 보내기 (대기실 채팅창, 나무위키 탭의 채팅창 공용). 보냈으면 true
function sendChat(raw) {
  const text = maskBad(String(raw || '').replace(/\s+/g, ' ').trim()).slice(0, 100); // 부적절한 단어는 ***로
  if (!text || !room || !me()) return false;
  if (Date.now() - lastChatAt < 600) return false; // 도배 방지
  lastChatAt = Date.now();
  push(roomRef(room.code, 'chat'), { pid: playerId, name: me().name, e: charOf(me()).e, text, t: serverTimestamp() });
  // 오래된 대화는 정리 (최근 60개만 남김)
  const all = chatList();
  if (all.length > 80) {
    const old = {};
    for (const m of all.slice(0, all.length - 60)) old[`chat/${m.id}`] = null;
    update(roomRef(room.code), old);
  }
  return true;
}

// ---------- 게임 이벤트 ----------
$('#btn-giveup').onclick = () => {
  if (confirm('정말 포기할까요?') && me()?.status === 'playing') update(roomRef(room.code, 'players', playerId), { status: 'gaveup' });
};
$('#btn-end').onclick = () => confirm('게임을 끝내고 결과를 볼까요?') && endRound();
$('#btn-again').onclick = startRound;
$('#btn-lobby').onclick = () => {
  if (!isHost()) return;
  const updates = { state: 'lobby' };
  for (const p of room.players) updates[`players/${p.id}/status`] = 'waiting';
  update(roomRef(room.code), updates);
};

// 게임이 시작되면 시작 문서를 새 탭에서 자동으로 열기 (판마다 한 번, 새로고침해도 다시 열지 않음)
// - 확장 프로그램이 있으면 확장 프로그램이 레이스 탭을 열어서 팝업 차단에 걸리지 않음
// - 없으면 브라우저가 팝업을 막을 수 있어서, 막히면 버튼을 누르라고 안내
function autoOpenStart() {
  const key = raceKey();
  if (!key || store.get('nr.autoOpened', ss) === key) return;
  store.set('nr.autoOpened', key, ss);
  if (ext.ready) {
    if (extRaceIsCurrent() && ext.race.hasTab) return; // 이미 레이스 탭이 있음
    syncExt();
    toExt('OPEN_START');
    return;
  }
  const w = window.open(namuUrl(room.start), '_blank');
  if (!w) toast('브라우저가 새 창을 막았어요. 아래 "나무위키에서 열기"를 눌러주세요.', 'warning');
}

// 확장 프로그램이 있으면 확장 프로그램이 '레이스 탭'을 열어서 그 탭의 이동만 기록
$('#play-start-link').addEventListener('click', (e) => {
  if (!ext.ready) return;
  e.preventDefault();
  syncExt();
  toExt('OPEN_START');
});

const dlg = $('#arrive-dialog');
const pathArea = $('#arrive-path');
const parsePath = () => pathArea.value.split('\n').map((s) => s.trim().slice(0, 80)).filter(Boolean).slice(0, 100);
const updateArriveCount = () => { $('#arrive-count').textContent = `총 ${parsePath().length + 1}클릭`; };
pathArea.addEventListener('input', updateArriveCount);
$('#btn-arrive').onclick = () => {
  const t = now(); // 기록 시간은 이 버튼을 누른 순간 기준
  const my = me();
  const targets = targetsOf(room);
  const leg = my?.leg || 0;
  // 릴레이의 중간 목표: 확인만 받고 다음 목표 공개
  if (room.mode === 'relay' && leg < targets.length - 1) {
    if (!confirm(`'${targets[leg]}' 문서에 도착했나요?`) || me()?.status !== 'playing') return;
    update(roomRef(room.code, 'players', playerId), {
      leg: leg + 1,
      legTimes: [...(my.legTimes || []), Math.max(0, t - room.startAt)],
      auto: false,
    });
    toast(`${leg + 1}번째 목표 도착! 다음 목표: ${targets[leg + 1]}`, 'success');
    return;
  }
  arrivedAt = t;
  $('#arrive-start').textContent = room.start;
  $('#arrive-target').textContent = room.target;
  $('#arrive-error').textContent = '';
  $('#arrive-clicks-note').textContent = {
    clicks: '최소 클릭 모드에서는 적은 문서 수로 클릭 수를 계산해요. 정확하게 적어주세요!',
    relay: `중간 목표(${targets.slice(0, -1).join(', ')})도 경로에 함께 적어주세요. 시간은 도착 버튼을 누른 순간으로 기록돼요.`,
  }[room.mode] || '타임어택 모드에서 경로는 선택이에요. 시간은 도착 버튼을 누른 순간으로 기록돼요.';
  updateArriveCount();
  dlg.showModal();
  pathArea.focus();
};
dlg.addEventListener('close', () => { if (me()?.status === 'playing') arrivedAt = null; });
$('#arrive-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  if (room?.state !== 'playing' || me()?.status !== 'playing') {
    $('#arrive-error').textContent = '지금은 도착 처리를 할 수 없어요.';
    return;
  }
  const steps = parsePath();
  if (room.mode === 'clicks' && steps.length === 0
      && !confirm(`'${room.start}'에서 바로 '${room.target}'(으)로 1클릭 만에 도착한 게 맞나요?`)) return;
  const path = [room.start, ...steps, room.target];
  const elapsed = Math.max(0, (arrivedAt ?? now()) - room.startAt);
  $('#arrive-submit').disabled = true;
  try {
    await update(roomRef(room.code, 'players', playerId), {
      ...(room.mode === 'relay' ? { leg: targetsOf(room).length, legTimes: [...(me().legTimes || []), elapsed] } : {}),
      status: 'finished',
      elapsed,
      clicks: path.length - 1,
      path,
      steps: null,
      auto: false,
    });
    pathArea.value = '';
    dlg.close();
  } catch (err) {
    $('#arrive-error').textContent = '기록 제출에 실패했어요. 다시 시도해주세요.';
  } finally {
    $('#arrive-submit').disabled = false;
  }
});

// ---------- 렌더링 ----------
// 이름으로 정해지는 아바타 색 (antd 프리셋 색상)
const AVATAR_COLORS = ['#1677ff', '#13c2c2', '#52c41a', '#fa8c16', '#eb2f96', '#722ed1', '#2f54eb', '#faad14', '#f5222d', '#a0d911'];
// ---------- 캐릭터 ----------
// 목록에 저장된 대표 이모지는 짧은 글자만 사용
const safeGlyph = (e, fallback = '') => (typeof e === 'string' && e.length > 0 && e.length <= 4 ? e : fallback);
const hashOf = (id, salt = 0) => {
  let h = salt;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
};
// 캐릭터 = 동물 하나 + 부위별 액세서리. 고르지 않았으면 고양이. e는 목록에 쓰는 이모지
function charOf(p) {
  const look = cleanLook(p?.char);
  const animal = animalOf(look.a);
  return { ...look, e: animal.emoji, label: animal.label };
}
// 내가 고른 모습과 광장 테마 (이 브라우저에 저장된 것)
function myLook() {
  try { return cleanLook(JSON.parse(store.get(LOOK_KEY))); } catch { return cleanLook(null); }
}
const myTheme = () => themeOf(store.get(THEME_KEY))?.id || DEFAULT_THEME;

// 착용 바꾸기: 이 브라우저에 저장하고, 방에 있으면 방에도 반영
async function equip(patch) {
  const look = cleanLook({ ...myLook(), ...patch });
  store.set(LOOK_KEY, JSON.stringify(look));
  if (!room || !me()) return;
  try { await update(roomRef(room.code, 'players', playerId), { char: look }); } catch (e) { toast('바꾸지 못했어요. 다시 시도해주세요.', 'error'); console.warn(e); }
}
const NO_ACC_MSG = (a) => `${animalOf(a)?.label || '이 캐릭터'}는 액세서리를 착용할 수 없어요. 다른 캐릭터로 바꾸면 착용할 수 있어요.`;
function toggleAcc(id) {
  const it = accOf(id);
  if (!it) return;
  if (!canWearAcc(myLook().a)) { toast(NO_ACC_MSG(myLook().a), 'error'); return; }
  equip({ [it.slot]: myLook()[it.slot] === id ? null : id }); // 같은 걸 다시 누르면 벗기
}

// 캐릭터 그림 + 액세서리 (꾸미기 미리보기)
function lookFigure(look, view = 'front') {
  return `<div class="charfig"><img src="${animalImg(look.a, view)}" alt="${animalOf(look.a).label}"><div class="accs">${lookAccHtml(look, view)}</div></div>`;
}
function animalIcon(p, cls = '') {
  const { a, label } = charOf(p);
  return `<img class="${cls}" src="${animalImg(a, 'icon')}" alt="${label}">`;
}
// 광장 위치 (0~1, 배경 그림 기준, y는 발 위치). 아직 안 움직였으면 아이디로 정해지는 자리
// 광장 밖 좌표(예전 3D 광장 위치 등)는 광장이 바닥 안쪽으로 맞춤
function posOf(p) {
  const ok = (v) => typeof v === 'number' && v >= 0 && v <= 1;
  if (ok(p?.pos?.x) && ok(p?.pos?.y)) return p.pos;
  return { x: 0.25 + ((hashOf(p.id, 3) % 1000) / 1000) * 0.5, y: 0.52 + ((hashOf(p.id, 5) % 1000) / 1000) * 0.26 };
}

function avatar(p) {
  return `<span class="avatar avatar-animal">${animalIcon(p)}`
    + `<span class="badge-dot ${p.online ? '' : 'off'}" title="${p.online ? '접속 중' : '연결 끊김'}"></span></span>`;
}

// ---------- 대기실 광장 ----------
const BUBBLE_MS = 6000;
// 받은 채팅도 부적절한 단어를 가림 (예전 화면에서 보낸 것까지)
const chatList = () => Object.entries(room?.chat || {}).sort(([a], [b]) => (a < b ? -1 : 1))
  .map(([id, m]) => ({ id, ...m, text: maskBad(m?.text), name: m?.name == null ? m?.name : maskBad(m.name) }));

// 광장: 배경 그림 위를 동물이 걸어다님 (plaza2d.js)
let plaza = null;
function renderPlaza() {
  if (!plaza) {
    plaza = createPlaza($('#plaza'), {
      onMove: (x, y, run) => room && me() && update(roomRef(room.code, 'players', playerId), { pos: { x, y, run: !!run } }),
      onJump: () => room && me() && update(roomRef(room.code, 'players', playerId), { jumpAt: serverTimestamp() }),
    });
  }
  plaza.resume();
  applyTheme();
  plaza.update(room.players.map((p) => ({
    id: p.id, name: p.name, ...charOf(p), ...posOf(p), run: !!p.pos?.run,
    jumpAt: p.jumpAt || null, jumpAgo: p.jumpAt ? now() - p.jumpAt : Infinity,
    online: p.online, me: p.id === playerId,
  })));
  renderBubbles();
}

// 최근 6초 안에 한 말을 머리 위 말풍선으로
function renderBubbles() {
  if (!room) return;
  const latest = new Map();
  const cutoff = now() - BUBBLE_MS;
  for (const m of chatList()) if (typeof m.t === 'number' && m.t >= cutoff) latest.set(m.pid, m.text);
  plaza?.setBubbles(latest);
}

let chatSig = null;
function renderChat() {
  const msgs = chatList().slice(-50);
  const last = msgs[msgs.length - 1];
  const sig = `${msgs.length}/${last?.id || ''}/${last?.t || ''}/${room.players.map((p) => charOf(p).a).join(',')}`;
  if (sig === chatSig) return;
  chatSig = sig;
  const log = $('#chat-log');
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.innerHTML = msgs.map((m) => {
    const p = room.players.find((x) => x.id === m.pid);
    const e = p ? animalIcon(p, 'em-img') : esc(safeGlyph(m.e));
    return `<li class="${m.pid === playerId ? 'me' : ''}"><span class="who"><span class="em">${e}</span>${esc(p?.name || m.name)}</span><span class="txt">${esc(m.text)}</span></li>`;
  }).join('');
  if (nearBottom || last?.pid === playerId) log.scrollTop = log.scrollHeight;
}

// 대기실의 캐릭터 고르기
let pickerSig = null;
function renderPicker() {
  const mine = charOf(me());
  const sig = JSON.stringify(mine);
  if (sig === pickerSig) return;
  pickerSig = sig;
  $('#char-animals').innerHTML = ANIMALS.map((a) => `<button type="button" data-a="${a.id}" class="${mine.a === a.id ? 'active' : ''}">`
    + `<img src="${animalImg(a.id, 'icon')}" alt=""><span>${a.label}</span></button>`).join('');
  const wear = canWearAcc(mine.a);
  $('#char-no-acc').classList.toggle('hidden', wear);
  $('#char-no-acc').textContent = wear ? '' : NO_ACC_MSG(mine.a);
  $('#char-accs').innerHTML = ACCESSORIES.map((it) => `<button type="button" data-acc="${it.id}" class="${wear && mine[it.slot] === it.id ? 'active' : ''} ${wear ? '' : 'locked'}" ${wear ? '' : 'disabled'}>`
    + `${accHtml(it, 'acc-ico')}<span>${it.label}</span></button>`).join('');
}

// 대기실 광장 배경: 각자 고른 테마로 (다른 사람에겐 그 사람 테마가 보임)
let themeShown = null;
function applyTheme() {
  const src = themeImg(myTheme());
  if (src === themeShown) return;
  themeShown = src;
  $('#plaza').style.backgroundImage = `url('${src}')`;
}

// ---------- 꾸미기 (캐릭터·액세서리·테마 모두 바로 쓸 수 있음) ----------
let shopOpen = false;
let shopTab = 'animals';
function openShop() { shopOpen = true; showHome(); window.scrollTo(0, 0); }
function closeShop() { shopOpen = false; showHome(); }
function renderShop() {
  const look = myLook();
  $('#shop-preview').innerHTML = lookFigure(look);
  $$('#shop-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === shopTab));
  $('#shop-list').classList.toggle('themes', shopTab === 'themes');
  const wear = canWearAcc(look.a);
  const card = ({ key, kind, label, art, on }) => {
    let act;
    if (kind === 'acc' && !wear) act = '<span class="tag">착용 불가</span>';
    else if (kind === 'acc') act = `<button class="btn btn-sm ${on ? '' : 'btn-primary'}" data-use="${key}" data-kind="acc">${on ? '벗기' : '착용하기'}</button>`;
    else act = on ? '<span class="tag tag-success">사용 중</span>' : `<button class="btn btn-sm btn-primary" data-use="${key}" data-kind="${kind}">사용하기</button>`;
    return `<li class="shop-item ${on ? 'on' : ''}"><div class="art">${art}</div><div class="nm">${label}</div><div class="act">${act}</div></li>`;
  };
  if (shopTab === 'animals') {
    $('#shop-list').innerHTML = ANIMALS.map((a) => card({
      key: a.id, kind: 'animal', label: a.label, art: `<img src="${animalImg(a.id, 'front')}" alt="">`, on: look.a === a.id,
    })).join('');
  } else if (shopTab === 'themes') {
    const cur = myTheme();
    $('#shop-list').innerHTML = THEMES.map((t) => card({
      key: t.id, kind: 'theme', label: t.label, art: `<img class="theme-art" src="${themeImg(t.id)}" alt="" loading="lazy">`, on: cur === t.id,
    })).join('');
  } else {
    $('#shop-list').innerHTML = (wear ? '' : `<li class="shop-note text-secondary">${NO_ACC_MSG(look.a)}</li>`)
      + SLOTS.map((s) => `<li class="shop-slot">${s.label}</li>` + ACCESSORIES.filter((it) => it.slot === s.key).map((it) => card({
        key: it.id, kind: 'acc', label: it.label, art: accHtml(it, 'acc-art'), on: wear && look[it.slot] === it.id,
      })).join('')).join('');
  }
}
$('#btn-shop').onclick = openShop;
$('#btn-shop-back').onclick = closeShop;
$('#shop-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  shopTab = b.dataset.tab;
  renderShop();
});
$('#shop-list').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-use]');
  if (!b) return;
  if (b.dataset.kind === 'animal') equip({ a: b.dataset.use });
  else if (b.dataset.kind === 'acc') toggleAcc(b.dataset.use);
  else store.set(THEME_KEY, b.dataset.use);
  renderShop();
});
function playerRow(p, extra = '') {
  const tags = [];
  if (p.id === room.hostId) tags.push('<span class="tag tag-warning">방장</span>');
  else if (phase() === 'lobby' || phase() === 'results') tags.push(p.ready && !playerExtOk(p) ? '<span class="tag tag-warning" title="확장 프로그램을 업데이트해야 해요">업데이트 필요</span>' : p.ready ? '<span class="tag tag-success">준비</span>' : '<span class="tag">대기</span>');
  if (p.id === playerId) tags.push('<span class="tag tag-blue">나</span>');
  const kick = isHost() && p.id !== playerId
    ? `<button class="kick" data-kick="${esc(p.id)}" title="${esc(p.name)}님 내보내기" aria-label="${esc(p.name)}님 내보내기">${icon('kick')}</button>` : '';
  return `<li>${avatar(p)}<span class="name">${esc(p.name)}</span><span class="tags">${tags.join('')}${extra}</span>${kick}</li>`;
}

function render() {
  const ph = phase();
  lastPhase = ph;
  $('#ext-installed').classList.toggle('hidden', !extOk());
  $('#ext-old').classList.toggle('hidden', !ext.ready || extOk());
  $('#ext-old-ver').textContent = ext.version || '알 수 없음';
  if (ph !== 'lobby') plaza?.pause();
  if (ph !== 'lobby' && ph !== 'results') showReadyBar(false);
  if (ph === 'home') { syncExt(); return showHome(); }
  unwatchLobbies();
  $$('.btn-destroy').forEach((b) => b.classList.toggle('hidden', !isHost()));
  unwatchDaily();
  const host = isHost();
  const my = me();

  if (ph === 'lobby') {
    show('lobby');
    $('#lobby-code').textContent = room.code;
    $$('#mode-seg button').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === room.mode);
      b.disabled = !host;
    });
    $('#mode-desc').textContent = modeDesc(room.mode, room.winners);
    $('#winners-item').classList.toggle('hidden', room.mode === 'clicks');
    $('#winners').value = String(room.winners || 1);
    $('#winners').disabled = !host;
    $('#public-room').setAttribute('aria-checked', String(room.public !== false));
    $('#public-room').disabled = !host;
    $('#room-lock').disabled = !host;
    if (room.locked) roomPwOpen = false; // 저장되면 '열어 둔 상태'는 끝
    syncRoomLockUI();
    $('#room-pw-desc').textContent = host
      ? (room.locked ? '새로 들어오는 사람은 이 비밀번호를 입력해야 해요. 바꾸려면 새 숫자를 넣고 저장하세요.' : '켜면 새로 들어오는 사람은 숫자 4자리 비밀번호를 입력해야 해요. 이미 방에 있는 사람은 그대로예요.')
      : (room.locked ? '🔒 비밀번호가 걸린 방이에요.' : '비밀번호가 걸려 있지 않아요.');
    loadRoomPw();
    $('#legs-item').classList.toggle('hidden', room.mode !== 'relay');
    $('#legs').value = String(room.legs || 2);
    $('#legs').disabled = !host;
    $('#round-trip').setAttribute('aria-checked', String(!!room.roundTrip));
    $('#round-trip').disabled = !host;
    const n = room.legs || 2;
    $('#round-trip-desc').classList.toggle('hidden', !room.roundTrip);
    $('#round-trip-desc').textContent = `시작 → ${Array.from({ length: n }, (_, i) => `목표 ${i + 1}`).join(' → ')} → 다시 시작 문서로 돌아오면 끝나요.`;
    $('#time-limit').value = String(room.timeLimitMin || 0);
    $('#time-limit').disabled = !host;
    $('#host-only').classList.toggle('hidden', host);
    const sorted = [...room.players].sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
    $('#lobby-count').textContent = `${room.players.length}/${MAX_PLAYERS}명`;
    $('#lobby-players').innerHTML = sorted.map((p) => playerRow(p)).join('');
    renderPlaza();
    renderChat();
    renderPicker();
    $('#btn-start').classList.toggle('hidden', !host);
    $('#wait-host').classList.toggle('hidden', host);
    renderReady();
  } else if (ph === 'countdown') {
    show('countdown');
  } else if (ph === 'playing') {
    show('play');
    $('#play-mode').textContent = modeLabel(room.mode) + (room.mode !== 'clicks' && room.winners > 1 ? ` · ${room.winners}등까지` : '') + (room.timeLimitMin ? ` · ${room.timeLimitMin}분 제한` : '');
    $('#play-start').textContent = room.start;
    $('#play-start-link').href = namuUrl(room.start);
    const status = my?.status;
    renderTargets(my);
    const targets = targetsOf(room);
    const relayMid = room.mode === 'relay' && (my?.leg || 0) < targets.length - 1;
    $('#btn-arrive').textContent = relayMid ? `${(my?.leg || 0) + 1}번째 목표 도착했어요!` : '도착했어요!';
    $('#auto-hint span').textContent = room.mode === 'relay'
      ? '목표 문서에 들어가면 자동으로 도착 처리되고 다음 목표가 공개돼요. 나무위키 탭에서 링크만 눌러 이동하세요!'
      : '목표 문서에 들어가면 자동으로 도착 처리돼요. 나무위키 탭에서 링크만 눌러 이동하세요!';
    $('#play-actions').classList.toggle('hidden', status !== 'playing');
    // 확장 프로그램이 있으면 도착은 자동, 없으면 수동 입력
    $('#btn-arrive').classList.toggle('hidden', ext.ready);
    $('#auto-hint').classList.toggle('hidden', !ext.ready);
    $('#ext-missing').classList.toggle('hidden', ext.ready || status !== 'playing');
    $('#play-start-link').innerHTML = (ext.ready && extRaceIsCurrent() && ext.race.steps.length ? '나무위키 탭으로 돌아가기' : '나무위키에서 열기') + icon('export');
    if (status === 'playing') autoOpenStart();
    renderProgress();
    $('#play-spectator').classList.toggle('hidden', status !== 'waiting');
    const done = $('#play-done');
    done.classList.toggle('hidden', status !== 'finished' && status !== 'gaveup');
    if (status === 'finished') {
      const rank = room.mode === 'clicks' ? 0 : ranking(room).filter((p) => p.status === 'finished').findIndex((p) => p.id === playerId) + 1;
      const wait = (my.hints && room.mode !== 'clicks' ? `힌트 페널티(${hintPenaltyText(room.mode, my.hints)})가 포함된 기록이라, 그 시간 안에 다른 사람이 도착하면 순위가 바뀔 수 있어요. ` : '')
        + (room.mode !== 'clicks' && (room.winners || 1) > 1 ? `${room.winners}등까지 나오면 게임이 끝나요.` : '다른 사람들이 끝나길 기다리는 중…');
      done.innerHTML = `<div class="card done-box ok">${icon('check')}<div><p class="done-title">${rank ? `${rank}등으로 도착!` : '도착 완료!'} ${fmtTimePrecise(my.elapsed)} · ${my.clicks}클릭</p><p class="text-tertiary">${wait}</p></div></div>`;
    } else if (status === 'gaveup') {
      done.innerHTML = `<div class="card done-box out">${icon('close')}<div><p class="done-title">${my.dq ? `실격됐어요 (규칙 위반 ${my.violations || 2}회)` : '포기했어요'}</p><p class="text-tertiary">다른 사람들이 끝나길 기다리는 중…</p></div></div>`;
    }
    const ranked = ranking(room);
    const spectators = room.players.filter((p) => !ranked.includes(p));
    $('#play-players').innerHTML = [...ranked, ...spectators].map((p) => {
      const relay = room.mode === 'relay';
      const run = [relay ? `${p.leg || 0}/${targets.length}` : '', p.auto && p.clicks != null ? `${p.clicks}클릭째` : ''].filter(Boolean).join(' · ') || '출발';
      let tag = `<span class="tag tag-processing">${run}</span>`;
      if (p.status === 'finished') tag = `<span class="tag tag-success">${room.mode === 'clicks' ? p.clicks + '클릭 · ' : ''}${fmtTimePrecise(p.elapsed)}</span>`;
      else if (p.status === 'gaveup') tag = `<span class="tag tag-error">${p.dq ? '실격' : '포기'}</span>`;
      else if (p.status === 'waiting') tag = '<span class="tag">관전</span>';
      if (relay && p.status !== 'waiting') tag = legDots(p, targets.length) + tag;
      return playerRow(p, tag);
    }).join('');
    $('#btn-end').classList.toggle('hidden', !host);
  } else if (ph === 'results') {
    if (dlg.open) dlg.close();
    show('results');
    renderResults(host);
  }
  syncExt();
  tick();
}

// 게임 화면의 목표 단계: 도착한 목표(초록), 지금 목표(파랑), 아직 안 보이는 목표(자물쇠)
function renderTargets(my) {
  const targets = targetsOf(room);
  const relay = room.mode === 'relay';
  const leg = relay ? (my?.status === 'finished' ? targets.length : my?.leg || 0) : 0;
  const box = $('#play-steps');
  box.querySelectorAll('.race-step.tgt').forEach((el) => el.remove());
  const html = targets.map((t, i) => {
    const back = relay && i === targets.length - 1 && t === room.start;
    const label = relay ? `목표 ${i + 1}/${targets.length}${back ? ' · 시작 문서로 돌아오기' : ''}` : '목표 문서';
    if (relay && i < leg) {
      const lt = my?.legTimes?.[i];
      return `<div class="race-step tgt"><span class="race-dot done">${icon('check')}</span><div class="race-step-body"><div class="statistic-title">${label} · 도착 ${fmtTimePrecise(lt)}</div><div class="doc-title done">${esc(t)}</div></div></div>`;
    }
    if (relay && i > leg) {
      return `<div class="race-step tgt"><span class="race-dot locked">${icon('lock')}</span><div class="race-step-body"><div class="statistic-title">${label}</div><div class="doc-title locked">앞 목표에 도착하면 공개돼요</div></div></div>`;
    }
    return `<div class="race-step tgt"><span class="race-dot target">${icon('aim')}</span><div class="race-step-body"><div class="statistic-title">${label}</div><div class="doc-title target">${esc(t)}</div></div></div>`;
  }).join('');
  box.insertAdjacentHTML('beforeend', html);
}

function renderResults(host) {
  const targets = targetsOf(room);
  const relay = room.mode === 'relay';
  $('#res-route').innerHTML = [room.start, ...targets].map((t) => `<b>${esc(t)}</b>`).join(' → ');
  $('#res-mode').textContent = modeLabel(room.mode);
  let rank = 0;
  const items = ranking(room).map((p) => {
    const finished = p.status === 'finished';
    if (finished) rank += 1;
    const rankStr = `<span class="rank-badge ${finished && rank <= 3 ? 'r' + rank : ''}">${finished ? rank : '-'}</span>`;
    let score;
    if (!finished) score = `<span class="muted">${p.dq ? '실격' : p.status === 'gaveup' ? '포기' : '미도착'}${relay ? `<small>${legDots(p, targets.length)} ${p.leg || 0}/${targets.length}단계</small>` : ''}</span>`;
    else if (room.mode === 'clicks') score = `${p.clicks}클릭<small>${fmtTimePrecise(p.elapsed)}</small>`;
    else score = `${fmtTimePrecise(p.elapsed)}<small>${p.clicks}클릭</small>`;
    // 자동 기록이면 각 이동이 링크 클릭이었는지 표시, 수동 기록이면 적은 경로만 표시
    const steps = Array.isArray(p.steps) ? p.steps : Array.isArray(p.path) ? p.path.map((title, i) => ({ title, cp: relay && i > 0 && targets.includes(title) })) : [];
    const badMark = { back: '뒤로가기', other: '링크 클릭 아님' };
    const cls = (s) => (badMark[s.h] ? ` class="bad" title="${badMark[s.h]}"`
      : s.h === 'return' ? ' class="ret" title="이전 문서로 되돌아가기"'
        : s.cp ? ' class="cp" title="목표 도착"' : '');
    const path = steps.length
      ? `<div class="path">${steps.map((s) => `<a href="${namuUrl(s.title)}" target="_blank" rel="noopener"${cls(s)}>${esc(s.title)}</a>`).join(icon('right', 'sep'))}</div>`
      : '';
    const flags = [];
    // 릴레이: 목표마다 도착 시간
    if (relay && p.legTimes?.length) {
      flags.push(...p.legTimes.map((t, i) => `<span class="tag tag-success">${i + 1}. ${esc(targets[i])} ${fmtTimePrecise(t)}</span>`));
    }
    if (finished && p.auto === false) flags.push('<span class="tag tag-warning">수동 기록</span>');
    if (p.hints) flags.push(`<span class="tag tag-warning">💡 힌트 ${p.hints}회 (${hintPenaltyText(room.mode, p.hints)})</span>`);
    if (p.returns) flags.push(`<span class="tag">↩ 되돌아가기 ${p.returns}회</span>`);
    if (p.dq) flags.push(`<span class="tag tag-error">🚫 실격 (규칙 위반 ${p.violations || 2}회)</span>`);
    else if (p.violations) flags.push(`<span class="tag tag-error">규칙 위반 ${p.violations}회</span>`);
    if (p.away) flags.push(`<span class="tag tag-warning">👀 다른 탭 ${p.away}회</span>`);
    const mine = p.id === playerId ? ' <span class="tag tag-blue">나</span>' : '';
    return `<li class="${finished && rank === 1 ? 'first' : ''}"><div class="head">${rankStr}<span class="name">${esc(p.name)}${mine}</span><span class="score">${score}</span></div>${path}${flags.length ? `<div class="flags">${flags.join('')}</div>` : ''}</li>`;
  });
  $('#res-list').innerHTML = items.join('') || '<li class="text-tertiary center">참가자가 없어요.</li>';
  $('#res-host').classList.toggle('hidden', !host);
  $('#res-wait').classList.toggle('hidden', host);
  renderReady();
  $('#btn-again').innerHTML = `${icon('redo')}${room.daily ? '다시 도전 (같은 문제)' : '다음 판 (새 키워드)'}`;
  $('#btn-lobby').classList.toggle('hidden', !!room.daily);
  $('#res-mode').textContent = room.daily ? `오늘의 챔피언 · ${room.daily.date}` : modeLabel(room.mode);
}

// 타이머 / 카운트다운 / 단계 전환
function tick() {
  if (!room) return;
  const ph = phase();
  if (ph !== lastPhase) { render(); maintain(); return; }
  if (ph === 'lobby') renderBubbles();
  if (ph === 'countdown') {
    $('#countdown').textContent = Math.max(1, Math.ceil((room.startAt - now()) / 1000));
  } else if (ph === 'playing') {
    const hw = $('#play-hintwait').classList.contains('hidden') ? null : true;
    renderHintWait();
    // 카운트다운이 끝나면 바로 게임 종료 확인
    if (hw && $('#play-hintwait').classList.contains('hidden')) maintain();
    const elapsed = now() - room.startAt;
    const timer = $('#play-timer');
    if (room.timeLimitMin) {
      const left = room.timeLimitMin * 60000 - elapsed;
      timer.textContent = fmtTime(left + 999);
      $('#play-timer-label').textContent = '남은 시간';
      timer.classList.toggle('warn', left < 60000);
      if (left <= 0) maintain();
    } else {
      timer.textContent = fmtTime(elapsed);
      $('#play-timer-label').textContent = '경과 시간';
      timer.classList.remove('warn');
    }
  }
}
setInterval(tick, 200);
setInterval(maintain, 5000);


// ---------- 들어오기: 닉네임만 ----------
// 가입·로그인 없이 닉네임만 쓰고 바로 게임. 닉네임·캐릭터·테마는 이 브라우저(localStorage)에만 저장함.
// 서버는 Firebase 익명 로그인으로 사람을 구분함 (화면에는 안 보임). 같은 브라우저면 다시 와도 같은 사람이라 오늘의 챔피언 기록이 이어짐
const auth = getAuth(firebaseApp);
let authReady = false;
let entering = false;

function enterMessage(e) {
  const code = e?.code || '';
  if (/operation-not-allowed|admin-restricted|configuration-not-found/.test(code)) return '지금은 들어올 수 없어요. 관리자에게 알려 주세요. (Firebase 익명 로그인이 꺼져 있음)';
  if (/too-many-requests/.test(code)) return '시도가 너무 많아요. 잠시 후 다시 해주세요.';
  if (/network/.test(code)) return '인터넷 연결을 확인해주세요.';
  return e?.message || '오류가 발생했어요.';
}
// 닉네임에 문제가 있으면 안내 문구, 없으면 null
function nickProblem(nick) {
  if (!nick) return '닉네임을 입력해주세요.';
  if (nick.length > NICK_MAX) return `닉네임은 ${NICK_MAX}글자까지 쓸 수 있어요.`;
  if (hasBad(nick)) return '닉네임에 쓸 수 없는 말이 들어 있어요. 다른 닉네임을 써 주세요.';
  return null;
}
async function signIn() {
  if (auth.currentUser?.isAnonymous) return auth.currentUser;
  return (await signInAnonymously(auth)).user;
}

if (inviteCode) {
  $('#enter-invite').textContent = `초대받은 방 (${inviteCode})에 참가해요.`;
  $('#enter-invite').classList.remove('hidden');
  $('#enter-submit').textContent = '참가하기';
}
$('#enter-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (entering) return;
  const nick = cleanName($('#enter-nick').value);
  const errEl = $('#enter-error');
  errEl.textContent = nickProblem(nick) || '';
  if (errEl.textContent) return;
  entering = true;
  $('#enter-submit').disabled = true;
  try {
    const user = await signIn();
    myNick = nick;
    store.set(NICK_KEY, nick);
    rejoinTried = true; // 처음 들어온 것이므로 돌아갈 방이 없음
    onUser(user);
    // 초대 링크로 왔으면 바로 그 방으로 (게임 방법 창이 떠 있으면 닫은 뒤에)
    if (inviteCode) { if ($('#howto-dialog').open) joinAfterHowto = true; else joinInvite(); }
  } catch (err) {
    console.warn('[들어오기]', err);
    errEl.textContent = enterMessage(err);
  } finally {
    entering = false;
    $('#enter-submit').disabled = false;
  }
});

// 닉네임 바꾸기 (시작 화면에서 언제든)
$('#btn-nick').onclick = () => {
  $('#nick-new').value = myNick;
  $('#nick-error').textContent = '';
  $('#nick-dialog').showModal();
  $('#nick-new').select();
};
$('#nick-form').addEventListener('submit', (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  const nick = cleanName($('#nick-new').value);
  $('#nick-error').textContent = nickProblem(nick) || '';
  if ($('#nick-error').textContent) return;
  myNick = nick;
  store.set(NICK_KEY, nick);
  $('#nick-dialog').close();
  renderProfile();
  toast(`닉네임을 '${nick}'(으)로 바꿨어요.`, 'success');
});
$$('.dlg-cancel').forEach((b) => (b.onclick = () => b.closest('dialog').close()));

// ---------- 첫 접속 설명 팝업 ----------
// 이 브라우저로 사이트에 처음 접속하면 닉네임을 쓰기 전에 뜸. 닉네임 화면의 버튼으로 다시 볼 수 있음
const GUIDE_KEY = 'nr.guide';
function renderGuide() {
  $('#guide-ext-ok').classList.toggle('hidden', !extOk());
  $('#guide-ext-need').classList.toggle('hidden', extOk());
}
function openGuide() {
  renderGuide();
  $('#guide-dialog').showModal();
  $('#guide-body').scrollTop = 0;
  $('#guide-body').focus();
}
$('#btn-guide').onclick = openGuide;
function guideSeen() {
  store.set(GUIDE_KEY, '1');
  store.set(HOWTO_KEY, '1'); // 이 설명을 봤으면 '게임 방법' 창은 저절로 띄우지 않음 (버튼으로는 열 수 있음)
}
// close 이벤트는 늦게 올 수 있어, 버튼을 누른 즉시 저장
$('#guide-close').onclick = () => {
  guideSeen();
  $('#guide-dialog').close();
  updateAds();
  $('#enter-nick').focus();
};
$('#guide-dialog').addEventListener('close', () => { guideSeen(); updateAds(); }); // Esc로 닫은 경우

// ---------- 게임 방법 ----------
// 이 브라우저로 처음 들어왔을 때 한 번 저절로 뜸. 시작 화면의 '게임 방법' 버튼으로 다시 볼 수 있음
const HOWTO_KEY = 'nr.howto';
let howtoPage = 0;
let joinAfterHowto = false;
function renderHowto() {
  const pages = $$('#howto-dialog .howto-page');
  pages.forEach((p, i) => p.classList.toggle('hidden', i !== howtoPage));
  $('#howto-dots').innerHTML = pages.map((_, i) => `<i class="${i === howtoPage ? 'on' : ''}"></i>`).join('');
  $('#howto-step').textContent = `${howtoPage + 1} / ${pages.length}`;
  $('#howto-prev').classList.toggle('hidden', howtoPage === 0);
  $('#howto-skip').classList.toggle('hidden', howtoPage !== 0);
  $('#howto-next').textContent = howtoPage === pages.length - 1 ? '시작하기' : '다음';
  $('#howto-ext-ok').classList.toggle('hidden', !extOk());
  $('#howto-body').scrollTop = 0;
}
function openHowto() {
  howtoPage = 0;
  renderHowto();
  $('#howto-dialog').showModal();
  $('#howto-next').focus();
}
$('#btn-howto').onclick = openHowto;
$('#howto-prev').onclick = () => { howtoPage -= 1; renderHowto(); };
$('#howto-next').onclick = () => {
  if (howtoPage === $$('#howto-dialog .howto-page').length - 1) return $('#howto-dialog').close();
  howtoPage += 1;
  renderHowto();
};
$('#howto-skip').onclick = () => $('#howto-dialog').close();
$('#howto-dialog').addEventListener('close', () => {
  store.set(HOWTO_KEY, '1');
  if (joinAfterHowto) { joinAfterHowto = false; joinInvite(); } else maybeShowNotice();
});
// 새로고침으로 방에 돌아가는 중이면 띄우지 않음
function maybeShowHowto() {
  if (store.get(HOWTO_KEY) || store.get('nr.room', ss) || document.querySelector('dialog[open]')) return;
  openHowto();
}

// ---------- 공지 (관리자가 올림) ----------
// 시작 화면에 있을 때 띄움 (방 안이면 나왔을 때). 닫기 = 이번 접속에서만 닫음, 더 이상 보지 않기 = 이 공지는 다시 안 띄움
let notice = null;
let unsubNotice = null;
const NOTICE_HIDE = 'nr.noticeHidden';
const NOTICE_CLOSED = 'nr.noticeClosed';
function watchNotice() {
  if (unsubNotice) return;
  unsubNotice = onValue(ref(db, 'notice'), (s) => {
    notice = s.val();
    // 공지를 내렸거나 바뀌었으면 떠 있는 창도 정리
    const box = $('#notice-dialog');
    if (box.open && box.dataset.id !== String(notice?.id)) box.close();
    maybeShowNotice();
  }, (e) => { console.warn('[공지]', e.message); unsubNotice = null; });
}
function maybeShowNotice() {
  const box = $('#notice-dialog');
  if (!notice?.id || box.open) return;
  if (room || !playerId || !myNick || shopOpen) return;
  const id = String(notice.id);
  if (store.get(NOTICE_HIDE) === id || store.get(NOTICE_CLOSED, ss) === id) return;
  if (document.querySelector('dialog[open]')) return; // 다른 창이 떠 있으면 나중에
  $('#notice-title').textContent = notice.title || '공지';
  $('#notice-body').textContent = notice.body || '';
  $('#notice-date').textContent = typeof notice.at === 'number' ? new Date(notice.at).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' }) : '';
  box.dataset.id = id;
  box.showModal();
}
$('#notice-close').onclick = () => { store.set(NOTICE_CLOSED, $('#notice-dialog').dataset.id, ss); $('#notice-dialog').close(); };
$('#notice-hide').onclick = () => { store.set(NOTICE_HIDE, $('#notice-dialog').dataset.id); $('#notice-dialog').close(); };
$('#notice-dialog').addEventListener('cancel', () => store.set(NOTICE_CLOSED, $('#notice-dialog').dataset.id, ss)); // Esc = 닫기

// 로그인 상태가 바뀔 때 (같은 사람으로 여러 번 불려도 괜찮음)
function onUser(user) {
  authReady = true;
  if (!user) {
    playerId = null;
    if (room) leaveLocal();
    unwatchLobbies();
    unwatchDaily();
    unsubNotice?.();
    unsubNotice = null;
    showHome();
    return;
  }
  playerId = user.uid;
  watchNotice();
  showHome();
}
onAuthStateChanged(auth, (user) => {
  // 예전 회원 로그인이 남아 있으면 로그아웃하고 닉네임 화면부터
  if (user && !user.isAnonymous) {
    signOut(auth).catch((e) => { console.warn('[예전 로그인 정리]', e); onUser(null); });
    return;
  }
  // 닉네임은 있는데 익명 로그인이 없으면 (브라우저가 지웠거나 처음) 다시 로그인
  if (!user && myNick && !entering) {
    signIn().then(onUser, (e) => {
      console.warn('[들어오기]', e);
      onUser(null);
      $('#enter-error').textContent = enterMessage(e);
    });
    return;
  }
  onUser(user);
});
// 예전 버전이 이 기기에 잠가 둔 비밀번호와 게스트 기록 지우기
try { indexedDB.deleteDatabase('nr-secure'); } catch { /* 무시 */ }
['nr.guestName', 'nr.guestStart'].forEach((k) => store.del(k, ss));

// 방에 들어가 있지 않을 때의 첫 화면
let rejoinTried = false;
function showHome() {
  $('#hdr-user').textContent = playerId ? myNick : '';
  if (room) return;
  showReadyBar(false); // 방에서 나오면 준비 막대 숨김
  if (!authReady) return show('loading');
  if (!playerId || !myNick) {
    if ($('#enter-nick').value === '') $('#enter-nick').value = myNick;
    show('enter');
    if (!store.get(GUIDE_KEY) && !document.querySelector('dialog[open]')) openGuide();
    return;
  }
  if (shopOpen) { show('shop'); renderShop(); return; }
  show('home');
  maybeShowHowto();
  maybeShowNotice();
  renderProfile();
  watchLobbies();
  watchDaily();
  cleanupStaleRooms();
  // 새로고침했으면 같은 방으로 자동 복귀
  if (!rejoinTried) {
    rejoinTried = true;
    const savedCode = store.get('nr.room', ss);
    if (savedCode) {
      joinRoom(savedCode, myNick).catch(() => {
        store.del('nr.room', ss);
        toast('이전 방에 다시 들어가지 못했어요.', 'warning');
      });
    }
  }
}

function renderProfile() {
  const look = myLook();
  $('#pf-avatar').innerHTML = `<img src="${animalImg(look.a, 'icon')}" alt="${animalOf(look.a).label}">`;
  $('#pf-nick').textContent = myNick;
  $('#hdr-user').textContent = myNick;
}

// ---------- 데이터 정리: 오래 활동이 없는 방 지우기 ----------
// 시작 화면에 들어온 사람의 브라우저가 대신 정리 (모두 합쳐 30분에 한 번만)
// 방 내용은 내려받지 않고 활동 기록(roomIndex)만 봄 → 데이터 사용량이 적음
const STALE_ROOM_MS = 2 * 3600 * 1000;
const CLEANUP_EVERY_MS = 30 * 60 * 1000;
let cleanupTried = false;
async function cleanupStaleRooms() {
  if (cleanupTried) return;
  cleanupTried = true;
  try {
    // 30분 안에 누가 이미 정리했으면 건너뜀 (동시에 여러 명이 정리하지 않도록 트랜잭션으로 차례 정하기)
    let mine = false;
    await runTransaction(ref(db, 'maint/lastCleanup'), (cur) => {
      if (typeof cur === 'number' && now() - cur < CLEANUP_EVERY_MS) { mine = false; return undefined; }
      mine = true;
      return serverTimestamp();
    });
    if (!mine) return;
    const [idx, lob] = await Promise.all([get(ref(db, 'roomIndex')), get(ref(db, 'lobbies'))]);
    const cutoff = now() - STALE_ROOM_MS;
    const updates = {};
    for (const [code, v] of Object.entries(idx.val() || {})) {
      if (typeof v?.lastActive === 'number' && v.lastActive > cutoff) continue;
      for (const k of ['rooms', 'lobbies', 'roomIndex', 'roomPw', 'roomKeys']) updates[`${k}/${code}`] = null;
    }
    // 목록에만 남은 오래된 항목도 정리
    for (const [code, v] of Object.entries(lob.val() || {})) {
      if (!(typeof v?.updatedAt === 'number' && v.updatedAt > cutoff)) updates[`lobbies/${code}`] = null;
    }
    if (Object.keys(updates).length) await update(ref(db), updates);
  } catch (e) {
    console.warn('[데이터 정리]', e.message);
  }
}

// ---------- 시작 ----------
show('loading');
