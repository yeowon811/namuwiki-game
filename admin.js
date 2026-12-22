// 관리자 페이지: 공지, 방 현황과 정리
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { getDatabase, ref, get, set, update, onValue, serverTimestamp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';
import { firebaseConfig } from './firebase-config.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 이름을 따로 줘서 게임 페이지의 익명 로그인과 섞이지 않게 함
const app = initializeApp(firebaseConfig, 'admin');
const auth = getAuth(app);
const db = getDatabase(app);

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
// 관리자만 로그인 (아이디는 Firebase에 '아이디@namurace.app'으로 저장되어 있음)
function gate(msg = '') {
  $('#adm-gate').classList.remove('hidden');
  $('#adm-main').classList.add('hidden');
  $('#btn-logout').classList.add('hidden');
  $('#login-error').textContent = msg;
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('#login-id').value.trim().toLowerCase();
  const pw = $('#login-pw').value;
  if (!id || !pw) { $('#login-error').textContent = '아이디와 비밀번호를 입력해 주세요.'; return; }
  const btn = e.currentTarget.querySelector('button');
  btn.disabled = true;
  $('#login-error').textContent = '';
  try {
    await signInWithEmailAndPassword(auth, `${id}@namurace.app`, pw);
    $('#login-pw').value = '';
  } catch (err) {
    $('#login-error').textContent = /invalid-credential|wrong-password|user-not-found|invalid-email/.test(err?.code || '') ? '아이디 또는 비밀번호가 맞지 않아요.' : `로그인하지 못했어요. (${err.message})`;
  } finally { btn.disabled = false; }
});
$('#btn-logout').onclick = () => signOut(auth);
const fmtDate = (t) => (typeof t === 'number' ? new Date(t).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' }) : '-');

let unsub = null;
let adminUid = null;
let denied = ''; // 로그아웃된 뒤에 보여줄 안내
onAuthStateChanged(auth, async (user) => {
  unsub?.();
  unsub = null;
  if (!user) { gate(denied); denied = ''; return; }
  const isAdmin = (await get(ref(db, `admins/${user.uid}`)).catch(() => null))?.val() === true;
  if (!isAdmin) {
    denied = '관리자 계정이 아니에요.';
    await signOut(auth);
    return;
  }
  adminUid = user.uid;
  $('#adm-gate').classList.add('hidden');
  $('#adm-main').classList.remove('hidden');
  $('#btn-logout').classList.remove('hidden');
  loadRoomStats();
  unsub = onValue(ref(db, 'notice'), (s) => renderNotice(s.val()), (e) => { $('#notice-cur').textContent = `공지를 불러오지 못했어요. 데이터베이스 규칙을 다시 게시했는지 확인해 주세요. (${e.message})`; });
});

// ---------- 데이터 정리 ----------
const STALE_ROOM_MS = 2 * 3600 * 1000;
let clockOffset = 0;
onValue(ref(db, '.info/serverTimeOffset'), (s) => { clockOffset = s.val() || 0; });
const now = () => Date.now() + clockOffset;

// 지울 방 고르기: 활동 기록이 2시간 넘은 방 + 활동 기록이 없는 예전 방 중 접속자가 없는 방
async function findStale() {
  const [roomsSnap, idxSnap, lobSnap] = await Promise.all([get(ref(db, 'rooms')), get(ref(db, 'roomIndex')), get(ref(db, 'lobbies'))]);
  const rooms = roomsSnap.val() || {};
  const idx = idxSnap.val() || {};
  const lob = lobSnap.val() || {};
  const cutoff = now() - STALE_ROOM_MS;
  const stale = new Set();
  for (const [code, r] of Object.entries(rooms)) {
    const last = idx[code]?.lastActive;
    if (!r?.hostId || !r?.state || r?.closed) { stale.add(code); continue; } // 빈 조각만 남은 방, 닫힌 방
    if (typeof last === 'number') { if (last <= cutoff) stale.add(code); continue; }
    const anyoneOnline = Object.values(r?.players || {}).some((p) => p?.online);
    if (!anyoneOnline) stale.add(code);
  }
  for (const code of Object.keys(idx)) if (!rooms[code]) stale.add(code); // 방은 없고 기록만 남음
  const staleLobbies = Object.entries(lob).filter(([code, l]) => stale.has(code) || !(typeof l?.updatedAt === 'number' && l.updatedAt > cutoff)).map(([c]) => c);
  const online = Object.values(rooms).flatMap((r) => Object.values(r?.players || {})).filter((p) => p?.online).length;
  return { total: Object.keys(rooms).length, online, stale: [...stale], staleLobbies };
}
async function loadRoomStats() {
  try {
    const { total, online, stale } = await findStale();
    $('#cleanup-stats').textContent = `방 ${total}개 · 방에 접속 중인 사람 ${online}명 · 정리할 방 ${stale.length}개`;
  } catch (e) {
    $('#cleanup-stats').textContent = `방 정보를 불러오지 못했어요. 데이터베이스 규칙을 다시 게시했는지 확인해 주세요. (${e.message})`;
  }
}
$('#btn-refresh').onclick = loadRoomStats;
$('#btn-cleanup').onclick = async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  try {
    const { stale, staleLobbies } = await findStale();
    if (!stale.length && !staleLobbies.length) { toast('정리할 방이 없어요.'); return; }
    if (!confirm(`오래된 방 ${stale.length}개를 지울까요?`)) return;
    const updates = {};
    for (const code of stale) for (const k of ['rooms', 'roomIndex', 'lobbies', 'roomPw', 'roomKeys']) updates[`${k}/${code}`] = null;
    for (const code of staleLobbies) updates[`lobbies/${code}`] = null;
    await update(ref(db), updates);
    await set(ref(db, 'maint/lastCleanup'), serverTimestamp()).catch(() => {});
    toast(`오래된 방 ${stale.length}개를 지웠어요.`);
  } catch (err) {
    toast(`정리하지 못했어요: ${err.message}`);
  } finally {
    b.disabled = false;
    loadRoomStats();
  }
};

// ---------- 공지 ----------
let curNotice = null;
function renderNotice(n) {
  curNotice = n;
  $('#notice-cur').innerHTML = n
    ? `<b>지금 올라가 있는 공지</b> · ${fmtDate(n.at)}<div class="notice-now"><div class="nt">${esc(n.title)}</div><div class="nb">${esc(n.body)}</div></div>`
    : '지금 올라가 있는 공지가 없어요.';
  $('#notice-down').disabled = !n;
  $('#notice-edit').disabled = !n;
}
$('#notice-edit').onclick = () => {
  if (!curNotice) return;
  $('#notice-in-title').value = curNotice.title || '';
  $('#notice-in-body').value = curNotice.body || '';
  $('#notice-in-title').focus();
};
$('#notice-up').onclick = async (e) => {
  const title = $('#notice-in-title').value.trim();
  const body = $('#notice-in-body').value.trim();
  if (!title || !body) { toast('제목과 내용을 모두 적어 주세요.'); return; }
  if (!confirm(`이 공지를 올릴까요?\n\n${title}\n\n접속한 모든 사람에게 떠요. ('더 이상 보지 않기'를 눌렀던 사람에게도 새 공지는 다시 떠요)`)) return;
  const b = e.currentTarget;
  b.disabled = true;
  try {
    await set(ref(db, 'notice'), { id: Date.now(), title, body, at: serverTimestamp(), by: adminUid });
    $('#notice-in-title').value = '';
    $('#notice-in-body').value = '';
    toast('공지를 올렸어요.');
  } catch (err) { toast(`올리지 못했어요: ${err.message}`); } finally { b.disabled = false; }
};
$('#notice-down').onclick = async () => {
  if (!curNotice || !confirm('지금 공지를 내릴까요? 더 이상 아무에게도 뜨지 않아요.')) return;
  try { await set(ref(db, 'notice'), null); toast('공지를 내렸어요.'); } catch (err) { toast(`내리지 못했어요: ${err.message}`); }
};
