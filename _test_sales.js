/* v2.3.966 홈 매출 집계 검증 — Firestore 에서 실제로 읽어 온 데이터로 돌린다 */
const fs = require('fs');
const src = fs.readFileSync('C:/dev/ERP/index.html', 'utf8');
function grab(sig) {
  const i = src.indexOf(sig); if (i < 0) throw new Error('못 찾음: ' + sig);
  let d = 0, st = false;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') { d++; st = true; }
    else if (src[j] === '}') { d--; if (st && d === 0) return src.slice(i, j + 1); }
  }
  throw new Error('끝 못 찾음');
}

// ── 실제 데이터 (2026-12-02 서버에서 읽음) ──────────────────────────
const REAL_SHIPMENTS = [
  { date:'2026-07-21', vatMode:'include', sellerName:'바로팜',
    lines:[{itemId:23,qty:100,price:12480,name:'글로우샷 30ml'},{itemId:21,qty:100,price:15210,name:'리뉴 60ml'}] },
  { date:'2026-08-12', vatMode:'include', sellerName:'바로팜',
    lines:[{itemId:23,qty:100,price:12480,name:'글로우샷 30ml'}] },
  { date:'2026-08-14', vatMode:'include', sellerName:'바로팜',
    lines:[{itemId:21,qty:100,price:15210,name:'리뉴 60ml'}] },
  { date:'2026-08-24', vatMode:'include', sellerName:'바로팜',
    lines:[{itemId:21,qty:500,price:15210,name:'리뉴 60ml'},{itemId:23,qty:500,price:12480,name:'글로우샷 30ml'}] },
  { date:'2026-09-10', vatMode:'include', sellerName:'바로팜',
    lines:[{itemId:21,qty:1000,price:15210,name:'리뉴 60ml'},{itemId:23,qty:1000,price:12480,name:'글로우샷 30ml'}] },
  { date:'2026-11-24', vatMode:'exclude', kind:'sale', sellerName:'(주)폭스앤플래닛',
    lines:[{itemId:46,qty:60,price:9750,name:'르리프트'},{itemId:46,qty:40,price:9750,name:'르리프트'}] },
];
// 쇼핑몰 월별 실측 합계 → 그 합계가 나오도록 주문 1건씩 만든다
const SHOP = { '2026-07':1112251, '2026-08':3325197, '2026-09':2433959,
               '2026-10':6759634, '2026-11':1025898, '2026-12':42000 };

const DB = { shops: [], items: [],
  shopOrders: Object.entries(SHOP).map(([ym, amt], i) =>
    ({ id:i, orderDate: ym + '-15', paymentAmount: amt, shopId: 1, qty: 1, productName:'X' })) };
let _consign = { loaded:true, shipments: REAL_SHIPMENTS };
const _mgLookupCogs = () => ({ cogs: 0 });     // 원가는 이 검증의 대상이 아니다
const _mgAllocateAds = () => 0;

const ctx = { DB, window:{ _consign }, _mgLookupCogs, _mgAllocateAds };
const body = grab('function _consignAmounts(') + '\n'
  + grab('function _homeConsignAggregate(') + '\n'
  + grab('function _homeSalesAggregate(') + '\n'
  + 'return {_homeSalesAggregate,_homeConsignAggregate,_consignAmounts};';
const A = new Function(...Object.keys(ctx), body)(...Object.values(ctx));

let fails = 0;
const ok = (c, m) => { console.log((c ? '  PASS ' : '  FAIL ') + m); if (!c) fails++; };
const won = n => Math.round(n).toLocaleString('ko-KR');

console.log('\n[1] 위탁·업체판매 금액이 세금계산서와 같은 방식으로 계산된다');
let c11 = A._homeConsignAggregate('2026-11');
ok(c11.count === 1, '11월 위탁·업체판매 1건 — 실제 ' + c11.count);
ok(c11.revGross === 1072500, 'VAT 별도 975,000 → 부가세 포함 1,072,500 — 실제 ' + won(c11.revGross));
ok(c11.rev === 975000, '공급가 975,000 — 실제 ' + won(c11.rev));
let c09 = A._homeConsignAggregate('2026-09');
ok(c09.revGross === 27690000, 'VAT 포함 건은 총액 그대로 27,690,000 — 실제 ' + won(c09.revGross));
// 세금계산서와 같이 **라인별로** 반올림한다(총액을 1.1 로 나누는 게 아니다)
//   15,210,000/1.1=13,827,273 + 12,480,000/1.1=11,345,455 = 25,172,728
ok(c09.rev === 25172728, '공급가는 라인별 반올림 합 25,172,728 — 실제 ' + won(c09.rev));

console.log('\n[2] ⚠ 이번 신고 건 — 11월 매출에 업체판매가 더해진다');
const nov = A._homeSalesAggregate('2026-11');
ok(nov.shopRevGross === 1025898, '쇼핑몰분은 그대로 1,025,898 — 실제 ' + won(nov.shopRevGross));
ok(nov.consignRevGross === 1072500, '위탁·업체판매 1,072,500 이 잡힌다');
ok(nov.revGross === 2098398, '11월 합계 2,098,398 (고치기 전엔 1,025,898) — 실제 ' + won(nov.revGross));

console.log('\n[3] 전월 대비가 바로잡힌다');
const dec = A._homeSalesAggregate('2026-12');
ok(dec.revGross === 42000, '12월은 42,000 그대로(위탁 없음) — 실제 ' + won(dec.revGross));
const mom = (dec.revGross - nov.revGross) / nov.revGross * 100;
const momOld = (42000 - 1025898) / 1025898 * 100;
ok(Math.abs(momOld + 95.9) < 0.05, '(대조) 고치기 전 표시값 -95.9% 재현 — ' + momOld.toFixed(1) + '%');
ok(Math.abs(mom + 98.0) < 0.05, '고친 뒤 -98.0% — 실제 ' + mom.toFixed(1) + '%');

console.log('\n[4] 다른 달도 맞다 (위탁이 섞인 달)');
[['2026-07',1112251,2769000],['2026-08',3325197,16614000],
 ['2026-09',2433959,27690000],['2026-10',6759634,0]].forEach(([ym, shop, cg]) => {
  const a = A._homeSalesAggregate(ym);
  ok(a.revGross === shop + cg, `${ym} = 쇼핑몰 ${won(shop)} + 위탁 ${won(cg)} = ${won(shop+cg)} — 실제 ${won(a.revGross)}`);
});

console.log('\n[5] 수수료·광고비는 위탁에 안 붙는다 (매출만 늘고 비용은 그대로)');
ok(nov.fee === 0 && nov.ads === 0, '수수료·광고 0 유지');
// 쇼핑몰 순매출은 반올림하지 않은 실수다 — 허용오차로 본다
ok(Math.abs(nov.rev - (1025898/1.1 + 975000)) < 0.5, '순매출 = 쇼핑몰 공급가 + 위탁 공급가 — 실제 ' + won(nov.rev));

console.log('\n[6] 위탁이 아직 안 불러와졌으면 예전과 똑같이 동작한다 (깨지지 않는다)');
ctx.window._consign = { loaded:false, shipments: [] };
const A2 = new Function(...Object.keys(ctx), body)(...Object.values(ctx));
const nov2 = A2._homeSalesAggregate('2026-11');
ok(nov2.revGross === 1025898, '빈 상태면 쇼핑몰분만 — 실제 ' + won(nov2.revGross));
ok(nov2.consignRevGross === 0, '위탁 0 → 화면에 분해 줄이 안 뜬다');

console.log('\n[7] _consign 자체가 없어도 터지지 않는다');
ctx.window._consign = undefined;
const A3 = new Function(...Object.keys(ctx), body)(...Object.values(ctx));
try { const r = A3._homeSalesAggregate('2026-11'); ok(r.revGross === 1025898, '예외 없이 돈다'); }
catch (e) { ok(false, '예외: ' + e.message); }

console.log('\n' + (fails ? '실패 ' + fails + '건' : '전부 통과'));
process.exit(fails ? 1 : 0);
