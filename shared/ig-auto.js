/* =============================================================================
   SNS 관리 > 인스타그램 자동화 — 화면 + 데이터 구조               — v2.3.961~
   =============================================================================
   이 파일은 **사람이 쓰는 쪽**이다. 인스타 Graph API 호출·토큰은 전부 서버에 둔다
   (메타 광고 리포트 /srv/adshorts/meta, 푸시 /srv/push 와 같은 구조).
   공개 저장소이므로 **여기에 어떤 키도 두지 않는다.**

   Firestore 문서 셋 — 주인이 달라서 합치지 않는다 (홈쇼핑 5문서와 같은 이유):
     erp_data/igConfig    {data: JSON(객체), ts}  사람. 계정·톤앤매너·해시태그·승인자
     erp_data/igAccounts  {data: JSON([계정]), ts} 사람. 경쟁사 모니터링 대상 목록
     erp_data/igPlans     {data: JSON([기획안]), ts} 사람 + (나중에) 서버 에이전트
   ⚠️ igPlans 는 사람과 서버가 같이 쓴다 → **반드시 트랜잭션으로 읽고 쓴다.**
      통째로 덮으면 그 사이 들어온 것이 사라진다(pushOutbox 와 같은 함정).

   기획안 상태 흐름 (문서의 2단계 Human-in-the-Loop 그대로):
     requested → review → approved → visual → ready → published
     어느 단계에서든 rejected 로 갈 수 있고, 반려 사유를 남긴다.
   사람은 **기획 요청**(제목·날짜·형식·제품·기획 방향)까지만 적는다. 저장하면 AI 가 바로
   카피를 쓰고, 끝나면 1안을 올린 채 스스로 review 로 넘어간다(_igAiAutoAdopt).
   ⚠ 옛 'draft'('작성 중')는 데이터에 그대로 두고 읽을 때만 requested 로 본다 — _igStatusKey.

   호스트가 준비할 것: #igauto-root, window._firebaseDb/_firestoreDoc/
     _firestoreGetDocFromServer/_firestoreSetDoc/_firestoreRunTransaction,
     showNotif, requireWrite, today()
   ============================================================================= */

window._IG = window._IG || {
  plans: [], accounts: [], config: null,
  ts: 0, loadedAt: 0, loading: false,
  tab: 'plans', sel: null, filter: 'all',
  voiceTab: '', cfgDraft: null,
  _polish: null, _polishBusy: false
};

/* ── 상태 정의 — 라벨·색·다음 단계를 한 곳에서 (화면마다 따로 적지 않는다) ── */
const IG_STATUS = {
  requested: { label: '기획 요청',     bg: '#fff7ed', fg: '#9a3412', bd: '#fed7aa' },
  draft:     { label: '기획 요청',     bg: '#fff7ed', fg: '#9a3412', bd: '#fed7aa' },  // 옛 기록용 별칭
  review:    { label: '기획 승인 대기', bg: '#fef9c3', fg: '#854d0e', bd: '#fde68a' },
  approved:  { label: '기획 승인됨',    bg: '#dbeafe', fg: '#1e40af', bd: '#bfdbfe' },
  visual:    { label: '시안 검수 대기', bg: '#fae8ff', fg: '#86198f', bd: '#f5d0fe' },
  ready:     { label: '발행 대기',      bg: '#ccfbf1', fg: '#0f766e', bd: '#99f6e4' },
  scheduled: { label: '발행 예약됨',    bg: '#e0e7ff', fg: '#3730a3', bd: '#c7d2fe' },
  published: { label: '발행됨',         bg: '#dcfce7', fg: '#166534', bd: '#bbf7d0' },
  rejected:  { label: '반려',           bg: '#fee2e2', fg: '#b91c1c', bd: '#fecaca' }
};
const IG_FLOW = ['requested', 'review', 'approved', 'visual', 'ready', 'scheduled', 'published'];

/* 옛 기획안은 status 가 'draft'('작성 중') 다. **데이터를 고치지 않고** 읽을 때만 '기획 요청'
   으로 본다 — 마이그레이션은 되돌릴 수 없고, 이름이 바뀐 것뿐이라 고칠 이유가 없다.
   ⚠ 상태를 보고 분기하는 곳은 `p.status` 가 아니라 **전부 이 함수**를 쓴다. */
function _igStatusKey(p) {
  const st = (p && typeof p === 'object') ? String(p.status || '') : String(p || '');
  return (!st || st === 'draft') ? 'requested' : st;
}
const IG_MEDIA = { feed: '피드', reels: '릴스', carousel: '캐러셀', story: '스토리' };

const _igEsc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const _igVal = (id) => { const e = document.getElementById(id); return e ? (e.value || '').trim() : ''; };
const _igToday = () => (typeof today === 'function') ? today() : new Date().toISOString().slice(0, 10);
const _igMe = () => {
  const u = window._currentUser || {};
  return u.name || u.email || '';
};

/* ── Firestore 입출력 ─────────────────────────────────────────────────── */
function _igFs() {
  const db = window._firebaseDb, docF = window._firestoreDoc;
  const getFn = window._firestoreGetDocFromServer || window._firestoreGetDoc;
  const setFn = window._firestoreSetDoc;
  if (!db || !docF || !getFn || !setFn) throw new Error('Firestore 준비 안 됨');
  return { db, docF, getFn, setFn, txFn: window._firestoreRunTransaction };
}

async function _igReadDoc(name, fallback) {
  try {
    const { db, docF, getFn } = _igFs();
    const snap = await getFn(docF(db, 'erp_data', name));
    const d = (snap && snap.exists && snap.exists()) ? snap.data() : null;
    let v = d ? d.data : null;
    if (typeof v === 'string') v = JSON.parse(v);
    return { val: (v == null ? fallback : v), ts: (d && d.ts) || 0 };
  } catch (e) {
    console.warn('[IG] read ' + name, e);
    return { val: fallback, ts: 0 };
  }
}

/* 배열 문서를 **트랜잭션으로** 고친다. mutate(arr) 가 새 배열을 돌려주면 그것을 쓴다.
   ⚠️ 서버 에이전트도 같은 문서에 덧붙이므로 통짜 덮어쓰기를 하지 않는다. */
async function _igMutateArr(name, mutate) {
  const { db, docF, getFn, setFn, txFn } = _igFs();
  const ref = docF(db, 'erp_data', name);
  const apply = (cur) => {
    const arr = Array.isArray(cur) ? cur : [];
    const next = mutate(arr.slice());
    if (!Array.isArray(next)) throw new Error('mutate 가 배열을 돌려주지 않았다');
    return next;
  };
  if (typeof txFn === 'function') {
    return await txFn(db, async (tx) => {
      const snap = await tx.get(ref);
      let cur = snap && snap.exists && snap.exists() ? snap.data().data : [];
      if (typeof cur === 'string') cur = JSON.parse(cur);
      const next = apply(cur);
      tx.set(ref, { data: JSON.stringify(next), ts: Date.now() }, { merge: true });
      return next;
    });
  }
  // 트랜잭션이 없으면 읽고-쓰기 (단독 사용 시점에만 일어난다)
  const snap = await getFn(ref);
  let cur = (snap && snap.exists && snap.exists()) ? snap.data().data : [];
  if (typeof cur === 'string') cur = JSON.parse(cur);
  const next = apply(cur);
  await setFn(ref, { data: JSON.stringify(next), ts: Date.now() }, { merge: true });
  return next;
}

async function _igSaveConfig(obj) {
  const { db, docF, setFn } = _igFs();
  await setFn(docF(db, 'erp_data', 'igConfig'),
    { data: JSON.stringify(obj), ts: Date.now() }, { merge: true });
}

const IG_CONFIG_DEFAULT = {
  igUsername: '', igUserId: '', fbPageId: '',
  brandTone: '', hashtags: '', ngWords: '',
  voices: [],
  approver: '', slackChannel: '',
  connected: false, connectedAt: 0
};

async function _igLoad(force) {
  const S = window._IG;
  if (S.loading) return;
  if (!force && S.loadedAt && (Date.now() - S.loadedAt) < 3 * 60 * 1000) return;
  S.loading = true;
  try {
    const [p, a, c] = await Promise.all([
      _igReadDoc('igPlans', []), _igReadDoc('igAccounts', []), _igReadDoc('igConfig', null)
    ]);
    S.plans = Array.isArray(p.val) ? p.val : [];
    S.accounts = Array.isArray(a.val) ? a.val : [];
    S.config = Object.assign({}, IG_CONFIG_DEFAULT, (c.val && typeof c.val === 'object') ? c.val : {});
    S.ts = Math.max(p.ts || 0, a.ts || 0, c.ts || 0);
    S.loadedAt = Date.now();
    // 창을 닫아 둔 사이 AI 가 끝난 것들을 '기획 승인 대기' 로 따라잡는다 (멱등)
    try { await _igAutoAdoptScan(); } catch (e) { console.warn('[IG] autoAdoptScan', e); }
    // v2.3.1012: 예약 시각이 지났는데 아직 안 올라간 건을 알린다 (건당 한 번, 멱등)
    try { await _igDueScan(); } catch (e) { console.warn('[IG] dueScan', e); }
  } finally { S.loading = false; }
}

/* ── 페이지 ───────────────────────────────────────────────────────────── */
async function renderIgAutoPage() {
  const root = document.getElementById('igauto-root');
  if (!root) return;
  if (!window._IG.loadedAt) {
    root.innerHTML = '<div style="padding:40px;text-align:center;color:#94a3b8;font-size:13px">불러오는 중…</div>';
  }
  try { await _igLoad(); } catch (e) {
    root.innerHTML = '<div style="padding:40px;text-align:center;color:#b91c1c;font-size:13px">불러오지 못했습니다: '
      + _igEsc(e && e.message) + '</div>';
    return;
  }
  _igPaint();
}

function _igPaint() {
  const root = document.getElementById('igauto-root');
  if (!root) return;
  const S = window._IG;
  const tab = (t, label, n) => {
    const on = S.tab === t;
    return '<button type="button" onclick="_igTab(\'' + t + '\')" style="'
      + 'padding:9px 18px;border-radius:9px;font-size:13px;font-weight:700;cursor:pointer;border:1px solid '
      + (on ? '#be185d;background:#be185d;color:#fff' : '#e2e8f0;background:#fff;color:#475569')
      + '">' + label + (n != null ? ' <span style="opacity:.75;font-weight:600">' + n + '</span>' : '') + '</button>';
  };
  root.innerHTML =
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:14px">'
    + tab('plans', '📋 콘텐츠 기획', S.plans.length)
    + tab('accounts', '🏢 경쟁사 계정', S.accounts.length)
    + tab('config', '⚙️ 설정')
    + '<button type="button" onclick="_igRefresh()" style="margin-left:auto;padding:8px 14px;border-radius:9px;'
    + 'font-size:12.5px;font-weight:700;cursor:pointer;border:1px solid #e2e8f0;background:#fff;color:#475569">🔄 새로고침</button>'
    + '</div>'
    + '<div id="ig-body"></div>';
  _igPaintBody();
}

function _igTab(t) { window._IG.tab = t; _igPaint(); }
async function _igRefresh() {
  window._IG.loadedAt = 0;
  try { await _igLoad(true); showNotif('🔄 새로 읽었습니다', 'info'); } catch (e) { showNotif('읽기 실패: ' + (e && e.message), 'warning'); }
  _igPaint();
}

function _igPaintBody() {
  const b = document.getElementById('ig-body');
  if (!b) return;
  const S = window._IG;
  if (S.tab === 'accounts') { b.innerHTML = _igAccountsHtml(); return; }
  if (S.tab === 'config') { b.innerHTML = _igConfigHtml(); return; }
  b.innerHTML = _igPlansHtml();
}

/* ── 1) 콘텐츠 기획 ───────────────────────────────────────────────────── */
function _igStatusChip(st) {
  const s = IG_STATUS[st] || IG_STATUS.requested;
  return '<span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:11px;font-weight:800;'
    + 'background:' + s.bg + ';color:' + s.fg + ';border:1px solid ' + s.bd + '">' + s.label + '</span>';
}

function _igPlansHtml() {
  const S = window._IG;
  const counts = { all: S.plans.length };
  Object.keys(IG_STATUS).forEach(k => { counts[k] = S.plans.filter(p => p && _igStatusKey(p) === k).length; });
  const chip = (k, label) => {
    const on = S.filter === k;
    return '<button type="button" onclick="_igFilter(\'' + k + '\')" style="padding:5px 12px;border-radius:999px;'
      + 'font-size:11.5px;font-weight:700;cursor:pointer;border:1px solid '
      + (on ? '#0f172a;background:#0f172a;color:#fff' : '#e2e8f0;background:#fff;color:#64748b')
      + '">' + label + ' ' + (counts[k] || 0) + '</button>';
  };
  let list = S.plans.slice();
  if (S.filter !== 'all') list = list.filter(p => p && _igStatusKey(p) === S.filter);
  list.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));

  const rows = list.length ? list.map(p => {
    const st = _igStatusKey(p);
    const aiBusy = p.ai && (p.ai.status === 'queued' || p.ai.status === 'running');
    const med = IG_MEDIA[p.mediaType] || p.mediaType || '-';
    return '<tr style="cursor:pointer" onclick="openIgPlan(\'' + _igEsc(p.id) + '\')">'
      + '<td style="text-align:center;white-space:nowrap">' + _igEsc(p.targetDate || '-') + '</td>'
      + '<td style="font-weight:700;color:#0f172a">' + _igEsc(p.title || '(제목 없음)')
      + (p.product ? '<div style="font-size:11px;color:#94a3b8;font-weight:500;margin-top:2px">' + _igEsc(p.product) + '</div>' : '')
      + '</td>'
      + '<td style="text-align:center;font-size:12px;color:#475569">' + _igEsc(med)
      + (_igMediaOf(p).length ? '<div style="font-size:10.5px;color:#be185d;font-weight:700;margin-top:2px">🎨 ' + _igMediaOf(p).length + '</div>' : '')
      + '</td>'
      + '<td style="text-align:center">' + _igStatusChip(st)
      + (aiBusy ? '<div style="font-size:10.5px;color:#a21caf;font-weight:700;margin-top:3px">⏳ AI 기획 중</div>' : '')
      + '</td>'
      + '<td style="text-align:center;font-size:11.5px;color:#64748b">' + _igEsc(p.owner || '-') + '</td>'
      + '</tr>';
  }).join('') : '<tr><td colspan="5" style="padding:30px;text-align:center;color:#94a3b8;font-size:12.5px">'
    + (S.plans.length ? '이 상태의 기획안이 없습니다' : '아직 기획안이 없습니다 — [+ 새 기획] 으로 만드세요') + '</td></tr>';

  return '<div class="card" style="padding:0;overflow:hidden">'
    + '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:13px 16px;border-bottom:1px solid #f1f5f9">'
    + chip('all', '전체') + chip('requested', '기획 요청') + chip('review', '기획 승인 대기')
    + chip('approved', '기획 승인됨') + chip('visual', '시안 검수') + chip('ready', '발행 대기')
    + chip('scheduled', '발행 예약됨') + chip('published', '발행됨') + chip('rejected', '반려')
    + '<button type="button" onclick="openIgPlan()" style="margin-left:auto;background:#be185d;color:#fff;border:none;'
    + 'padding:8px 16px;border-radius:8px;font-size:12.5px;font-weight:800;cursor:pointer">+ 새 기획 요청</button>'
    + '</div>'
    + '<table class="tbl" style="width:100%"><thead><tr>'
    + '<th style="width:110px">게시 예정일</th><th style="text-align:left">기획안</th>'
    + '<th style="width:80px">형식</th><th style="width:130px">상태</th><th style="width:100px">담당</th>'
    + '</tr></thead><tbody>' + rows + '</tbody></table>'
    + '</div>'
    + '<div style="margin-top:12px;font-size:11.5px;color:#94a3b8;line-height:1.7">'
    + '📌 흐름: 사람이 <b>기획 요청</b>을 적어 저장 → AI 가 기획을 써서 <b>기획 승인 대기</b>로 → <b>기획 승인</b>(1차) '
    + '→ 시안 올리기 → <b>시안 검수</b>(2차) → 발행 대기 → 발행<br>'
    + '요청을 저장하면 AI 기획이 <b>바로 시작</b>됩니다(보통 1분 이내). 1안이 자동으로 올라가고, 승인하는 분이 2·3안으로 바꿀 수 있습니다.<br>'
    + '<b>자동 발행</b>은 설정 탭에서 인스타그램 계정(IG User ID·페이스북 페이지)을 연결해야 붙습니다 — 지금은 발행을 사람이 하고 [발행 완료로 표시]를 누릅니다.'
    + '</div>';
}
function _igFilter(k) { window._IG.filter = k; _igPaintBody(); }

/* ── 대상 제품 ────────────────────────────────────────────────────────────
   품목 마스터(DB.items 의 완제품)에서 고른다. 단, **값은 지금까지처럼 문자열**로
   `#ig-p-product` 에 담는다 — 저장(_igPlanCollect)·AI 요청 쪽을 고칠 필요가 없고,
   드롭다운에 없는 이름으로 저장된 예전 기획안도 그대로 살아난다.
   목록에 없는 제품(신제품·경쟁사)을 막지 않으려고 '직접 입력' 을 남겨 둔다. */
function _igFinishedProducts() {
  // ⚠ DB 는 index.html 안에서 const/let 으로 선언돼 **window 에 올라가지 않는다**
  //   (`'DB' in window` === false). `window.DB && …` 로 가드하면 늘 빈 목록이 된다.
  //   맨 식별자로 읽되, 아직 선언 전(TDZ)일 수 있으니 try 로 감싼다.
  let items = [];
  try { if (typeof DB !== 'undefined' && DB && Array.isArray(DB.items)) items = DB.items; } catch (_) { items = []; }
  const seen = {}, out = [];
  items.forEach(i => {
    if (!i || i.type !== '완제품') return;
    const n = String(i.name || '').trim();
    if (!n || seen[n]) return;
    seen[n] = 1; out.push(n);
  });
  out.sort((a, b) => a.localeCompare(b, 'ko'));
  return out;
}

function _igProductFieldHtml(cur, inp) {
  cur = String(cur || '').trim();
  const names = _igFinishedProducts();
  if (!names.length) {
    // 품목이 아직 안 올라왔다 → 막지 말고 입력칸으로 둔다.
    return '<input id="ig-p-product" oninput="_igVoiceHintPaint()" style="' + inp + '" value="' + _igEsc(cur) + '" placeholder="예: 나드 엑소좀 글로우샷 세럼 30ml">'
      + '<div style="font-size:11px;color:#94a3b8;margin-top:4px">품목 목록을 아직 불러오지 못해 직접 입력합니다.</div>'
      + '<div id="ig-voice-hint" style="font-size:11px;margin-top:5px">' + _igVoiceHintHtml(cur) + '</div>';
  }
  const known = !!cur && names.indexOf(cur) >= 0;
  const custom = !!cur && !known;
  const opts = '<option value="">— 제품 선택 —</option>'
    + names.map(n => '<option value="' + _igEsc(n) + '"' + (known && n === cur ? ' selected' : '') + '>' + _igEsc(n) + '</option>').join('')
    + '<option value="__custom__"' + (custom ? ' selected' : '') + '>✏️ 직접 입력…</option>';
  return '<select id="ig-p-product-sel" onchange="_igProductPick()" style="' + inp + ';cursor:pointer;background:#fff">' + opts + '</select>'
    + '<input id="ig-p-product" oninput="_igVoiceHintPaint()" style="' + inp + ';margin-top:6px' + (custom ? '' : ';display:none')
      + '" value="' + _igEsc(cur) + '" placeholder="제품명을 직접 적으세요">'
    + '<div id="ig-voice-hint" style="font-size:11px;margin-top:5px">' + _igVoiceHintHtml(cur) + '</div>';
}

function _igProductPick() {
  const sel = document.getElementById('ig-p-product-sel');
  const txt = document.getElementById('ig-p-product');
  if (!sel || !txt) return;
  if (sel.value === '__custom__') {
    // 목록에서 고른 이름이 남아 있으면 비워 준다 — 직접 쓰려고 고른 것이므로.
    if (_igFinishedProducts().indexOf(String(txt.value || '').trim()) >= 0) txt.value = '';
    txt.style.display = '';
    txt.focus();
  } else {
    txt.style.display = 'none';
    txt.value = sel.value;   // '— 제품 선택 —' 이면 '' → 비움
  }
  _igVoiceHintPaint();
}

/* 승인 단계부터 창 맨 위에 뜨는 한 줄 — 무엇을 승인하는지는 알아야 한다. */
function _igPlanHeadHtml(d) {
  const med = IG_MEDIA[d.mediaType] || d.mediaType || '-';
  return '<div style="display:flex;align-items:center;gap:9px;flex-wrap:wrap;'
    + 'background:#f8fafc;border:1px solid #eef2f7;border-radius:9px;padding:9px 12px;margin-bottom:12px">'
    + '<b style="color:#0f172a;font-size:13px">' + _igEsc(d.title || '(제목 없음)') + '</b>'
    + (d.product ? '<span style="font-size:11.5px;font-weight:700;color:#be185d">' + _igEsc(d.product) + '</span>' : '')
    + '<span style="font-size:11.5px;color:#94a3b8;margin-left:auto">' + _igEsc(d.targetDate || '-') + ' · ' + _igEsc(med) + '</span>'
    + '</div>';
}

function openIgPlan(id) {
  const S = window._IG;
  const p = id ? S.plans.find(x => x && String(x.id) === String(id)) : null;
  if (id && !p) { showNotif('기획안을 찾을 수 없습니다', 'warning'); return; }
  const isNew = !p;
  const d = p || { status: 'requested', mediaType: 'feed', targetDate: _igToday() };
  const old = document.getElementById('ig-plan-overlay'); if (old) old.remove();

  const inp = 'width:100%;border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;font-size:13px;box-sizing:border-box;font-family:inherit';
  const fld = (label, inner, hint) => '<div style="margin-bottom:11px">'
    + '<div style="font-size:11.5px;font-weight:700;color:#475569;margin-bottom:4px">' + label
    + (hint ? ' <span style="color:#94a3b8;font-weight:500">' + hint + '</span>' : '') + '</div>' + inner + '</div>';
  /* '기획 요청' 상자는 **사람이 요청을 적는 동안에만** 보인다(2026-12-09 지시).
     반려된 건도 보여 준다 — 기획 방향을 고쳐 다시 돌릴 수 있어야 한다.
     ⚠ 상자가 빠지면 입력칸도 사라진다 → `_igPlanCollect()` 가 **없는 칸은 담지 않아야**
       [저장] 이 제목·게시일·제품을 빈 값으로 덮지 않는다. 그 분기를 지우지 말 것. */
  const reqOpen = isNew || _igStatusKey(d) === 'requested' || _igStatusKey(d) === 'rejected';
  const medOpts = Object.keys(IG_MEDIA).map(k =>
    '<option value="' + k + '"' + (d.mediaType === k ? ' selected' : '') + '>' + IG_MEDIA[k] + '</option>').join('');

  const ov = document.createElement('div');
  ov.id = 'ig-plan-overlay';
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:99985;display:flex;align-items:flex-start;justify-content:center;padding:34px 16px;overflow-y:auto';
  /* v2.3.991: 입력칸에서 **왼쪽으로 드래그해 글자를 고르면 창이 닫히던 버그**(2026-12-11 보고).
     브라우저는 누른 곳과 뗀 곳이 다르면 click 을 **둘의 공통 조상**에서 쏜다. 후킹 문구 칸에서
     카드 바깥까지 끌면 공통 조상이 오버레이라 `e.target === ov` 가 참이 되고, '바깥을 눌렀다'로
     잘못 세어 닫혔다. 적던 글이 통째로 날아간다.
     → **누를 때도 오버레이였을 때만** 닫는다. */
  let _ovDown = false;
  ov.addEventListener('mousedown', function (e) { _ovDown = (e.target === ov); });
  ov.onclick = (e) => { if (e.target === ov && _ovDown) closeIgPlan(); };
  ov.innerHTML = '<div onclick="event.stopPropagation()" style="background:#fff;border-radius:14px;width:720px;max-width:96vw;box-shadow:0 20px 56px rgba(0,0,0,.33);overflow:hidden;margin:auto">'
    + '<div style="display:flex;align-items:center;justify-content:space-between;padding:15px 20px;background:linear-gradient(135deg,#fbcfe8,#c7d2fe)">'
    + '<span style="font-size:15.5px;font-weight:800;color:#500724">📸 ' + (isNew ? '새 기획 요청' : '콘텐츠 기획') + '</span>'
    + '<span style="display:flex;align-items:center;gap:9px">' + (isNew ? '' : _igStatusChip(_igStatusKey(d)))
    + '<button onclick="closeIgPlan()" style="background:#fff;border:1px solid #e2e8f0;border-radius:50%;width:28px;height:28px;cursor:pointer;color:#64748b">✕</button></span>'
    + '</div>'
    + '<div style="padding:16px 20px;max-height:calc(100vh - 210px);overflow-y:auto">'
    + (reqOpen ? '' : _igPlanHeadHtml(d))
    + '<div id="ig-review-box">' + _igReviewHtml(d) + '</div>'
    + '<div id="ig-pub-box">' + _igPublishBoxHtml(d) + '</div>'   // v2.3.1012: 발행 예약
    /* ① 기획 요청 — **사람이 적는 칸**. 저장하면 AI 기획이 바로 시작된다. */
    + (!reqOpen ? '' : ('<div style="border:1px solid #fed7aa;background:#fffbf5;border-radius:11px;padding:12px 13px 2px">'
    + '<div style="font-size:11.5px;font-weight:800;color:#9a3412;margin-bottom:9px">📝 기획 요청'
    + ' <span style="color:#c2410c;font-weight:600">· 사람이 적습니다</span></div>'
    + '<div style="display:grid;grid-template-columns:1fr 150px 130px;gap:10px">'
    + '<div>' + fld('기획 제목<span style="color:#dc2626">*</span>', '<input id="ig-p-title" style="' + inp + '" value="' + _igEsc(d.title || '') + '" placeholder="예: 글로우샷 속건조 루틴 릴스">') + '</div>'
    + '<div>' + fld('게시 예정일', '<input id="ig-p-date" type="date" style="' + inp + '" value="' + _igEsc(d.targetDate || '') + '">') + '</div>'
    + '<div>' + fld('형식', '<select id="ig-p-media" style="' + inp + ';cursor:pointer;background:#fff">' + medOpts + '</select>') + '</div>'
    + '</div>'
    + fld('대상 제품', _igProductFieldHtml(d.product, inp))
    + fld('핵심 기획 방향', '<textarea id="ig-p-brief" style="' + inp + ';min-height:72px;resize:vertical" placeholder="타겟 피부 고민, 시즌, 강조할 소구점(성분/효능), 레퍼런스 등">' + _igEsc(d.brief || '') + '</textarea>')
    + '</div>'))
    /* ② AI 기획안 — 새 요청에는 아직 없다. 칸을 안 그려야 '뭘 더 적어야 하나' 로 헷갈리지 않는다. */
    + (isNew ? _igPlanNewHintHtml() : (
        '<div style="border-top:1px solid #f1f5f9;margin:14px 0 12px;padding-top:12px">'
      + '<div style="display:flex;align-items:center;gap:9px;margin-bottom:9px">'
      + '<span style="font-size:12px;font-weight:800;color:#7c3aed">🤖 AI 기획안</span>'
      + '<button type="button" id="ig-ai-btn" onclick="_igAiRequest()" style="margin-left:auto;background:linear-gradient(135deg,#be185d,#7c3aed);color:#fff;border:none;padding:7px 14px;border-radius:8px;font-size:12px;font-weight:800;cursor:pointer">✨ AI 로 다시 기획</button>'
      + '</div>'
      + '<div id="ig-ai-panel"></div>'
      /* ⚠ 아래 네 칸이 **실제로 발행되는 내용**이다. '마음에 안 들 때만 적는 칸' 으로
         오해하면 비워 둔 채 승인이 나고, 발행할 글이 없어진다(2026-12-09 질문).
         머리말로 못박는다 — 문구를 흐리게 바꾸지 말 것. */
      + '<div style="border-top:1px dashed #e2e8f0;margin:13px 0 11px;padding-top:12px">'
      + '<div style="font-size:12px;font-weight:800;color:#0f172a;margin-bottom:3px">✅ 최종 기획안 '
      + '<span style="color:#be185d">· 이대로 발행됩니다</span></div>'
      + '<div style="font-size:11px;color:#94a3b8;line-height:1.6;margin-bottom:9px">'
      + '위에서 고른 안이 그대로 들어와 있습니다. <b>비워 두면 안 됩니다</b> — '
      + '고칠 곳이 있으면 여기서 직접 고쳐 쓰시고 [저장] 하세요.</div>'
      + fld('후킹 문구', '<input id="ig-p-hook" style="' + inp + '" value="' + _igEsc(d.hook || '') + '" placeholder="첫 줄에서 멈추게 하는 한 문장">')
      + fld('본문 캡션', '<textarea id="ig-p-caption" style="' + inp + ';min-height:100px;resize:vertical">' + _igEsc(d.caption || '') + '</textarea>')
      + fld('해시태그', '<textarea id="ig-p-tags" style="' + inp + ';min-height:48px;resize:vertical" placeholder="#스킨케어 #속건조">' + _igEsc(d.hashtags || '') + '</textarea>')
      + fld('비주얼 디렉팅 / 릴스 콘티', '<textarea id="ig-p-visual" style="' + inp + ';min-height:84px;resize:vertical" placeholder="구도·색감·소품, 또는 장면별 구성">' + _igEsc(d.visual || '') + '</textarea>')
      + '</div>'
      + '</div>'
      + _igMediaSectionHtml(d)))
    + (Array.isArray(d.log) && d.log.length ? ('<div style="border-top:1px solid #f1f5f9;padding-top:11px">'
      + '<div style="font-size:11.5px;font-weight:800;color:#475569;margin-bottom:6px">🕘 진행 기록</div>'
      + d.log.slice().reverse().map(l => '<div style="font-size:11.5px;color:#64748b;padding:4px 0;border-bottom:1px solid #f8fafc">'
        + '<b style="color:#334155">' + _igEsc((IG_STATUS[l.to] || {}).label || l.to) + '</b> · ' + _igEsc(l.by || '') + ' · ' + _igEsc(l.at || '')
        + (l.note ? '<div style="color:#b91c1c;margin-top:2px">' + _igEsc(l.note) + '</div>' : '') + '</div>').join('')
      + '</div>') : '')
    + '</div>'
    + '<div id="ig-plan-actions" style="display:flex;gap:7px;justify-content:flex-end;flex-wrap:wrap;padding:12px 20px;border-top:1px solid #f1f5f9;background:#fafbfc">'
    + _igPlanActionsHtml(isNew, d) + '</div>'
    + '</div>';
  document.body.appendChild(ov);
  /* ⚠️ 수정 대상 id 는 **열려 있는 창 자신**이 들고 있는다.
     전역(window._IG.sel)에 두면 저장 후 창이 닫히며 비워져, 다음 저장이 '수정' 이 아니라
     **새 기획안 생성**으로 떨어진다. CLAUDE.md "'수정 대상 없음 → 신규' 폴스루는 사고다" 와 같은 함정.
     전역은 화면 표시용으로만 남긴다. */
  ov.dataset.planId = isNew ? '' : String(d.id);
  window._IG.sel = isNew ? null : String(d.id);
  _igAiPaint(d);
  _igAiPollStart();
  setTimeout(() => { const t = document.getElementById('ig-p-title'); if (t) t.focus(); }, 60);
}
function closeIgPlan() {
  _igAiPollStop();
  const e = document.getElementById('ig-plan-overlay'); if (e) e.remove();
  window._IG.sel = null;
}
/* 저장·삭제가 쓰는 유일한 id 출처. 창이 없으면 null — 그 경우 아무것도 만들지 않는다. */
function _igEditingId() {
  const ov = document.getElementById('ig-plan-overlay');
  if (!ov) return null;
  return (ov.dataset && ov.dataset.planId) ? String(ov.dataset.planId) : '';
}

function _igPlanActionsHtml(isNew, d) {
  const btn = (txt, fn, style) => '<button type="button" onclick="' + fn + '" style="padding:9px 16px;border-radius:8px;'
    + 'font-size:12.5px;font-weight:800;cursor:pointer;' + style + '">' + txt + '</button>';
  const grey = 'background:#f1f5f9;color:#475569;border:1px solid #e2e8f0';
  const dark = 'background:#0f172a;color:#fff;border:none';
  const pink = 'background:#be185d;color:#fff;border:none';
  const red  = 'background:#fff;color:#b91c1c;border:1px solid #fecaca';
  const vio  = 'background:#7c3aed;color:#fff;border:none';
  let out = btn('닫기', 'closeIgPlan()', grey);
  /* 새 요청에는 [저장] 이 따로 없다 — 저장 = AI 기획 시작. 버튼이 둘이면 어느 걸 눌러야
     하는지 또 헷갈린다(사용자 신고: "어떤 스타팅 하는 버튼이 없어"). */
  if (isNew) return out + btn('📝 요청 저장 → AI 기획 시작', '_igRequestSave()', pink);
  out += btn('💾 저장', '_igPlanSave()', dark);
  const st = _igStatusKey(d);
  const aiBusy = d.ai && (d.ai.status === 'queued' || d.ai.status === 'running');
  if (st === 'requested') { if (!aiBusy) out += btn('✨ AI 기획 시작', '_igAiRequest()', pink); }
  else if (st === 'rejected') {
    if (!aiBusy) out += btn('🔄 AI 로 다시 기획', '_igAiRequest()', vio);
    out += btn('📨 기획 승인 요청', '_igPlanSave(\'review\')', pink);
  }
  else if (st === 'review') { out += btn('반려', '_igPlanReject()', red); out += btn('✅ 기획 승인 (1차)', '_igPlanSave(\'approved\')', pink); }
  else if (st === 'approved') {
    out += btn('🎨 시안 검수 요청', '_igAskVisual()', pink);
  }
  else if (st === 'visual') { out += btn('반려', '_igPlanReject()', red); out += btn('✅ 시안 승인 (2차)', '_igPlanSave(\'ready\')', pink); }
  /* v2.3.1012: 발행 대기·발행 예약됨 둘 다 [발행 완료로 표시] 를 둔다.
     자동 발행이 붙기 전까지는 사람이 올리고 이 버튼으로 표시한다. 예약 걸기·무르기는
     위쪽 '📤 발행 예약' 상자에 있다(날짜칸이 버튼 줄에 들어가면 좁다). */
  else if (st === 'ready' || st === 'scheduled') out += btn('📤 발행 완료로 표시', '_igPlanSave(\'published\')', pink);
  out += btn('🗑 삭제', '_igPlanDelete()', red);
  return out;
}

/* 🚨 **화면에 없는 칸은 담지 않는다.**
   '기획 요청' 상자는 승인 단계부터 창에서 빠진다. 그때도 빈 문자열을 담아 돌려주면
   `Object.assign({}, cur, f, …)` 에서 f 가 이겨 **제목·게시일·형식·제품·기획 방향이
   통째로 지워진다.** (media 를 안 담는 것과 같은 이유 — CLAUDE.md 시안 항목 참고.)
   ⚠ 이 분기를 '간단히' 돌려놓지 말 것. 증상이 '저장했더니 제목이 사라짐' 이다. */
function _igPlanCollect() {
  const out = {};
  const put = (key, id, dflt) => {
    const e = document.getElementById(id);
    if (!e) return;                                  // 칸이 없다 = 건드리지 않는다
    out[key] = String(e.value == null ? '' : e.value).trim() || (dflt || '');
  };
  put('title', 'ig-p-title');       put('targetDate', 'ig-p-date');
  put('mediaType', 'ig-p-media', 'feed'); put('product', 'ig-p-product');
  put('brief', 'ig-p-brief');       put('hook', 'ig-p-hook');
  put('caption', 'ig-p-caption');   put('hashtags', 'ig-p-tags');
  put('visual', 'ig-p-visual');
  return out;
}

/* opts.keepOpen — 저장 뒤 창을 닫지 않고 **새로 생긴 id 를 창에 심는다**(요청 저장 → AI 기획).
   opts.quiet   — 알림을 띄우지 않는다(뒤에 다른 알림이 이어질 때).
   돌려주는 값: 저장된 기획안 id. 실패하면 '' — 부르는 쪽이 이어서 할지 판단한다. */
async function _igPlanSave(nextStatus, note, opts) {
  if (typeof requireWrite === 'function' && !requireWrite()) return '';
  const id = _igEditingId();
  if (id === null) { showNotif('저장할 기획안 창이 열려 있지 않습니다', 'warning'); return ''; }
  const f = _igPlanCollect();
  // 제목 칸이 화면에 있을 때만 검사한다 — 없으면 저장된 제목이 그대로 남는다
  if (document.getElementById('ig-p-title') && !f.title) { alert('기획 제목을 입력하세요'); return ''; }
  let newId = '';
  const me = _igMe();
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');

  window._criticalSaving = true;
  try { _showSavingOverlay('기획안 저장 중입니다', '잠시만 기다려 주세요.<br>완료 전엔 새로고침이나 창을 닫지 마세요.'); } catch (_) {}
  try {
    const next = await _igMutateArr('igPlans', (arr) => {
      if (!id) {
        const nid = 'ig' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
        newId = nid;
        arr.push(Object.assign({
          id: nid, status: nextStatus || 'requested', owner: me,
          createdAt: now, createdBy: me, updatedAt: now,
          log: [{ to: nextStatus || 'requested', by: me, at: now }]
        }, f));
        return arr;
      }
      const i = arr.findIndex(x => x && String(x.id) === String(id));
      if (i < 0) throw new Error('수정할 기획안이 서버에 없습니다 — 새로고침 후 다시 시도해 주세요');
      const cur = arr[i];
      const st = nextStatus || _igStatusKey(cur);
      const log = Array.isArray(cur.log) ? cur.log.slice() : [];
      if (nextStatus && nextStatus !== cur.status) log.push({ to: nextStatus, by: me, at: now, note: note || '' });
      const patch = { status: st, updatedAt: now, updatedBy: me, log: log };
      /* v2.3.983: 사람이 1차 승인하면 **시안 작업표**를 건다. 시안 에이전트(별도 세션)가
         igVisualQueue() 로 집어 가 힉스필드/볼트 실사로 시안을 만들어 올린다.
         ⚠ 이미 올라온 시안이 있으면 걸지 않는다 — 사람이 올린 것을 밀어내지 않는다.
         ⚠ 시안 검수(visual)로 넘어가면 작업표를 done 으로 닫는다. 멱등이어야 한다. */
      if (nextStatus === 'approved' && !_igMediaOf(cur).length) {
        const vj = cur.visualJob || {};
        if (vj.status !== 'running') patch.visualJob = { status: 'queued', at: now, by: me };
      }
      /* v2.3.984: 'ready'(2차 승인)·'rejected' 도 닫는다 — 사람이 결론을 낸 뒤에
         걸려 있던 수정 요청이 뒤늦게 돌아 시안을 덧붙이면 안 된다.
         🚨 v2.3.986: **'visual' 은 running 이어도 닫는다.** 시안을 다 올린 에이전트가
         스스로 부르는 마지막 한 걸음이 바로 이것이다. v2.3.985 에서 running 을 통째로
         빼는 바람에 작업표가 영영 running 으로 남아, 다음 수정 요청까지 막혔다.
         ready·published·rejected 일 때만 running 을 건드리지 않는다 — 돌고 있는 걸
         가로채면 올라오는 중인 파일과 엉킨다(끝나면 에이전트가 스스로 닫거나,
         실패하면 igVisualRelease 가 처리한다). */
      if (['visual', 'ready', 'published', 'rejected'].indexOf(nextStatus) >= 0) {
        const _vjs = cur.visualJob && cur.visualJob.status;
        if (_vjs && _vjs !== 'done' && (nextStatus === 'visual' || _vjs !== 'running')) {
          patch.visualJob = Object.assign({}, cur.visualJob, { status: 'done', doneAt: now });
        }
      }
      arr[i] = Object.assign({}, cur, f, patch);
      return arr;
    });
    window._IG.plans = next;
    window._IG.loadedAt = Date.now();
    const savedId = id || newId;
    if (opts && opts.keepOpen) {
      const ov = document.getElementById('ig-plan-overlay');
      if (ov) ov.dataset.planId = String(savedId);
      window._IG.sel = String(savedId);
    } else closeIgPlan();
    _igPaintBody();
    if (!(opts && opts.quiet)) {
      showNotif(nextStatus ? ('✅ ' + ((IG_STATUS[nextStatus] || {}).label || nextStatus) + ' 로 저장했습니다') : '✅ 저장했습니다', 'success');
    }
    return savedId;
  } catch (e) {
    console.error('[IG] 기획안 저장 실패', e);
    alert('저장하지 못했습니다:\n' + ((e && e.message) || e) + '\n\n창을 닫지 마세요 — 내용이 그대로 있습니다.');
    return '';
  } finally {
    window._criticalSaving = false;
    try { _hideSavingOverlay(); } catch (_) {}
  }
}

/* 새 요청 창 아래에 뜨는 안내 — '다음은 AI 가 한다' 를 글로 못박는다. */
function _igPlanNewHintHtml() {
  return '<div style="margin-top:13px;background:#faf5ff;border:1px solid #e9d5ff;border-radius:11px;'
    + 'padding:13px 14px;font-size:12px;color:#6b21a8;line-height:1.75">'
    + '<b>🤖 여기부터는 AI 가 씁니다.</b><br>'
    + '아래 <b>[📝 요청 저장 → AI 기획 시작]</b> 을 누르면 후킹 문구 · 본문 캡션 · 해시태그 · '
    + '비주얼 디렉팅을 ' + IG_AI_VARIANTS + '안 써서, 1안을 올린 채 <b>기획 승인 대기</b> 로 넘깁니다.<br>'
    + '<span style="color:#9333ea">보통 1분 이내입니다. 창을 닫아도 작업은 계속됩니다.</span>'
    + '</div>';
}

/* 아래 버튼 줄만 다시 그린다 — AI 를 걸고 나면 [AI 기획 시작] 이 사라져야 한다. */
function _igActionsPaint() {
  const bar = document.getElementById('ig-plan-actions');
  if (!bar) return;
  const id = _igEditingId();
  const p = id ? _igPlanById(id) : null;
  bar.innerHTML = _igPlanActionsHtml(!p, p || { status: 'requested' });
}

/* 사람이 적은 '기획 요청' 을 저장하고 **곧바로** AI 기획을 건다.
   버튼을 두 번 눌러야 하는 구조였더니 시작 버튼을 못 찾는다는 신고가 있었다(2026-12-09). */
async function _igRequestSave() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const f = _igPlanCollect();
  if (!f.title) { alert('기획 제목을 입력하세요'); return; }
  if (!f.product && !f.brief) {
    if (!confirm('대상 제품과 핵심 기획 방향이 둘 다 비어 있습니다.\n이대로면 AI 가 무엇을 쓸지 알 수 없습니다.\n\n요청만 저장할까요?')) return;
    await _igPlanSave('requested');
    return;
  }
  const id = await _igPlanSave('requested', '', { keepOpen: true, quiet: true });
  if (!id) return;                                  // 저장 실패 — 창에 내용이 그대로 있다
  const ok = await _igAiRequest(true);
  openIgPlan(id);                                   // 저장된 모습으로 다시 그린다
  if (ok) showNotif('📝 요청을 저장하고 AI 기획을 시작했습니다 — 보통 1분 이내', 'success');
  else showNotif('📝 요청을 저장했습니다 — AI 기획은 [✨ AI 기획 시작] 으로 걸어 주세요', 'warning');
}

/* 시안이 하나도 없으면 한 번 묻는다 — 막지는 않는다(밖에서 보고 올 수도 있다). */
function _igAskVisual() {
  const n = _igMediaOf(_igPlanById(_igEditingId())).length;
  if (!n && !confirm('올라온 시안이 없습니다.\n그래도 시안 검수를 요청할까요?')) return;
  _igPlanSave('visual');
}

function _igPlanReject() {
  const note = prompt('반려 사유를 적어 주세요 (기록에 남습니다)');
  if (note == null) return;
  if (!String(note).trim()) { alert('사유를 적어 주세요'); return; }
  _igPlanSave('rejected', String(note).trim());
}

async function _igPlanDelete() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) return;
  const p = window._IG.plans.find(x => x && String(x.id) === String(id));
  if (!confirm('이 기획안을 삭제하시겠습니까?\n\n' + ((p && p.title) || '') + '\n되돌릴 수 없습니다.')) return;
  try {
    const next = await _igMutateArr('igPlans', (arr) => arr.filter(x => !(x && String(x.id) === String(id))));
    window._IG.plans = next;
    closeIgPlan(); _igPaintBody();
    showNotif('🗑 삭제했습니다', 'success');
  } catch (e) { alert('삭제 실패: ' + ((e && e.message) || e)); }
}

/* ── 1-b) AI 초안 생성 ────────────────────────────────────────────────
   ⚠️ LLM 호출은 **서버가 한다.** 브라우저는 기획안에 '해 달라' 고 적고 결과를 기다릴 뿐이다
      (API 키를 공개 저장소에 둘 수 없다 — 푸시 아웃박스와 같은 구조).
   기획안 레코드의 ai 필드:
     { status:'idle'|'queued'|'running'|'done'|'error', n, requestedAt, requestedBy,
       input:{...}, result:[{hook,caption,hashtags,visual}], error, doneAt, model }
   ------------------------------------------------------------------- */
const IG_AI_VARIANTS = 3;        // 몇 개 안을 받을지
const IG_AI_POLL_MS = 5000;      // 결과 확인 주기
const IG_AI_GIVEUP_MS = 4 * 60 * 1000;

function _igPlanById(id) {
  return (window._IG.plans || []).find(x => x && String(x.id) === String(id)) || null;
}

function _igAiPaint(plan) {
  const el = document.getElementById('ig-ai-panel');
  if (!el) return;
  const btn = document.getElementById('ig-ai-btn');
  const ai = (plan && plan.ai) || null;
  const st = ai && ai.status;

  if (btn) {
    const busy = (st === 'queued' || st === 'running');
    btn.disabled = !!busy;
    btn.style.opacity = busy ? '.55' : '1';
    btn.style.cursor = busy ? 'default' : 'pointer';
    btn.textContent = busy ? '✨ AI 가 기획 중…' : ((ai && ai.result && ai.result.length) ? '✨ AI 로 다시 기획' : '✨ AI 기획 시작');
  }

  if (!ai || st === 'idle') {
    el.innerHTML = '<div style="background:#fdf4ff;border:1px solid #f5d0fe;border-radius:9px;padding:10px 12px;'
      + 'font-size:11.5px;color:#86198f;line-height:1.65;margin-bottom:11px">'
      + '위 <b>기획 요청</b>을 적고 <b>✨ AI 기획 시작</b>을 누르면, 설정 탭의 톤앤매너·금칙어를 지켜 '
      + '후킹 문구 · 캡션 · 해시태그 · 비주얼 디렉팅을 ' + IG_AI_VARIANTS + '안 씁니다. '
      + '다 쓰면 <b>1안이 자동으로 올라가고 기획 승인 대기</b>로 넘어갑니다.</div>';
    return;
  }

  if (st === 'queued' || st === 'running') {
    const waited = ai.requestedAt ? Math.max(0, Math.round((Date.now() - ai.requestedAt) / 1000)) : 0;
    const late = waited > 150;
    el.innerHTML = '<div style="background:#fdf4ff;border:1px solid #f5d0fe;border-radius:9px;padding:13px 14px;margin-bottom:11px;display:flex;align-items:center;gap:11px">'
      + '<div style="width:22px;height:22px;border:3px solid #f5d0fe;border-top-color:#a21caf;border-radius:50%;animation:_spin .8s linear infinite;flex-shrink:0"></div>'
      + '<div style="flex:1;font-size:12px;color:#86198f;line-height:1.6">'
      + '<b>AI 가 기획을 쓰고 있습니다</b> <span style="color:#c084fc">· ' + waited + '초</span>'
      + '<div style="font-size:11px;color:#a855f7;margin-top:2px">'
      + (late ? '평소보다 오래 걸립니다. <b>창을 닫아도 됩니다</b> — 나중에 다시 열면 결과가 보입니다.'
              : '보통 1분 이내입니다. 창을 닫아도 작업은 계속됩니다.') + '</div></div>'
      + '<button type="button" onclick="_igAiCancel()" style="background:#fff;border:1px solid #f5d0fe;color:#a21caf;padding:5px 11px;border-radius:7px;font-size:11px;font-weight:700;cursor:pointer;flex-shrink:0">취소</button>'
      + '</div>';
    return;
  }

  if (st === 'error') {
    el.innerHTML = '<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:9px;padding:11px 13px;margin-bottom:11px;font-size:11.5px;color:#b91c1c;line-height:1.6">'
      + '<b>기획을 쓰지 못했습니다.</b><div style="margin-top:3px;color:#991b1b">' + _igEsc(ai.error || '원인 미상') + '</div>'
      + '<div style="margin-top:6px;color:#64748b">직접 쓰셔도 되고, <b>✨ AI 로 다시 기획</b>을 눌러도 됩니다.</div></div>';
    return;
  }

  const res = Array.isArray(ai.result) ? ai.result : [];
  if (!res.length) {
    el.innerHTML = '<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:9px;padding:11px 13px;margin-bottom:11px;font-size:11.5px;color:#854d0e">'
      + '결과가 비어 있습니다. 다시 생성해 보세요.</div>';
    return;
  }
  const cut = (v, n) => { const t = String(v == null ? '' : v); return _igEsc(t.slice(0, n)) + (t.length > n ? '…' : ''); };
  const curHook = String((plan && plan.hook) || '').trim();
  el.innerHTML = '<div style="margin-bottom:11px">'
    + '<div style="font-size:11.5px;color:#64748b;margin-bottom:7px">'
    + 'AI 기획 ' + res.length + '안' + (ai.model ? ' <span style="color:#cbd5e1">· ' + _igEsc(ai.model) + '</span>' : '')
    + ' — 아래 <b>최종 기획안</b>에 들어갈 안을 고르는 곳입니다. 바꾸려면 [이 안 쓰기] 를 누르고 [저장] 하세요.</div>'
    /* 지금 아래 칸에 들어가 있는 안을 표시한다 — 같은 글이 두 번 보여 헷갈린다는 지적(2026-12-09).
       판정은 후킹 문구로 한다. 사람이 손으로 고쳤으면 어느 것도 안 맞고, 그게 맞다(=사람 글이다). */
    + res.map(function (r, i) {
        const on = !!curHook && String(r.hook == null ? '' : r.hook).trim() === curHook;
        return '<div style="border:1px solid ' + (on ? '#be185d' : '#e9d5ff') + ';border-radius:9px;padding:10px 12px;'
          + 'margin-bottom:7px;background:' + (on ? '#fff1f7' : '#fefcff') + '">'
          + '<div style="display:flex;align-items:flex-start;gap:9px">'
          + '<div style="flex:1;min-width:0">'
          + (on ? '<div style="font-size:10.5px;font-weight:800;color:#be185d;margin-bottom:3px">✓ 지금 최종 기획안에 들어가 있는 안</div>' : '')
          + '<div style="font-size:12.5px;font-weight:800;color:#0f172a;line-height:1.5">' + _igEsc(r.hook || '') + '</div>'
          + '<div style="font-size:11.5px;color:#475569;margin-top:4px;line-height:1.6;white-space:pre-wrap">' + cut(r.caption, 180) + '</div>'
          + (r.hashtags ? '<div style="font-size:11px;color:#2563eb;margin-top:4px">' + _igEsc(r.hashtags) + '</div>' : '')
          + (r.visual ? '<div style="font-size:11px;color:#86198f;margin-top:4px">🎬 ' + cut(r.visual, 120) + '</div>' : '')
          + '</div>'
          + (on
              ? '<span style="flex-shrink:0;background:#fce7f3;color:#be185d;border:1px solid #fbcfe8;padding:7px 13px;border-radius:7px;font-size:11.5px;font-weight:800">✓ 사용 중</span>'
              : '<button type="button" onclick="_igAiApply(' + i + ')" style="flex-shrink:0;background:#7c3aed;color:#fff;border:none;padding:7px 13px;border-radius:7px;font-size:11.5px;font-weight:800;cursor:pointer">이 안 쓰기</button>')
          + '</div></div>';
      }).join('')
    + '</div>';
}

/* 폴링 — 창이 열려 있고 대기 중일 때만 돈다. 창을 닫으면 멈춘다. */
function _igAiPollStart() {
  _igAiPollStop();
  const id = _igEditingId();
  if (!id) return;
  const p = _igPlanById(id);
  const st = p && p.ai && p.ai.status;
  if (st !== 'queued' && st !== 'running') return;
  window._IG._pollFrom = Date.now();
  window._IG._poll = setInterval(_igAiPollTick, IG_AI_POLL_MS);
  _igAiPaint(p);
}
function _igAiPollStop() {
  if (window._IG._poll) { clearInterval(window._IG._poll); window._IG._poll = null; }
}
async function _igAiPollTick() {
  const id = _igEditingId();
  if (!id) { _igAiPollStop(); return; }                 // 창이 닫혔다
  if (Date.now() - (window._IG._pollFrom || 0) > IG_AI_GIVEUP_MS) { _igAiPollStop(); return; }
  try {
    const r = await _igReadDoc('igPlans', []);
    const arr = Array.isArray(r.val) ? r.val : [];
    window._IG.plans = arr;
    let p = arr.find(x => x && String(x.id) === String(id));
    const st = p && p.ai && p.ai.status;
    _igAiPaint(p);
    if (st !== 'queued' && st !== 'running') {
      _igAiPollStop();
      if (st === 'done') {
        let moved = false;
        try { moved = await _igAiAutoAdopt(id); } catch (e) { console.warn('[IG] autoAdopt', e); }
        p = _igPlanById(id);
        /* 화면의 카피 칸이 비어 있을 때만 다시 그린다 — 사람이 치던 글을 날리지 않는다. */
        const typed = ['ig-p-hook', 'ig-p-caption'].some(function (k) {
          const e = document.getElementById(k); return e && String(e.value || '').trim();
        });
        if (!typed && _igEditingId() === String(id)) openIgPlan(id);
        else { _igAiPaint(p); _igActionsPaint(); }
        showNotif(moved ? '🤖 AI 기획이 끝나 기획 승인 대기로 넘어갔습니다' : '✨ AI 기획안이 도착했습니다', 'success');
      } else if (st === 'error') {
        _igActionsPaint();
        showNotif('⚠️ AI 기획 실패 — 창에서 사유를 확인하세요', 'warning');
      }
      _igPaintBody();
    }
  } catch (e) { /* 일시적 네트워크 오류는 다음 주기에 다시 본다 */ }
}

/* quiet=true 면 '요청했습니다' 알림을 띄우지 않는다(_igRequestSave 가 이어서 띄운다).
   돌려주는 값: 실제로 AI 에 걸렸으면 true. */
async function _igAiRequest(quiet) {
  if (typeof requireWrite === 'function' && !requireWrite()) return false;
  const f = _igPlanCollect();
  let id = _igEditingId();
  if (id === null) { showNotif('기획안 창이 열려 있지 않습니다', 'warning'); return false; }
  /* ⚠ 요청 상자가 화면에서 빠진 단계(승인 대기 등)에서 [AI 로 다시 기획] 을 눌러도 되게,
     화면에 없는 값은 **저장된 기획안**에서 가져온다. 안 그러면 '제목을 먼저 입력하세요' 로 막힌다. */
  const p0 = id ? _igPlanById(id) : null;
  const pick = (k) => (f[k] != null ? f[k] : ((p0 && p0[k]) || ''));
  const inTitle = pick('title'), inProduct = pick('product'), inBrief = pick('brief');
  const inMedia = pick('mediaType') || 'feed', inDate = pick('targetDate');
  if (!inTitle) { alert('기획 제목을 먼저 입력하세요'); return false; }
  if (!inProduct && !inBrief) { alert('대상 제품이나 핵심 기획 방향 중 하나는 적어야 합니다.\n무엇을 쓸지 알려 주셔야 기획을 할 수 있습니다.'); return false; }
  // 새 기획안이면 먼저 저장해 id 를 만든다 (서버가 읽을 수 있어야 하므로).
  // ⚠ 예전엔 여기서 '다시 열고 눌러 주세요' 로 끊었다 — 그래서 시작 버튼이 없어 보였다.
  if (!id) {
    id = await _igPlanSave('requested', '', { keepOpen: true, quiet: true });
    if (!id) return false;
  }

  const me = _igMe();
  const cfg = window._IG.config || {};
  // 전체(공통) + 제품별 브랜드 보이스를 **지금 합쳐 굳힌다**. 서버는 input 만 읽는다.
  const vo = _igVoiceResolve(cfg, inProduct);
  const req = {
    status: 'queued', n: IG_AI_VARIANTS,
    requestedAt: Date.now(), requestedBy: me,
    result: [], error: '',
    // 서버가 그대로 쓸 입력 — 여기서 굳혀 두면 나중에 설정이 바뀌어도 이 요청의 조건은 남는다
    input: {
      title: inTitle, product: inProduct, brief: inBrief,
      mediaType: inMedia, targetDate: inDate,
      brandTone: vo.brandTone, hashtags: vo.hashtags, ngWords: vo.ngWords,
      voiceScope: vo.scope   // 기록용 — 어느 보이스가 걸렸는지 나중에 알 수 있게
    }
  };
  try {
    const next = await _igMutateArr('igPlans', (arr) => {
      const i = arr.findIndex(x => x && String(x.id) === String(id));
      if (i < 0) throw new Error('기획안을 서버에서 찾지 못했습니다 — 새로고침 후 다시 시도해 주세요');
      arr[i] = Object.assign({}, arr[i], f, { ai: req, updatedAt: new Date().toISOString().slice(0, 16).replace('T', ' ') });
      return arr;
    });
    window._IG.plans = next;
    _igAiPaint(_igPlanById(id));
    _igActionsPaint();
    _igAiPollStart();
    if (!quiet) showNotif('✨ AI 에 기획을 요청했습니다 — 보통 1분 이내', 'info');
    return true;
  } catch (e) {
    alert('요청하지 못했습니다:\n' + ((e && e.message) || e));
    return false;
  }
}

/* ── AI 가 다 쓰면 **1안을 올리고 '기획 승인 대기' 로 넘긴다** ──────────────
   사람 손이 중간에 한 번 더 들어가지 않게 한 것이다(2026-12-09 결정).
   2·3안은 ai.result 에 그대로 남아, 승인하는 분이 [이 안 쓰기] 로 바꿀 수 있다.
   ⚠ **이미 적혀 있는 카피는 절대 덮지 않는다.** 사람이 먼저 써 둔 글이 있으면
     상태만 넘기고 글은 그대로 둔다 — 사람이 쓴 것을 말없이 지우지 않는다.
   ⚠ 'requested' 가 아니면 아무것도 하지 않는다 → **멱등**. 목록 로드와 폴링이
     동시에 불러도, 나중에 서버 워커가 같은 일을 하게 되어도 한 번만 넘어간다.      */
async function _igAiAutoAdopt(id) {
  let moved = false;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    if (_igStatusKey(cur) !== 'requested') return arr;       // 이미 넘어갔다
    const ai = cur.ai || {};
    if (ai.status !== 'done') return arr;
    const r = (Array.isArray(ai.result) ? ai.result : [])[0];
    if (!r) return arr;
    const written = String(cur.hook || '').trim() || String(cur.caption || '').trim();
    const log = Array.isArray(cur.log) ? cur.log.slice() : [];
    log.push({ to: 'review', by: 'AI', at: now, note: written ? '' : 'AI 기획 1안' });
    const patch = { status: 'review', updatedAt: now, updatedBy: 'AI', log: log };
    if (!written) {
      patch.hook = String(r.hook || ''); patch.caption = String(r.caption || '');
      patch.hashtags = String(r.hashtags || ''); patch.visual = String(r.visual || '');
    }
    arr[i] = Object.assign({}, cur, patch);
    moved = true;
    return arr;
  });
  window._IG.plans = next;
  return moved;
}

/* 창을 닫아 둔 사이 AI 가 끝난 기획안을 목록을 열 때 따라잡는다.
   서버 워커는 ai 필드만 쓰므로, 상태를 넘기는 일은 지금 브라우저가 한다. */
async function _igAutoAdoptScan() {
  if (typeof canWrite === 'function' && !canWrite()) return;   // 보기 전용 계정은 쓰지 않는다
  const todo = (window._IG.plans || []).filter(function (p) {
    return p && _igStatusKey(p) === 'requested' && p.ai && p.ai.status === 'done'
      && Array.isArray(p.ai.result) && p.ai.result.length;
  }).slice(0, 5);
  for (let i = 0; i < todo.length; i++) {
    try { await _igAiAutoAdopt(todo[i].id); } catch (e) { console.warn('[IG] autoAdopt', e); }
  }
  return todo.length;
}

async function _igAiCancel() {
  const id = _igEditingId();
  if (!id) return;
  _igAiPollStop();
  try {
    const next = await _igMutateArr('igPlans', (arr) => {
      const i = arr.findIndex(x => x && String(x.id) === String(id));
      if (i < 0) return arr;
      const ai = Object.assign({}, arr[i].ai || {}, { status: 'idle' });
      arr[i] = Object.assign({}, arr[i], { ai: ai });
      return arr;
    });
    window._IG.plans = next;
    _igAiPaint(_igPlanById(id));
    showNotif('요청을 취소했습니다', 'info');
  } catch (e) { showNotif('취소 실패: ' + ((e && e.message) || e), 'warning'); }
}

/* 고른 안을 입력칸에 채운다. **덮어쓰기 전에 물어본다** — 사람이 쓴 것을 말없이 지우지 않는다. */
function _igAiApply(idx) {
  const id = _igEditingId();
  const p = id ? _igPlanById(id) : null;
  const r = (p && p.ai && Array.isArray(p.ai.result)) ? p.ai.result[idx] : null;
  if (!r) { showNotif('그 안을 찾지 못했습니다', 'warning'); return; }
  const map = { 'ig-p-hook': r.hook, 'ig-p-caption': r.caption, 'ig-p-tags': r.hashtags, 'ig-p-visual': r.visual };
  const filled = Object.keys(map).filter(function (k) {
    const e = document.getElementById(k);
    return e && String(e.value || '').trim();
  });
  if (filled.length && !confirm('이미 적어 둔 내용이 있습니다. 이 안으로 덮어쓸까요?\n\n(저장 전이라 [닫기] 로 나가면 원래대로 돌아갑니다)')) return;
  Object.keys(map).forEach(function (k) {
    const e = document.getElementById(k);
    if (e && map[k] != null) e.value = String(map[k]);
  });
  showNotif('✍️ ' + (idx + 1) + '안을 채웠습니다 — 고쳐 쓰고 [저장] 하세요', 'success');
}

/* ── 2) 경쟁사 계정 ───────────────────────────────────────────────────── */
function _igAccountsHtml() {
  const S = window._IG;
  const rows = S.accounts.length ? S.accounts.map((a, i) =>
    '<tr>'
    + '<td style="text-align:center;font-weight:700;color:#0f172a">' + _igEsc(a.brand || '-') + '</td>'
    + '<td style="text-align:center"><a href="https://www.instagram.com/' + encodeURIComponent(a.username || '')
    + '/" target="_blank" rel="noopener" style="color:#be185d;font-weight:700;text-decoration:none">@' + _igEsc(a.username || '') + '</a></td>'
    + '<td style="text-align:center;font-size:12px;color:#475569">' + _igEsc(a.tier || '-') + '</td>'
    + '<td style="font-size:12px;color:#64748b">' + _igEsc(a.note || '') + '</td>'
    + '<td style="text-align:center"><button type="button" onclick="_igAccountRemove(' + i + ')" '
    + 'style="background:#fee2e2;color:#b91c1c;border:1px solid #fecaca;padding:3px 10px;border-radius:5px;font-size:11px;cursor:pointer;font-weight:700">삭제</button></td>'
    + '</tr>').join('')
    : '<tr><td colspan="5" style="padding:30px;text-align:center;color:#94a3b8;font-size:12.5px">'
    + '모니터링할 브랜드 계정을 추가하세요. 서버가 이 목록만 조회합니다.</td></tr>';
  const inp = 'border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;font-size:12.5px;box-sizing:border-box';
  return '<div class="card" style="padding:0;overflow:hidden">'
    + '<div style="padding:13px 16px;border-bottom:1px solid #f1f5f9;display:grid;grid-template-columns:1.1fr 1.1fr .8fr 1.6fr auto;gap:8px;align-items:center">'
    + '<input id="ig-a-brand" style="' + inp + '" placeholder="브랜드명 (예: 토리든)">'
    + '<input id="ig-a-user" style="' + inp + '" placeholder="인스타 아이디 (@ 없이)">'
    + '<select id="ig-a-tier" style="' + inp + ';cursor:pointer;background:#fff"><option value="올리브영 상위">올리브영 상위</option><option value="직접 경쟁">직접 경쟁</option><option value="레퍼런스">레퍼런스</option></select>'
    + '<input id="ig-a-note" style="' + inp + '" placeholder="메모 (선택)">'
    + '<button type="button" onclick="_igAccountAdd()" style="background:#be185d;color:#fff;border:none;padding:8px 16px;border-radius:8px;font-size:12.5px;font-weight:800;cursor:pointer;white-space:nowrap">+ 추가</button>'
    + '</div>'
    + '<table class="tbl" style="width:100%"><thead><tr>'
    + '<th style="width:160px">브랜드</th><th style="width:170px">계정</th><th style="width:110px">구분</th>'
    + '<th style="text-align:left">메모</th><th style="width:70px">관리</th>'
    + '</tr></thead><tbody>' + rows + '</tbody></table></div>'
    + '<div style="margin-top:12px;font-size:11.5px;color:#94a3b8;line-height:1.7">'
    + '📌 인스타그램 공식 API에는 <b>계정 검색 기능이 없습니다.</b> 아이디를 우리가 넣어 줘야 조회됩니다.<br>'
    + '상대가 <b>비즈니스·크리에이터 계정</b>일 때만 공개 지표(팔로워수·게시물별 좋아요/댓글/조회수)가 보입니다. '
    + '남의 계정 <b>도달·저장수는 API로 볼 수 없습니다.</b>'
    + '</div>';
}

async function _igAccountAdd() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const brand = _igVal('ig-a-brand');
  let user = _igVal('ig-a-user').replace(/^@+/, '').replace(/\s+/g, '');
  const tier = _igVal('ig-a-tier'), note = _igVal('ig-a-note');
  if (!user) { alert('인스타 아이디를 입력하세요'); return; }
  if (!/^[A-Za-z0-9._]{1,30}$/.test(user)) { alert('인스타 아이디 형식이 아닙니다 (영문·숫자·밑줄·마침표)'); return; }
  if (window._IG.accounts.some(a => a && String(a.username || '').toLowerCase() === user.toLowerCase())) {
    alert('이미 등록된 계정입니다: @' + user); return;
  }
  try {
    const next = await _igMutateArr('igAccounts', (arr) => {
      if (arr.some(a => a && String(a.username || '').toLowerCase() === user.toLowerCase())) return arr;
      arr.push({ brand: brand || user, username: user, tier: tier || '', note: note || '', addedAt: _igToday(), addedBy: _igMe() });
      return arr.sort((x, y) => String(x.brand || '').localeCompare(String(y.brand || ''), 'ko'));
    });
    window._IG.accounts = next;
    _igPaintBody();
    showNotif('✅ @' + user + ' 추가', 'success');
  } catch (e) { alert('추가 실패: ' + ((e && e.message) || e)); }
}

async function _igAccountRemove(i) {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const a = window._IG.accounts[i];
  if (!a) return;
  if (!confirm('@' + (a.username || '') + ' 을 모니터링 목록에서 뺄까요?')) return;
  try {
    const next = await _igMutateArr('igAccounts', (arr) =>
      arr.filter(x => !(x && String(x.username || '').toLowerCase() === String(a.username || '').toLowerCase())));
    window._IG.accounts = next;
    _igPaintBody();
    showNotif('목록에서 뺐습니다', 'success');
  } catch (e) { alert('삭제 실패: ' + ((e && e.message) || e)); }
}

/* ── 브랜드 보이스 — 전체(공통) + 제품별 탭 ─────────────────────────────
   저장 모양
     config.brandTone / hashtags / ngWords                       ← '전체' 탭.
         **기존 키를 그대로 쓴다** = 지금까지 적어 둔 값이 그대로 전체 탭이 된다. 마이그레이션 없음.
     config.voices = [{product, brandTone, hashtags, ngWords}]   ← 제품별. 셋 다 비우면 행을 지운다.
   전부 선택 사항이다. 비어 있는 탭은 아무것도 보태지 않는다.

   합치는 규칙 (_igVoiceResolve)
     · 톤앤매너       전체 + 제품별을 이어 붙인다 (제품별이 전체를 대체하지 않는다)
     · 해시태그       합치고 중복을 뺀다
     · 쓰지 않을 표현 **반드시 합집합**. 제품별이 전체를 덮으면 전체 금칙어가 풀려
                      광고 심의·표시광고법 위험이 생긴다. 덮어쓰기를 허용하지 말 것.

   ⚠ 서버 워커(/srv/ig-agent/ig_copy.py)는 plan.ai.input 의 세 값만 읽는다.
     합치기는 **요청하는 순간 브라우저에서** 끝내고 input 에 굳힌다
     → 서버는 고칠 것이 없고, 나중에 설정을 바꿔도 그 요청의 조건은 그대로 남는다.           */

/* 탭 이름 고르기 — 품목 마스터는 **SKU 단위**(30ml/60ml/15ml …)지만
   브랜드 보이스는 **제품 단위**로 적는 것이라 용량만 다른 SKU 는 한 탭으로 묶는다.
   · 용량 표기를 뗀 이름이 같으면 같은 탭         (3중 장벽 … 30ml / 60ml → 하나)
   · 세트 상품은 여러 제품 묶음이라 탭을 안 만든다 (홈쇼핑 1번·2번 세트)
   ⚠ **글로우샷 과 글로우샷 120,000 은 다른 제품이다** — 온라인·약국 30ml(흰 스포이드) vs
     홈쇼핑 금색 캡. 숫자까지 떼면 둘이 섞여 소재·문구가 혼용된다.
     그래서 **단위(ml·g …)가 붙은 수치만** 뗀다. '120,000' 처럼 단위 없는 숫자는 남긴다.
   ⚠ 묶기는 화면과 **보이스 저장 키**에만 쓴다. 기획안의 제품명은 지금까지처럼 SKU 그대로
     저장되고, AI 요청 때 _igVoiceResolve 가 같은 규칙으로 제 보이스를 되찾는다.          */
const _IG_VOL_RE = /[\s(\[]*\d+(?:[.,]\d+)?\s*(?:ml|mL|ML|cc|CC|kg|KG|mg|MG|g|G|\u33c2|\u338e)(?![A-Za-z0-9])[\s)\]]*/g;
const _IG_SET_RE = /\uc138\ud2b8\s*$/;

/* 부르는 이름으로 바꾸는 표 — 품목 마스터의 SKU 이름은 **그대로 두고** 탭 이름만 바꾼다.
   왼쪽은 용량을 뗀 뒤의 이름, 오른쪽이 탭·저장 키. 새 별칭은 여기 한 줄만 더하면 된다.
   ⚠ 오른쪽 값을 다시 _igVoiceKey 에 넣어도 그대로여야 한다(멱등). 안 그러면 탭이 두 개로 갈린다. */
const _IG_VOICE_ALIAS = [
  { from: /^3\uc911\s*\uc7a5\ubcbd\s*20\uce35\s*\ub9ac\ub274\s*\ud06c\ub9bc$/, to: '320 \ud06c\ub9bc' }
];

/* SKU 이름 → 탭 이름(= 보이스 저장 키). 두 번 돌려도 결과가 같아야 한다. */
function _igVoiceKey(name) {
  const base = String(name == null ? '' : name).replace(_IG_VOL_RE, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < _IG_VOICE_ALIAS.length; i++) {
    if (_IG_VOICE_ALIAS[i].from.test(base)) return _IG_VOICE_ALIAS[i].to;
  }
  return base;
}

function _igVoiceTabs(cfg) {
  const out = [], seen = {};
  _igFinishedProducts().forEach(function (n) {
    const k = _igVoiceKey(n);
    if (!k || _IG_SET_RE.test(k) || seen[k]) return;
    seen[k] = 1; out.push(k);
  });
  // 품목에서 빠진 제품(단종 등)이라도 적어 둔 내용이 있으면 탭을 남긴다 — 사람이 쓴 것을 숨기지 않는다
  // 품목에서 빠졌든(단종) 세트든, **적어 둔 내용이 있으면 탭을 남긴다** — 사람이 쓴 것을 숨기지 않는다
  (((cfg || {}).voices) || []).forEach(function (v) {
    const k = _igVoiceKey((v && v.product) || '');
    if (k && !seen[k]) { seen[k] = 1; out.push(k); }
  });
  out.sort(function (a, b) { return a.localeCompare(b, 'ko'); });
  return out;
}

function _igVoiceOf(cfg, name) {
  cfg = cfg || IG_CONFIG_DEFAULT;
  if (!name) return { brandTone: cfg.brandTone || '', hashtags: cfg.hashtags || '', ngWords: cfg.ngWords || '', brandToneRaw: cfg.brandToneRaw || '' };
  // 키로 찾는다 — 예전에 SKU 이름(…30ml)으로 저장된 행도 묶인 탭에서 그대로 보인다
  const k = _igVoiceKey(name);
  const v = (cfg.voices || []).filter(function (x) { return x && _igVoiceKey(x.product) === k; })[0];
  return { brandTone: (v && v.brandTone) || '', hashtags: (v && v.hashtags) || '', ngWords: (v && v.ngWords) || '', brandToneRaw: (v && v.brandToneRaw) || '' };
}

function _igVoicePut(cfg, name, obj) {
  const tone = String((obj && obj.brandTone) || '');
  const tags = String((obj && obj.hashtags) || '');
  const ng = String((obj && obj.ngWords) || '');
  // 다듬기 전 원문. 사람이 손으로 고치면 _igVoicePolishRaw 가 지운다 — 엉뚱한 글로 되돌리지 않게.
  const rawTone = String((obj && obj.brandToneRaw) || '');
  if (!name) { cfg.brandTone = tone; cfg.hashtags = tags; cfg.ngWords = ng; cfg.brandToneRaw = rawTone; return cfg; }
  const arr = Array.isArray(cfg.voices) ? cfg.voices.slice() : [];
  const i = arr.findIndex(function (x) { return x && _igVoiceKey(x.product) === _igVoiceKey(name); });
  const row = { product: name, brandTone: tone, hashtags: tags, ngWords: ng };
  if (rawTone) row.brandToneRaw = rawTone;
  const empty = !tone && !tags && !ng;
  if (i >= 0) { if (empty) arr.splice(i, 1); else arr[i] = row; }
  else if (!empty) arr.push(row);
  cfg.voices = arr;
  return cfg;
}

const _igVoiceFilled = (v) => !!(v && (v.brandTone || v.hashtags || v.ngWords));
const _igVoiceTokens = (s, re) => String(s == null ? '' : s).split(re).map(t => t.trim()).filter(Boolean);

function _igVoiceJoin(a, b, re, sep) {
  const seen = {}, out = [];
  _igVoiceTokens(a, re).concat(_igVoiceTokens(b, re)).forEach(function (t) {
    const k = t.toLowerCase();
    if (seen[k]) return;
    seen[k] = 1; out.push(t);
  });
  return out.join(sep);
}

/* 기획안 하나에 실제로 적용될 값 */
function _igVoiceResolve(cfg, product) {
  cfg = cfg || IG_CONFIG_DEFAULT;
  const base = _igVoiceOf(cfg, '');
  const name = String(product || '').trim();
  // 기획안은 SKU 이름(… 60ml)을 쓰고 보이스는 제품 이름으로 저장된다 → **같은 키로 맞춰** 찾는다
  const key = _igVoiceKey(name);
  let hit = '';
  if (key) {
    // ⚠ 탭 목록(= 완제품 전부)이 아니라 **실제로 적어 둔 제품**에서만 찾는다.
    //   안 그러면 아무것도 안 적은 제품도 '전체 + 제품명' 으로 보여 사람을 속인다.
    const has = (cfg.voices || []).filter(v => _igVoiceFilled(v)).map(v => String((v && v.product) || '').trim()).filter(Boolean);
    hit = has.filter(t => _igVoiceKey(t) === key)[0]
       || has.filter(t => _igVoiceKey(t).toLowerCase() === key.toLowerCase())[0] || '';
  }
  const mine = hit ? _igVoiceOf(cfg, hit) : { brandTone: '', hashtags: '', ngWords: '' };
  const tone = [];
  if (base.brandTone) tone.push((hit && mine.brandTone) ? ('[공통] ' + base.brandTone) : base.brandTone);
  if (mine.brandTone) tone.push('[' + hit + '] ' + mine.brandTone);
  return {
    brandTone: tone.join('\n'),
    hashtags: _igVoiceJoin(base.hashtags, mine.hashtags, /[\s,]+/, ' '),
    ngWords: _igVoiceJoin(base.ngWords, mine.ngWords, /[,\n]+/, ', '),
    matched: hit,
    scope: hit ? ('전체 + ' + hit) : '전체'
  };
}

/* 설정 화면의 작업 초안. 탭을 옮겨도 쓰던 내용이 살아 있어야 하므로 메모리에 둔다. */
function _igCfgDraft() {
  const S = window._IG;
  if (!S.cfgDraft) {
    const c = S.config || IG_CONFIG_DEFAULT;
    S.cfgDraft = Object.assign({}, IG_CONFIG_DEFAULT, c, {
      voices: ((c && c.voices) || []).map(function (v) { return Object.assign({}, v); })
    });
  }
  return S.cfgDraft;
}

/* 화면 → 초안. **탭을 옮기거나 저장하기 전에 반드시 부른다** — 안 부르면 쓰던 내용이 날아간다. */
function _igCfgCapture() {
  if (!document.getElementById('ig-c-tone')) return;
  const d = _igCfgDraft();
  if (document.getElementById('ig-c-user')) {
    d.igUsername = _igVal('ig-c-user').replace(/^@+/, '');
    d.igUserId = _igVal('ig-c-uid');
    d.fbPageId = _igVal('ig-c-page');
    d.approver = _igVal('ig-c-approver');
    d.slackChannel = _igVal('ig-c-slack');
  }
  const tab = window._IG.voiceTab || '';
  _igVoicePut(d, tab, {
    brandTone: _igVal('ig-c-tone'), hashtags: _igVal('ig-c-tags'), ngWords: _igVal('ig-c-ng'),
    brandToneRaw: _igVoicePolishRaw(d, tab)
  });
}

/* 탭 전환은 **번호로** 넘긴다 — 제품명에 따옴표가 있어도 onclick 이 깨지지 않는다. */
function _igVoiceTabPickIdx(i) {
  _igCfgCapture();
  const tabs = _igVoiceTabs(_igCfgDraft());
  window._IG.voiceTab = (i < 0) ? '' : (tabs[i] || '');
  const host = document.getElementById('ig-voice-sec');
  if (host) host.innerHTML = _igVoiceSectionHtml();
}

function _igVoicePreviewPaint() {
  _igCfgCapture();
  const h = document.getElementById('ig-voice-prev');
  if (h) h.innerHTML = _igVoicePreviewHtml();
}

function _igVoicePreviewHtml() {
  const cur = window._IG.voiceTab || '';
  if (!cur) return '';
  const r = _igVoiceResolve(_igCfgDraft(), cur);
  const row = function (label, val) {
    if (!val) return '';
    return '<div style="margin-top:5px"><b style="color:#475569">' + label + '</b> '
      + '<span style="color:#334155;white-space:pre-wrap">' + _igEsc(val) + '</span></div>';
  };
  const body = row('톤앤매너', r.brandTone) + row('해시태그', r.hashtags) + row('쓰지 않을 표현', r.ngWords);
  return '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:9px;padding:10px 12px;font-size:11.5px;line-height:1.65;margin-top:2px">'
    + '<div style="font-weight:800;color:#0f172a">🔎 이 제품으로 AI 를 돌리면 실제로 이렇게 들어갑니다</div>'
    + (body || '<div style="color:#94a3b8;margin-top:5px">아직 비어 있습니다 — 적지 않아도 됩니다.</div>')
    + '</div>';
}

function _igVoiceSectionHtml() {
  const cfg = _igCfgDraft();
  const cur = window._IG.voiceTab || '';
  const tabs = _igVoiceTabs(cfg);
  const inp = 'width:100%;border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;font-size:13px;box-sizing:border-box;font-family:inherit';
  const fld = (label, inner, hint) => '<div style="margin-bottom:12px">'
    + '<div style="font-size:11.5px;font-weight:700;color:#475569;margin-bottom:4px">' + label
    + (hint ? ' <span style="color:#94a3b8;font-weight:500">' + hint + '</span>' : '') + '</div>' + inner + '</div>';
  const chip = function (idx, label, on, filled) {
    return '<button type="button" onclick="_igVoiceTabPickIdx(' + idx + ')" style="'
      + 'border:1px solid ' + (on ? '#be185d' : '#e2e8f0') + ';background:' + (on ? '#fdf2f8' : '#fff')
      + ';color:' + (on ? '#be185d' : '#475569') + ';font-weight:' + (on ? '800' : '600')
      + ';font-size:11.5px;padding:6px 11px;border-radius:999px;cursor:pointer;white-space:nowrap">'
      + (filled ? '<span style="color:#16a34a">●</span> ' : '') + _igEsc(label) + '</button>';
  };
  let bar = chip(-1, '전체 (공통)', !cur, _igVoiceFilled(_igVoiceOf(cfg, '')));
  tabs.forEach(function (n, i) { bar += chip(i, n, cur === n, _igVoiceFilled(_igVoiceOf(cfg, n))); });

  const v = _igVoiceOf(cfg, cur);
  const note = cur
    ? '이 제품에만 더할 내용입니다. <b>전체 설정을 대체하지 않고 더해집니다.</b> 비워 두면 전체 설정만 적용됩니다.'
    : '모든 제품에 공통으로 적용됩니다. 제품별 탭에 적은 내용이 여기에 더해집니다.';

  return '<style>@keyframes igPolishBar{0%{left:-40%}100%{left:100%}}'
      + '@keyframes igPolishDim{0%,100%{opacity:1}50%{opacity:.55}}</style>'
    + '<div style="font-size:13px;font-weight:800;color:#0f172a;margin:18px 0 10px;padding-top:14px;border-top:1px solid #f1f5f9">'
      + '✍️ 브랜드 보이스 <span style="color:#94a3b8;font-weight:500;font-size:11.5px">(AI 카피 생성이 이 값을 씁니다 · 전부 선택 사항)</span></div>'
    + '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px">' + bar + '</div>'
    + '<div style="background:#fdf2f8;border:1px solid #fbcfe8;border-radius:9px;padding:9px 12px;font-size:11.5px;color:#9d174d;line-height:1.7;margin-bottom:12px">' + note + '</div>'
    + fld('톤앤매너', '<textarea id="ig-c-tone" oninput="_igVoicePreviewPaint()" style="' + inp + ';min-height:84px;resize:vertical">' + _igEsc(v.brandTone) + '</textarea>'
        + '<div style="display:flex;justify-content:flex-end;margin-top:6px">'
        + '<button type="button" id="ig-polish-btn"' + (window._IG._polishBusy ? ' disabled' : '') + ' onclick="_igVoicePolish()" style="'
        + 'border:none;background:#be185d;color:#fff;font-size:11.5px;font-weight:800;'
        + 'padding:7px 15px;border-radius:8px;box-shadow:0 1px 2px rgba(190,24,93,.25);'
        + (window._IG._polishBusy ? 'opacity:.65;cursor:default' : 'cursor:pointer') + '">'
        + (window._IG._polishBusy ? '⏳ AI 로 다시 작성 중…' : '✨ AI 로 다듬기') + '</button></div>'
        + '<div id="ig-polish-box">' + _igVoicePolishHtml() + '</div>'
        + '<div id="ig-voice-prev">' + _igVoicePreviewHtml() + '</div>')
    + fld((cur ? '해시태그' : '기본 해시태그'), '<textarea id="ig-c-tags" oninput="_igVoicePreviewPaint()" style="' + inp + ';min-height:54px;resize:vertical">' + _igEsc(v.hashtags) + '</textarea>', (cur ? '(전체 해시태그와 합쳐지고 중복은 빠집니다)' : ''))
    + fld('쓰지 않을 표현', '<textarea id="ig-c-ng" oninput="_igVoicePreviewPaint()" style="' + inp + ';min-height:54px;resize:vertical" placeholder="예: 최고, 1위, 즉각 효과, 완치 — 화장품법 위반 소지">' + _igEsc(v.ngWords) + '</textarea>',
        (cur ? '(전체 금칙어는 그대로 지켜지고 여기에 더해집니다)' : '(광고 심의·표시광고법 대비)'))
    ;
}

/* ── ✍️ 톤앤매너 AI 다듬기 ─────────────────────────────────────────────
   사람이 급히 적은 메모를 카피 AI 가 읽기 좋은 지시문으로 바꿔 준다.
   · ERP 는 `erp_data/igVoiceJob` 에 '해 달라'고 **적기만** 한다 (키는 서버에만 있다).
   · 서버 워커 ig_copy.py 가 1분 cron 으로 집어 처리하고 같은 칸에 결과를 돌려 쓴다.
   ⚠ 다듬은 글은 **화면에만** 올라간다. [설정 저장] 을 눌러야 서버에 들어간다.
   ⚠ 원문(`brandToneRaw`)을 같이 저장해 언제든 되돌릴 수 있게 한다.
     사람이 다듬은 글을 손으로 고치면 원문을 버린다 — 엉뚱한 글로 되돌리면 안 되므로.    */

const IG_POLISH_POLL_MS = 3000;
const IG_POLISH_WAIT_MS = 150 * 1000;

/* 지금 화면 값 기준으로 '되돌릴 원문' 을 정한다. 저장·탭 이동 때마다 불린다. */
function _igVoicePolishRaw(cfg, tab) {
  const S = window._IG, p = S._polish || {};
  const now = _igVal('ig-c-tone');
  // 방금 다듬은 결과가 화면에 그대로 있을 때만 원문을 들고 간다
  if (p.tab === tab && p.out && p.out === now && p.raw) return p.raw;
  const kept = _igVoiceOf(cfg, tab).brandToneRaw;
  if (kept && kept !== now && _igVoiceOf(cfg, tab).brandTone === now) return kept;
  return '';
}

async function _igVoicePolish() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const S = window._IG;
  const tab = S.voiceTab || '';
  const raw = String(_igVal('ig-c-tone') || '').trim();
  if (!raw) { showNotif('톤앤매너를 먼저 적어 주세요 — 적은 메모를 다듬습니다', 'warning'); return; }
  if (S._polishBusy) { showNotif('이미 다듬는 중입니다', 'info'); return; }

  _igCfgCapture();
  S._polishBusy = true;
  S._polish = { tab: tab, raw: raw, out: '', err: '', state: 'queued' };
  _igVoicePolishPaint();
  const jid = 'v' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  try {
    const { db, docF, setFn } = _igFs();
    await setFn(docF(db, 'erp_data', 'igVoiceJob'), {
      data: JSON.stringify({
        id: jid, status: 'queued', scope: tab, product: tab, raw: raw,
        result: '', error: '', model: '',
        requestedAt: Date.now(), requestedBy: _igMe()
      }), ts: Date.now()
    }, { merge: true });
  } catch (e) {
    S._polishBusy = false;
    S._polish = { tab: tab, raw: raw, out: '', err: (e && e.message) || String(e), state: 'error' };
    _igVoicePolishPaint();
    return;
  }

  const until = Date.now() + IG_POLISH_WAIT_MS;
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, IG_POLISH_POLL_MS));
    if (!S._polishBusy) return;                  // 사람이 취소했다
    let j = null;
    try { j = (await _igReadDoc('igVoiceJob', null)).val; } catch (_) { continue; }
    if (!j || String(j.id) !== jid) continue;
    if (j.status === 'done' || j.status === 'error') {
      S._polishBusy = false;
      S._polish = { tab: tab, raw: raw, out: String(j.result || '').trim(), err: j.error || '', state: j.status };
      if (j.status === 'done' && S._polish.out && S.voiceTab === tab) {
        const el = document.getElementById('ig-c-tone');
        if (el) el.value = S._polish.out;        // 원문은 _polish.raw 에 그대로 남아 있다
        _igCfgCapture();
        _igVoicePreviewPaint();
      }
      _igVoicePolishPaint();
      return;
    }
    S._polish.state = j.status || 'queued';
    _igVoicePolishPaint();
  }
  S._polishBusy = false;
  S._polish = { tab: tab, raw: raw, out: '', err: '시간이 오래 걸립니다 — 서버 워커가 1분마다 돕니다. 잠시 뒤 다시 눌러 주세요.', state: 'error' };
  _igVoicePolishPaint();
}

function _igVoicePolishCancel() {
  window._IG._polishBusy = false;
  window._IG._polish = null;
  _igVoicePolishPaint();
}

/* 다듬기 전 글로 되돌린다. 저장 전이든 후든 똑같이 동작한다. */
function _igVoicePolishUndo() {
  const S = window._IG, tab = S.voiceTab || '';
  const p = S._polish || {};
  const back = (p.tab === tab && p.raw) ? p.raw : _igVoiceOf(_igCfgDraft(), tab).brandToneRaw;
  if (!back) { showNotif('되돌릴 원문이 없습니다', 'warning'); return; }
  const el = document.getElementById('ig-c-tone');
  if (el) el.value = back;
  S._polish = null;
  _igCfgCapture();
  // 저장해 둔 원문도 지운다 — 되돌린 뒤에는 되돌릴 것이 없다
  const d = _igCfgDraft();
  _igVoicePut(d, tab, { brandTone: back, hashtags: _igVal('ig-c-tags'), ngWords: _igVal('ig-c-ng'), brandToneRaw: '' });
  _igVoicePolishPaint();
  _igVoicePreviewPaint();
  showNotif('원문으로 되돌렸습니다 — [설정 저장] 을 눌러야 반영됩니다', 'info');
}

function _igVoicePolishPaint() {
  const h = document.getElementById('ig-polish-box');
  if (h) h.innerHTML = _igVoicePolishHtml();
  const busy = !!window._IG._polishBusy;
  const b = document.getElementById('ig-polish-btn');
  if (b) {
    b.disabled = busy;
    b.innerHTML = busy ? '⏳ AI 로 다시 작성 중…' : '✨ AI 로 다듬기';
    b.style.opacity = busy ? '.65' : '';
    b.style.cursor = busy ? 'default' : 'pointer';
  }
  // 다듬는 동안에는 톤앤매너 칸을 잠근다 — 지금 치면 결과가 덮어써 버린다
  const t = document.getElementById('ig-c-tone');
  if (t) {
    t.readOnly = busy;
    t.style.background = busy ? '#f8fafc' : '';
    t.style.animation = busy ? 'igPolishDim 1.6s ease-in-out infinite' : '';
  }
}

function _igVoicePolishHtml() {
  const S = window._IG, tab = S.voiceTab || '';
  const p = S._polish || {};
  const box = (bg, bd, fg, inner) => '<div style="background:' + bg + ';border:1px solid ' + bd + ';border-radius:9px;'
    + 'padding:8px 11px;font-size:11.5px;line-height:1.65;color:' + fg + ';margin-top:6px">' + inner + '</div>';
  if (S._polishBusy && p.tab === tab) {
    const bar = '<div style="position:relative;height:4px;border-radius:999px;background:#fce7f3;overflow:hidden;margin:7px 0 6px">'
      + '<div style="position:absolute;top:0;width:40%;height:100%;border-radius:999px;background:#be185d;animation:igPolishBar 1.1s linear infinite"></div></div>';
    return box('#fdf2f8', '#fbcfe8', '#9d174d',
      '<b>✨ AI 가 다시 작성하고 있어요…</b>' + bar
      + '<span style="color:#be185d">' + _igEsc((p.raw || '').slice(0, 60)) + ((p.raw || '').length > 60 ? '…' : '') + '</span>'
      + ' 를 톤앤매너 지시문으로 다듬는 중입니다. 보통 1분 이내에 끝납니다. '
      + '<button type="button" onclick="_igVoicePolishCancel()" style="border:none;background:none;color:#9d174d;text-decoration:underline;cursor:pointer;font-size:11.5px;padding:0">기다리지 않기</button>');
  }
  if (p.tab === tab && p.state === 'error') {
    return box('#fef2f2', '#fecaca', '#b91c1c', '⚠️ 다듬지 못했습니다 — ' + _igEsc(p.err || '알 수 없는 오류'));
  }
  const kept = (p.tab === tab && p.raw) ? p.raw : _igVoiceOf(_igCfgDraft(), tab).brandToneRaw;
  if (kept) {
    return box('#f0fdf4', '#bbf7d0', '#15803d',
      '✨ AI 가 다듬은 글입니다. <b>[설정 저장] 을 눌러야 반영됩니다.</b> '
      + '<button type="button" onclick="_igVoicePolishUndo()" style="border:none;background:none;color:#15803d;text-decoration:underline;cursor:pointer;font-size:11.5px;font-weight:700;padding:0">↩ 원문으로 되돌리기</button>'
      + '<div style="color:#64748b;margin-top:5px;white-space:pre-wrap">원문: ' + _igEsc(kept) + '</div>');
  }
  return '';
}

/* ── 🎨 시안(미디어) — 문서 3단계의 앞 두 조각 ─────────────────────────────
   "미디어 생성 → 2차 승인 → 자동 업로드" 중 **미디어와 2차 승인**까지만 여기서 한다.
   자동 업로드(Graph API)는 계정 연결(igUserId·fbPageId·서버 토큰)이 되어야 붙는다.

   저장 모양
     plan.media = [{id, name, kind:'image'|'video', url, storagePath, size, by, at}]
   ⚠ 파일 자체는 **Firebase Storage** 에 둔다. base64 로 기획안에 넣으면 1MB 문서 한도를
     넘겨 조용히 저장이 실패한다(CLAUDE.md '인라인 첨부 = 유실 위험 클래스').
   ⚠ 올리자마자 **바로 Firestore 에 적는다.** [저장] 을 기다리면 창을 닫았을 때
     Storage 에만 파일이 남고 화면에서는 사라진다.
   ⚠ _igPlanCollect() 는 media 를 담지 않는다 → [저장] 이 시안을 덮어쓰지 않는다. 그대로 둘 것.
   ⚠ '목록에서 빼기' 는 **Storage 파일을 지우지 않는다.** 사람이 올린 것을 되돌릴 수 없게
     없애지 않는다 — 잘못 뺐으면 링크로 다시 찾을 수 있다.                                */

const IG_MEDIA_MAX = 20 * 1024 * 1024;   // 한 파일 20MB
const IG_MEDIA_MAX_N = 10;               // 캐러셀 최대치에 맞춘다

function _igMediaOf(plan) { return Array.isArray(plan && plan.media) ? plan.media : []; }
const _igMediaKind = (t) => (String(t || '').indexOf('video') === 0 ? 'video' : 'image');
function _igMediaSize(n) {
  n = Number(n) || 0;
  return n >= 1048576 ? ((n / 1048576).toFixed(1) + 'MB') : (Math.max(1, Math.round(n / 1024)) + 'KB');
}

/* 파일 고르기와 끌어다 놓기가 **같은 함수**로 모인다 (CLAUDE.md 공용 부품 규칙). */
async function _igMediaDrop(input) {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) { alert('먼저 [💾 저장] 으로 기획안을 만든 뒤 시안을 올려 주세요.'); return; }
  const files = Array.from((input && input.files) || []);
  if (!files.length) return;
  if (typeof window._storageUploadFile !== 'function' && typeof window._storageUploadDataUrl !== 'function') {
    alert('파일 저장소(Storage)가 아직 준비되지 않았습니다. 잠시 후 다시 시도하세요.');
    return;
  }
  const have = _igMediaOf(_igPlanById(id)).length;
  if (have + files.length > IG_MEDIA_MAX_N) {
    alert('시안은 최대 ' + IG_MEDIA_MAX_N + '장까지입니다. 지금 ' + have + '장 올려져 있습니다.');
    return;
  }
  const big = files.filter(f => f.size > IG_MEDIA_MAX);
  if (big.length) {
    alert('한 파일당 20MB까지 올릴 수 있습니다:\n' + big.map(f => f.name + ' (' + _igMediaSize(f.size) + ')').join('\n'));
    return;
  }

  window._criticalSaving = true;
  try { _showSavingOverlay('시안 올리는 중입니다', '완료 전엔 새로고침이나 창을 닫지 마세요.'); } catch (_) {}
  const me = _igMe();
  const at = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const added = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      try { _setSavingOverlayText('시안 올리는 중 (' + (i + 1) + '/' + files.length + ')', _igEsc(f.name)); } catch (_) {}
      const safe = String(f.name || 'media').replace(/[^\w.\-가-힣]+/g, '_').slice(-60);
      const path = 'ig/' + id + '/' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36) + '-' + safe;
      // ⚠ 영상·큰 파일은 **원본 바이트**로 올린다. data_url 은 base64 로 1.33배 부풀어
      //   브라우저 메모리에 통째로 올라간다(index.html _storageUploadFile 주석과 같은 이유).
      let url;
      if (typeof window._storageUploadFile === 'function') {
        url = await window._storageUploadFile(path, f);
      } else {
        const dataUrl = await new Promise((res, rej) => {
          const r = new FileReader();
          r.onload = () => res(r.result); r.onerror = () => rej(new Error('파일을 읽지 못했습니다: ' + f.name));
          r.readAsDataURL(f);
        });
        url = await window._storageUploadDataUrl(path, dataUrl, f.type || undefined);
      }
      if (!url) throw new Error('업로드가 끝나고도 주소를 받지 못했습니다: ' + f.name);
      added.push({
        id: 'm' + Date.now().toString(36) + i.toString(36) + Math.floor(Math.random() * 1296).toString(36),
        name: f.name || safe, kind: _igMediaKind(f.type), url: url, storagePath: path,
        size: f.size || 0, by: me, at: at
      });
    }
    // 올린 것을 **바로** 기획안에 적는다 (트랜잭션 — 서버 워커와 같이 쓰는 문서다)
    try { _setSavingOverlayText('시안 기록 중입니다', '잠시만 기다려 주세요.'); } catch (_) {}
    const next = await _igMutateArr('igPlans', (arr) => {
      const i = arr.findIndex(x => x && String(x.id) === String(id));
      if (i < 0) throw new Error('기획안을 서버에서 찾지 못했습니다 — 새로고침 후 다시 시도해 주세요');
      const cur = arr[i];
      arr[i] = Object.assign({}, cur, { media: _igMediaOf(cur).concat(added), updatedAt: at, updatedBy: me });
      return arr;
    });
    window._IG.plans = next;
    _igMediaPaint();
    _igPaintBody();
    showNotif('🎨 시안 ' + added.length + '개를 올렸습니다', 'success');
  } catch (e) {
    console.error('[IG] 시안 업로드 실패', e);
    alert('시안을 올리지 못했습니다:\n' + ((e && e.message) || e)
      + (added.length ? ('\n\n' + added.length + '개는 저장소에 올라갔지만 기획안에 기록하지 못했습니다. 다시 시도해 주세요.') : ''));
  } finally {
    window._criticalSaving = false;
    try { _hideSavingOverlay(); } catch (_) {}
    if (input && 'value' in input) { try { input.value = ''; } catch (_) {} }
  }
}

/* 목록에서만 뺀다 — Storage 의 파일은 그대로 둔다 (잘못 뺐을 때 되찾을 수 있게). */
async function _igMediaRemove(mid) {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) return;
  const m = _igMediaOf(_igPlanById(id)).filter(x => x && x.id === mid)[0];
  if (!m) return;
  if (!confirm('이 시안을 목록에서 뺄까요?\n\n' + (m.name || '') + '\n\n(파일 자체는 저장소에 남습니다)')) return;
  const at = new Date().toISOString().slice(0, 16).replace('T', ' ');
  try {
    const next = await _igMutateArr('igPlans', (arr) => {
      const i = arr.findIndex(x => x && String(x.id) === String(id));
      if (i < 0) throw new Error('기획안을 서버에서 찾지 못했습니다');
      arr[i] = Object.assign({}, arr[i], {
        media: _igMediaOf(arr[i]).filter(x => !(x && x.id === mid)), updatedAt: at, updatedBy: _igMe()
      });
      return arr;
    });
    window._IG.plans = next;
    _igMediaPaint(); _igPaintBody();
    showNotif('목록에서 뺐습니다 — 파일은 저장소에 남아 있습니다', 'info');
  } catch (e) { alert('빼지 못했습니다: ' + ((e && e.message) || e)); }
}

function _igMediaPaint() {
  const h = document.getElementById('ig-media-box');
  if (h) h.innerHTML = _igMediaListHtml(_igPlanById(_igEditingId()));
  const r = document.getElementById('ig-review-box');
  if (r) r.innerHTML = _igReviewHtml(_igPlanById(_igEditingId()));
}

/* ──────────────────────────────────────────────────────────────────
   🔍 시안 라이트박스 (v2.3.1013)
   썸네일을 누르면 새 탭으로 나가지 말고 **팝업으로 크게** 본다. 영상도 바로 돈다.
   - 기획안 창(z-index 99985)·요청 창(100000) 위에 떠야 하므로 100010.
   - 같은 `data-iglb` 묶음끼리 ← → 로 넘긴다. 리스너는 **문서에 하나**라
     나중에 그려지는 팝업·검수 화면에도 그대로 먹는다(첨부 dropzone 과 같은 방식).
   - ⚠ Ctrl/⌘·가운데 클릭은 가로채지 않는다 — 원본을 새 탭으로 여는 길을 뺏지 않는다.
     `href` 도 그대로 남겨 둬서 JS 가 죽어도 종전처럼 열린다.
   - ⚠ 썸네일을 그리는 곳이 셋이다(시안 목록·2차 검수·참고 파일). 묶음 이름을
     **렌더마다 새로** 뽑아 서로 섞이지 않게 한다 — 같은 시안이 두 화면에 동시에
     떠 있어서, 이름이 같으면 6장이 12장으로 보인다.
   ────────────────────────────────────────────────────────────────── */
function _igLbGroup(prefix) {
  window._IG_LB_SEQ = (window._IG_LB_SEQ || 0) + 1;
  return prefix + '-' + window._IG_LB_SEQ;
}

/* 썸네일 <a> 에 붙일 속성. m 은 {url, kind, name} 모양이면 된다(시안·참고 공용). */
function _igLbAttr(group, m) {
  return ' href="' + _igEsc(m.url) + '"'
    + ' data-iglb="' + _igEsc(group) + '"'
    + ' data-iglb-kind="' + (m.kind === 'video' ? 'video' : 'image') + '"'
    + ' data-iglb-name="' + _igEsc(m.name || '') + '"'
    + ' target="_blank" rel="noopener noreferrer"';
}

function _igLbEl() {
  let el = document.getElementById('ig-lightbox');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'ig-lightbox';
  el.style.cssText = 'position:fixed;inset:0;background:rgba(2,6,23,.9);z-index:100010;'
    + 'display:none;align-items:center;justify-content:center;padding:26px 60px';
  /* v2.3.991 과 같은 함정: 누른 곳과 뗀 곳이 다르면 click 이 공통 조상에서 쏜다.
     캡션을 드래그해 고르다 배경까지 끌면 닫혀 버린다 → **누를 때도 배경이었을 때만** 닫는다. */
  let _down = false;
  el.addEventListener('mousedown', function (e) { _down = (e.target === el); });
  el.addEventListener('click', function (e) { if (e.target === el && _down) _igLbClose(); });
  document.body.appendChild(el);
  return el;
}

function _igLbPaint() {
  const S = window._IG_LB || { list: [], i: 0 };
  const m = S.list[S.i];
  if (!m) { _igLbClose(); return; }
  const el = _igLbEl();
  const many = S.list.length > 1;
  const nav = function (d, ch, side) {
    return '<button type="button" onclick="event.stopPropagation();_igLbStep(' + d + ')"'
      + ' aria-label="' + (d < 0 ? '이전 시안' : '다음 시안') + '"'
      + ' style="position:absolute;' + side + ':12px;top:50%;transform:translateY(-50%);width:44px;height:44px;'
      + 'border-radius:50%;border:none;background:rgba(255,255,255,.15);color:#fff;font-size:23px;'
      + 'line-height:1;cursor:pointer">' + ch + '</button>';
  };
  /* 영상은 바로 돈다. muted 라야 브라우저가 자동재생을 막지 않는다 —
     시안 영상은 규격상 무음이라 잃는 게 없고, 소리가 있는 참고 파일은 컨트롤로 켠다. */
  const big = 'max-width:100%;max-height:calc(100vh - 150px);border-radius:10px;display:block;margin:0 auto';
  const body = m.kind === 'video'
    ? '<video src="' + _igEsc(m.url) + '" controls autoplay muted loop playsinline style="' + big + ';background:#000"></video>'
    : '<img src="' + _igEsc(m.url) + '" alt="' + _igEsc(m.name) + '" style="' + big + '">';
  el.innerHTML = '<div onclick="event.stopPropagation()" style="max-width:min(96vw,1120px);width:100%">'
      + body
      + '<div style="margin-top:11px;color:#e2e8f0;font-size:12px;display:flex;gap:13px;'
        + 'align-items:center;justify-content:center;flex-wrap:wrap">'
        + '<span style="font-weight:700">' + (m.kind === 'video' ? '🎬 ' : '') + _igEsc(m.name || '') + '</span>'
        + (many ? ('<span style="color:#94a3b8">' + (S.i + 1) + ' / ' + S.list.length + '</span>') : '')
        + '<a href="' + _igEsc(m.url) + '" target="_blank" rel="noopener noreferrer"'
          + ' style="color:#93c5fd;text-decoration:none">원본 열기 ↗</a>'
      + '</div>'
    + '</div>'
    + (many ? (nav(-1, '‹', 'left') + nav(1, '›', 'right')) : '')
    + '<button type="button" onclick="_igLbClose()" aria-label="닫기"'
      + ' style="position:absolute;top:15px;right:17px;width:36px;height:36px;border-radius:50%;border:none;'
      + 'background:rgba(255,255,255,.17);color:#fff;font-size:17px;cursor:pointer">✕</button>'
    + (many ? ('<div style="position:absolute;bottom:13px;left:0;right:0;text-align:center;'
      + 'color:#64748b;font-size:10.5px">← → 로 넘기기 · Esc 로 닫기</div>') : '');
  el.style.display = 'flex';
}

function _igLbStep(d) {
  const S = window._IG_LB;
  if (!S || !S.list.length) return;
  S.i = (S.i + d + S.list.length) % S.list.length;
  _igLbPaint();
}

function _igLbClose() {
  const el = document.getElementById('ig-lightbox');
  if (!el) return;
  /* ⚠ 숨기기만 하면 영상이 뒤에서 계속 돌고 내려받는다. 세우고 비운다. */
  const v = el.querySelector('video');
  if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (_) {} }
  el.style.display = 'none';
  el.innerHTML = '';
  window._IG_LB = { list: [], i: 0 };
}

/* 같은 묶음의 썸네일을 **화면에 그려진 순서 그대로** 모은다. 지우고 다시 그려도
   DOM 을 다시 읽으므로 묵은 목록이 남지 않는다(전역 레지스트리를 두지 않는 이유). */
function _igLbCollect(group) {
  return Array.prototype.slice.call(document.querySelectorAll('[data-iglb="' + group + '"]'))
    .map(function (a) {
      return {
        url: a.getAttribute('href') || '',
        kind: a.getAttribute('data-iglb-kind') || 'image',
        name: a.getAttribute('data-iglb-name') || ''
      };
    })
    .filter(function (x) { return !!x.url; });
}

function _igLbOpen(group, idx) {
  const list = _igLbCollect(group);
  if (!list.length) return;
  const i = Math.max(0, Math.min(Number(idx) || 0, list.length - 1));
  window._IG_LB = { list: list, i: i };
  _igLbPaint();
}

function _igLbInit() {
  if (window._IG_LB_INIT) return;
  window._IG_LB_INIT = true;
  document.addEventListener('click', function (e) {
    const t = e.target;
    const a = (t && t.closest) ? t.closest('[data-iglb]') : null;
    if (!a) return;
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;  // 새 탭으로 여는 길
    e.preventDefault();
    const g = a.getAttribute('data-iglb');
    const all = Array.prototype.slice.call(document.querySelectorAll('[data-iglb="' + g + '"]'));
    _igLbOpen(g, all.indexOf(a));
  }, true);
  document.addEventListener('keydown', function (e) {
    const el = document.getElementById('ig-lightbox');
    if (!el || el.style.display === 'none') return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _igLbClose(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); _igLbStep(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); _igLbStep(1); }
  }, true);
}

function _igMediaThumbHtml(m, big) {
  const side = big ? 148 : 92;
  const box = 'width:' + side + 'px;height:' + side + 'px;border-radius:9px;object-fit:cover;background:#f1f5f9;display:block';
  if (m.kind === 'video') {
    return '<video src="' + _igEsc(m.url) + '" style="' + box + '" muted playsinline preload="metadata"></video>';
  }
  return '<img src="' + _igEsc(m.url) + '" alt="' + _igEsc(m.name) + '" style="' + box + '" loading="lazy">';
}

function _igMediaListHtml(plan) {
  const list = _igMediaOf(plan);
  if (!list.length) {
    return '<div style="font-size:11.5px;color:#94a3b8;padding:4px 0">아직 올린 시안이 없습니다.</div>';
  }
  /* v2.3.984: 올라온 시안을 **그 컷만** 집어 AI 에게 고쳐 달라고 거는 버튼.
     승인 전(requested·review)에는 띄우지 않는다 — 기획이 아직 안 굳었다. */
  /* v2.3.1012: '발행 대기'·'발행 예약됨' 에서도 고칠 수 있다 — 2차 승인 뒤에 눈에 띈
     것을 고치려고 [반려](기획 전체를 되돌린다)를 쓰는 건 과하다. 누르면 기획안이
     **'시안 검수 대기' 로 돌아가고 걸려 있던 발행 예약은 풀린다**(_igVisualReviseAsk).
     고치는 중인 것이 예약 시각에 그대로 올라가면 안 된다. */
  const canFix = !!(plan && plan.id)
    && ['visual', 'approved', 'ready', 'scheduled'].indexOf(_igStatusKey(plan)) >= 0;
  /* v2.3.985: 걸어 둔 수정 지시를 **그 컷 바로 밑에** 보여 준다 — 띠에만 적으면
     어느 컷 얘기인지 눈으로 잇기 어렵다(사용자 지시 2026-12-10). 지시가 붙은 칸만 넓어진다. */
  const _vj = _igVisualJobOf(plan);
  const _revOn = !!(_vj && _vj.mode === 'revise' && (_vj.status === 'queued' || _vj.status === 'running'));
  const _revOf = function (mid) {
    if (!_revOn || !Array.isArray(_vj.items)) return null;
    /* v2.3.987: kind='add'(새로 하나 더) 는 특정 컷에 매이지 않는다 — 여기 붙이지 않는다. */
    return _vj.items.filter(function (it) {
      return (it.kind || 'fix') === 'fix' && String(it.mid) === String(mid);
    })[0] || null;
  };
  const _lbg = _igLbGroup('media');   // v2.3.1013: 이 목록만의 묶음 이름
  return '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:2px;align-items:flex-start">' + list.map(function (m) {
    const rv = _revOf(m.id);
    return '<div style="width:' + (rv ? 190 : 92) + 'px">'
      + '<a' + _igLbAttr(_lbg, m) + '>' + _igMediaThumbHtml(m, false) + '</a>'
      + '<div style="font-size:10px;color:#64748b;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="' + _igEsc(m.name) + '">'
      + (m.kind === 'video' ? '🎬 ' : '') + _igEsc(m.name) + '</div>'
      + '<div style="display:flex;justify-content:space-between;align-items:center;font-size:10px;color:#94a3b8">'
      + '<span>' + _igMediaSize(m.size) + '</span>'
      + '<span style="display:flex;gap:7px;align-items:center">'
      + (canFix ? ('<button type="button" onclick="_igVisualReviseAsk(\'' + _igEsc(m.id) + '\')" title="이 컷만 AI 에게 고쳐 달라고 합니다"'
        + ' style="border:none;background:none;color:#7c3aed;cursor:pointer;font-size:10px;padding:0;font-weight:700">✏️ 수정</button>') : '')
      + '<button type="button" onclick="_igMediaRemove(\'' + _igEsc(m.id) + '\')" style="border:none;background:none;color:#b91c1c;cursor:pointer;font-size:10px;padding:0">빼기</button>'
      + '</span>'
      + '</div>'
      + (rv ? ('<div style="margin-top:5px;background:#fffbeb;border:1px solid #fde68a;border-radius:7px;'
        + 'padding:6px 8px;font-size:10.5px;color:#92400e;line-height:1.6;white-space:normal;word-break:break-word">'
        + (_vj.status === 'running' ? '⏳ <b>고치는 중</b>' : '✏️ <b>수정 요청</b>')
        + '<div style="color:#b45309;margin-top:2px">' + _igEsc(String(rv.note || '')) + '</div>'
        + _igRefsHtml(rv.refs)
        + (_vj.status === 'running' ? ''
          : ('<button type="button" onclick="_igVisualReviseCancel(\'' + _igEsc(m.id) + '\')" style="border:none;background:none;'
            + 'color:#92400e;cursor:pointer;font-size:10px;padding:3px 0 0;text-decoration:underline">요청 취소</button>'))
        + '</div>') : '')
      + '</div>';
  }).join('') + '</div>';
}

/* v2.3.987: **'이 컷을 고쳐 줘' 와 '새로 하나 더 만들어 줘' 는 다른 일이다.**
   버튼이 [✏️ 수정] 하나뿐이라, "제형컷을 동영상으로 추가해 줘" 를 받은 에이전트가
   지목한 컷(얼굴)을 빼고 전혀 다른 걸 만들어 올렸다(2026-12-10 반려). 그래서 길을 갈랐다.
     kind='fix' → 그 컷을 **이어받아** 고친다. 있던 인물·배경·구도를 빼지 않는다.
     kind='add' → 기존 컷은 **손대지 않고** 새 시안을 하나 더 만든다. */
function _igVisualAddHtml(d) {
  if (!d || !d.id) return '';
  const st = _igStatusKey(d);
  if (['visual', 'approved'].indexOf(st) < 0) return '';
  const vj = _igVisualJobOf(d);
  const on = !!(vj && vj.mode === 'revise' && (vj.status === 'queued' || vj.status === 'running'));
  const adds = on ? (Array.isArray(vj.items) ? vj.items : []).filter(function (it) { return it.kind === 'add'; }) : [];
  let out = '<div style="margin-top:9px">'
    + '<button type="button" onclick="_igVisualAddAsk()" style="padding:6px 12px;border-radius:8px;'
    + 'font-size:11.5px;font-weight:800;cursor:pointer;background:#f5f3ff;color:#6d28d9;border:1px solid #ddd6fe">'
    + '+ AI 에게 시안 하나 더 요청</button>'
    /* v2.3.992: 기획안을 고쳤을 때 쓰는 길. 위 버튼은 '하나 더', 이 버튼은 '전체 새로'. */
    + '<button type="button" onclick="_igVisualRequeue()" style="padding:6px 12px;border-radius:8px;'
    + 'font-size:11.5px;font-weight:800;cursor:pointer;background:#fff7ed;color:#c2410c;'
    + 'border:1px solid #fed7aa;margin-left:7px">🎨 고친 기획안으로 시안 전체 새로</button>'
    + '<div style="font-size:10.5px;color:#94a3b8;margin-top:5px">둘 다 올라온 시안을 지우지 않습니다 — 새로 만들어 더합니다</div>';
  const redo = (vj && vj.mode === 'redo' && (vj.status === 'queued' || vj.status === 'running')) ? vj : null;
  if (redo) {
    out += '<div style="margin-top:7px;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;'
      + 'padding:7px 10px;font-size:11px;color:#9a3412;line-height:1.6;max-width:560px">'
      + (redo.status === 'running' ? '⏳ <b>시안 전체를 새로 만드는 중</b>' : '🎨 <b>시안 전체 새로 요청</b>')
      + '<div style="color:#c2410c;margin-top:2px">' + _igEsc(String(redo.note || '')) + '</div>'
      + _igRefsHtml(redo.refs)
      + (redo.status === 'running' ? ''
        : ('<button type="button" onclick="_igVisualRedoCancel()" style="border:none;background:none;'
          + 'color:#9a3412;cursor:pointer;font-size:10px;padding:3px 0 0;text-decoration:underline">요청 취소</button>'))
      + '</div>';
  }
  adds.forEach(function (it) {
    out += '<div style="margin-top:7px;background:#f5f3ff;border:1px solid #ddd6fe;border-radius:8px;'
      + 'padding:7px 10px;font-size:11px;color:#5b21b6;line-height:1.6;max-width:560px">'
      + (vj.status === 'running' ? '⏳ <b>만드는 중</b>' : '➕ <b>새 시안 요청</b>')
      + '<div style="color:#6d28d9;margin-top:2px">' + _igEsc(String(it.note || '')) + '</div>'
      + _igRefsHtml(it.refs)
      + (vj.status === 'running' ? ''
        : ('<button type="button" onclick="_igVisualReviseCancel(\'' + _igEsc(it.mid) + '\')" style="border:none;background:none;'
          + 'color:#5b21b6;cursor:pointer;font-size:10px;padding:3px 0 0;text-decoration:underline">요청 취소</button>'))
      + '</div>';
  });
  return out + '</div>';
}

/* ── 📤 발행 예약 (v2.3.1012) ──────────────────────────────────────────
   '발행 대기' 에서 사람이 시각을 정하면 `scheduled` 가 되고, 그 시각에
   서버 워커가 igPublishQueue/Claim/Done 으로 집어 가 실제로 올린다.

   🚧 **지금은 인스타에 올릴 권한이 없다.** Content Publishing API 는
   `instagram_content_publish` 권한이 필요한데 앱 심사 + 비즈니스 인증을
   거쳐야 하고(수 주), igConfig.igUserId·fbPageId 도 비어 있다. 서버에 있는
   메타 토큰은 **광고 인사이트 읽기용**이라 이것과 다른 권한이다.
   → 토큰이 생기기 전까지는 예약 시각에 **알리기만** 하고(_igDueScan),
     사람이 [발행 완료로 표시] 를 누른다. 워커 계약은 미리 만들어 두었으므로
     토큰이 생기면 서버 쪽만 붙이면 되고 이 화면·데이터는 그대로다.

   ⚠ 시각은 **절대 시각(epoch ms)** 인 publishAtMs 로 비교한다. 서버는 UTC 라
     'YYYY-MM-DD HH:MM' 문자열만 두면 9시간 어긋난다. 보여 주는 문자열
     publishAt 은 사람이 읽기 위한 것이고, 판단은 늘 ms 로 한다. */
function _igPubJobOf(p) {
  const j = p && p.publishJob;
  return (j && typeof j === 'object') ? j : null;
}
function _igPubAtMs(p) {
  const n = Number(p && p.publishAtMs);
  return (isFinite(n) && n > 0) ? n : 0;
}
/* 'YYYY-MM-DDTHH:MM'(datetime-local, 로컬 시각) → epoch ms. 못 읽으면 0. */
function _igPubParse(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(v || '').trim());
  if (!m) return 0;
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], 0, 0).getTime();
  return isFinite(t) ? t : 0;
}
function _igPubFmt(ms) {
  if (!ms) return '';
  const d = new Date(ms), p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
/* datetime-local 입력칸에 넣을 값. 비어 있으면 '내일 오전 9시' 를 권한다. */
function _igPubInputVal(p) {
  const ms = _igPubAtMs(p);
  if (ms) return _igPubFmt(ms).replace(' ', 'T');
  const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
  return _igPubFmt(d.getTime()).replace(' ', 'T');
}

function _igPublishBoxHtml(d) {
  if (!d || !d.id) return '';
  const st = _igStatusKey(d);
  if (st !== 'ready' && st !== 'scheduled') return '';
  const nMedia = _igMediaOf(d).length;
  const job = _igPubJobOf(d) || {};
  const box = (bg, bd, inner) => '<div style="border:1px solid ' + bd + ';background:' + bg
    + ';border-radius:11px;padding:12px 13px;margin-bottom:13px">' + inner + '</div>';

  if (st === 'scheduled') {
    const running = job.status === 'running';
    const err = job.status === 'error' ? String(job.error || '') : '';
    return box('#eef2ff', '#c7d2fe',
      '<div style="font-size:11.5px;font-weight:800;color:#3730a3;margin-bottom:6px">🗓 발행 예약됨</div>'
      + '<div style="font-size:14px;font-weight:800;color:#1e1b4b">' + _igEsc(_igPubFmt(_igPubAtMs(d)) || d.publishAt || '') + '</div>'
      + (running
          ? '<div style="font-size:11.5px;color:#4338ca;margin-top:5px">⏳ <b>지금 올리는 중</b>입니다 — 끝날 때까지 기다려 주세요.</div>'
          : (err
              ? '<div style="font-size:11.5px;color:#b91c1c;margin-top:5px">⚠️ 발행 실패: ' + _igEsc(err) + '</div>'
              : '<div style="font-size:11.5px;color:#4338ca;line-height:1.65;margin-top:5px">'
                + '그 시각이 되면 알려 드립니다. <b>자동 발행은 아직 켜져 있지 않습니다</b> — '
                + '인스타 발행 권한(심사 필요)이 나오면 이 예약 그대로 자동으로 올라갑니다.</div>'))
      + (running ? '' : ('<div style="margin-top:9px;display:flex;gap:7px;flex-wrap:wrap">'
        + '<button type="button" onclick="_igScheduleCancel()" style="background:#fff;border:1px solid #c7d2fe;color:#4338ca;'
        + 'padding:6px 13px;border-radius:7px;font-size:11.5px;font-weight:700;cursor:pointer">예약 취소</button>'
        + '</div>')));
  }

  // st === 'ready'
  return box('#f0fdfa', '#99f6e4',
    '<div style="font-size:11.5px;font-weight:800;color:#0f766e;margin-bottom:7px">📤 발행 예약</div>'
    + (nMedia
        ? ('<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
          + '<input id="ig-pub-at" type="datetime-local" value="' + _igEsc(_igPubInputVal(d)) + '"'
          + ' style="padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:12.5px;font-family:inherit">'
          + '<button type="button" onclick="_igSchedule()" style="background:#0f766e;color:#fff;border:none;'
          + 'padding:8px 15px;border-radius:8px;font-size:12.5px;font-weight:800;cursor:pointer">🗓 발행 예약</button>'
          + '</div>'
          + '<div style="font-size:11px;color:#64748b;line-height:1.65;margin-top:7px">'
          + '예약하면 그 시각에 알려 드립니다. <b>자동 발행 권한은 아직 신청 전</b>이라, '
          + '지금은 알림을 받고 [발행 완료로 표시] 를 눌러 주세요.</div>')
        : '<div style="font-size:11.5px;color:#b91c1c">시안이 한 장도 없습니다 — 올릴 것이 있어야 예약할 수 있습니다.</div>'));
}

/* 예약 걸기. 지난 시각·시안 0장은 막는다. */
async function _igSchedule() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) { alert('기획안을 먼저 저장해 주세요'); return; }
  const plan = _igPlanById(id);
  if (!_igMediaOf(plan).length) { alert('시안이 한 장도 없습니다 — 올릴 것이 있어야 예약할 수 있습니다.'); return; }
  const ms = _igPubParse(_igVal('ig-pub-at'));
  if (!ms) { alert('발행 시각을 골라 주세요'); return; }
  if (ms < Date.now() - 60 * 1000) { alert('이미 지난 시각입니다 — 앞으로의 시각을 골라 주세요.'); return; }
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const me = _igMe();
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    const oj = _igPubJobOf(cur);
    if (oj && oj.status === 'running') return arr;          // 올리는 중이면 손대지 않는다
    const log = Array.isArray(cur.log) ? cur.log.slice() : [];
    log.push({ to: 'scheduled', by: me, at: now, note: _igPubFmt(ms) + ' 에 발행' });
    arr[i] = Object.assign({}, cur, {
      status: 'scheduled', publishAt: _igPubFmt(ms), publishAtMs: ms,
      publishJob: { status: 'queued', at: now, by: me },
      log: log, updatedAt: now, updatedBy: me
    });
    return arr;
  });
  window._IG.plans = next;
  openIgPlan(id);
  showNotif('🗓 ' + _igPubFmt(ms) + ' 에 발행하도록 예약했습니다', 'success');
}

/* 예약 무르기 → '발행 대기' 로 되돌린다. 올리는 중이면 거절. */
async function _igScheduleCancel() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) return;
  if (!confirm('발행 예약을 취소할까요?\n기획안은 [발행 대기] 로 돌아갑니다.')) return;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const me = _igMe();
  let blocked = false;
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    const oj = _igPubJobOf(cur);
    if (oj && oj.status === 'running') { blocked = true; return arr; }
    const log = Array.isArray(cur.log) ? cur.log.slice() : [];
    log.push({ to: 'ready', by: me, at: now, note: '발행 예약 취소' });
    arr[i] = Object.assign({}, cur, {
      status: 'ready', publishAt: '', publishAtMs: 0,
      publishJob: Object.assign({}, oj || {}, { status: 'done', doneAt: now, cancelled: true }),
      log: log, updatedAt: now, updatedBy: me
    });
    return arr;
  });
  if (blocked) { alert('지금 올리는 중이라 취소할 수 없습니다.'); return; }
  window._IG.plans = next;
  openIgPlan(id);
  showNotif('발행 예약을 취소했습니다 — 발행 대기 로 되돌렸습니다', 'success');
}

/* ── 발행 워커 계약 ────────────────────────────────────────────────────
   시안 쪽(igVisualQueue/Claim/Release)과 같은 모양이다. 전부 트랜잭션이고 멱등.
   집어 갈 수 있는지는 **_igPublishTakeable 한 곳**에서만 판단한다 —
   Queue 와 Claim 이 다른 조건을 보면 목록엔 뜨는데 잠기지 않아 매번 집었다 놨다 한다
   (시안 쪽에서 실제로 겪은 사고다). */
function _igPublishTakeable(p, nowMs) {
  if (!p) return false;
  if (_igStatusKey(p) !== 'scheduled') return false;
  const j = _igPubJobOf(p);
  if (!j || j.status !== 'queued') return false;
  const at = _igPubAtMs(p);
  if (!at || at > (nowMs || Date.now())) return false;      // 아직 때가 아니다
  return !!_igMediaOf(p).length;                            // 올릴 것이 있어야 한다
}
function igPublishQueue() {
  const now = Date.now();
  return (window._IG.plans || []).filter(function (p) { return _igPublishTakeable(p, now); })
    .map(function (p) {
      return {
        id: String(p.id), title: p.title || '', product: p.product || '',
        format: p.format || p.mediaType || '', publishAt: p.publishAt || '', publishAtMs: _igPubAtMs(p),
        hook: p.hook || '', caption: p.caption || '', hashtags: p.hashtags || '',
        media: _igMediaOf(p).map(function (m) {
          return { id: m.id, name: m.name || '', kind: m.kind || 'image', url: m.url || '' };
        })
      };
    });
}
async function igPublishClaim(id) {
  let brief = null;
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    if (!_igPublishTakeable(cur, Date.now())) return arr;   // 이미 누가 집었거나 때가 아니다
    const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
    arr[i] = Object.assign({}, cur, {
      publishJob: Object.assign({}, _igPubJobOf(cur) || {}, { status: 'running', claimedAt: now })
    });
    brief = { id: String(cur.id), title: cur.title || '', hook: cur.hook || '',
              caption: cur.caption || '', hashtags: cur.hashtags || '',
              format: cur.format || cur.mediaType || '',
              media: _igMediaOf(cur).map(function (m) {
                return { id: m.id, name: m.name || '', kind: m.kind || 'image', url: m.url || '' };
              }) };
    return arr;
  });
  window._IG.plans = next;
  return brief;
}
/* 실제로 올라갔다 → 발행됨. res = {igMediaId, permalink} */
async function igPublishDone(id, res) {
  const r = res || {};
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    if (_igStatusKey(cur) === 'published') return arr;      // 멱등
    const log = Array.isArray(cur.log) ? cur.log.slice() : [];
    log.push({ to: 'published', by: r.by || '자동 발행', at: now,
               note: r.permalink ? String(r.permalink) : '' });
    arr[i] = Object.assign({}, cur, {
      status: 'published',
      publishJob: Object.assign({}, _igPubJobOf(cur) || {}, {
        status: 'done', doneAt: now,
        igMediaId: r.igMediaId || '', permalink: r.permalink || ''
      }),
      log: log, updatedAt: now, updatedBy: r.by || '자동 발행'
    });
    return arr;
  });
  window._IG.plans = next;
  _igPaintBody();
  return true;
}
/* 실패 → 다시 대기(재시도) 또는 error(사람에게). */
async function igPublishRelease(id, err) {
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    const j = _igPubJobOf(cur);
    if (!j || j.status !== 'running') return arr;
    arr[i] = Object.assign({}, cur, {
      publishJob: Object.assign({}, j, err
        ? { status: 'error', error: String(err), erroredAt: now }
        : { status: 'queued', claimedAt: '' })
    });
    return arr;
  });
  window._IG.plans = next;
  return true;
}

/* ── 예약 시각이 지났는데 아직 안 올라간 건을 알린다 (v2.3.1012) ───────
   자동 발행이 붙기 전까지의 다리다. 목록을 열 때 한 번 돈다.
   ⚠ 한 건당 한 번만 알린다(publishJob.notifiedAt). 매번 알리면 ERP 를 열 때마다
     같은 알림이 쌓인다. 서버 푸시(`_pushEnqueue`)는 index.html 의 함수라
     없을 수도 있으니 맨 식별자 + try 로 가드한다(window.DB 사고와 같은 이유). */
async function _igDueScan() {
  try {
    if (typeof canWrite === 'function' && !canWrite()) return 0;
  } catch (_) { return 0; }
  const now = Date.now();
  const due = (window._IG.plans || []).filter(function (p) {
    if (_igStatusKey(p) !== 'scheduled') return false;
    const j = _igPubJobOf(p);
    if (!j || j.status !== 'queued') return false;
    const at = _igPubAtMs(p);
    return !!at && at <= now && !j.notifiedAt;
  }).slice(0, 5);
  if (!due.length) return 0;
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  for (const p of due) {
    const next = await _igMutateArr('igPlans', (arr) => {
      const i = arr.findIndex(x => x && String(x.id) === String(p.id));
      if (i < 0) return arr;
      const cur = arr[i], j = _igPubJobOf(cur);
      if (!j || j.status !== 'queued' || j.notifiedAt) return arr;   // 멱등
      arr[i] = Object.assign({}, cur, {
        publishJob: Object.assign({}, j, { notifiedAt: stamp })
      });
      return arr;
    });
    window._IG.plans = next;
    try {
      if (typeof _pushEnqueue === 'function') {
        await _pushEnqueue('etc', '📤 인스타 발행 시간입니다',
          (p.title || '기획안') + ' · ' + (p.publishAt || '') + ' 예약', 'igauto');
      }
    } catch (e) { console.warn('[IG] 발행 알림', e); }
  }
  try { showNotif('📤 발행 시각이 된 기획안이 ' + due.length + '건 있습니다', 'warning'); } catch (_) {}
  return due.length;
}

function _igMediaSectionHtml(d) {
  const isNew = !d || !d.id;
  const dz = 'border:1.5px dashed #cbd5e1;border-radius:10px;padding:10px 12px;background:#f8fafc;transition:border-color .12s,background .12s';
  return '<div style="border-top:1px solid #f1f5f9;margin:14px 0 12px;padding-top:12px">'
    + '<div style="font-size:12px;font-weight:800;color:#be185d;margin-bottom:9px">🎨 시안 (이미지 · 영상)'
    + '<span style="color:#94a3b8;font-weight:500;font-size:11px"> · 2차 검수에 이 파일이 올라갑니다</span></div>'
    + (isNew
      ? '<div style="font-size:11.5px;color:#94a3b8">기획안을 먼저 [💾 저장] 하면 시안을 올릴 수 있습니다.</div>'
      : ('<div data-dropzone="_igMediaDrop" style="' + dz + '">'
        + '<input type="file" id="ig-media-input" accept="image/*,video/*" multiple onchange="_igMediaDrop(this)" style="font-size:12px">'
        + '<div style="font-size:11px;color:#94a3b8;margin-top:6px;text-align:center;pointer-events:none">여기로 끌어다 놓아도 됩니다 · 한 파일 20MB · 최대 ' + IG_MEDIA_MAX_N + '장</div>'
        + '</div>'
        + '<div id="ig-media-box" style="margin-top:9px">' + _igMediaListHtml(d) + '</div>'
        + _igVisualAddHtml(d)))
    + _igVisualJobHtml(d)
    + '</div>';
}

/* ─────────────────────────────────────────────────────────────
   🎨 AI 시안 자동 제작 (v2.3.983)

   사람이 1차 승인(approved)하면 `plan.visualJob = {status:'queued'}` 가 붙는다.
   실제 제작은 **별도 Claude 세션**(스케줄 작업 `ig-visual-auto`)이 한다 —
   힉스필드·탑뷰는 MCP 커넥터라 서버 cron 이 부를 수 없고, 광고 이미지도
   `/ad-image` 가 볼트 실사로 만든다. 그래서 '슬랙 광고 이미지 자동 처리' 와 같은 구조다.

   에이전트가 쓰는 창구는 아래 셋뿐이다(전부 트랜잭션·멱등):
     igVisualQueue()            → 만들 것 목록 (읽기)
     igVisualClaim(id)          → queued → running, 브리프를 돌려준다 (없으면 null)
     igVisualRelease(id, err)   → running → queued(또는 error). 실패했을 때 되돌린다
   올리기는 기존 길 그대로다 — 시안 파일칸(`ig-media-input`)에 파일을 넣으면
   `_igMediaDrop` 이 Storage 업로드 + 기획안 기록까지 한다. 끝나면 [🎨 시안 검수 요청].
   ⚠ 에이전트가 기획안을 통째로 덮어쓰지 못하게 **상태 전이는 ERP 함수로만** 한다.
   ───────────────────────────────────────────────────────────── */

function _igVisualJobOf(p) { return (p && p.visualJob && typeof p.visualJob === 'object') ? p.visualJob : null; }

/* 시안 칸 위에 뜨는 진행 띠 — 사람이 '왜 아직 비어 있나' 를 알 수 있어야 한다. */
function _igVisualJobHtml(d) {
  const vj = _igVisualJobOf(d);
  if (!vj || !d || !d.id) return '';
  /* v2.3.984: 수정 요청(mode='revise')은 **시안이 이미 있을 때** 걸리는 것이라 가리면 안 된다. */
  const isRev = vj.mode === 'revise';
  if (_igMediaOf(d).length && vj.status !== 'running' && !isRev) return '';
  const box = (bg, bd, fg, html) => '<div style="margin-top:9px;background:' + bg + ';border:1px solid ' + bd
    + ';border-radius:9px;padding:9px 12px;font-size:11.5px;color:' + fg + ';line-height:1.7">' + html + '</div>';
  if (vj.status === 'queued' && isRev) {
    /* v2.3.985: 지시 내용은 **칸마다** 붙으니 여기서 또 적지 않는다(두 번 읽게 된다). */
    const its = Array.isArray(vj.items) ? vj.items : [];
    const nf = its.filter(function (it) { return (it.kind || 'fix') === 'fix'; }).length;
    const na = its.length - nf;
    return box('#fffbeb', '#fde68a', '#92400e',
      '✏️ <b>AI 시안 작업 대기</b> · '
      + [nf ? ('수정 ' + nf + '컷') : '', na ? ('새 시안 ' + na + '개') : ''].filter(Boolean).join(' · ')
      + '<br><span style="color:#b45309">기존 시안은 지우지 않고 <b>새 버전을 덧붙입니다</b>. 보통 15분 이내.</span>');
  }
  if (vj.status === 'queued') {
    return box('#faf5ff', '#e9d5ff', '#6b21a8',
      '🎨 <b>AI 시안 제작 대기</b> — 시안 작업이 이 기획안을 곧 집어 갑니다.<br>'
      + '<span style="color:#9333ea">직접 올리셔도 됩니다. 올리면 자동 제작은 건너뜁니다.</span>');
  }
  if (vj.status === 'running') {
    return box('#eff6ff', '#bfdbfe', '#1e40af',
      (isRev ? '⏳ <b>AI 가 시안을 고치고 있습니다</b>' : '⏳ <b>AI 가 시안을 만들고 있습니다</b>') + (vj.by ? (' · ' + _igEsc(vj.by)) : '')
      + (vj.at ? ('<span style="color:#94a3b8"> · ' + _igEsc(vj.at) + '</span>') : ''));
  }
  if (vj.status === 'error') {
    return box('#fef2f2', '#fecaca', '#b91c1c',
      '⚠️ <b>AI 시안 제작 실패</b>' + (vj.error ? (' — ' + _igEsc(String(vj.error).slice(0, 160))) : '')
      + '<br>아래에서 직접 올리시거나 <b>[🎨 AI 시안 다시 요청]</b> 을 눌러 주세요.');
  }
  return '';
}

/* 사람이 다시 걸고 싶을 때 (실패했거나, 올린 시안이 마음에 안 들 때) */
/* v2.3.992: [🎨 시안 전체 새로] — 기획안(후킹 문구·캡션·비주얼)을 고친 뒤 **시안을 처음부터
   다시** 받는 길. 그때까지 이 버튼은 `visualJob={status:'queued'}` 만 적었는데, mode 가 없어
   `_igVisualTakeable` 의 마지막 줄(`approved && 시안 0장`)로 떨어졌다. 시안이 한 장이라도
   올라와 있으면 로봇이 건너뛰어, "다시 걸었습니다" 라고 떠도 **아무 일도 일어나지 않았다**
   (2026-12-11 확인). mode='redo' 를 두어 시안이 있어도 집어 가게 한다.
   ⚠ 기존 시안은 **지우지 않는다** — 새로 만들어 덧붙인다. 옛 컷은 사람이 [빼기] 로 뺀다. */
async function _igVisualRequeue() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) { alert('기획안을 먼저 저장해 주세요'); return; }
  const p = _igPlanById(id);
  const cvj = _igVisualJobOf(p);
  if (cvj && cvj.status === 'running') {
    alert('지금 AI 가 시안을 만들고 있습니다.\n끝난 뒤에 다시 요청해 주세요.');
    return;
  }
  const got = await _igReqModal({
    planId: id,
    title: '🎨 시안 전체 새로 요청',
    head: '올라온 시안은 <b>그대로 두고</b>, 고친 기획안으로 시안을 <b>처음부터 다시</b> 만듭니다.<br>'
      + '<span style="color:#b45309">※ 고친 내용이 반영되려면 먼저 <b>[💾 저장]</b> 을 누르셔야 합니다 — '
      + '요청은 저장된 기획안만 읽습니다.</span>',
    placeholder: '어떤 방향으로 만들까요?',
    example: '예) 고친 캡션 톤에 맞춰 차분하게 / 인물 대신 제형 위주로 / 붙인 레퍼런스 구도로',
    initial: '고친 기획안(후킹 문구·캡션)에 맞춰 시안을 새로 만들어 주세요.',
    okLabel: '새로 요청하기'
  });
  if (!got) return;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const me = _igMe();
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const old = _igVisualJobOf(arr[i]);
    if (old && old.status === 'running') return arr;          // 그 사이에 집어 갔으면 둔다
    const log = Array.isArray(arr[i].log) ? arr[i].log.slice() : [];
    log.push({ to: '🎨 시안 전체 새로', by: me, at: now, note: got.note
                 + (got.refs.length ? (' (참고 ' + got.refs.length + '개)') : '') });
    arr[i] = Object.assign({}, arr[i], {
      visualJob: { status: 'queued', mode: 'redo', at: now, by: me,
                   note: got.note, refs: got.refs },
      log: log
    });
    return arr;
  });
  window._IG.plans = next;
  openIgPlan(id);
  showNotif('🎨 고친 기획안으로 시안을 새로 요청했습니다 — 보통 15분 이내', 'success');
}

/* 아직 아무도 집어 가지 않았을 때만 거둬들인다. */
async function _igVisualRedoCancel() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) return;
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const old = _igVisualJobOf(arr[i]);
    if (!old || old.mode !== 'redo' || old.status !== 'queued') return arr;
    const c = Object.assign({}, arr[i]); delete c.visualJob;
    arr[i] = c;
    return arr;
  });
  window._IG.plans = next;
  openIgPlan(id);
  showNotif('요청을 취소했습니다', 'success');
}

/* v2.3.984: 올라온 시안을 **그 컷만 콕 집어** 고쳐 달라고 거는 길.
   사람이 2차 검수에서 '이건 이렇게' 를 적으면 작업표에 담기고, 시안 작업이 집어 간다.
   ⚠ 기존 시안은 **지우지 않는다** — 에이전트가 새 버전을 덧붙인다(사용자 지시: 이전 버전은
     덮어쓰거나 지우지 않는다). 마음에 안 드는 옛 컷은 사람이 [빼기] 로 뺀다.
   ⚠ 지시는 **가리킨 컷에만** 적용한다. 다른 컷까지 다시 만들지 않는다.
   ⚠ 이미 돌고 있으면(running) 걸지 않는다 — 올라오는 중인 파일과 엉킨다. */
/* ───────── v2.3.989: 요청에 '참고 이미지·영상' 을 붙인다 ─────────
   그때까지 수정 요청은 브라우저 기본 prompt() 라 **글자만** 받을 수 있었다.
   사람이 레퍼런스나 제품 사진을 보여 주며 고쳐 달라고 할 길이 없었다(2026-12-11 지시).
   그래서 전용 입력창을 만들고, 붙인 파일은 시안과 같은 Storage 에 올려 요청에 매단다. */
const IG_REF_MAX_N = 4;                     // 한 요청에 참고 4개까지

function _igRefsHtml(refs) {
  if (!Array.isArray(refs) || !refs.length) return '';
  const box = 'width:46px;height:46px;border-radius:6px;object-fit:cover;display:block;background:#fff;border:1px solid rgba(0,0,0,.08)';
  const _lbg = _igLbGroup('refs');   // v2.3.1013: 이 참고 묶음만의 이름
  return '<div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:5px">'
    + refs.map(function (r) {
      const inner = r.kind === 'video'
        ? '<video src="' + _igEsc(r.url) + '" style="' + box + '" muted playsinline preload="metadata"></video>'
        : '<img src="' + _igEsc(r.url) + '" style="' + box + '" loading="lazy" alt="">';
      return '<a' + _igLbAttr(_lbg, r) + ' title="'
        + _igEsc(r.name || '참고') + '" style="text-decoration:none">' + inner + '</a>';
    }).join('') + '</div>';
}

/* 참고 파일을 Storage 에 올린다. 시안(media)과 **다른 경로**(ref/)라 섞이지 않는다. */
async function _igRefUpload(planId, file) {
  const safe = String(file.name || 'ref').replace(/[^\w.\-가-힣]+/g, '_').slice(-60);
  const path = 'ig/' + planId + '/ref/' + Date.now().toString(36)
    + Math.floor(Math.random() * 1296).toString(36) + '-' + safe;
  let url;
  if (typeof window._storageUploadFile === 'function') {
    url = await window._storageUploadFile(path, file);
  } else {
    const dataUrl = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result); r.onerror = () => rej(new Error('파일을 읽지 못했습니다: ' + file.name));
      r.readAsDataURL(file);
    });
    url = await window._storageUploadDataUrl(path, dataUrl, file.type || undefined);
  }
  if (!url) throw new Error('업로드가 끝나고도 주소를 받지 못했습니다: ' + file.name);
  return {
    id: 'r' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36),
    name: file.name || safe, kind: _igMediaKind(file.type), url: url,
    storagePath: path, size: file.size || 0
  };
}

/* 요청 입력창. resolve({note, refs}) 또는 resolve(null)(취소). */
function _igReqModal(o) {
  return new Promise(function (resolve) {
    const refs = Array.isArray(o.initialRefs) ? o.initialRefs.slice() : [];
    let busy = 0, done = false;

    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:100000;'
      + 'display:flex;align-items:center;justify-content:center;padding:18px';
    const card = document.createElement('div');
    card.style.cssText = 'background:#fff;border-radius:14px;max-width:560px;width:100%;max-height:88vh;'
      + 'overflow:auto;padding:18px 20px;box-shadow:0 18px 50px rgba(0,0,0,.3)';
    wrap.appendChild(card);

    const h = document.createElement('div');
    h.style.cssText = 'font-size:14px;font-weight:800;color:#5b21b6;margin-bottom:8px';
    h.textContent = o.title || '요청';
    card.appendChild(h);

    const head = document.createElement('div');
    head.style.cssText = 'font-size:12px;color:#475569;line-height:1.65;margin-bottom:12px';
    head.innerHTML = o.head || '';
    card.appendChild(head);

    const ta = document.createElement('textarea');
    ta.value = o.initial || '';
    ta.placeholder = o.placeholder || '';
    ta.rows = 4;
    ta.style.cssText = 'width:100%;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:9px;'
      + 'padding:9px 11px;font-size:13px;line-height:1.6;font-family:inherit;resize:vertical';
    card.appendChild(ta);

    if (o.example) {
      const ex = document.createElement('div');
      ex.style.cssText = 'font-size:11px;color:#94a3b8;margin-top:5px';
      ex.textContent = o.example;
      card.appendChild(ex);
    }

    const lab = document.createElement('div');
    lab.style.cssText = 'font-size:12px;font-weight:700;color:#334155;margin:14px 0 6px';
    lab.textContent = '📎 참고 이미지·영상 (선택 · 최대 ' + IG_REF_MAX_N + '개)';
    card.appendChild(lab);

    const drop = document.createElement('div');
    drop.style.cssText = 'border:1.5px dashed #c4b5fd;border-radius:10px;background:#faf5ff;'
      + 'padding:12px;text-align:center;font-size:11.5px;color:#7c3aed;cursor:pointer';
    drop.textContent = '여기를 눌러 고르거나, 파일을 끌어다 놓으세요';
    card.appendChild(drop);

    const fin = document.createElement('input');
    fin.type = 'file'; fin.accept = 'image/*,video/*'; fin.multiple = true;
    fin.style.display = 'none';
    card.appendChild(fin);

    const strip = document.createElement('div');
    strip.style.cssText = 'display:flex;gap:7px;flex-wrap:wrap;margin-top:9px';
    card.appendChild(strip);

    const foot = document.createElement('div');
    foot.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:16px';
    const bCancel = document.createElement('button');
    bCancel.type = 'button'; bCancel.textContent = '취소';
    bCancel.style.cssText = 'padding:8px 16px;border-radius:8px;border:1px solid #cbd5e1;'
      + 'background:#fff;color:#475569;font-size:12.5px;cursor:pointer';
    const bOk = document.createElement('button');
    bOk.type = 'button'; bOk.textContent = o.okLabel || '요청하기';
    bOk.style.cssText = 'padding:8px 18px;border-radius:8px;border:none;background:#7c3aed;'
      + 'color:#fff;font-size:12.5px;font-weight:800;cursor:pointer';
    foot.appendChild(bCancel); foot.appendChild(bOk);
    card.appendChild(foot);

    function paint() {
      strip.innerHTML = '';
      refs.forEach(function (r) {
        const cell = document.createElement('div');
        cell.style.cssText = 'position:relative;width:64px';
        const box = 'width:64px;height:64px;border-radius:8px;object-fit:cover;display:block;'
          + 'background:#f1f5f9;border:1px solid #e2e8f0';
        if (r.uploading) {
          cell.innerHTML = '<div style="' + box + ';display:flex;align-items:center;justify-content:center;'
            + 'font-size:10px;color:#7c3aed">올리는 중</div>';
        } else {
          cell.innerHTML = (r.kind === 'video'
            ? '<video src="' + _igEsc(r.url) + '" style="' + box + '" muted playsinline preload="metadata"></video>'
            : '<img src="' + _igEsc(r.url) + '" style="' + box + '" alt="">');
          const x = document.createElement('button');
          x.type = 'button'; x.textContent = '✕';
          x.title = '이 참고 파일을 뺍니다';
          x.style.cssText = 'position:absolute;top:-6px;right:-6px;width:20px;height:20px;border-radius:50%;'
            + 'border:none;background:#1e293b;color:#fff;font-size:10px;cursor:pointer;line-height:1';
          x.onclick = function () {
            const i = refs.indexOf(r); if (i >= 0) refs.splice(i, 1); paint();
          };
          cell.appendChild(x);
        }
        const nm = document.createElement('div');
        nm.style.cssText = 'font-size:9px;color:#94a3b8;margin-top:2px;white-space:nowrap;'
          + 'overflow:hidden;text-overflow:ellipsis';
        nm.textContent = r.name || '';
        cell.appendChild(nm);
        strip.appendChild(cell);
      });
      drop.style.display = refs.length >= IG_REF_MAX_N ? 'none' : '';
      bOk.disabled = busy > 0;
      bOk.style.opacity = busy > 0 ? '.5' : '1';
      bOk.textContent = busy > 0 ? ('올리는 중 ' + busy + '개') : (o.okLabel || '요청하기');
    }

    async function take(files) {
      const list = Array.from(files || []);
      for (let i = 0; i < list.length; i++) {
        if (refs.length >= IG_REF_MAX_N) { alert('참고 파일은 ' + IG_REF_MAX_N + '개까지입니다.'); break; }
        const f = list[i];
        if (f.size > IG_MEDIA_MAX) { alert('한 파일당 20MB까지입니다: ' + f.name); continue; }
        const ph = { uploading: true, name: f.name, kind: _igMediaKind(f.type) };
        refs.push(ph); busy++; paint();
        try {
          const r = await _igRefUpload(o.planId, f);
          const at = refs.indexOf(ph); if (at >= 0) refs[at] = r;
        } catch (e) {
          const at = refs.indexOf(ph); if (at >= 0) refs.splice(at, 1);
          alert('참고 파일을 올리지 못했습니다:\n' + ((e && e.message) || e));
        } finally { busy--; paint(); }
      }
    }

    drop.onclick = function () { fin.click(); };
    fin.onchange = function () { take(fin.files); try { fin.value = ''; } catch (_) {} };
    drop.ondragover = function (e) { e.preventDefault(); drop.style.background = '#f3e8ff'; };
    drop.ondragleave = function () { drop.style.background = '#faf5ff'; };
    drop.ondrop = function (e) {
      e.preventDefault(); drop.style.background = '#faf5ff';
      take(e.dataTransfer && e.dataTransfer.files);
    };

    function close(v) {
      if (done) return; done = true;
      try { document.removeEventListener('keydown', onKey, true); } catch (_) {}
      try { wrap.remove(); } catch (_) {}
      resolve(v);
    }
    function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(null); } }

    bCancel.onclick = function () { close(null); };
    bOk.onclick = function () {
      if (busy > 0) return;
      const note = String(ta.value || '').trim();
      if (!note) { alert('어떻게 고칠지 적어 주세요'); ta.focus(); return; }
      close({ note: note, refs: refs.filter(function (r) { return !r.uploading && r.url; }) });
    };
    /* v2.3.991: 위와 같은 이유 — 적다가 드래그했다고 요청 창이 닫히면 안 된다. */
    let _wrapDown = false;
    wrap.addEventListener('mousedown', function (e) { _wrapDown = (e.target === wrap); });
    wrap.onclick = function (e) { if (e.target === wrap && _wrapDown) close(null); };
    document.addEventListener('keydown', onKey, true);

    document.body.appendChild(wrap);
    paint();
    setTimeout(function () { try { ta.focus(); } catch (_) {} }, 30);
  });
}

async function _igVisualReviseAsk(mid) {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) { alert('기획안을 먼저 저장해 주세요'); return; }
  const plan = _igPlanById(id);
  const m = _igMediaOf(plan).filter(function (x) { return String(x.id) === String(mid); })[0];
  if (!m) { alert('그 시안을 찾지 못했습니다 — 새로고침 후 다시 시도해 주세요'); return; }
  const cvj = _igVisualJobOf(plan);
  if (cvj && cvj.status === 'running') {
    alert('지금 AI 가 이 기획안의 시안을 만들고 있습니다.' + '\n' + '끝난 뒤에 다시 요청해 주세요.'); return;
  }
  /* v2.3.1012: 발행이 올라가는 중이면 시안을 바꾸지 않는다 — 올라가는 파일과 엉킨다. */
  const _cpj = _igPubJobOf(plan);
  if (_cpj && _cpj.status === 'running') {
    alert('지금 이 기획안을 발행하는 중입니다.' + '\n' + '끝난 뒤에 다시 요청해 주세요.'); return;
  }
  const prev = (cvj && cvj.mode === 'revise' && Array.isArray(cvj.items))
    ? (cvj.items.filter(function (it) { return String(it.mid) === String(mid); })[0] || null) : null;
  const got = await _igReqModal({
    planId: id,
    title: '✏️ 시안 수정 요청',
    head: '<b>[' + _igEsc(m.name || '시안') + ']</b> 이 컷을 고칩니다.<br>'
      + '이 컷에 있던 <b>인물·배경·구도는 그대로 두고</b>, 적어 주신 것만 바꿉니다.<br>'
      + '<span style="color:#94a3b8">※ 전혀 다른 시안을 하나 더 원하시면 취소하고 '
      + '[+ AI 에게 시안 하나 더 요청] 을 눌러 주세요.</span>',
    placeholder: '어떻게 고칠까요?',
    example: '예) 글씨를 더 크게 / 배경을 밝게 / 제형 영상을 덧붙여서 / 붙인 레퍼런스 분위기로',
    initial: prev ? prev.note : '',
    initialRefs: prev ? prev.refs : []
  });
  if (!got) return;
  const note = got.note;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const me = _igMe();
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    const old = _igVisualJobOf(cur);
    if (old && old.status === 'running') return arr;            // 그 사이에 집어 갔으면 둔다
    /* v2.3.990: 끝난 작업표(done/error)의 항목을 물려받지 않는다.
       그때까지는 status 를 보지 않고 items 를 그대로 이어 붙여, 새 요청을 하나 걸면
       **이미 끝낸 요청까지 다시 queued 로 되살아났다**. 시안을 두 번 만들게 된다.
       아직 아무도 집어 가지 않은 queued 일 때만 이어 붙인다. */
    const keep = !!(old && old.mode === 'revise' && old.status === 'queued' && Array.isArray(old.items));
    const items = keep
      ? old.items.filter(function (it) { return String(it.mid) !== String(mid); }) : [];
    items.push({ kind: 'fix', mid: String(mid), name: m.name || '', note: String(note).trim(),
                 refs: got.refs });
    const log = Array.isArray(cur.log) ? cur.log.slice() : [];
    log.push({ to: '✏️ 시안 수정 요청', by: me, at: now,
               note: (m.name || '') + ' — ' + String(note).trim()
                 + (got.refs.length ? (' (참고 ' + got.refs.length + '개)') : '') });
    const patch = { visualJob: { status: 'queued', mode: 'revise', at: now, by: me, items: items },
                    log: log, updatedAt: now, updatedBy: me };
    /* v2.3.1012: 2차 승인 뒤(발행 대기·발행 예약됨)에 고쳐 달라고 하면 **'시안 검수 대기'
       로 되돌리고 발행 예약을 푼다.** 고치는 중인 시안이 예약 시각에 그대로 올라가면
       안 된다. 올리는 중(running)이면 위에서 이미 막혀 여기까지 오지 않는다. */
    const _st = _igStatusKey(cur);
    if (_st === 'ready' || _st === 'scheduled') {
      patch.status = 'visual';
      log.push({ to: 'visual', by: me, at: now, note: '시안 수정 요청으로 되돌림' });
      if (_st === 'scheduled') {
        patch.publishAt = ''; patch.publishAtMs = 0;
        patch.publishJob = Object.assign({}, _igPubJobOf(cur) || {},
          { status: 'done', doneAt: now, cancelled: true });
        log.push({ to: 'ready', by: me, at: now, note: '발행 예약 해제 (시안 수정)' });
      }
    }
    arr[i] = Object.assign({}, cur, patch);
    return arr;
  });
  window._IG.plans = next;
  openIgPlan(id);
  showNotif('✏️ 이 컷의 수정을 AI 에게 요청했습니다 — 보통 15분 이내', 'success');
}

/* v2.3.987: 올라온 시안은 **그대로 두고** 새 시안을 하나 더 만들어 달라고 거는 길. */
async function _igVisualAddAsk() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) { alert('기획안을 먼저 저장해 주세요'); return; }
  const cvj = _igVisualJobOf(_igPlanById(id));
  if (cvj && cvj.status === 'running') {
    alert('지금 AI 가 이 기획안의 시안을 만들고 있습니다.' + '\n' + '끝난 뒤에 다시 요청해 주세요.'); return;
  }
  const got = await _igReqModal({
    planId: id,
    title: '➕ 새 시안 요청',
    head: '올라온 시안은 <b>그대로 두고</b>, 새 시안을 하나 더 만듭니다.',
    placeholder: '어떤 시안을 원하시나요?',
    example: '예) 제형만 보여 주는 영상 / 약국 매대 배경 컷 / 성분 강조 컷 / 붙인 레퍼런스 같은 구도로'
  });
  if (!got) return;
  const note = got.note;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const me = _igMe();
  const key = 'add' + Date.now().toString(36);
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    const old = _igVisualJobOf(cur);
    if (old && old.status === 'running') return arr;
    /* v2.3.990: 끝난 작업표(done/error)의 항목을 물려받지 않는다.
       그때까지는 status 를 보지 않고 items 를 그대로 이어 붙여, 새 요청을 하나 걸면
       **이미 끝낸 요청까지 다시 queued 로 되살아났다**. 시안을 두 번 만들게 된다.
       아직 아무도 집어 가지 않은 queued 일 때만 이어 붙인다. */
    const keep = !!(old && old.mode === 'revise' && old.status === 'queued' && Array.isArray(old.items));
    const items = keep ? old.items.slice() : [];
    items.push({ kind: 'add', mid: key, name: '', note: String(note).trim(), refs: got.refs });
    const log = Array.isArray(cur.log) ? cur.log.slice() : [];
    log.push({ to: '➕ 새 시안 요청', by: me, at: now, note: String(note).trim()
                 + (got.refs.length ? (' (참고 ' + got.refs.length + '개)') : '') });
    arr[i] = Object.assign({}, cur, {
      visualJob: { status: 'queued', mode: 'revise', at: now, by: me, items: items },
      log: log, updatedAt: now, updatedBy: me
    });
    return arr;
  });
  window._IG.plans = next;
  openIgPlan(id);
  showNotif('➕ 새 시안을 AI 에게 요청했습니다 — 보통 15분 이내', 'success');
}

/* v2.3.985: 걸어 둔 수정 요청을 무른다. 이미 돌고 있으면(running) 무르지 않는다 —
   올라오는 중인 파일과 엉키고, 에이전트가 끝에 [시안 검수 요청] 으로 스스로 닫는다. */
async function _igVisualReviseCancel(mid) {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (!id) return;
  const vj = _igVisualJobOf(_igPlanById(id));
  if (vj && vj.status === 'running') { alert('이미 AI 가 고치고 있습니다 — 끝날 때까지 기다려 주세요.'); return; }
  if (!confirm('이 컷의 수정 요청을 취소할까요?')) return;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const me = _igMe();
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    const old = _igVisualJobOf(cur);
    if (!old || old.mode !== 'revise' || old.status === 'running') return arr;
    const items = (Array.isArray(old.items) ? old.items : [])
      .filter(function (it) { return String(it.mid) !== String(mid); });
    const log = Array.isArray(cur.log) ? cur.log.slice() : [];
    log.push({ to: '✏️ 시안 수정 요청 취소', by: me, at: now, note: '' });
    /* 남은 지시가 없으면 작업표를 닫는다 — queued 인 채 두면 빈 일감을 집으려 든다. */
    arr[i] = Object.assign({}, cur, {
      visualJob: items.length
        ? Object.assign({}, old, { items: items, at: now, by: me })
        : { status: 'done', mode: 'revise', at: old.at || now, by: me, items: [], doneAt: now },
      log: log, updatedAt: now, updatedBy: me
    });
    return arr;
  });
  window._IG.plans = next;
  openIgPlan(id);
  showNotif('수정 요청을 취소했습니다', 'success');
}

/* 집어 갈 수 있는가 — 두 가지다. 목록과 잠금이 **같은 조건**을 봐야 한다.
   ① 신규: 승인됐고, 시안이 없고, 작업표가 queued
   ② 수정(v2.3.984): 작업표가 queued + mode='revise' + 고칠 컷이 적혀 있다.
      이때는 **시안이 이미 있어도** 집는다 — 그게 고칠 대상이다. */
function _igVisualTakeable(p) {
  if (!p) return false;
  const vj = _igVisualJobOf(p);
  if (!vj || vj.status !== 'queued') return false;
  const st = _igStatusKey(p);
  if (vj.mode === 'revise') {
    if (st !== 'visual' && st !== 'approved') return false;
    return !!(Array.isArray(vj.items) && vj.items.length);
  }
  /* v2.3.992: 전체 새로. 시안이 이미 올라와 있어도 집어 간다(그게 이 길의 존재 이유다). */
  if (vj.mode === 'redo') return st === 'visual' || st === 'approved';
  return st === 'approved' && !_igMediaOf(p).length;
}

/* 만들 것 목록 — 읽기만 한다. */
function igVisualQueue() {
  return (window._IG.plans || []).filter(_igVisualTakeable).map(_igVisualBrief);
}

function _igVisualBrief(p) {
  const vo = _igVoiceResolve(window._IG.config || IG_CONFIG_DEFAULT, p.product);
  /* v2.3.984: 수정 요청이면 **어느 컷을 어떻게** 고칠지 같이 넘긴다(url 로 원본을 받아 본다).
     mode='new' 면 처음 만드는 것, 'revise' 면 revise[] 에 적힌 컷만 고친다. */
  const vj = _igVisualJobOf(p) || {};
  const _media = _igMediaOf(p);
  const revise = (vj.mode === 'revise' && Array.isArray(vj.items)) ? vj.items.map(function (it) {
    const kind = it.kind || 'fix';
    const mm = _media.filter(function (x) { return String(x.id) === String(it.mid); })[0] || {};
    return { kind: kind, mid: String(it.mid), name: it.name || mm.name || '',
             url: kind === 'fix' ? (mm.url || '') : '', note: it.note || '',
             /* v2.3.989: 사람이 붙인 참고 이미지·영상. 에이전트는 **반드시 내려받아 보고** 쓴다. */
             refs: (Array.isArray(it.refs) ? it.refs : []).map(function (r) {
               return { name: r.name || '', kind: r.kind || 'image', url: r.url || '' };
             }).filter(function (r) { return !!r.url; }) };
    /* ⚠ kind='fix' 는 url(원본)이 있어야 한다 — 그 컷을 **이어받아** 고치는 것이라서다.
       원본을 못 집으면 처음부터 새로 만들게 되고, 그러면 지목한 컷의 인물·배경이 사라진다. */
  }).filter(function (r) { return r.kind === 'add' || !!r.url; }) : [];
  return {
    mode: vj.mode === 'redo' ? 'redo' : (revise.length ? 'revise' : 'new'), revise: revise,
    /* v2.3.992: mode='redo' 면 기존 시안은 두고 **전체를 새로** 만든다. 사람이 적은 방향과
       붙인 참고가 여기 실린다. 기존 시안 목록은 아래 madeAlready 로 알려 준다(겹치지 말라고). */
    redoNote: vj.mode === 'redo' ? (vj.note || '') : '',
    redoRefs: vj.mode === 'redo'
      ? (Array.isArray(vj.refs) ? vj.refs : []).map(function (r) {
          return { name: r.name || '', kind: r.kind || 'image', url: r.url || '' };
        }).filter(function (r) { return !!r.url; }) : [],
    madeAlready: _media.map(function (m) { return m.name || ''; }),
    id: p.id, title: p.title || '', product: p.product || '',
    mediaType: p.mediaType || 'feed', targetDate: p.targetDate || '',
    hook: p.hook || '', caption: p.caption || '', hashtags: p.hashtags || '',
    visual: p.visual || '', brief: p.brief || '',
    voiceScope: vo.scope || '', brandTone: vo.brandTone || '', ngWords: vo.ngWords || ''
  };
}

/* queued → running. 이미 running 이거나 시안이 올라왔으면 null (두 세션이 겹쳐 돌아도 한 번만). */
async function igVisualClaim(id) {
  let brief = null;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    if (!_igVisualTakeable(cur)) return arr;
    /* v2.3.984: mode·items 를 덮어쓰지 않는다 — 잃으면 무엇을 고칠지 모른 채 돌게 된다. */
    const vj = _igVisualJobOf(cur);
    arr[i] = Object.assign({}, cur, {
      visualJob: Object.assign({}, vj, { status: 'running', at: now, by: 'AI 시안' })
    });
    brief = _igVisualBrief(arr[i]);
    return arr;
  });
  window._IG.plans = next;
  _igPaintBody();
  return brief;
}

/* running → queued(다시 시도) 또는 error(사람에게 알림). */
async function igVisualRelease(id, err) {
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const next = await _igMutateArr('igPlans', (arr) => {
    const i = arr.findIndex(x => x && String(x.id) === String(id));
    if (i < 0) return arr;
    const cur = arr[i];
    const vj = _igVisualJobOf(cur);
    if (!vj || vj.status !== 'running') return arr;
    arr[i] = Object.assign({}, cur, {
      visualJob: err                                            /* v2.3.984: mode·items 보존 */
        ? Object.assign({}, vj, { status: 'error', error: String(err).slice(0, 300), doneAt: now })
        : Object.assign({}, vj, { status: 'queued', at: now })
    });
    return arr;
  });
  window._IG.plans = next;
  _igPaintBody();
  return true;
}

try {
  window.igVisualQueue = igVisualQueue;
  window.igVisualClaim = igVisualClaim;
  window.igVisualRelease = igVisualRelease;
  window._igVisualReviseAsk = _igVisualReviseAsk;
  // v2.3.1012: 발행 예약 + 발행 워커 계약
  window._igSchedule = _igSchedule;
  window._igScheduleCancel = _igScheduleCancel;
  window.igPublishQueue = igPublishQueue;
  window.igPublishClaim = igPublishClaim;
  window.igPublishDone = igPublishDone;
  window.igPublishRelease = igPublishRelease;
  window._igDueScan = _igDueScan;
  window._igVisualReviseCancel = _igVisualReviseCancel;
  window._igVisualAddAsk = _igVisualAddAsk;
  window._igVisualRequeue = _igVisualRequeue;
  window._igVisualRedoCancel = _igVisualRedoCancel;
} catch (_) {}

/* 2차 검수 화면 — 상태가 '시안 검수 대기' 일 때만 크게 보여 준다. */
function _igReviewHtml(plan) {
  if (!plan || plan.status !== 'visual') return '';
  const list = _igMediaOf(plan);
  const head = '<div style="font-size:12.5px;font-weight:800;color:#86198f;margin-bottom:8px">🔍 시안 검수 (2차)</div>';
  /* v2.3.988: 사람이 검수하는 **바로 그 자리**에서 고치고 뺄 수 있어야 한다(2026-12-11 지시).
     전에는 이 화면에 버튼이 없어, 창을 닫고 아래 편집칸까지 내려가야 했다.
     ⚠ 버튼은 <a> **밖**에 둔다 — 안에 넣으면 누를 때 원본 보기로 넘어가 버린다. */
  const vj = _igVisualJobOf(plan);
  const revOn = !!(vj && vj.mode === 'revise' && (vj.status === 'queued' || vj.status === 'running'));
  const revOf = function (mid) {
    if (!revOn || !Array.isArray(vj.items)) return null;
    return vj.items.filter(function (it) {
      return (it.kind || 'fix') === 'fix' && String(it.mid) === String(mid);
    })[0] || null;
  };
  const btn = function (fn, mid, color, label, title) {
    return '<button type="button" onclick="' + fn + '(\'' + _igEsc(mid) + '\')" title="' + title + '"'
      + ' style="border:none;background:none;color:' + color + ';cursor:pointer;font-size:10.5px;'
      + 'padding:0;font-weight:700">' + label + '</button>';
  };
  const _lbg = _igLbGroup('review');   // v2.3.1013: 검수 화면만의 묶음 이름
  const body = list.length
    ? ('<div style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-start">'
        + list.map(function (m) {
          const rv = revOf(m.id);
          return '<div style="width:' + (rv ? 210 : 148) + 'px">'
          + '<a' + _igLbAttr(_lbg, m) + ' style="text-decoration:none;display:block">'
          + _igMediaThumbHtml(m, true)
          + '<div style="font-size:10.5px;color:#64748b;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'
          + _igEsc(m.name) + '</div></a>'
          + '<div style="display:flex;gap:10px;align-items:center;margin-top:3px">'
          + btn('_igVisualReviseAsk', m.id, '#7c3aed', '✏️ 수정', '이 컷만 AI 에게 고쳐 달라고 합니다')
          + btn('_igMediaRemove', m.id, '#b91c1c', '빼기', '목록에서만 뺍니다 — 파일은 저장소에 남습니다')
          + '</div>'
          + (rv ? ('<div style="margin-top:5px;background:#fffbeb;border:1px solid #fde68a;border-radius:7px;'
            + 'padding:6px 8px;font-size:10.5px;color:#92400e;line-height:1.55">'
            + (vj.status === 'running' ? '⏳ <b>고치는 중</b>' : '✏️ <b>수정 요청</b>')
            + '<div style="color:#b45309;margin-top:1px">' + _igEsc(String(rv.note || '')) + '</div>'
            + _igRefsHtml(rv.refs) + '</div>') : '')
          + '</div>';
        }).join('')
        + '</div>'
        + '<div style="font-size:11.5px;color:#86198f;margin-top:9px">위 ' + list.length + '개 시안과 아래 카피를 같이 보고 '
        + '<b>[✅ 시안 승인 (2차)]</b> 또는 <b>[반려]</b> 를 눌러 주세요. 눌러서 원본 크기로 볼 수 있습니다.<br>'
        + '고칠 곳이 있으면 그 시안 밑의 <b>[✏️ 수정]</b>, 뺄 것은 <b>[빼기]</b> 를 누르세요.</div>')
    : '<div style="font-size:11.5px;color:#b91c1c">⚠️ 올라온 시안이 없습니다 — 아래에서 올린 뒤 검수해 주세요.</div>';
  return '<div style="background:#fdf4ff;border:1px solid #f5d0fe;border-radius:10px;padding:12px 14px;margin-bottom:12px">' + head + body + '</div>';
}

/* 기획안 창에서 '지금 고른 제품에 어떤 보이스가 걸리는지' 보여 준다 */
function _igVoiceHintHtml(product) {
  const r = _igVoiceResolve(window._IG.config || IG_CONFIG_DEFAULT, product);
  if (!r.brandTone && !r.hashtags && !r.ngWords) {
    return '<span style="color:#94a3b8">브랜드 보이스가 비어 있습니다 — 설정 탭에서 적을 수 있습니다(선택).</span>';
  }
  return '<span style="color:#16a34a">✍️ 적용될 브랜드 보이스: <b>' + _igEsc(r.scope) + '</b></span>';
}

function _igVoiceHintPaint() {
  const h = document.getElementById('ig-voice-hint');
  if (!h) return;
  const t = document.getElementById('ig-p-product');
  h.innerHTML = _igVoiceHintHtml(t ? t.value : '');
}

/* ── 3) 설정 ──────────────────────────────────────────────────────────── */
function _igConfigHtml() {
  const c = _igCfgDraft();
  const inp = 'width:100%;border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;font-size:13px;box-sizing:border-box;font-family:inherit';
  const fld = (label, inner, hint) => '<div style="margin-bottom:12px">'
    + '<div style="font-size:11.5px;font-weight:700;color:#475569;margin-bottom:4px">' + label
    + (hint ? ' <span style="color:#94a3b8;font-weight:500">' + hint + '</span>' : '') + '</div>' + inner + '</div>';
  return '<div class="card" style="padding:18px 20px;max-width:760px">'
    + '<div style="font-size:13px;font-weight:800;color:#0f172a;margin-bottom:12px">📷 우리 인스타그램 계정</div>'
    + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">'
    + '<div>' + fld('인스타 아이디', '<input id="ig-c-user" style="' + inp + '" value="' + _igEsc(c.igUsername) + '" placeholder="@ 없이">') + '</div>'
    + '<div>' + fld('IG User ID', '<input id="ig-c-uid" style="' + inp + '" value="' + _igEsc(c.igUserId) + '" placeholder="숫자 ID">', '(서버가 채웁니다)') + '</div>'
    + '</div>'
    + fld('연결된 페이스북 페이지 ID', '<input id="ig-c-page" style="' + inp + '" value="' + _igEsc(c.fbPageId) + '">', '(Graph API 는 페이지 연결이 필요합니다)')
    + '<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:9px;padding:11px 13px;font-size:11.5px;color:#854d0e;line-height:1.7;margin-bottom:16px">'
    + '⚠️ <b>액세스 토큰은 여기에 넣지 않습니다.</b> 공개 저장소라서, 토큰은 서버(<code>/srv</code>)에만 둡니다 — 메타 광고·푸시 알림과 같은 방식입니다.'
    + '</div>'
    + '<div id="ig-voice-sec">' + _igVoiceSectionHtml() + '</div>'
    + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">'
    + '<div>' + fld('승인 담당자', '<input id="ig-c-approver" style="' + inp + '" value="' + _igEsc(c.approver) + '">') + '</div>'
    + '<div>' + fld('승인 알림 슬랙 채널', '<input id="ig-c-slack" style="' + inp + '" value="' + _igEsc(c.slackChannel) + '" placeholder="#마케팅팀">') + '</div>'
    + '</div>'
    + '<div style="display:flex;align-items:center;gap:10px;border-top:1px solid #f1f5f9;padding-top:13px;margin-top:6px">'
    + '<span style="font-size:11px;color:#94a3b8;line-height:1.6;margin-right:auto">탭을 옮겨도 적은 내용은 유지됩니다. 마지막에 [설정 저장]을 눌러야 서버에 반영됩니다.</span>'
    + '<button type="button" onclick="_igConfigSave()" style="background:#0f172a;color:#fff;border:none;padding:9px 22px;border-radius:8px;font-size:12.5px;font-weight:800;cursor:pointer">💾 설정 저장</button>'
    + '</div></div>';
}

async function _igConfigSave() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  _igCfgCapture();   // 지금 보고 있는 탭의 내용까지 초안에 담는다
  const c = Object.assign({}, window._IG.config || IG_CONFIG_DEFAULT, _igCfgDraft(), {
    updatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '), updatedBy: _igMe()
  });
  try {
    await _igSaveConfig(c);
    window._IG.config = c;
    window._IG.cfgDraft = null;
    const n = ((c.voices) || []).length;
    showNotif('✅ 설정을 저장했습니다' + (n ? (' — 제품별 보이스 ' + n + '개 포함') : ''), 'success');
    const host = document.getElementById('ig-voice-sec');
    if (host) host.innerHTML = _igVoiceSectionHtml();
  } catch (e) { alert('저장 실패: ' + ((e && e.message) || e)); }
}

/* v2.3.1013: 시안 라이트박스 — 리스너는 문서에 하나뿐이고 멱등이다. */
window._igLbOpen = _igLbOpen;
window._igLbStep = _igLbStep;
window._igLbClose = _igLbClose;
window._igLbInit = _igLbInit;
try { _igLbInit(); } catch (e) { console.warn('[IG] lightbox init', e); }
