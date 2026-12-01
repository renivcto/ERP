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
     draft → review → approved → visual → ready → published
     어느 단계에서든 rejected 로 갈 수 있고, 반려 사유를 남긴다.

   호스트가 준비할 것: #igauto-root, window._firebaseDb/_firestoreDoc/
     _firestoreGetDocFromServer/_firestoreSetDoc/_firestoreRunTransaction,
     showNotif, requireWrite, today()
   ============================================================================= */

window._IG = window._IG || {
  plans: [], accounts: [], config: null,
  ts: 0, loadedAt: 0, loading: false,
  tab: 'plans', sel: null, filter: 'all'
};

/* ── 상태 정의 — 라벨·색·다음 단계를 한 곳에서 (화면마다 따로 적지 않는다) ── */
const IG_STATUS = {
  draft:     { label: '작성 중',       bg: '#f1f5f9', fg: '#475569', bd: '#e2e8f0' },
  review:    { label: '기획 승인 대기', bg: '#fef9c3', fg: '#854d0e', bd: '#fde68a' },
  approved:  { label: '기획 승인됨',    bg: '#dbeafe', fg: '#1e40af', bd: '#bfdbfe' },
  visual:    { label: '시안 검수 대기', bg: '#fae8ff', fg: '#86198f', bd: '#f5d0fe' },
  ready:     { label: '발행 대기',      bg: '#ccfbf1', fg: '#0f766e', bd: '#99f6e4' },
  published: { label: '발행됨',         bg: '#dcfce7', fg: '#166534', bd: '#bbf7d0' },
  rejected:  { label: '반려',           bg: '#fee2e2', fg: '#b91c1c', bd: '#fecaca' }
};
const IG_FLOW = ['draft', 'review', 'approved', 'visual', 'ready', 'published'];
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
  const s = IG_STATUS[st] || IG_STATUS.draft;
  return '<span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:11px;font-weight:800;'
    + 'background:' + s.bg + ';color:' + s.fg + ';border:1px solid ' + s.bd + '">' + s.label + '</span>';
}

function _igPlansHtml() {
  const S = window._IG;
  const counts = { all: S.plans.length };
  Object.keys(IG_STATUS).forEach(k => { counts[k] = S.plans.filter(p => p && (p.status || 'draft') === k).length; });
  const chip = (k, label) => {
    const on = S.filter === k;
    return '<button type="button" onclick="_igFilter(\'' + k + '\')" style="padding:5px 12px;border-radius:999px;'
      + 'font-size:11.5px;font-weight:700;cursor:pointer;border:1px solid '
      + (on ? '#0f172a;background:#0f172a;color:#fff' : '#e2e8f0;background:#fff;color:#64748b')
      + '">' + label + ' ' + (counts[k] || 0) + '</button>';
  };
  let list = S.plans.slice();
  if (S.filter !== 'all') list = list.filter(p => p && (p.status || 'draft') === S.filter);
  list.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));

  const rows = list.length ? list.map(p => {
    const st = p.status || 'draft';
    const med = IG_MEDIA[p.mediaType] || p.mediaType || '-';
    return '<tr style="cursor:pointer" onclick="openIgPlan(\'' + _igEsc(p.id) + '\')">'
      + '<td style="text-align:center;white-space:nowrap">' + _igEsc(p.targetDate || '-') + '</td>'
      + '<td style="font-weight:700;color:#0f172a">' + _igEsc(p.title || '(제목 없음)')
      + (p.product ? '<div style="font-size:11px;color:#94a3b8;font-weight:500;margin-top:2px">' + _igEsc(p.product) + '</div>' : '')
      + '</td>'
      + '<td style="text-align:center;font-size:12px;color:#475569">' + _igEsc(med) + '</td>'
      + '<td style="text-align:center">' + _igStatusChip(st) + '</td>'
      + '<td style="text-align:center;font-size:11.5px;color:#64748b">' + _igEsc(p.owner || '-') + '</td>'
      + '</tr>';
  }).join('') : '<tr><td colspan="5" style="padding:30px;text-align:center;color:#94a3b8;font-size:12.5px">'
    + (S.plans.length ? '이 상태의 기획안이 없습니다' : '아직 기획안이 없습니다 — [+ 새 기획] 으로 만드세요') + '</td></tr>';

  return '<div class="card" style="padding:0;overflow:hidden">'
    + '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:13px 16px;border-bottom:1px solid #f1f5f9">'
    + chip('all', '전체') + chip('draft', '작성 중') + chip('review', '기획 승인 대기')
    + chip('approved', '기획 승인됨') + chip('visual', '시안 검수') + chip('ready', '발행 대기')
    + chip('published', '발행됨') + chip('rejected', '반려')
    + '<button type="button" onclick="openIgPlan()" style="margin-left:auto;background:#be185d;color:#fff;border:none;'
    + 'padding:8px 16px;border-radius:8px;font-size:12.5px;font-weight:800;cursor:pointer">+ 새 기획</button>'
    + '</div>'
    + '<table class="tbl" style="width:100%"><thead><tr>'
    + '<th style="width:110px">게시 예정일</th><th style="text-align:left">기획안</th>'
    + '<th style="width:80px">형식</th><th style="width:130px">상태</th><th style="width:100px">담당</th>'
    + '</tr></thead><tbody>' + rows + '</tbody></table>'
    + '</div>'
    + '<div style="margin-top:12px;font-size:11.5px;color:#94a3b8;line-height:1.7">'
    + '📌 흐름: <b>작성 중</b> → 기획 승인 요청 → <b>기획 승인</b>(1차) → 시안 생성 → <b>시안 검수</b>(2차) → 발행 대기 → 발행<br>'
    + '지금은 기획·승인까지 사람이 씁니다. 카피 자동 생성과 자동 발행은 다음 단계에서 이 화면에 붙습니다.'
    + '</div>';
}
function _igFilter(k) { window._IG.filter = k; _igPaintBody(); }

function openIgPlan(id) {
  const S = window._IG;
  const p = id ? S.plans.find(x => x && String(x.id) === String(id)) : null;
  if (id && !p) { showNotif('기획안을 찾을 수 없습니다', 'warning'); return; }
  const isNew = !p;
  const d = p || { status: 'draft', mediaType: 'feed', targetDate: _igToday() };
  const old = document.getElementById('ig-plan-overlay'); if (old) old.remove();

  const inp = 'width:100%;border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;font-size:13px;box-sizing:border-box;font-family:inherit';
  const fld = (label, inner, hint) => '<div style="margin-bottom:11px">'
    + '<div style="font-size:11.5px;font-weight:700;color:#475569;margin-bottom:4px">' + label
    + (hint ? ' <span style="color:#94a3b8;font-weight:500">' + hint + '</span>' : '') + '</div>' + inner + '</div>';
  const medOpts = Object.keys(IG_MEDIA).map(k =>
    '<option value="' + k + '"' + (d.mediaType === k ? ' selected' : '') + '>' + IG_MEDIA[k] + '</option>').join('');

  const ov = document.createElement('div');
  ov.id = 'ig-plan-overlay';
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:99985;display:flex;align-items:flex-start;justify-content:center;padding:34px 16px;overflow-y:auto';
  ov.onclick = (e) => { if (e.target === ov) closeIgPlan(); };
  ov.innerHTML = '<div onclick="event.stopPropagation()" style="background:#fff;border-radius:14px;width:720px;max-width:96vw;box-shadow:0 20px 56px rgba(0,0,0,.33);overflow:hidden;margin:auto">'
    + '<div style="display:flex;align-items:center;justify-content:space-between;padding:15px 20px;background:linear-gradient(135deg,#fbcfe8,#c7d2fe)">'
    + '<span style="font-size:15.5px;font-weight:800;color:#500724">📸 ' + (isNew ? '새 콘텐츠 기획' : '콘텐츠 기획') + '</span>'
    + '<span style="display:flex;align-items:center;gap:9px">' + (isNew ? '' : _igStatusChip(d.status || 'draft'))
    + '<button onclick="closeIgPlan()" style="background:#fff;border:1px solid #e2e8f0;border-radius:50%;width:28px;height:28px;cursor:pointer;color:#64748b">✕</button></span>'
    + '</div>'
    + '<div style="padding:16px 20px;max-height:calc(100vh - 210px);overflow-y:auto">'
    + '<div style="display:grid;grid-template-columns:1fr 150px 130px;gap:10px">'
    + '<div>' + fld('기획 제목<span style="color:#dc2626">*</span>', '<input id="ig-p-title" style="' + inp + '" value="' + _igEsc(d.title || '') + '" placeholder="예: 글로우샷 속건조 루틴 릴스">') + '</div>'
    + '<div>' + fld('게시 예정일', '<input id="ig-p-date" type="date" style="' + inp + '" value="' + _igEsc(d.targetDate || '') + '">') + '</div>'
    + '<div>' + fld('형식', '<select id="ig-p-media" style="' + inp + ';cursor:pointer;background:#fff">' + medOpts + '</select>') + '</div>'
    + '</div>'
    + fld('대상 제품', '<input id="ig-p-product" style="' + inp + '" value="' + _igEsc(d.product || '') + '" placeholder="예: 나드 엑소좀 글로우샷 세럼 30ml">')
    + fld('핵심 기획 방향', '<textarea id="ig-p-brief" style="' + inp + ';min-height:72px;resize:vertical" placeholder="타겟 피부 고민, 시즌, 강조할 소구점(성분/효능), 레퍼런스 등">' + _igEsc(d.brief || '') + '</textarea>')
    + '<div style="border-top:1px solid #f1f5f9;margin:14px 0 12px;padding-top:12px">'
    + '<div style="font-size:12px;font-weight:800;color:#be185d;margin-bottom:9px">✍️ 카피 · 비주얼 <span style="color:#94a3b8;font-weight:500">(다음 단계에서 AI가 채웁니다 — 지금은 직접 써도 됩니다)</span></div>'
    + fld('후킹 문구', '<input id="ig-p-hook" style="' + inp + '" value="' + _igEsc(d.hook || '') + '" placeholder="첫 줄에서 멈추게 하는 한 문장">')
    + fld('본문 캡션', '<textarea id="ig-p-caption" style="' + inp + ';min-height:100px;resize:vertical">' + _igEsc(d.caption || '') + '</textarea>')
    + fld('해시태그', '<textarea id="ig-p-tags" style="' + inp + ';min-height:48px;resize:vertical" placeholder="#스킨케어 #속건조">' + _igEsc(d.hashtags || '') + '</textarea>')
    + fld('비주얼 디렉팅 / 릴스 콘티', '<textarea id="ig-p-visual" style="' + inp + ';min-height:84px;resize:vertical" placeholder="구도·색감·소품, 또는 장면별 구성">' + _igEsc(d.visual || '') + '</textarea>')
    + '</div>'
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
  setTimeout(() => { const t = document.getElementById('ig-p-title'); if (t) t.focus(); }, 60);
}
function closeIgPlan() { const e = document.getElementById('ig-plan-overlay'); if (e) e.remove(); window._IG.sel = null; }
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
  let out = btn('닫기', 'closeIgPlan()', grey);
  if (isNew) return out + btn('💾 저장', '_igPlanSave()', dark);
  out += btn('💾 저장', '_igPlanSave()', dark);
  const st = d.status || 'draft';
  if (st === 'draft' || st === 'rejected') out += btn('📨 기획 승인 요청', '_igPlanSave(\'review\')', pink);
  else if (st === 'review') { out += btn('반려', '_igPlanReject()', red); out += btn('✅ 기획 승인 (1차)', '_igPlanSave(\'approved\')', pink); }
  else if (st === 'approved') out += btn('🎨 시안 검수 요청', '_igPlanSave(\'visual\')', pink);
  else if (st === 'visual') { out += btn('반려', '_igPlanReject()', red); out += btn('✅ 시안 승인 (2차)', '_igPlanSave(\'ready\')', pink); }
  else if (st === 'ready') out += btn('📤 발행 완료로 표시', '_igPlanSave(\'published\')', pink);
  out += btn('🗑 삭제', '_igPlanDelete()', red);
  return out;
}

function _igPlanCollect() {
  return {
    title: _igVal('ig-p-title'), targetDate: _igVal('ig-p-date'),
    mediaType: _igVal('ig-p-media') || 'feed', product: _igVal('ig-p-product'),
    brief: _igVal('ig-p-brief'), hook: _igVal('ig-p-hook'),
    caption: _igVal('ig-p-caption'), hashtags: _igVal('ig-p-tags'), visual: _igVal('ig-p-visual')
  };
}

async function _igPlanSave(nextStatus, note) {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const id = _igEditingId();
  if (id === null) { showNotif('저장할 기획안 창이 열려 있지 않습니다', 'warning'); return; }
  const f = _igPlanCollect();
  if (!f.title) { alert('기획 제목을 입력하세요'); return; }
  const me = _igMe();
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');

  window._criticalSaving = true;
  try { _showSavingOverlay('기획안 저장 중입니다', '잠시만 기다려 주세요.<br>완료 전엔 새로고침이나 창을 닫지 마세요.'); } catch (_) {}
  try {
    const next = await _igMutateArr('igPlans', (arr) => {
      if (!id) {
        const nid = 'ig' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
        arr.push(Object.assign({
          id: nid, status: nextStatus || 'draft', owner: me,
          createdAt: now, createdBy: me, updatedAt: now,
          log: [{ to: nextStatus || 'draft', by: me, at: now }]
        }, f));
        return arr;
      }
      const i = arr.findIndex(x => x && String(x.id) === String(id));
      if (i < 0) throw new Error('수정할 기획안이 서버에 없습니다 — 새로고침 후 다시 시도해 주세요');
      const cur = arr[i];
      const st = nextStatus || cur.status || 'draft';
      const log = Array.isArray(cur.log) ? cur.log.slice() : [];
      if (nextStatus && nextStatus !== cur.status) log.push({ to: nextStatus, by: me, at: now, note: note || '' });
      arr[i] = Object.assign({}, cur, f, { status: st, updatedAt: now, updatedBy: me, log: log });
      return arr;
    });
    window._IG.plans = next;
    window._IG.loadedAt = Date.now();
    closeIgPlan();
    _igPaintBody();
    showNotif(nextStatus ? ('✅ ' + ((IG_STATUS[nextStatus] || {}).label || nextStatus) + ' 로 저장했습니다') : '✅ 저장했습니다', 'success');
  } catch (e) {
    console.error('[IG] 기획안 저장 실패', e);
    alert('저장하지 못했습니다:\n' + ((e && e.message) || e) + '\n\n창을 닫지 마세요 — 내용이 그대로 있습니다.');
  } finally {
    window._criticalSaving = false;
    try { _hideSavingOverlay(); } catch (_) {}
  }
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

/* ── 3) 설정 ──────────────────────────────────────────────────────────── */
function _igConfigHtml() {
  const c = window._IG.config || IG_CONFIG_DEFAULT;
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
    + '<div style="font-size:13px;font-weight:800;color:#0f172a;margin:18px 0 12px;padding-top:14px;border-top:1px solid #f1f5f9">✍️ 브랜드 보이스 <span style="color:#94a3b8;font-weight:500;font-size:11.5px">(AI 카피 생성이 이 값을 씁니다)</span></div>'
    + fld('톤앤매너', '<textarea id="ig-c-tone" style="' + inp + ';min-height:84px;resize:vertical" placeholder="예: 과장 없이 성분과 근거 중심. 반말 금지. 이모지는 줄당 1개 이하.">' + _igEsc(c.brandTone) + '</textarea>')
    + fld('기본 해시태그', '<textarea id="ig-c-tags" style="' + inp + ';min-height:54px;resize:vertical" placeholder="#르니브 #스킨케어">' + _igEsc(c.hashtags) + '</textarea>')
    + fld('쓰지 않을 표현', '<textarea id="ig-c-ng" style="' + inp + ';min-height:54px;resize:vertical" placeholder="예: 최고, 1위, 즉각 효과, 완치 — 화장품법 위반 소지">' + _igEsc(c.ngWords) + '</textarea>', '(광고 심의·표시광고법 대비)')
    + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">'
    + '<div>' + fld('승인 담당자', '<input id="ig-c-approver" style="' + inp + '" value="' + _igEsc(c.approver) + '">') + '</div>'
    + '<div>' + fld('승인 알림 슬랙 채널', '<input id="ig-c-slack" style="' + inp + '" value="' + _igEsc(c.slackChannel) + '" placeholder="#마케팅팀">') + '</div>'
    + '</div>'
    + '<div style="text-align:right;border-top:1px solid #f1f5f9;padding-top:13px;margin-top:6px">'
    + '<button type="button" onclick="_igConfigSave()" style="background:#0f172a;color:#fff;border:none;padding:9px 22px;border-radius:8px;font-size:12.5px;font-weight:800;cursor:pointer">💾 설정 저장</button>'
    + '</div></div>';
}

async function _igConfigSave() {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  const c = Object.assign({}, window._IG.config || IG_CONFIG_DEFAULT, {
    igUsername: _igVal('ig-c-user').replace(/^@+/, ''), igUserId: _igVal('ig-c-uid'), fbPageId: _igVal('ig-c-page'),
    brandTone: _igVal('ig-c-tone'), hashtags: _igVal('ig-c-tags'), ngWords: _igVal('ig-c-ng'),
    approver: _igVal('ig-c-approver'), slackChannel: _igVal('ig-c-slack'),
    updatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '), updatedBy: _igMe()
  });
  try {
    await _igSaveConfig(c);
    window._IG.config = c;
    showNotif('✅ 설정을 저장했습니다', 'success');
  } catch (e) { alert('저장 실패: ' + ((e && e.message) || e)); }
}
