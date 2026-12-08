// FME run-sheet screenshot → jobs. Works on Tesseract word boxes + the grid's vertical lines.
// Shared by the browser (window.FMEOCR) and node tests (module.exports).
(function(root){
// Find vertical grid lines: x columns that are non-white in almost every row. A wide run is a shaded column: use both edges.
function gridLines(px,w,h){
  const cnt=new Float32Array(w);let he=0;
  for(let y=0;y<h;y++){const o=y*w*4;let nw=0;for(let x=0;x<w;x+=3){const i=o+x*4;if((px[i]+px[i+1]+px[i+2])/3<249)nw++}
    if(nw<w/3*0.02)continue;he++;for(let x=0;x<w;x++){const i=o+x*4;if((px[i]+px[i+1]+px[i+2])/3<249)cnt[x]++}}
  const runs=[];for(let x=0;x<w;x++)if(cnt[x]>he*0.9){const r=runs[runs.length-1];if(r&&x-r.b<=1)r.b=x;else runs.push({a:x,b:x})}
  const out=[];for(const r of runs){if(r.b-r.a<=4)out.push((r.a+r.b)/2);else out.push(r.a,r.b)}
  return out;
}
// Row borders: thin light-grey lines, plus edges of shaded (selected) rows
function rowLines(px,w,h){
  const out=[];let prev=-9,prevDark=null;
  for(let y=0;y<h;y++){const o=y*w*4;let c=0,d=0;for(let x=0;x<w;x+=2){const i=o+x*4,l=(px[i]+px[i+1]+px[i+2])/3;if(l>=195&&l<249)c++;if(l<195)d++}
    const n=Math.ceil(w/2),dark=d>n*0.6;
    if(prevDark!==null&&dark!==prevDark){out.push(y);prev=y}
    else if(c>n*0.6){if(y-prev>3)out.push(y);prev=y}
    prevDark=dark}
  return out;
}
// Greyscale; any cell whose background is dark gets inverted, then shifted so its background is white.
function prep(px,w,h,lines){
  const xs=[0,...(lines||[]).map(Math.round),w];
  let ys=rowLines(px,w,h);if(ys.length<3){ys=[];for(let y=0;y<h;y+=24)ys.push(y)}
  ys=[0,...ys,h];
  const L=new Uint8Array(w*h);for(let p=0;p<w*h;p++){const i=p*4;L[p]=(px[i]*0.3+px[i+1]*0.59+px[i+2]*0.11)|0}
  for(let r=0;r<ys.length-1;r++)for(let k=0;k<xs.length-1;k++){
    const y0=ys[r],y1=ys[r+1],x0=xs[k],x1=xs[k+1];if(y1-y0<2||x1-x0<2)continue;
    const hist=new Uint32Array(256);let n=0;for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){hist[L[y*w+x]]++;n++}
    let acc=0,med=0;for(;med<255;med++){acc+=hist[med];if(acc*2>=n)break}
    let hi=0,lo=0;for(let v=0;v<256;v++){if(v>med+40)hi+=hist[v];else if(v<med-40)lo+=hist[v]}
    const inv=hi>lo*3&&hi>n*0.02,bg=inv?255-med:med;
    for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){let v=L[y*w+x];if(inv)v=255-v;v=Math.min(255,v+(255-bg));const i=(y*w+x)*4;px[i]=px[i+1]=px[i+2]=v}
  }
  return px;
}
const clean=t=>t.replace(/[|\[\]{}]/g,'').replace(/\s+/g,' ').trim();
const cut=t=>t.replace(/\s*(\.{2,}|…)\s*$/,'').replace(/\.{2,}|…/g,'').trim();
// words: [{text,x0,y0,x1,y1}], lines: x positions of vertical grid lines, w: image width
function parse(words,lines,w){
  words=words.filter(o=>clean(o.text));if(!words.length)return [];
  // rows: cluster by vertical centre
  const hs=words.map(o=>o.y1-o.y0).sort((a,b)=>a-b),lh=hs[hs.length>>1]||12;
  words.sort((a,b)=>(a.y0+a.y1)-(b.y0+b.y1));
  const rows=[];for(const o of words){const c=(o.y0+o.y1)/2;const r=rows[rows.length-1];if(r&&Math.abs(c-r.c)<lh*0.6){r.w.push(o);r.c=(r.c*(r.w.length-1)+c)/r.w.length}else rows.push({c,w:[o]})}
  // columns
  let edges=[0,...lines,w+1];
  if(lines.length<6){ // no grid: derive edges from gaps common to many rows
    const occ=new Uint16Array(w+2);for(const r of rows)for(const o of r.w)for(let x=Math.max(0,Math.floor(o.x0)-2);x<=Math.min(w,Math.ceil(o.x1)+2);x++)occ[x]++;
    edges=[0];let inGap=false,gs=0;for(let x=0;x<=w;x++){const g=occ[x]<rows.length*0.08;if(g&&!inGap){inGap=true;gs=x}else if(!g&&inGap){inGap=false;if(x-gs>lh*0.8)edges.push((gs+x)/2)}}edges.push(w+1);
  }
  const nc=edges.length-1;
  const grid=rows.map(r=>{const cells=Array(nc).fill('');r.w.sort((a,b)=>a.x0-b.x0);for(const o of r.w){const cx=(o.x0+o.x1)/2;let k=0;while(k<nc-1&&cx>edges[k+1])k++;cells[k]=(cells[k]?cells[k]+' ':'')+o.text}return cells.map(clean)}).filter(c=>c.some(Boolean));
  // pick columns by content
  const score=(f)=>{const s=Array(nc).fill(0);grid.forEach(c=>c.forEach((t,i)=>{if(t&&f(t,i))s[i]++}));return s};
  const best=(s,from=0,to=nc)=>{let b=-1,v=0;for(let i=from;i<to;i++)if(s[i]>v){v=s[i];b=i}return v>=Math.max(1,grid.length*0.3)?b:-1};
  const H={type:/^activity/i,time:/time ?due|^due/i,job:/con ?note|connote/i,client:/^customer/i,addr:/address(?!.*type)/i,sub:/^suburb/i,qty:/goods ?qty|^qty/i,wt:/^weight/i,cube:/^cubic|^cube/i};
  let hdr=null;for(const c of grid.slice(0,3)){const m={};let n=0;c.forEach((t,i)=>{for(const k in H)if(m[k]==null&&H[k].test(t)){m[k]=i;n++}});if(n>=4&&m.addr!=null){hdr=m;break}}
  const cType=hdr&&hdr.type!=null?hdr.type:best(score(t=>/(ELIVERY|ICK ?UP|PICKUP|P\/U)/i.test(t)));
  const cTime=hdr&&hdr.time!=null?hdr.time:best(score(t=>/^\d{1,2}[:.]\d{2}$/.test(t)));
  let cAddr=best(score(t=>/,/.test(t)&&/\d/.test(t)&&t.length>10));if(cAddr<0&&hdr)cAddr=hdr.addr;
  if(cAddr<0)return [];
  const cSub=hdr&&hdr.sub!=null&&hdr.sub>cAddr?hdr.sub:(cAddr+1<nc?cAddr+1:-1);
  const cJob=hdr&&hdr.job!=null?hdr.job:best(score((t,i)=>i<cAddr&&/^[A-Z]{0,6}\d[\dA-Z]{4,}/i.test(t.replace(/\s/g,''))&&!/^\d{1,2}\/\d/.test(t)&&!/^0?\d{3,4}$/.test(t)),0,cAddr);
  const cClient=hdr&&hdr.client!=null?hdr.client:cAddr-1>=0&&cAddr-1!==cJob?cAddr-1:-1;
  const num=t=>/^\d+(\.\d+)?$/.test(t.replace(/,/g,''));
  const ints=[],decs=[];for(let i=cAddr+1;i<nc;i++){const s=score(t=>num(t))[i];if(s>=grid.length*0.5){(score(t=>/^\d*\.\d{2,3}$/.test(t))[i]>=grid.length*0.5?decs:ints).push(i)}}
  let cCube=decs[0]??-1,cQty=ints[0]??-1,cWt=ints.length>2?ints.filter(i=>i<(cCube<0?nc:cCube)).pop()??-1:-1;
  if(hdr){if(hdr.cube!=null)cCube=hdr.cube;if(hdr.qty!=null)cQty=hdr.qty;cWt=hdr.wt!=null?hdr.wt:-1}
  const g=(c,i)=>i>=0?c[i]||'':'';
  return grid.map(c=>{
    const addr=g(c,cAddr);if(!addr||(!/,|\d/.test(addr)&&!g(c,cJob)))return null;
    const ty=g(c,cType);
    if(hdr&&c===grid[grid.indexOf(c)]&&H.addr.test(addr))return null;
    return {job:fixJob(cut(g(c,cJob).replace(/\s/g,''))),address:addr.replace(/(\d)([A-Z][a-z])/g,'$1 $2'),client:cut(g(c,cClient)),suburb:subClean(g(c,cSub)),
      qty:parseFloat(g(c,cQty))||0,weight:parseFloat(g(c,cWt))||0,cube:parseFloat(g(c,cCube))||0,
      due:(g(c,cTime).match(/^(\d{1,2})[:.](\d{2})$/)||[]).slice(1).map((v,i)=>i?v:v.padStart(2,'0')).join(':'),
      type:/(ICK|P\/U)/i.test(ty)?'P':'D'};
  }).filter(Boolean);
}
function fixJob(j){return j.replace(/^([A-Z]*)(.*)$/i,(m,a,b)=>a.replace(/0/g,'O')+b.replace(/[Oo]/g,'0'))}
function subClean(t){
  let w=cut(t).split(' ').filter(Boolean);if(!w.length)return '';
  w[0]=w[0][0].toUpperCase()+w[0].slice(1);
  const stop=w.findIndex((x,i)=>i>0&&(/^(home|hom|homes|business|busi)/i.test(x)||!/^[A-Za-z\u0100-\u017f'-]+$/.test(x)));if(stop>0)w=w.slice(0,stop);
  while(w.length>1&&(!/^[A-Z][A-Za-z\u0100-\u017f'-]+$/.test(w[w.length-1])||/^(Home|Deliv|Hom)$/i.test(w[w.length-1])))w.pop();
  if(/^[a-z]/.test(w[0][1]||'')===false&&w[0].length<2)return '';
  return w.join(' ');
}
const api={gridLines,prep,parse};
if(typeof module!=='undefined')module.exports=api;else root.FMEOCR=api;
})(this);
