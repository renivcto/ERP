const fs=require('fs'), acorn=require('acorn');
const src=fs.readFileSync('C:/dev/ERP/index.html','utf8');
const lines=process.argv.slice(2).map(Number);
const re=/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let m, blocks=[], errs=0;
const lineOf=i=>src.slice(0,i).split('\n').length;
while((m=re.exec(src))){
  const code=m[1], start=m.index+m[0].indexOf('>')+1;
  const s=lineOf(start), e=lineOf(start+code.length);
  let ok=true, msg='';
  try{ acorn.parse(code,{ecmaVersion:2023,sourceType:'script'}); }
  catch(err){ try{ acorn.parse(code,{ecmaVersion:2023,sourceType:'module'}); }
    catch(e2){ ok=false; msg=e2.message; errs++; } }
  blocks.push({s,e,ok,msg});
}
blocks.forEach(b=>console.log(`  ${b.ok?'OK  ':'FAIL'} ${b.s}-${b.e}` + (b.msg?('  '+b.msg):'')));
console.log('\n수정한 줄이 파싱된 블록 안에 있는가:');
let miss=0;
lines.forEach(L=>{
  const b=blocks.find(b=>b.ok && L>=b.s && L<=b.e);
  console.log(`  줄 ${L}: ` + (b?`블록 ${b.s}-${b.e} 안 ✓`:'❌ 어느 파싱 블록에도 없다'));
  if(!b) miss++;
});
console.log(errs||miss ? `\n실패 — 파싱오류 ${errs}, 범위밖 ${miss}` : '\n전부 통과');
process.exit(errs||miss?1:0);
