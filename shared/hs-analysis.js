/* =============================================================================
   홈쇼핑 전략 > 방송 분석 — 르니브 방송 · 벤치마크 방송            — v2.3.1031
   =============================================================================
   무엇:  방송 한 건을 '분석한 결과' 를 날짜별로 쌓는다. 방송한 날과 분석한 날을
          따로 적는다 — 같은 방송을 두 번 분석하면 레코드가 둘이다(실제로 그렇다:
          롯데 1차는 2026-11-10 과 2026-12-30 에 각각 분석했다).

   어디:  홈쇼핑 전략 > 방송 분석 (`go('hsanalysis')`, `#page-hsanalysis`)
          르니브 방송(kind:'own') / 벤치마크 방송(kind:'other') 두 탭.

   저장:  shared setting **`hsa_list`** (배열 하나).
          🚨 메인 DB(`erp_data/*`)에 넣지 않는다 — 머지·COUNT-GUARD 가 복잡해
          새 필드를 넣으면 충돌·되돌림 위험이 있다(CLAUDE.md 필수 규칙 #2).
          협찬(`sponsor_list`)·위탁(`consignment_*`)과 같은 길이다.
          `_sharedSettingCollection` 의 shared 분기에 `/^hsa_/` 를 넣어 두었다 —
          안 넣으면 비관리자 임원에게 안 보인다(관리자는 localStorage 폴백으로
          보여 사고가 가려진다).

   영상:  구글 드라이브 링크만 건다. **파일을 ERP 에 올리지 않는다** — 방송 한 편이
          수백 MB~2GB 라 Storage 로 올릴 물건이 아니다. 썸네일(수십 KB)만 Storage.

   호스트가 준비할 것: #hsanalysis-root, loadSharedSetting/saveSharedSetting,
                      showNotif, requireWrite, today, _storageUploadFile,
                      _cpBackdropClose(shared/channel-profit.js)
   ============================================================================= */

window._HSA = window._HSA || { list: [], loaded: false, loading: false, kind: 'own', sel: null };

var HSA_KEY = 'hsa_list';
var HSA_STORE = 'erp/hsa';          /* 썸네일 Storage 경로 */

/* 방송사별 색 — 방송 기록 화면(_HS_COLOR)과 같은 계열로 맞춘다 */
var _HSA_COLOR = {
  '롯데홈쇼핑': '#da2127', 'GS샵': '#eb3c96', 'GS홈쇼핑': '#eb3c96',
  'CJ온스타일': '#1b1b1b', 'CJ홈쇼핑': '#1b1b1b', '현대홈쇼핑': '#0d6ebd',
  'NS홈쇼핑': '#00a05a', '홈앤쇼핑': '#f26f21', '공영쇼핑': '#1a7f5a',
};
function _hsaColor(ch) { return _HSA_COLOR[String(ch || '').trim()] || '#475569'; }

function _hsaEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
/* 🚨 속성 안에 넣을 값은 따옴표까지 막아야 한다 (_cpEsc 가 안 막아 생긴 사고와 같은 종류) */
function _hsaAttr(s) {
  return _hsaEsc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
/* 🚨 onclick 안의 JS 문자열에 넣는 값은 속성 이스케이프로 못 막는다.
   `onclick="f(&quot;a&quot;b&quot;)"` 는 브라우저가 풀면 `f("a"b")` 가 되어 깨진다.
   id 는 우리가 만든 `hsa-<시각>-<난수>` 라 원래 안전하지만, 옛 데이터·손으로 넣은
   값이 섞여도 구조적으로 안 깨지도록 쓸 수 있는 글자만 남긴다.
   (브랜드 보이스 탭이 제품명 대신 번호를 넘기는 것과 같은 이유 — v2.3.967) */
function _hsaSafeId(s) { return String(s == null ? '' : s).replace(/[^A-Za-z0-9_\-]/g, ''); }
function _hsaNum(n) { return (Number(n) || 0).toLocaleString('ko-KR'); }
function _hsaWon(n) { return '₩' + _hsaNum(n); }

var _HSA_DOW = ['일', '월', '화', '수', '목', '금', '토'];
/* 'YYYY-MM-DD' → '2026-11-06 (금)'. 못 읽으면 원문 그대로 돌려준다 */
function _hsaDate(d) {
  var s = String(d || '').trim(); if (!s) return '';
  var m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/); if (!m) return s;
  var dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (isNaN(dt.getTime())) return s;
  return s + ' (' + _HSA_DOW[dt.getDay()] + ')';
}
/* 분석일 − 방송일 = 며칠 만에 분석했나 */
function _hsaGapDays(air, ana) {
  var a = Date.parse(String(air || '') + 'T00:00:00'), b = Date.parse(String(ana || '') + 'T00:00:00');
  if (isNaN(a) || isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}
function _hsaToday() {
  try { if (typeof today === 'function') return today(); } catch (_) {}
  var d = new Date(Date.now() + 9 * 3600 * 1000);      /* KST */
  return d.toISOString().slice(0, 10);
}
/* 구글 드라이브 링크에서 파일 id 를 뽑는다(썸네일 폴백·열기 링크 정규화용) */
function _hsaDriveId(url) {
  var s = String(url || '');
  var m = s.match(/\/file\/d\/([A-Za-z0-9_-]{20,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{20,})/);
  return m ? m[1] : '';
}
/* http(s) 가 아닌 값은 전부 거부한다 — data:·javascript: 를 그리지 않는다 */
function _hsaUrl(u) {
  var s = String(u || '').trim();
  return /^https?:\/\//i.test(s) ? s : '';
}

/* ── 불러오기 / 저장 ──────────────────────────────────────────────────── */
async function _hsaLoad(force) {
  var H = window._HSA;
  if (H.loading) return;
  if (!force && H.loaded) return;
  H.loading = true;
  try {
    var v = await loadSharedSetting(HSA_KEY);
    H.list = Array.isArray(v) ? v : [];
    H.loaded = true;
  } catch (e) {
    console.warn('[HSA] 불러오기 실패', e);
    if (!H.loaded) H.list = [];
  } finally { H.loading = false; }
}
/* 🚨 저장 성공을 확인하고 알린다 — 실쓰기 확인 전 '저장됐습니다' 를 띄우지 않는다 */
async function _hsaSaveList() {
  var ok = false;
  try { ok = await saveSharedSetting(HSA_KEY, window._HSA.list); } catch (e) { ok = false; }
  return ok !== false;
}

/* ── 사이드바 / 탭 ────────────────────────────────────────────────────── */
var _HSA_TABS = [
  { kind: 'own', label: '르니브 방송', navId: 'nav-hsa-own', color: '#7A1226',
    desc: '우리가 한 방송을 분석한 기록' },
  { kind: 'other', label: '벤치마크 방송', navId: 'nav-hsa-other', color: '#0d6ebd',
    desc: '다른 브랜드 방송을 보고 분석한 기록' },
];
/* ⚠ go() 가 매번 모든 .nav-item 의 active 를 걷어낸다. 이 화면은 onclick 이
   `go('hsanalysis')` 가 아니라 `goHsa(...)` 라 자동 강조에 안 걸리므로, 렌더 끝에
   부모('방송 분석')와 보고 있는 탭을 여기서 다시 칠한다. */
function _hsaSyncNav() {
  var p = document.getElementById('nav-hsanalysis');
  if (p) p.classList.add('active');
  var sub = document.getElementById('hsstrategy-sub');
  if (sub) sub.classList.add('open');
  _HSA_TABS.forEach(function (t) {
    var el = document.getElementById(t.navId);
    if (el) el.classList.toggle('active', t.kind === window._HSA.kind);
  });
}
window._hsaTab = function (kind) {
  var H = window._HSA;
  if (H.kind === kind) return;
  H.kind = kind; H.sel = null;
  renderHsAnalysisPage();
};
/* 사이드바 하위 메뉴에서 바로 그 탭으로 들어간다 (goHsb 와 같은 모양) */
window.goHsa = function (kind) {
  var H = window._HSA;
  if (kind && H.kind !== kind) { H.kind = kind; H.sel = null; }
  if (typeof go === 'function') go('hsanalysis');
  else renderHsAnalysisPage();
};
window._hsaPick = function (id) {
  var H = window._HSA;
  H.sel = (H.sel === id) ? null : id;      /* 다시 누르면 접는다 */
  renderHsAnalysisPage();
};

/* ── 목록 ─────────────────────────────────────────────────────────────── */
function _hsaRows(kind) {
  return (window._HSA.list || [])
    .filter(function (r) { return r && (r.kind || 'own') === kind; })
    .slice()
    .sort(function (a, b) {
      /* 방송일 역순 → 같으면 분석일 역순 (같은 방송의 최신 분석이 위로) */
      var d = String(b.airDate || '').localeCompare(String(a.airDate || ''));
      if (d) return d;
      return String(b.analyzedAt || '').localeCompare(String(a.analyzedAt || ''));
    });
}

function _hsaTabsHtml(cur) {
  return '<div id="hsa-tabs" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">'
    + _HSA_TABS.map(function (t) {
      var n = _hsaRows(t.kind).length;
      var on = t.kind === cur;
      return '<button type="button" onclick="window._hsaTab(&quot;' + t.kind + '&quot;)" '
        + 'title="' + _hsaAttr(t.desc) + '" '
        + 'style="flex:1 1 calc(50% - 4px);min-width:170px;height:42px;padding:0 12px;border-radius:10px;cursor:pointer;'
        + 'font-size:13.5px;font-weight:800;white-space:nowrap;'
        + (on ? ('background:' + t.color + ';color:#fff;border:1px solid ' + t.color + ';')
              : ('background:#fff;color:#475569;border:1px solid #e2e8f0;'))
        + '">' + _hsaEsc(t.label)
        + '<span style="font-size:11.5px;font-weight:700;margin-left:7px;opacity:.85">' + _hsaNum(n) + '</span>'
        + '</button>';
    }).join('')
    + '</div>';
}

/* 썸네일 — 없으면 방송사 색 바탕에 채널명을 적는다(깨진 이미지보다 낫다) */
function _hsaThumbHtml(r, h) {
  var u = _hsaUrl(r.thumb);
  var box = 'width:100%;height:' + h + 'px;border-radius:10px;overflow:hidden;flex:0 0 auto;';
  if (u) {
    return '<div style="' + box + 'background:#0f172a">'
      + '<img src="' + _hsaAttr(u) + '" alt="" loading="lazy" '
      + 'style="width:100%;height:100%;object-fit:cover;display:block">'
      + '</div>';
  }
  var c = _hsaColor(r.channel);
  return '<div style="' + box + 'background:linear-gradient(135deg,' + c + ',#1e293b);'
    + 'display:flex;align-items:center;justify-content:center;color:#fff;font-size:13px;font-weight:800;opacity:.9">'
    + _hsaEsc(r.channel || '방송') + '</div>';
}

/* 🚨 한 레코드 = 한 '분석' 이라 같은 방송이 여러 줄이 된다. 그대로 늘어놓으면
   썸네일·제품·가격·판매수량이 똑같아 '왜 똑같은 게 두 개냐' 로 읽힌다
   (사용자 신고 2026-12-30, 롯데 1차 방송의 11/10·12/30 분석 두 건).
   → 화면에서는 방송 하나에 카드 하나로 묶고, 그 안에 분석을 줄로 늘어놓는다.
   데이터는 그대로다 — 묶는 것은 보기뿐이다. */
function _hsaBcKey(r) {
  return [r.kind || 'own', r.channel || '', r.brand || '', r.round || '',
          r.airDate || '', r.airTime || '']
    .map(function (s) { return String(s).trim(); }).join('|');
}

/* rows 는 이미 방송일 역순 → 분석일 역순이라, head 가 그 방송의 최신 분석이 된다 */
function _hsaGroupBroadcasts(rows) {
  var out = [], seen = {};
  rows.forEach(function (r) {
    var k = _hsaBcKey(r);
    if (!seen[k]) { seen[k] = { key: k, head: r, items: [] }; out.push(seen[k]); }
    seen[k].items.push(r);
  });
  return out;
}

/* 영상은 방송에 딸린 것이라 분석 전체에서 모아 한 번만 보여 준다(주소로 중복 제거) */
function _hsaBcVideos(g) {
  var out = [], seen = {};
  g.items.forEach(function (x) {
    (Array.isArray(x.videos) ? x.videos : []).forEach(function (v) {
      var u = _hsaUrl(v && v.url); if (!u || seen[u]) return;
      seen[u] = 1; out.push({ name: (v && v.name) || '영상', url: u, size: v && v.size });
    });
    var vu = _hsaUrl(x.videoUrl);
    if (vu && !seen[vu]) { seen[vu] = 1; out.push({ name: '방송 다시 보기', url: vu }); }
  });
  return out;
}

/* 분석 한 줄 — 누르면 그 분석의 상세가 펴진다 */
function _hsaAnaRowHtml(r, c, open) {
  var gap = _hsaGapDays(r.airDate, r.analyzedAt);
  var docs = (Array.isArray(r.docs) ? r.docs : []).filter(function (d) { return _hsaUrl(d && d.url); });
  return '<div style="border-top:1px solid #f1f5f9">'
    + '<div onclick="window._hsaPick(&quot;' + _hsaSafeId(r.id) + '&quot;)" '
      + 'style="display:flex;gap:10px;align-items:flex-start;padding:11px 14px;cursor:pointer;'
      + (open ? 'background:#fbfcfe' : '') + '">'
      + '<div style="flex:0 0 auto;font-size:15px;line-height:1.45;color:'
        + (open ? c : '#94a3b8') + '">' + (open ? '▾' : '▸') + '</div>'
      + '<div style="flex:1 1 auto;min-width:0">'
        + '<div style="font-size:14px;font-weight:800;color:#0f172a;line-height:1.4;'
          + 'white-space:pre-wrap;word-break:break-word">' + _hsaEsc(r.title || '(제목 없음)') + '</div>'
        + '<div style="margin-top:3px;font-size:12px;color:#475569">'
          + '<b style="color:#0f172a">📊 분석</b> ' + _hsaEsc(_hsaDate(r.analyzedAt))
          + (gap != null ? ' <span style="color:#94a3b8">(+' + _hsaNum(gap) + '일)</span>' : '')
        + '</div>'
      + '</div>'
      /* 🚨 줄 전체가 눌리므로 버튼은 전파를 끊는다 */
      + '<button type="button" onclick="event.stopPropagation();window._hsaOpenEdit(&quot;'
        + _hsaSafeId(r.id) + '&quot;)" '
        + 'style="flex:0 0 auto;background:#fff;color:#64748b;border:1px solid #e2e8f0;font-size:11.5px;'
        + 'font-weight:700;padding:5px 11px;border-radius:8px;cursor:pointer">✏️ 수정</button>'
    + '</div>'
    + (docs.length ? '<div style="display:flex;gap:7px;flex-wrap:wrap;padding:0 14px 11px 38px">'
        + docs.map(function (d) {
            return '<a href="' + _hsaAttr(_hsaUrl(d.url)) + '" target="_blank" rel="noopener" '
              + 'style="text-decoration:none;background:#fff;color:#334155;border:1px solid #cbd5e1;'
              + 'font-size:11.5px;font-weight:700;padding:5px 11px;border-radius:8px">📊 '
              + _hsaEsc(d.name || '분석 자료') + '</a>';
          }).join('')
      + '</div>' : '')
    + (open ? _hsaDetailHtml(r) : '')
    + '</div>';
}

/* 방송 하나 = 카드 하나 */
function _hsaCardHtml(g, selId) {
  var r = g.head;
  var c = _hsaColor(r.channel);
  var open = g.items.some(function (x) { return String(x.id) === String(selId); });
  var vids = _hsaBcVideos(g);
  var many = g.items.length > 1;

  return '<div style="border:1px solid ' + (open ? c : '#e2e8f0') + ';border-radius:14px;background:#fff;'
      + 'box-shadow:0 1px 3px rgba(15,23,42,.06);overflow:hidden">'
    /* ── 방송 (한 번만) ────────────────────────────────────── */
    + '<div style="display:flex;gap:14px;padding:14px">'
      + '<div style="flex:0 0 212px;max-width:212px">' + _hsaThumbHtml(r, 120) + '</div>'
      + '<div style="flex:1 1 auto;min-width:0">'
        + '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:6px">'
          + '<span style="background:' + c + ';color:#fff;font-size:11px;font-weight:800;padding:2px 8px;border-radius:999px">'
            + _hsaEsc(r.channel || '-') + '</span>'
          + (r.brand ? '<span style="background:#f1f5f9;color:#334155;font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px">'
            + _hsaEsc(r.brand) + '</span>' : '')
          + (r.round ? '<span style="background:#fff7ed;color:#9a3412;font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px">'
            + _hsaEsc(r.round) + '</span>' : '')
          + (many ? '<span style="background:#eef2ff;color:#3730a3;font-size:11px;font-weight:800;padding:2px 8px;border-radius:999px">'
            + '분석 ' + _hsaNum(g.items.length) + '건</span>' : '')
        + '</div>'
        /* 🚨 사용자 지시: 방송한 날짜를 적는다. 분석 날짜는 아래 분석 줄마다 적는다 */
        + '<div style="font-size:13.5px;font-weight:800;color:#0f172a;margin-bottom:4px">'
          + '📺 방송 ' + _hsaEsc(_hsaDate(r.airDate))
          + (r.airTime ? ' <span style="font-weight:700;color:#475569">' + _hsaEsc(r.airTime) + '</span>' : '')
          + (r.runMin ? ' <span style="font-weight:700;color:#94a3b8">· ' + _hsaNum(r.runMin) + '분</span>' : '')
        + '</div>'
        + (r.product ? '<div style="font-size:12.5px;color:#64748b;line-height:1.5;'
          + 'white-space:pre-wrap;word-break:break-word">' + _hsaEsc(r.product) + '</div>' : '')
        + ((r.price || r.sold) ? '<div style="margin-top:7px;font-size:12px;color:#475569">'
            + (r.price ? '<b style="color:#0f172a">' + _hsaWon(r.price) + '</b>' : '')
            + (r.price && r.sold ? ' · ' : '')
            + (r.sold ? _hsaNum(r.sold) + '세트' : '')
          + '</div>' : '')
        + (vids.length ? '<div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:10px">'
            + vids.map(function (v) {
                return '<a href="' + _hsaAttr(v.url) + '" target="_blank" rel="noopener" '
                  + 'style="text-decoration:none;background:' + c + ';color:#fff;font-size:11.5px;'
                  + 'font-weight:800;padding:6px 12px;border-radius:8px">▶ ' + _hsaEsc(v.name)
                  + (v.size ? ' <span style="font-weight:600;opacity:.8">' + _hsaEsc(v.size) + '</span>' : '')
                  + '</a>';
              }).join('')
          + '</div>' : '')
      + '</div>'
    + '</div>'
    /* ── 이 방송의 분석들 ──────────────────────────────────── */
    + '<div style="background:#f8fafc">'
      + (many ? '<div style="padding:9px 14px 2px;font-size:11.5px;font-weight:800;color:#94a3b8;letter-spacing:.3px">'
          + '이 방송의 분석 ' + _hsaNum(g.items.length) + '건 · 분석일 최신순</div>' : '')
      + g.items.map(function (x) { return _hsaAnaRowHtml(x, c, String(x.id) === String(selId)); }).join('')
      /* 같은 방송에 분석을 더할 때 방송 정보를 다시 적게 하면 키가 어긋나 안 묶인다 */
      + '<div style="padding:9px 14px 11px;border-top:1px solid #f1f5f9">'
        + '<button type="button" onclick="window._hsaOpenEdit(&quot;&quot;,&quot;' + _hsaSafeId(r.id) + '&quot;)" '
          + 'style="background:#fff;color:#475569;border:1px dashed #cbd5e1;font-size:11.5px;font-weight:700;'
          + 'padding:6px 12px;border-radius:8px;cursor:pointer">+ 이 방송에 분석 추가</button>'
        /* 벤치마크 방송만 — 작업표 띠 또는 'Greg 에게 분석 요청' 버튼 */
        + _hsaJobBandHtml(r)
      + '</div>'
    + '</div>'
    + '</div>';
}

/* ═══════════════════════════════════════════════════════════════════════
   벤치마크 방송 분석 요청 (v2.3.1033)

   뮤즈가 벤치마크 방송 영상을 올리면 → 작업표가 걸리고 슬랙으로 Greg 를 부른다
   → 이 PC 의 스케줄 세션이 집어 가 녹취·분석하고 **새 '분석' 레코드로 더한다.**

   🚨 사람(뮤즈·임원)과 에이전트가 같은 `shared/hsa_list` 를 쓴다 → 반드시 트랜잭션.
      통째로 덮으면 그 사이 들어온 분석이 사라진다(igPlans 와 같은 함정).
   🚨 덮어쓰지 않고 **더한다.** 뮤즈가 올린 분석은 그대로 두고 Greg 분석이 한 줄
      더 붙는다 — 방송 하나 = 카드 하나 구조(v2.3.1032)가 그걸 전제로 한다.
   ═══════════════════════════════════════════════════════════════════════ */

var HSA_JOB_STALE_MS = 40 * 60 * 1000;      /* running 이 40분 넘으면 죽은 작업 */
var HSA_GREG_UID = 'U0BNQ4F0N9L';           /* 슬랙 Greg — 원시 멘션이어야 깨운다 */

function _hsaFs() {
  var db = window._firebaseDb, docF = window._firestoreDoc;
  var getFn = window._firestoreGetDocFromServer || window._firestoreGetDoc;
  var setFn = window._firestoreSetDoc;
  if (!db || !docF || !getFn || !setFn) throw new Error('Firestore 준비 안 됨');
  return { db: db, docF: docF, getFn: getFn, setFn: setFn, txFn: window._firestoreRunTransaction };
}

/* shared/hsa_list 를 트랜잭션으로 읽고-쓴다. mutate(arr) 가 새 배열을 돌려준다. */
async function _hsaMutate(mutate) {
  var fs = _hsaFs();
  var coll = 'shared';
  try { if (typeof _sharedSettingCollection === 'function') coll = _sharedSettingCollection(HSA_KEY); } catch (_) {}
  var ref = fs.docF(fs.db, coll, HSA_KEY);
  var read = function (snap) {
    var v = (snap && snap.exists && snap.exists()) ? snap.data().value : null;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { v = null; } }
    return Array.isArray(v) ? v : [];
  };
  var next;
  if (typeof fs.txFn === 'function') {
    next = await fs.txFn(fs.db, async function (tx) {
      var cur = read(await tx.get(ref));
      var out = mutate(cur.slice());
      if (!Array.isArray(out)) throw new Error('mutate 가 배열을 돌려주지 않았다');
      tx.set(ref, { value: JSON.stringify(out) }, { merge: true });
      return out;
    });
  } else {
    /* 트랜잭션이 없으면 읽고-쓰기 (단독 사용 시점에만 일어난다) */
    var cur0 = read(await fs.getFn(ref));
    next = mutate(cur0.slice());
    if (!Array.isArray(next)) throw new Error('mutate 가 배열을 돌려주지 않았다');
    await fs.setFn(ref, { value: JSON.stringify(next) }, { merge: true });
  }
  window._HSA.list = next;
  window._HSA.loaded = true;
  try { localStorage.setItem('reniv_shared_' + HSA_KEY, JSON.stringify(next)); } catch (_) {}
  return next;
}

function _hsaHasVideo(r) {
  if (!r) return false;
  if (_hsaUrl(r.videoUrl)) return true;
  return (Array.isArray(r.videos) ? r.videos : []).some(function (v) { return !!_hsaUrl(v && v.url); });
}
/* 분 단위 판매량이 있어야 멘트×판매 그래프가 그려진다 — GS샵만 공개한다.
   롯데·CJ·현대는 비공개라 멘트·구성 분석까지만 된다. */
function _hsaSalesOpen(r) { return String((r && r.channel) || '').trim() === 'GS샵'; }

/* 🚨 집어 갈 수 있는지는 이 함수 하나에서만 판단한다 — Queue 와 Claim 이 같은
   조건을 봐야 한다. 어긋나면 목록엔 뜨는데 잠기지 않아 매번 집었다 놨다 한다
   (인스타 시안 쪽에서 실제로 겪었다). */
function _hsaJobTakeable(r, nowMs) {
  if (!r || r.kind !== 'other') return false;
  var j = r.analyzeJob; if (!j) return false;
  if (!_hsaHasVideo(r)) return false;
  if (j.status === 'queued') return true;
  if (j.status === 'running') {
    var t = Date.parse(j.claimedAt || '') || 0;
    return t > 0 && (nowMs - t) > HSA_JOB_STALE_MS;   /* 죽은 작업만 되살린다 */
  }
  return false;
}

function _hsaBrief(r) {
  var j = r.analyzeJob || {};
  return {
    id: r.id,
    channel: r.channel || '', brand: r.brand || '', round: r.round || '',
    airDate: r.airDate || '', airTime: r.airTime || '', runMin: r.runMin || 0,
    product: r.product || '', price: r.price || 0, sold: r.sold || 0,
    thumb: r.thumb || '',
    videos: _hsaBcVideos({ items: [r] }),
    docs: (Array.isArray(r.docs) ? r.docs : []).map(function (d) {
      return { name: (d && d.name) || '자료', url: _hsaUrl(d && d.url) };
    }).filter(function (d) { return !!d.url; }),
    /* 이미 올라와 있는 분석(뮤즈 등) — 덮지 말고 참고만 한다 */
    priorAnalysis: (window._HSA.list || []).filter(function (x) {
      return x && _hsaBcKey(x) === _hsaBcKey(r);
    }).map(function (x) {
      return { id: x.id, title: x.title || '', analyzedAt: x.analyzedAt || '', by: x.by || '',
               summary: x.summary || '', findings: x.findings || [], actions: x.actions || [], note: x.note || '' };
    }),
    note: j.note || '',
    /* 🚨 false 면 멘트×판매 그래프를 만들 수 없다 — 멘트·구성 분석까지만 한다 */
    salesAvailable: _hsaSalesOpen(r),
    hsbHint: _hsaSalesOpen(r) && r.airDate
      ? 'gs-' + String(r.airDate).replace(/-/g, '') + '-' + String(r.airTime || '').replace(':', '')
      : '',
  };
}

/* ── 에이전트 창구 넷 — 전부 트랜잭션·멱등 ─────────────────────────── */

/* 만들 것 목록(읽기). 잠그지 않는다. */
window.hsaAnalyzeQueue = async function () {
  await _hsaLoad(true);
  var now = Date.now();
  return (window._HSA.list || []).filter(function (r) { return _hsaJobTakeable(r, now); })
    .map(function (r) { return _hsaBrief(r); });
};

/* queued → running. 겹쳐 돌아도 한 번만 집힌다. */
window.hsaAnalyzeClaim = async function (id) {
  var got = null, now = Date.now();
  await _hsaMutate(function (arr) {
    var i = arr.findIndex(function (x) { return x && String(x.id) === String(id); });
    if (i < 0) return arr;
    if (!_hsaJobTakeable(arr[i], now)) return arr;      /* 이미 다른 쪽이 집었다 */
    var j = Object.assign({}, arr[i].analyzeJob, {
      status: 'running', claimedAt: new Date().toISOString(), error: '',
    });
    arr[i] = Object.assign({}, arr[i], { analyzeJob: j });
    got = _hsaBrief(arr[i]);
    return arr;
  });
  return got;
};

/* 끝났다 — 새 '분석' 레코드를 **더한다**(기존 분석은 건드리지 않는다).
   방송 칸은 원본에서 그대로 물려받아야 _hsaBcKey 가 맞아 한 카드에 묶인다. */
window.hsaAnalyzeDone = async function (id, result) {
  var res = result || {}, out = null;
  await _hsaMutate(function (arr) {
    var i = arr.findIndex(function (x) { return x && String(x.id) === String(id); });
    if (i < 0) return arr;
    var src = arr[i], j = src.analyzeJob || {};
    if (j.status === 'done' && j.resultId) {            /* 멱등 — 두 번 불러도 하나 */
      out = { id: j.resultId, already: true };
      return arr;
    }
    var nid = 'hsa-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    var rec = {
      id: nid, kind: 'other',
      /* 방송 칸 — 손으로 다시 적으면 키가 어긋나 카드가 둘로 갈린다 */
      channel: src.channel, brand: src.brand, round: src.round,
      airDate: src.airDate, airTime: src.airTime, runMin: src.runMin,
      price: src.price, sold: src.sold, product: src.product,
      thumb: src.thumb, videos: src.videos, videoUrl: src.videoUrl,
      /* 분석 칸 — 에이전트가 채운다 */
      title: String(res.title || '').trim() || '방송 분석',
      analyzedAt: String(res.analyzedAt || '').trim() || _hsaToday(),
      summary: String(res.summary || ''),
      findings: Array.isArray(res.findings) ? res.findings : [],
      actions: Array.isArray(res.actions) ? res.actions : [],
      docs: (Array.isArray(res.docs) ? res.docs : []).map(function (d) {
        return { name: (d && d.name) || '자료', url: _hsaUrl(d && d.url) };
      }).filter(function (d) { return !!d.url; }),
      note: String(res.note || ''),
      by: String(res.by || 'Greg'),
      createdAt: new Date().toISOString(),
    };
    arr[i] = Object.assign({}, src, {
      analyzeJob: Object.assign({}, j, {
        status: 'done', doneAt: new Date().toISOString(), error: '', resultId: nid,
      }),
    });
    arr.push(rec);
    out = { id: nid, already: false };
    return arr;
  });
  return out;
};

/* running → queued(재시도) 또는 error(사람에게). */
window.hsaAnalyzeRelease = async function (id, err) {
  var msg = String(err == null ? '' : err).slice(0, 500);
  await _hsaMutate(function (arr) {
    var i = arr.findIndex(function (x) { return x && String(x.id) === String(id); });
    if (i < 0) return arr;
    var j = arr[i].analyzeJob; if (!j || j.status !== 'running') return arr;
    arr[i] = Object.assign({}, arr[i], {
      analyzeJob: Object.assign({}, j, msg
        ? { status: 'error', error: msg, doneAt: new Date().toISOString() }
        : { status: 'queued', claimedAt: '', error: '' }),
    });
    return arr;
  });
  return true;
};

/* ── 슬랙으로 Greg 부르기 ──────────────────────────────────────────────
   🚨 ERP 는 '알리기만' 한다. 실제 분석은 이 PC 의 스케줄 세션이 큐를 보고
      한다 — 슬랙이 안 가도 파이프라인은 돈다(알림을 믿고 설계하지 않는다).
   Greg 의 게이트웨이는 `SLACK_ALLOW_BOTS=mentions` 라 **원시 `<@U…>` 멘션**
   이어야 깨어난다. `@Greg` 글자로 적으면 안 된다. */
async function _hsaSlackAsk(r) {
  try {
    var s = (typeof DB !== 'undefined' && DB && DB.appSettings) || {};
    if (!s.slackHsaEnabled) return false;
    var url = (typeof _cleanWebhookUrl === 'function')
      ? _cleanWebhookUrl(s.slackHsaWebhookUrl || '') : String(s.slackHsaWebhookUrl || '').trim();
    if (!url) return false;
    var vids = _hsaBcVideos({ items: [r] });
    var lines = [
      '<@' + HSA_GREG_UID + '> 벤치마크 방송 분석 요청이 들어왔습니다.',
      '*' + (r.channel || '') + ' · ' + (r.brand || '') + '*'
        + (r.round ? ' · ' + r.round : ''),
      '방송 ' + _hsaDate(r.airDate) + (r.airTime ? ' ' + r.airTime : '')
        + (r.runMin ? ' · ' + r.runMin + '분' : ''),
    ];
    if (r.product) lines.push('구성 ' + r.product);
    vids.forEach(function (v) { lines.push('영상 <' + v.url + '|' + v.name + '>'); });
    if (r.analyzeJob && r.analyzeJob.note) lines.push('요청 ' + r.analyzeJob.note);
    lines.push(_hsaSalesOpen(r)
      ? '_GS샵이라 분 단위 판매량이 있습니다 — 멘트×판매 그래프까지 가능합니다._'
      : '_' + (r.channel || '이 방송사') + '는 판매 수량을 공개하지 않습니다 — 멘트·구성 분석까지입니다._');
    var kind = (typeof _detectWebhookKind === 'function') ? _detectWebhookKind(url) : 'slack';
    var body = (typeof _buildWebhookPayload === 'function')
      ? _buildWebhookPayload(kind, 'test', { text: lines.join('\n') })
      : { text: lines.join('\n') };
    if (typeof _postWebhook === 'function') await _postWebhook(url, kind, body);
    return true;
  } catch (e) { console.warn('[HSA] 슬랙 알림 실패', e); return false; }
}

/* 분석 요청 걸기 — 버튼과 저장 경로가 같은 함수를 본다 */
async function _hsaQueueJob(id, note, silent) {
  var asked = null;
  await _hsaMutate(function (arr) {
    var i = arr.findIndex(function (x) { return x && String(x.id) === String(id); });
    if (i < 0) return arr;
    var j = arr[i].analyzeJob || {};
    if (j.status === 'running') return arr;              /* 돌고 있는 걸 가로채지 않는다 */
    var by = '';
    try { by = (window.currentUser && (currentUser.name || currentUser.email)) || ''; } catch (_) {}
    arr[i] = Object.assign({}, arr[i], {
      analyzeJob: { status: 'queued', at: new Date().toISOString(), by: by,
                    note: String(note || j.note || ''), claimedAt: '', error: '' },
    });
    asked = arr[i];
    return arr;
  });
  if (asked) {
    await _hsaSlackAsk(asked);
    if (!silent && typeof showNotif === 'function') showNotif('Greg 에게 분석을 요청했습니다', 'success');
  }
  return !!asked;
}

window._hsaAnalyzeAsk = async function (id) {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  var r = (window._HSA.list || []).filter(function (x) { return x && String(x.id) === String(id); })[0];
  if (!r) return;
  if (!_hsaHasVideo(r)) {
    if (typeof showNotif === 'function') showNotif('먼저 방송 영상 링크를 걸어 주세요', 'warning');
    return;
  }
  var note = '';
  try { note = window.prompt('Greg 에게 더 볼 것이 있으면 적어 주세요 (비워도 됩니다)', (r.analyzeJob && r.analyzeJob.note) || '') || ''; }
  catch (_) { note = ''; }
  await _hsaQueueJob(id, note, false);
  renderHsAnalysisPage();
};

window._hsaAnalyzeCancel = async function (id) {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  await _hsaMutate(function (arr) {
    var i = arr.findIndex(function (x) { return x && String(x.id) === String(id); });
    if (i < 0) return arr;
    var j = arr[i].analyzeJob;
    if (!j || j.status === 'running') return arr;        /* 돌고 있으면 무르지 않는다 */
    var n = Object.assign({}, arr[i]); delete n.analyzeJob;
    arr[i] = n;
    return arr;
  });
  renderHsAnalysisPage();
};

/* 분석 요청 알림을 보낼 슬랙 Webhook — 기능 화면에 둔다(세금계산서 쪽과 같은 결) */
function _hsaSlackBtnHtml() {
  var on = false;
  try { on = !!(DB.appSettings && DB.appSettings.slackHsaEnabled && DB.appSettings.slackHsaWebhookUrl); } catch (_) {}
  return '<button type="button" onclick="window._hsaSlackCfg()" title="분석 요청을 보낼 슬랙 채널" '
    + 'style="background:#fff;color:' + (on ? '#15803d' : '#94a3b8') + ';border:1px solid '
    + (on ? '#86efac' : '#e2e8f0') + ';font-size:12.5px;font-weight:700;padding:8px 12px;'
    + 'border-radius:9px;cursor:pointer">' + (on ? '🔔 Greg 알림 켜짐' : '🔕 Greg 알림 꺼짐') + '</button>';
}
window._hsaSlackCfg = async function () {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  if (typeof DB === 'undefined' || !DB) return;
  if (!DB.appSettings) DB.appSettings = {};
  var cur = DB.appSettings.slackHsaWebhookUrl || '';
  var v;
  try {
    v = window.prompt(
      '분석 요청을 보낼 슬랙 Incoming Webhook URL\n'
      + '· #홈쇼핑분석 채널로 만든 것을 넣습니다\n'
      + '· 비우면 알림을 보내지 않습니다 (분석 자체는 그대로 돕니다)', cur);
  } catch (_) { return; }
  if (v === null || v === undefined) return;
  v = String(v).trim();
  if (v && typeof _cleanWebhookUrl === 'function') v = _cleanWebhookUrl(v);
  if (v && !/^https?:\/\//i.test(v)) {
    if (typeof showNotif === 'function') showNotif('http:// 또는 https:// 로 시작해야 합니다', 'warning');
    return;
  }
  DB.appSettings.slackHsaWebhookUrl = v;
  DB.appSettings.slackHsaEnabled = !!v;
  DB.appSettings.slackCfgTs = Date.now();
  try { saveData(); } catch (_) {}
  if (typeof showNotif === 'function')
    showNotif(v ? 'Greg 알림을 켰습니다' : 'Greg 알림을 껐습니다', 'success');
  renderHsAnalysisPage();
};

/* 카드 아래 띠 — 벤치마크 방송에만 나온다 */
var _HSA_JOB_UI = {
  queued:  { bg: '#fff7ed', bd: '#fdba74', fg: '#9a3412', tx: '⏳ Greg 분석 대기' },
  running: { bg: '#eff6ff', bd: '#93c5fd', fg: '#1e40af', tx: '🤖 Greg 분석 중' },
  error:   { bg: '#fef2f2', bd: '#fca5a5', fg: '#991b1b', tx: '⚠️ 분석 실패' },
};
function _hsaJobBandHtml(r) {
  if (!r || r.kind !== 'other') return '';
  var j = r.analyzeJob;
  if (!j || j.status === 'done') {
    if (!_hsaHasVideo(r)) return '';
    return '<button type="button" onclick="window._hsaAnalyzeAsk(&quot;' + _hsaSafeId(r.id) + '&quot;)" '
      + 'style="background:#fff;color:#0d6ebd;border:1px dashed #93c5fd;font-size:11.5px;font-weight:700;'
      + 'padding:6px 12px;border-radius:8px;cursor:pointer;margin-left:8px">🤖 Greg 에게 분석 요청</button>';
  }
  var u = _HSA_JOB_UI[j.status] || _HSA_JOB_UI.queued;
  return '<div style="margin-top:9px;background:' + u.bg + ';border:1px solid ' + u.bd + ';border-radius:9px;'
    + 'padding:8px 11px;font-size:11.5px;color:' + u.fg + ';font-weight:700;display:flex;gap:9px;'
    + 'align-items:center;flex-wrap:wrap">'
    + '<span>' + u.tx + '</span>'
    + (j.note ? '<span style="font-weight:600;opacity:.85">· ' + _hsaEsc(j.note) + '</span>' : '')
    + (j.error ? '<span style="font-weight:600;opacity:.85">· ' + _hsaEsc(j.error) + '</span>' : '')
    + (j.status !== 'running'
        ? '<button type="button" onclick="window._hsaAnalyzeCancel(&quot;' + _hsaSafeId(r.id) + '&quot;)" '
          + 'style="margin-left:auto;background:transparent;border:0;color:' + u.fg + ';opacity:.75;'
          + 'font-size:11px;font-weight:700;cursor:pointer;text-decoration:underline">요청 무르기</button>'
        : '')
    + '</div>';
}

function _hsaListBlock(items) {
  if (!items.length) return '';
  return items.map(function (s) { return '<li style="margin:0 0 6px;line-height:1.55">' + _hsaEsc(s) + '</li>'; }).join('');
}

function _hsaDetailHtml(r) {
  var find = (Array.isArray(r.findings) ? r.findings : []).filter(Boolean);
  var act = (Array.isArray(r.actions) ? r.actions : []).filter(Boolean);
  var h = '<div style="border-top:1px dashed #e2e8f0;padding:14px;background:#fbfcfe">';
  if (r.summary) {
    h += '<div style="font-size:13px;color:#0f172a;line-height:1.65;white-space:pre-wrap;word-break:break-word;'
      + 'background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px;margin-bottom:12px">'
      + _hsaEsc(r.summary) + '</div>';
  }
  if (find.length) {
    h += '<div style="margin-bottom:12px">'
      + '<div style="font-size:12.5px;font-weight:800;color:#7A1226;margin-bottom:6px">🔍 분석에서 나온 것</div>'
      + '<ul style="margin:0;padding-left:18px;font-size:12.5px;color:#334155">' + _hsaListBlock(find) + '</ul></div>';
  }
  if (act.length) {
    h += '<div style="margin-bottom:12px">'
      + '<div style="font-size:12.5px;font-weight:800;color:#0d6ebd;margin-bottom:6px">🎯 다음 방송에 적용할 것</div>'
      + '<ul style="margin:0;padding-left:18px;font-size:12.5px;color:#334155">' + _hsaListBlock(act) + '</ul></div>';
  }
  if (r.note) {
    h += '<div style="font-size:12px;color:#64748b;line-height:1.6;white-space:pre-wrap;word-break:break-word">'
      + '<b>메모</b> · ' + _hsaEsc(r.note) + '</div>';
  }
  return h + '</div>';
}

/* ── 페이지 ───────────────────────────────────────────────────────────── */
function renderHsAnalysisPage() {
  var host = document.getElementById('hsanalysis-root'); if (!host) return;
  var H = window._HSA;
  if (!H.loaded && !H.loading) {
    host.innerHTML = '<div style="padding:30px;color:#94a3b8;font-size:13px">방송 분석을 불러오는 중…</div>';
    _hsaLoad(false).then(function () { renderHsAnalysisPage(); })
      .catch(function (e) {
        host.innerHTML = '<div style="padding:30px;color:#dc2626;font-size:13px">불러오기 실패: '
          + _hsaEsc(e && e.message) + '</div>';
      });
    return;
  }
  var tab = _HSA_TABS.filter(function (t) { return t.kind === H.kind; })[0] || _HSA_TABS[0];
  var rows = _hsaRows(H.kind);

  var head = '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px">'
    + '<span style="font-size:12.5px;color:#64748b">' + _hsaEsc(tab.desc)
    + ' · 방송일 최신순</span>'
    /* 여러 사람이 같은 shared 문서를 고치므로 다시 읽을 길을 둔다 */
    + '<span style="margin-left:auto"></span>'
    + (H.kind === 'other' ? _hsaSlackBtnHtml() : '')
    + '<button type="button" onclick="window._hsaRefresh()" '
      + 'style="background:#fff;color:#64748b;border:1px solid #e2e8f0;font-size:12.5px;'
      + 'font-weight:700;padding:8px 12px;border-radius:9px;cursor:pointer">🔄 새로고침</button>'
    + '<button type="button" onclick="window._hsaOpenEdit(&quot;&quot;)" '
      + 'style="background:' + tab.color + ';color:#fff;border:0;font-size:12.5px;font-weight:800;'
      + 'padding:8px 14px;border-radius:9px;cursor:pointer">+ 분석 추가</button>'
    + '</div>';

  var body;
  if (!rows.length) {
    body = '<div style="padding:46px 24px;text-align:center;color:#94a3b8;font-size:13px;'
      + 'border:1px dashed #cbd5e1;border-radius:14px;background:#fff">'
      + '아직 ' + _hsaEsc(tab.label) + ' 분석이 없습니다.<br>'
      + '<span style="font-size:12px">오른쪽 위 <b>+ 분석 추가</b> 로 넣습니다.</span></div>';
  } else {
    /* 방송 단위로 묶은 뒤, 방송 연·월로 다시 묶어 '날짜별' 로 읽히게 한다 */
    var bcs = _hsaGroupBroadcasts(rows);
    var groups = [], seen = {};
    bcs.forEach(function (b) {
      var ym = String(b.head.airDate || '').slice(0, 7) || '날짜 미상';
      if (!seen[ym]) { seen[ym] = []; groups.push({ ym: ym, items: seen[ym] }); }
      seen[ym].push(b);
    });
    body = groups.map(function (g) {
      var lbl = /^\d{4}-\d{2}$/.test(g.ym)
        ? (g.ym.slice(0, 4) + '년 ' + Number(g.ym.slice(5, 7)) + '월') : g.ym;
      var na = g.items.reduce(function (s, b) { return s + b.items.length; }, 0);
      return '<div style="margin-bottom:10px">'
        + '<div style="font-size:12.5px;font-weight:800;color:#94a3b8;letter-spacing:.3px;margin:4px 0 8px">'
          + _hsaEsc(lbl) + ' <span style="font-weight:700;opacity:.8">· 방송 ' + _hsaNum(g.items.length) + '건'
          + (na > g.items.length ? ' · 분석 ' + _hsaNum(na) + '건' : '') + '</span></div>'
        + '<div style="display:flex;flex-direction:column;gap:10px">'
        + g.items.map(function (b) { return _hsaCardHtml(b, H.sel); }).join('')
        + '</div></div>';
    }).join('');
  }
  host.innerHTML = _hsaTabsHtml(H.kind) + head + body;
  _hsaSyncNav();
}
window.renderHsAnalysisPage = renderHsAnalysisPage;

window._hsaRefresh = function () {
  var H = window._HSA;
  H.loaded = false;
  renderHsAnalysisPage();
};

/* ── 추가 / 수정 모달 ─────────────────────────────────────────────────────
   🚨 모달을 어떤 `page` div 안에도 두지 않는다 (v2.3.1026 사고). body 에 직접
   만들어 붙이므로 구조적으로 그 함정에 걸리지 않는다. */
var _HSA_OV = 'hsa-edit-overlay';
function _hsaCloseEdit() {
  var ov = document.getElementById(_HSA_OV);
  if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
}
window._hsaCloseEdit = _hsaCloseEdit;

function _hsaField(label, id, val, ph, w) {
  return '<label style="display:flex;flex-direction:column;gap:4px;flex:' + (w || '1 1 160px') + '">'
    + '<span style="font-size:11.5px;font-weight:700;color:#64748b">' + _hsaEsc(label) + '</span>'
    + '<input id="' + id + '" value="' + _hsaAttr(val || '') + '" placeholder="' + _hsaAttr(ph || '') + '" '
    + 'style="height:34px;padding:0 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;width:100%;box-sizing:border-box">'
    + '</label>';
}
function _hsaArea(label, id, val, ph, rows, hint) {
  return '<label style="display:flex;flex-direction:column;gap:4px;flex:1 1 100%">'
    + '<span style="font-size:11.5px;font-weight:700;color:#64748b">' + _hsaEsc(label)
    + (hint ? ' <span style="font-weight:600;color:#94a3b8">' + _hsaEsc(hint) + '</span>' : '') + '</span>'
    + '<textarea id="' + id + '" rows="' + (rows || 3) + '" placeholder="' + _hsaAttr(ph || '') + '" '
    + 'style="padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;line-height:1.6;'
    + 'width:100%;box-sizing:border-box;resize:vertical;font-family:inherit">' + _hsaEsc(val || '') + '</textarea>'
    + '</label>';
}

window._hsaOpenEdit = function (id, seedId) {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  var H = window._HSA;
  var r = (H.list || []).filter(function (x) { return x && String(x.id) === String(id); })[0] || null;
  var isNew = !r;
  /* 같은 방송에 분석을 더하는 길 — 방송 정보를 손으로 다시 적게 하면
     _hsaBcKey 가 어긋나 카드가 둘로 갈린다. 물려주고 분석 칸만 비운다. */
  if (!r && seedId) {
    var s = (H.list || []).filter(function (x) { return x && String(x.id) === String(seedId); })[0];
    if (s) r = { kind: s.kind || 'own', channel: s.channel, brand: s.brand, round: s.round,
                 airDate: s.airDate, airTime: s.airTime, runMin: s.runMin,
                 price: s.price, sold: s.sold, product: s.product,
                 thumb: s.thumb, videos: s.videos, videoUrl: s.videoUrl,
                 analyzedAt: _hsaToday() };
  }
  r = r || { kind: H.kind, airDate: '', analyzedAt: _hsaToday() };
  _hsaCloseEdit();

  var ov = document.createElement('div');
  ov.id = _HSA_OV;
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:100015;'
    + 'display:flex;align-items:flex-start;justify-content:center;padding:28px 16px;overflow:auto';
  ov.dataset.editId = isNew ? '' : String(r.id);

  var vids = (Array.isArray(r.videos) ? r.videos : []).filter(function (v) { return v && v.url; });
  var docs = (Array.isArray(r.docs) ? r.docs : []).filter(function (d) { return d && d.url; });
  var lines = function (a) { return (Array.isArray(a) ? a : []).filter(Boolean).join('\n'); };
  var pairs = function (a) {
    return (Array.isArray(a) ? a : []).filter(function (x) { return x && x.url; })
      .map(function (x) { return (x.name || '') + ' | ' + x.url; }).join('\n');
  };

  ov.innerHTML = '<div style="background:#fff;border-radius:16px;width:min(840px,100%);max-height:none;'
    + 'box-shadow:0 20px 60px rgba(15,23,42,.3);overflow:hidden">'
    + '<div style="display:flex;align-items:center;gap:10px;padding:16px 18px;border-bottom:1px solid #e2e8f0">'
      + '<div style="font-size:15.5px;font-weight:800;color:#0f172a">'
        + (isNew ? '방송 분석 추가' : '방송 분석 수정') + '</div>'
      + '<button type="button" onclick="window._hsaCloseEdit()" '
        + 'style="margin-left:auto;background:#fff;border:1px solid #e2e8f0;border-radius:8px;width:30px;height:30px;'
        + 'cursor:pointer;font-size:15px;color:#64748b;line-height:1">✕</button>'
    + '</div>'
    + '<div style="padding:16px 18px;display:flex;flex-wrap:wrap;gap:11px">'
      + '<label style="display:flex;flex-direction:column;gap:4px;flex:1 1 160px">'
        + '<span style="font-size:11.5px;font-weight:700;color:#64748b">구분</span>'
        + '<select id="hsa-f-kind" style="height:34px;padding:0 8px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px">'
        + _HSA_TABS.map(function (t) {
            return '<option value="' + t.kind + '"' + (((r.kind || 'own') === t.kind) ? ' selected' : '') + '>'
              + _hsaEsc(t.label) + '</option>';
          }).join('')
        + '</select></label>'
      + _hsaField('방송사', 'hsa-f-channel', r.channel, '롯데홈쇼핑')
      + _hsaField('브랜드', 'hsa-f-brand', r.brand, '르니브')
      + _hsaField('회차', 'hsa-f-round', r.round, '1차 방송')
      + _hsaField('방송일', 'hsa-f-airdate', r.airDate, 'YYYY-MM-DD')
      + _hsaField('방송 시각', 'hsa-f-airtime', r.airTime, '07:15')
      + _hsaField('방송 길이(분)', 'hsa-f-runmin', r.runMin, '58')
      + _hsaField('분석일', 'hsa-f-ana', r.analyzedAt, 'YYYY-MM-DD')
      + _hsaField('판매가(원)', 'hsa-f-price', r.price, '179550')
      + _hsaField('판매 수량', 'hsa-f-sold', r.sold, '835')
      + _hsaField('분석 제목', 'hsa-f-title', r.title, '멘트 × 판매 수량 그래프 분석', '1 1 100%')
      + _hsaField('제품', 'hsa-f-product', r.product, '르니브 레드앰플 (블러드라임 안티에이징 앰플)', '1 1 100%')
      + _hsaArea('한눈에 보기', 'hsa-f-summary', r.summary, '이 분석의 결론을 두세 줄로', 3)
      + _hsaArea('분석에서 나온 것', 'hsa-f-find', lines(r.findings), '한 줄에 하나씩', 5, '— 한 줄에 하나')
      + _hsaArea('다음 방송에 적용할 것', 'hsa-f-act', lines(r.actions), '한 줄에 하나씩', 4, '— 한 줄에 하나')
      + _hsaArea('영상 (구글 드라이브)', 'hsa-f-videos', pairs(vids), '원본 | https://drive.google.com/file/d/…/view', 3,
          '— 「이름 | 링크」 한 줄에 하나')
      + _hsaArea('분석 자료', 'hsa-f-docs', pairs(docs), '분석 덱 | https://drive.google.com/…', 3,
          '— 「이름 | 링크」 한 줄에 하나')
      + '<div style="flex:1 1 100%;display:flex;gap:12px;align-items:flex-start;'
        + 'border-top:1px dashed #e2e8f0;padding-top:12px">'
        + '<div style="flex:0 0 190px">' + _hsaThumbHtml(r, 108) + '</div>'
        + '<div style="flex:1 1 auto;min-width:0">'
          + '<div style="font-size:11.5px;font-weight:700;color:#64748b;margin-bottom:5px">썸네일</div>'
          + '<input type="file" id="hsa-f-thumbfile" accept="image/*" '
            + 'onchange="window._hsaThumbUpload(this)" style="font-size:12px;max-width:100%">'
          + '<div style="font-size:11.5px;color:#94a3b8;margin-top:6px;line-height:1.5">'
            + '방송 화면을 캡처해 올립니다. 올리면 바로 저장됩니다.</div>'
          + '<input id="hsa-f-thumb" value="' + _hsaAttr(r.thumb || '') + '" placeholder="또는 이미지 URL" '
            + 'style="margin-top:7px;height:32px;padding:0 10px;border:1px solid #cbd5e1;border-radius:8px;'
            + 'font-size:12px;width:100%;box-sizing:border-box">'
        + '</div>'
      + '</div>'
      + _hsaArea('메모', 'hsa-f-note', r.note, '', 2)
    + '</div>'
    + '<div style="display:flex;gap:8px;padding:14px 18px;border-top:1px solid #e2e8f0;background:#f8fafc">'
      + (isNew ? '' : '<button type="button" onclick="window._hsaDelete()" '
        + 'style="background:#fff;color:#b91c1c;border:1px solid #fecaca;border-radius:9px;padding:9px 14px;'
        + 'font-size:12.5px;font-weight:700;cursor:pointer">삭제</button>')
      + '<button type="button" onclick="window._hsaCloseEdit()" '
        + 'style="margin-left:auto;background:#fff;color:#475569;border:1px solid #cbd5e1;border-radius:9px;'
        + 'padding:9px 16px;font-size:12.5px;font-weight:700;cursor:pointer">취소</button>'
      + '<button type="button" id="hsa-f-save" onclick="window._hsaSaveEdit()" '
        + 'style="background:#7A1226;color:#fff;border:0;border-radius:9px;padding:9px 20px;'
        + 'font-size:12.5px;font-weight:800;cursor:pointer">저장</button>'
    + '</div>'
    + '</div>';

  document.body.appendChild(ov);
  /* 🚨 ov.onclick 을 직접 쓰지 않는다 — 글자를 끌어 선택하다 배경에서 손을 떼면
     쓰던 내용이 통째로 날아간다(v2.3.1023). mousedown 까지 보는 공용 부품을 쓴다. */
  try {
    if (typeof _cpBackdropClose === 'function') _cpBackdropClose(ov, _hsaCloseEdit);
    else ov.addEventListener('click', function (e) { if (e.target === ov) _hsaCloseEdit(); });
  } catch (_) {}
};

/* 썸네일 업로드 — 올리는 즉시 그 레코드에 박는다(저장을 기다리면 창을 닫았을 때
   Storage 에만 남고 화면에서는 사라진다. 시안 미디어와 같은 이유) */
window._hsaThumbUpload = async function (input) {
  var f = input && input.files && input.files[0]; if (!f) return;
  if (f.size > 8 * 1024 * 1024) { if (typeof showNotif === 'function') showNotif('썸네일은 8MB 이하로 올려 주세요', 'error'); input.value = ''; return; }
  if (typeof window._storageUploadFile !== 'function') {
    if (typeof showNotif === 'function') showNotif('Storage 를 쓸 수 없습니다', 'error'); return;
  }
  try {
    if (typeof _showSavingOverlay === 'function') _showSavingOverlay('썸네일 올리는 중', f.name);
    var path = HSA_STORE + '/' + Date.now() + '_' + String(f.name).replace(/[^\w.\-]/g, '_');
    var url = await window._storageUploadFile(path, f);
    var el = document.getElementById('hsa-f-thumb'); if (el) el.value = url;
    var prev = document.querySelector('#' + _HSA_OV + ' img');
    if (prev) prev.src = url;
    else {
      /* 아직 썸네일이 없어 자리표시만 있던 경우 — 미리보기 칸을 갈아 끼운다 */
      var box = document.querySelector('#' + _HSA_OV + ' div[style*="flex:0 0 190px"]');
      if (box) box.innerHTML = _hsaThumbHtml({ thumb: url }, 108);
    }
    if (typeof showNotif === 'function') showNotif('썸네일을 올렸습니다. [저장] 을 눌러 주세요', 'success');
  } catch (e) {
    if (typeof showNotif === 'function') showNotif('썸네일 업로드 실패: ' + (e && e.message), 'error');
  } finally {
    if (typeof _hideSavingOverlay === 'function') { try { _hideSavingOverlay(); } catch (_) {} }
    else { var o = document.getElementById('saving-overlay'); if (o) o.style.display = 'none'; }
    if (input) input.value = '';
  }
};

function _hsaV(id) { var el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; }
function _hsaLines(id) {
  return _hsaV(id).split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
}
/* 「이름 | 링크」 줄을 {name,url} 로. 링크가 없는 줄은 버린다 */
function _hsaPairs(id) {
  return _hsaLines(id).map(function (s) {
    var i = s.lastIndexOf('|');
    var name = i >= 0 ? s.slice(0, i).trim() : '';
    var url = (i >= 0 ? s.slice(i + 1) : s).trim();
    if (!_hsaUrl(url)) return null;
    return { name: name || '열기', url: url };
  }).filter(Boolean);
}

window._hsaSaveEdit = async function () {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  var ov = document.getElementById(_HSA_OV); if (!ov) return;
  var H = window._HSA;
  var id = String(ov.dataset.editId || '');
  var airDate = _hsaV('hsa-f-airdate');
  var title = _hsaV('hsa-f-title');
  if (!airDate) { if (typeof showNotif === 'function') showNotif('방송일을 적어 주세요', 'error'); return; }
  if (!title) { if (typeof showNotif === 'function') showNotif('분석 제목을 적어 주세요', 'error'); return; }

  var kindEl = document.getElementById('hsa-f-kind');
  var rec = {
    kind: kindEl ? kindEl.value : 'own',
    channel: _hsaV('hsa-f-channel'),
    brand: _hsaV('hsa-f-brand'),
    round: _hsaV('hsa-f-round'),
    airDate: airDate,
    airTime: _hsaV('hsa-f-airtime'),
    runMin: Number(_hsaV('hsa-f-runmin')) || 0,
    analyzedAt: _hsaV('hsa-f-ana'),
    price: Number(String(_hsaV('hsa-f-price')).replace(/[^\d.]/g, '')) || 0,
    sold: Number(String(_hsaV('hsa-f-sold')).replace(/[^\d.]/g, '')) || 0,
    title: title,
    product: _hsaV('hsa-f-product'),
    summary: _hsaV('hsa-f-summary'),
    findings: _hsaLines('hsa-f-find'),
    actions: _hsaLines('hsa-f-act'),
    videos: _hsaPairs('hsa-f-videos'),
    docs: _hsaPairs('hsa-f-docs'),
    thumb: _hsaUrl(_hsaV('hsa-f-thumb')),
    note: _hsaV('hsa-f-note'),
  };
  rec.videoUrl = rec.videos.length ? rec.videos[0].url : '';

  var btn = document.getElementById('hsa-f-save');
  if (btn) { btn.disabled = true; btn.textContent = '저장 중…'; }

  var prev = null, idx = -1;
  if (id) {
    idx = (H.list || []).findIndex(function (x) { return x && String(x.id) === id; });
    if (idx >= 0) {
      prev = H.list[idx];
      H.list[idx] = Object.assign({}, prev, rec, { updatedAt: new Date().toISOString() });
    }
  }
  var isNewRec = idx < 0;
  if (idx < 0) {
    rec.id = 'hsa-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    rec.createdAt = new Date().toISOString();
    try { rec.by = (window.currentUser && (currentUser.name || currentUser.email)) || ''; } catch (_) { rec.by = ''; }
    H.list.push(rec);
  }

  var ok = await _hsaSaveList();
  if (!ok) {
    /* 🚨 저장이 실패하면 되돌리고 창을 닫지 않는다 — 쓰던 내용을 잃지 않는다 */
    if (idx >= 0 && prev) H.list[idx] = prev; else H.list.pop();
    if (btn) { btn.disabled = false; btn.textContent = '저장'; }
    if (typeof showNotif === 'function') showNotif('저장 실패 — 내용은 그대로 둡니다. 다시 눌러 주세요', 'error');
    return;
  }
  H.kind = rec.kind;
  _hsaCloseEdit();
  /* 🚨 벤치마크 방송을 '새로' 올렸고 영상이 걸려 있으면 바로 Greg 에게 요청한다
     (사용자 합의 2026-12-30: "방송영상을 업로드하면 슬랙에서 Greg에게 알림").
     ⚠ 이미 있는 레코드를 고친 때는 걸지 않는다 — 저장할 때마다 다시 요청하면 안 된다.
       그때는 카드의 [🤖 Greg 에게 분석 요청] 을 사람이 누른다. */
  var asked = false;
  if (isNewRec && rec.kind === 'other' && _hsaHasVideo(rec)) {
    try { asked = await _hsaQueueJob(rec.id, '', true); }
    catch (e) { console.warn('[HSA] 분석 요청 실패', e); }
  }
  renderHsAnalysisPage();
  if (typeof showNotif === 'function')
    showNotif(asked ? '저장했습니다 — Greg 에게 분석을 요청했습니다' : '저장했습니다', 'success');
};

window._hsaDelete = async function () {
  if (typeof requireWrite === 'function' && !requireWrite()) return;
  var ov = document.getElementById(_HSA_OV); if (!ov) return;
  var id = String(ov.dataset.editId || ''); if (!id) return;
  var H = window._HSA;
  var idx = (H.list || []).findIndex(function (x) { return x && String(x.id) === id; });
  if (idx < 0) return;
  var r = H.list[idx];
  if (!confirm('「' + (r.title || '') + '」 분석을 지웁니다.\n되돌릴 수 없습니다. 계속할까요?')) return;
  var prev = H.list.splice(idx, 1)[0];
  var ok = await _hsaSaveList();
  if (!ok) {
    H.list.splice(idx, 0, prev);
    if (typeof showNotif === 'function') showNotif('삭제 실패 — 그대로 둡니다', 'error');
    return;
  }
  /* 썸네일 Storage 파일은 지우지 않는다 — 사람이 올린 것을 되돌릴 수 없게 없애지 않는다
     (시안 '빼기' 와 같은 원칙). 목록에서만 뺀다. */
  _hsaCloseEdit();
  renderHsAnalysisPage();
  if (typeof showNotif === 'function') showNotif('지웠습니다', 'success');
};
