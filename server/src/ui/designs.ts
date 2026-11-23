/**
 * Design pool view: distributions, a scatter, and a sortable table.
 *
 * Colour decision: one accent hue for every mark. Almost every job runs a
 * single engine, and a single series needs no categorical palette and no
 * legend. Where a pool does carry several engines, they are separated by small
 * multiples rather than by hue — which keeps the chart readable under colour
 * vision deficiency without needing a validated categorical ramp.
 *
 * Metric choice comes from the platform, not from a guess: the dataframe says
 * which metrics an engine did not produce, which are unreliable, and which are
 * comparable across engines. A metric that is constant across the pool cannot
 * rank anything and is dropped.
 */
import { page } from './shell.ts';

const HEAD = `<style>
  .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
  .controls label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600; }
  select {
    font: inherit; font-size: 12.5px; padding: 4px 8px; border-radius: 6px;
    border: 1px solid var(--line); background: var(--panel); color: var(--ink);
  }
  .plots { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; margin-bottom: 12px; }
  .card { border: 1px solid var(--line); border-radius: 8px; background: var(--panel); overflow: hidden; }
  .card h2 {
    font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.07em;
    color: var(--muted); margin: 0; padding: 9px 12px; border-bottom: 1px solid var(--line);
  }
  .card .body { padding: 10px 12px 12px; }
  svg { display: block; width: 100%; height: auto; overflow: visible; }
  .axis { stroke: var(--line); stroke-width: 1; }
  .grid { stroke: var(--grid); stroke-width: 1; }
  .tick { fill: var(--muted); font-size: 9.5px; font-family: var(--mono); }
  .alab { fill: var(--muted); font-size: 10px; font-weight: 600; letter-spacing: 0.04em; }
  .mark { fill: var(--accent); }
  .dot { fill: var(--accent); fill-opacity: 0.55; }
  .dot:hover { fill-opacity: 1; }
  .scroll { max-height: 400px; overflow: auto; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { text-align: right; padding: 5px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; font-variant-numeric: tabular-nums; }
  th:first-child, td:first-child { text-align: left; font-family: var(--mono); font-size: 11px; }
  th { position: sticky; top: 0; z-index: 1; background: var(--panel); cursor: pointer;
    font-weight: 600; color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; user-select: none; }
  th:hover { color: var(--ink); }
  tbody tr:hover { background: color-mix(in srgb, var(--accent) 7%, transparent); }
  .tip {
    position: fixed; pointer-events: none; z-index: 20; background: var(--panel);
    border: 1px solid var(--line); border-radius: 6px; padding: 5px 8px; font-size: 11.5px;
    font-family: var(--mono); box-shadow: 0 2px 10px rgba(0,0,0,0.14); opacity: 0; transition: opacity .1s;
  }
  .warn { font-size: 11.5px; color: var(--hot); margin-bottom: 8px; }
  .foot { margin-top: 10px; font-size: 11.5px; color: var(--muted); }
</style>`;

const BODY = `
<div class="wrap">
  <div class="head"><h1 id="title">Designs</h1><div class="sub" id="jid"></div></div>
  <div class="chips" id="chips"></div>
  <div class="warn" id="warn" hidden></div>
  <div class="controls" id="controls" hidden>
    <label for="mx">Distribution</label><select id="mx"></select>
    <label for="my">against</label><select id="my"></select>
  </div>
  <div class="plots" id="plots" hidden>
    <section class="card"><h2 id="h-hist">Distribution</h2><div class="body"><svg id="hist" viewBox="0 0 420 200" role="img"></svg></div></section>
    <section class="card"><h2 id="h-scatter">Scatter</h2><div class="body"><svg id="scatter" viewBox="0 0 420 200" role="img"></svg></div></section>
  </div>
  <section class="card"><h2 id="h-table">Designs</h2><div class="scroll"><div id="tablehost" class="msg">Waiting for data&hellip;</div></div></section>
  <div class="foot" id="foot"></div>
</div>
<div class="tip" id="tip"></div>`;

const SCRIPT = String.raw`
var rows=[], metrics=[], sortCol=null, sortDir=-1;
var TABLE_CAP=1000;

window.__noData=function(reason){
  var h=document.getElementById("tablehost");
  h.className="msg"; h.textContent=reason;
};

function fmt(v){
  if(v===null||v===undefined||v==="") return "";
  if(typeof v!=="number") return String(v);
  if(Number.isInteger(v)) return String(v);
  return Math.abs(v)>=100 ? v.toFixed(1) : v.toFixed(3);
}
function shortId(v){var s=String(v||"");return s.length>18?s.slice(0,8)+"…"+s.slice(-6):s;}
function vals(key){return rows.map(function(r){return r[key];}).filter(function(v){return typeof v==="number"&&isFinite(v);});}

var tip=document.getElementById("tip");
function showTip(e,text){tip.textContent=text;tip.style.opacity="1";
  tip.style.left=Math.min(window.innerWidth-tip.offsetWidth-8,e.clientX+12)+"px";
  tip.style.top=Math.max(4,e.clientY-tip.offsetHeight-8)+"px";}
function hideTip(){tip.style.opacity="0";}

function svgEl(n,attrs){var e=document.createElementNS("http://www.w3.org/2000/svg",n);
  for(var k in attrs) e.setAttribute(k,attrs[k]); return e;}

/* ---------- histogram ---------- */
function drawHist(key){
  var svg=document.getElementById("hist"); svg.innerHTML="";
  document.getElementById("h-hist").textContent=key+" distribution";
  var xs=vals(key); if(xs.length<2) return;
  var lo=Math.min.apply(null,xs), hi=Math.max.apply(null,xs);
  if(hi===lo){hi=lo+1;}
  var nb=Math.min(28,Math.max(8,Math.round(Math.sqrt(xs.length))));
  var bins=new Array(nb).fill(0);
  xs.forEach(function(v){var i=Math.min(nb-1,Math.floor((v-lo)/(hi-lo)*nb));bins[i]++;});
  var peak=Math.max.apply(null,bins);
  var W=420,H=200,L=38,R=8,T=10,B=28, pw=W-L-R, ph=H-T-B;

  [0,0.5,1].forEach(function(f){
    var y=T+ph-f*ph;
    svg.appendChild(svgEl("line",{x1:L,x2:W-R,y1:y,y2:y,"class":"grid"}));
    var t=svgEl("text",{x:L-6,y:y+3,"class":"tick","text-anchor":"end"});
    t.textContent=String(Math.round(f*peak)); svg.appendChild(t);
  });
  var bw=pw/nb;
  bins.forEach(function(c,i){
    if(!c) return;
    var h=c/peak*ph, x=L+i*bw;
    // 2px gap between adjacent fills; 4px rounded end anchored to the baseline.
    var r=svgEl("rect",{x:x+1,y:T+ph-h,width:Math.max(1,bw-2),height:h,rx:Math.min(4,bw/2),"class":"mark"});
    var a=lo+(i/nb)*(hi-lo), b=lo+((i+1)/nb)*(hi-lo);
    r.addEventListener("mousemove",function(e){showTip(e,c+" design"+(c===1?"":"s")+"  "+fmt(a)+"–"+fmt(b));});
    r.addEventListener("mouseleave",hideTip);
    svg.appendChild(r);
  });
  svg.appendChild(svgEl("line",{x1:L,x2:W-R,y1:T+ph,y2:T+ph,"class":"axis"}));
  [[lo,L],[hi,W-R]].forEach(function(p,i){
    var t=svgEl("text",{x:p[1],y:H-14,"class":"tick","text-anchor":i?"end":"start"});
    t.textContent=fmt(p[0]); svg.appendChild(t);
  });
  var al=svgEl("text",{x:L,y:H-2,"class":"alab"}); al.textContent=key; svg.appendChild(al);
}

/* ---------- scatter ---------- */
function drawScatter(kx,ky){
  var svg=document.getElementById("scatter"); svg.innerHTML="";
  document.getElementById("h-scatter").textContent=ky+" vs "+kx;
  var pts=rows.filter(function(r){return typeof r[kx]==="number"&&isFinite(r[kx])&&typeof r[ky]==="number"&&isFinite(r[ky]);});
  if(pts.length<2){
    var m=svgEl("text",{x:12,y:24,"class":"tick"}); m.textContent="Not enough paired values to plot."; svg.appendChild(m); return;
  }
  var xs=pts.map(function(r){return r[kx];}), ys=pts.map(function(r){return r[ky];});
  var x0=Math.min.apply(null,xs),x1=Math.max.apply(null,xs);
  var y0=Math.min.apply(null,ys),y1=Math.max.apply(null,ys);
  if(x1===x0)x1=x0+1; if(y1===y0)y1=y0+1;
  var W=420,H=200,L=44,R=10,T=10,B=28, pw=W-L-R, ph=H-T-B;
  var X=function(v){return L+(v-x0)/(x1-x0)*pw;}, Y=function(v){return T+ph-(v-y0)/(y1-y0)*ph;};

  [0,0.5,1].forEach(function(f){
    var y=T+ph-f*ph;
    svg.appendChild(svgEl("line",{x1:L,x2:W-R,y1:y,y2:y,"class":"grid"}));
    var t=svgEl("text",{x:L-6,y:y+3,"class":"tick","text-anchor":"end"});
    t.textContent=fmt(y0+f*(y1-y0)); svg.appendChild(t);
  });
  pts.forEach(function(r){
    var c=svgEl("circle",{cx:X(r[kx]),cy:Y(r[ky]),r:3.2,"class":"dot"});
    c.addEventListener("mousemove",function(e){showTip(e,shortId(r.design_id)+"  "+kx+" "+fmt(r[kx])+"  "+ky+" "+fmt(r[ky]));});
    c.addEventListener("mouseleave",hideTip);
    svg.appendChild(c);
  });
  svg.appendChild(svgEl("line",{x1:L,x2:W-R,y1:T+ph,y2:T+ph,"class":"axis"}));
  [[x0,L,"start"],[x1,W-R,"end"]].forEach(function(p){
    var t=svgEl("text",{x:p[1],y:H-14,"class":"tick","text-anchor":p[2]});
    t.textContent=fmt(p[0]); svg.appendChild(t);
  });
  var al=svgEl("text",{x:L,y:H-2,"class":"alab"}); al.textContent=kx; svg.appendChild(al);
}

/* ---------- table ---------- */
function renderTable(){
  var host=document.getElementById("tablehost");
  if(!rows.length){host.className="msg";host.textContent="No designs.";return;}
  var cols=["design_id"].concat(metrics.slice(0,7));
  var data=rows.slice();
  if(sortCol){
    data.sort(function(a,b){
      var x=a[sortCol],y=b[sortCol];
      if(x===null||x===undefined) return 1;
      if(y===null||y===undefined) return -1;
      return (x>y?1:x<y?-1:0)*sortDir;
    });
  }
  var shown=data.slice(0,TABLE_CAP);
  var t=document.createElement("table");
  var head=t.createTHead().insertRow();
  cols.forEach(function(c){
    var th=document.createElement("th"); th.scope="col"; th.tabIndex=0;
    th.textContent=(c==="design_id"?"design":c)+(sortCol===c?(sortDir===1?" ↑":" ↓"):"");
    var go=function(){ if(sortCol===c){sortDir=-sortDir;} else {sortCol=c;sortDir=-1;} renderTable(); };
    th.onclick=go;
    th.onkeydown=function(e){if(e.key==="Enter"||e.key===" "){e.preventDefault();go();}};
    head.appendChild(th);
  });
  var body=t.createTBody();
  shown.forEach(function(r){
    var tr=body.insertRow();
    cols.forEach(function(c){
      var cell=tr.insertCell();
      cell.textContent=c==="design_id"?shortId(r[c]):fmt(r[c]);
      if(c==="design_id") cell.title=String(r[c]||"");
    });
  });
  host.className=""; host.innerHTML=""; host.appendChild(t);
  document.getElementById("h-table").textContent="Designs ("+shown.length+(data.length>shown.length?" of "+data.length:"")+")";
}

window.__render=function(payload, summary){
  if(!payload || payload.kind!=="designs"){ window.__noData("That tool result carried no design rows."); return; }
  rows=payload.rows||[];
  var s=summary||{};

  document.getElementById("title").textContent=(payload.tool||"Designs");
  document.getElementById("jid").textContent=payload.job_id||"";

  // Trust the platform's own read on which metrics are real for this engine.
  var produced=s.metrics_produced||[];
  metrics=produced.filter(function(k){
    var seen={},n=0;
    for(var i=0;i<rows.length;i++){
      var v=rows[i][k];
      if(typeof v!=="number"||!isFinite(v)) continue;
      n++; seen[v]=1;
      if(Object.keys(seen).length>1) return true;
    }
    return false;
  });

  var chipHost=document.getElementById("chips"); chipHost.innerHTML="";
  function chip(k,v){var d=document.createElement("div");d.className="chip";
    var sp=document.createElement("span");sp.textContent=k;var b=document.createElement("b");b.textContent=v;
    d.appendChild(sp);d.appendChild(b);chipHost.appendChild(d);}
  chip("designs", String(payload.total||rows.length));
  chip("on this page", String(rows.length));
  chip("engine", payload.tool||"—");
  chip("live metrics", String(metrics.length));

  var notes=[];
  if(s.partial) notes.push(s.paging_note||("Showing "+rows.length+" of "+payload.total+"."));
  if((s.metrics_unreliable||[]).length) notes.push("Flagged unreliable for this engine: "+s.metrics_unreliable.join(", ")+".");
  if(notes.length){var w=document.getElementById("warn");w.hidden=false;w.textContent=notes.join(" ");}

  renderTable();

  if(metrics.length){
    var mx=document.getElementById("mx"), my=document.getElementById("my");
    metrics.forEach(function(k){
      [mx,my].forEach(function(sel){var o=document.createElement("option");o.value=k;o.textContent=k;sel.appendChild(o);});
    });
    mx.value=metrics[0]; my.value=metrics[Math.min(1,metrics.length-1)];
    document.getElementById("controls").hidden=false;
    document.getElementById("plots").hidden=false;
    var redraw=function(){ drawHist(mx.value); drawScatter(mx.value,my.value); };
    mx.onchange=redraw; my.onchange=redraw; redraw();
  }

  var bits=[];
  if(s.cross_tool_comparable && s.cross_tool_comparable.length) bits.push("Comparable across engines: "+s.cross_tool_comparable.join(", ")+".");
  if((s.metrics_not_produced||[]).length) bits.push("Not produced by this engine: "+s.metrics_not_produced.join(", ")+".");
  document.getElementById("foot").textContent=bits.join(" ");
};
`;

export const designsHtml = () => page('Designs', HEAD, BODY, SCRIPT);
