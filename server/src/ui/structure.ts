/**
 * Structure view: 3Dmol, with a clickable per-chain sequence and the
 * cross-chain interface computed in the browser.
 *
 * 3Dmol does not parse mmCIF — its bundle carries one "cif" string against
 * eight for "pdb" and loading through it yields a model with zero atoms and no
 * error. Engines emit both formats, so this converts mmCIF atom records to PDB
 * rather than refusing half the catalog.
 */
import { page } from './shell.ts';

const HEAD = `<script src="https://cdn.jsdelivr.net/npm/3dmol@2.5.5/build/3Dmol-min.js"></script>
<style>
  .bar { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 9px; }
  .stage {
    position: relative; height: min(52vh, 440px); min-height: 300px;
    border: 1px solid var(--line); border-radius: 8px; overflow: hidden; background: var(--stage);
  }
  /* 3Dmol measures offsetWidth/offsetHeight of the element it is handed, so
     this needs a box of its own, not just a sized ancestor. */
  #canvas { position: absolute; inset: 0; }
  .gate {
    position: absolute; inset: 0; display: grid; place-items: center; text-align: center;
    padding: 16px; background: var(--panel); z-index: 2; color: var(--muted); font-size: 13px;
  }
  .gate b { display: block; color: var(--hot); font-weight: 600; margin-bottom: 3px; }
  .seqs { margin-top: 12px; display: grid; gap: 9px; }
  .seq { border: 1px solid var(--line); border-radius: 8px; background: var(--panel); overflow: hidden; }
  .seq h2 {
    font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.07em;
    color: var(--muted); margin: 0; padding: 8px 11px; border-bottom: 1px solid var(--line);
    display: flex; justify-content: space-between; gap: 10px;
  }
  .seq h2 em { font-style: normal; font-weight: 400; text-transform: none; letter-spacing: 0; }
  .track { padding: 9px 11px 11px; overflow-x: auto; }
  .row { display: flex; flex-wrap: wrap; font-family: var(--mono); font-size: 12.5px; line-height: 1.85; }
  .res { width: 1.15ch; text-align: center; cursor: pointer; border-radius: 2px; border-bottom: 2px solid transparent; }
  .res[data-i="1"] { color: var(--hot); font-weight: 600; border-bottom-color: var(--hot); }
  .res:hover { background: color-mix(in srgb, var(--accent) 22%, transparent); }
  .res[aria-selected="true"] { background: var(--accent); color: #fff; }
  .legend { font-size: 11px; color: var(--muted); margin-top: 6px; }
  .foot { margin-top: 10px; font-size: 11.5px; color: var(--muted); }
</style>`;

const BODY = `
<div class="wrap">
  <div class="head"><h1 id="title">Structure</h1><div class="sub" id="did"></div></div>
  <div class="chips" id="chips"></div>
  <div class="bar" id="bar">
    <button class="act" type="button" id="b-iface" aria-pressed="true">Interface</button>
    <button class="act" type="button" id="b-side" aria-pressed="false">Side chains</button>
    <button class="act" type="button" id="b-surf" aria-pressed="false">Surface</button>
    <button class="act" type="button" id="b-reset">Reset</button>
  </div>
  <div class="stage"><div id="canvas"></div><div class="gate" id="gate">Waiting for coordinates&hellip;</div></div>
  <div class="seqs" id="seqs"></div>
  <div class="foot" id="foot"></div>
</div>`;

const SCRIPT = String.raw`
var CONTACT = 4.5;
var CHAIN_COLOR = ["#2f8f9d", "#c2410c", "#6d6875", "#3f7d20", "#8d5524"];
var AA3 = {ALA:"A",ARG:"R",ASN:"N",ASP:"D",CYS:"C",GLN:"Q",GLU:"E",GLY:"G",HIS:"H",ILE:"I",
  LEU:"L",LYS:"K",MET:"M",PHE:"F",PRO:"P",SER:"S",THR:"T",TRP:"W",TYR:"Y",VAL:"V",SEC:"U",PYL:"O",
  DAL:"a",DAR:"r",DAS:"d",DCY:"c",DGL:"e",DGN:"q",DHI:"h",DIL:"i",DLE:"l",DLY:"k",DPN:"f",
  DPR:"p",DSN:"s",DTH:"t",DTR:"w",DTY:"y",DVA:"v",MSE:"M"};

var viewer=null, chains=[], selected=null;
var on={iface:true, side:false, surf:false};

function gate(title, detail){
  var g=document.getElementById("gate"); g.hidden=false;
  g.innerHTML="";
  if(title){var b=document.createElement("b");b.textContent=title;g.appendChild(b);}
  var d=document.createElement("div");d.textContent=detail;g.appendChild(d);
}
window.__noData=function(reason){ gate(null, reason); };

/* ---------- mmCIF -> PDB atom records ---------- */
function cifToPdb(cif){
  var lines=cif.split("\n"), cols=[], start=-1;
  for(var i=0;i<lines.length;i++){
    if(lines[i].indexOf("_atom_site.")===0){cols.push(lines[i].trim().slice(11));start=i+1;}
    else if(cols.length && start===i) break;
  }
  if(!cols.length) return null;
  function ix(n){return cols.indexOf(n);}
  var C={g:ix("group_PDB"),el:ix("type_symbol"),an:ix("label_atom_id"),comp:ix("label_comp_id"),
    ch:ix("auth_asym_id")>=0?ix("auth_asym_id"):ix("label_asym_id"),
    sq:ix("auth_seq_id")>=0?ix("auth_seq_id"):ix("label_seq_id"),
    x:ix("Cartn_x"),y:ix("Cartn_y"),z:ix("Cartn_z"),m:ix("pdbx_PDB_model_num")};
  function pad(s,n,right){s=String(s);return right?(new Array(Math.max(0,n-s.length)+1).join(" ")+s):(s+new Array(Math.max(0,n-s.length)+1).join(" "));}
  var out=[], serial=1;
  for(var j=start;j<lines.length;j++){
    var L=lines[j];
    if(!L.trim()||L.charAt(0)==="#"||L.indexOf("loop_")===0||L.charAt(0)==="_") break;
    var f=L.trim().split(/\s+/);
    if(f.length<cols.length) continue;
    if(C.m>=0 && f[C.m]!=="1") continue;
    var name=f[C.an].replace(/"/g,"");
    out.push(
      pad(f[C.g]==="HETATM"?"HETATM":"ATOM  ",6)+
      pad(serial++,5,true)+" "+
      pad(name.length<4?" "+name:name,4)+" "+
      pad(f[C.comp],3,true)+" "+
      (f[C.ch]||"A").charAt(0)+
      pad(f[C.sq],4,true)+"    "+
      pad(Number(f[C.x]).toFixed(3),8,true)+
      pad(Number(f[C.y]).toFixed(3),8,true)+
      pad(Number(f[C.z]).toFixed(3),8,true)+
      "  1.00  0.00          "+pad(f[C.el],2,true));
  }
  out.push("END");
  return out.join("\n");
}

/* ---------- parse + interface ---------- */
function analyse(pdb){
  var byKey={}, order=[];
  var lines=pdb.split("\n");
  for(var i=0;i<lines.length;i++){
    var L=lines[i];
    if(L.indexOf("ATOM")!==0 && L.indexOf("HETATM")!==0) continue;
    var comp=L.substr(17,3).trim();
    if(comp==="HOH") continue;
    var el=(L.substr(76,2).trim()||L.substr(12,4).trim().charAt(0));
    if(el==="H"||el==="D") continue;
    var ch=L.charAt(21), sq=parseInt(L.substr(22,4),10);
    if(!isFinite(sq)) continue;
    var k=ch+"|"+sq;
    if(!byKey[k]){byKey[k]={chain:ch,seq:sq,comp:comp,one:AA3[comp]||"X",atoms:[]};order.push(k);}
    byKey[k].atoms.push([parseFloat(L.substr(30,8)),parseFloat(L.substr(38,8)),parseFloat(L.substr(46,8))]);
  }
  var res=order.map(function(k){return byKey[k];});
  // Grid hash, so this stays linear instead of N^2 over a few thousand atoms.
  var grid={}, cell=CONTACT;
  res.forEach(function(r){r.atoms.forEach(function(a){
    var k=Math.floor(a[0]/cell)+","+Math.floor(a[1]/cell)+","+Math.floor(a[2]/cell);
    (grid[k]||(grid[k]=[])).push([r,a]);
  });});
  var cut2=CONTACT*CONTACT, iface={};
  res.forEach(function(r){ r.atoms.forEach(function(a){
    var cx=Math.floor(a[0]/cell),cy=Math.floor(a[1]/cell),cz=Math.floor(a[2]/cell);
    for(var dx=-1;dx<=1;dx++)for(var dy=-1;dy<=1;dy++)for(var dz=-1;dz<=1;dz++){
      var bucket=grid[(cx+dx)+","+(cy+dy)+","+(cz+dz)]; if(!bucket) continue;
      for(var i=0;i<bucket.length;i++){
        var r2=bucket[i][0], b=bucket[i][1];
        if(r2.chain===r.chain) continue;
        var d2=(a[0]-b[0])*(a[0]-b[0])+(a[1]-b[1])*(a[1]-b[1])+(a[2]-b[2])*(a[2]-b[2]);
        if(d2<=cut2){ iface[r.chain+"|"+r.seq]=1; }
      }
    }
  });});
  var ids=[]; res.forEach(function(r){ if(ids.indexOf(r.chain)<0) ids.push(r.chain); });
  return ids.sort().map(function(id){
    var rs=res.filter(function(r){return r.chain===id;});
    return {
      id:id, n:rs.length,
      residues:rs.map(function(r){return {s:r.seq,c:r.one,t:r.comp,i:iface[r.chain+"|"+r.seq]?1:0};}),
      interface:rs.filter(function(r){return iface[r.chain+"|"+r.seq];}).map(function(r){return r.seq;})
    };
  });
}

/* ---------- render ---------- */
function colorOf(id){var i=0;chains.forEach(function(c,n){if(c.id===id)i=n;});return CHAIN_COLOR[i%CHAIN_COLOR.length];}

function paint(){
  if(!viewer) return;
  viewer.removeAllSurfaces(); viewer.removeAllLabels(); viewer.setStyle({},{});
  chains.forEach(function(c){ viewer.setStyle({chain:c.id},{cartoon:{color:colorOf(c.id)}}); });
  // A short chain is invisible as cartoon beside a domain, so always stick it.
  chains.forEach(function(c){ if(c.n<=30) viewer.addStyle({chain:c.id},{stick:{radius:0.18,colorscheme:"default"}}); });
  if(on.side) chains.forEach(function(c){ if(c.interface.length) viewer.addStyle({chain:c.id,resi:c.interface},{stick:{radius:0.13,colorscheme:"default"}}); });
  if(on.iface) chains.forEach(function(c){ if(c.interface.length) viewer.addStyle({chain:c.id,resi:c.interface},{cartoon:{color:"#e0631a"}}); });
  if(on.surf){
    var big=chains[0]; chains.forEach(function(c){ if(c.n>big.n) big=c; });
    viewer.addSurface($3Dmol.SurfaceType.VDW,{opacity:0.62,color:"#9bb0bb"},{chain:big.id});
  }
  if(selected){
    viewer.addStyle({chain:selected.chain,resi:[selected.seq]},{stick:{radius:0.26,colorscheme:"default"}});
    viewer.addLabel(selected.label,{position:{chain:selected.chain,resi:selected.seq},
      backgroundColor:"#0b7285",backgroundOpacity:0.85,fontColor:"white",fontSize:12});
  }
  viewer.render();
}

function pick(chain,seq,label,el){
  var prev=document.querySelectorAll('.res[aria-selected="true"]');
  for(var i=0;i<prev.length;i++) prev[i].removeAttribute("aria-selected");
  if(selected && selected.chain===chain && selected.seq===seq){ selected=null; paint(); viewer.zoomTo(); viewer.render(); return; }
  selected={chain:chain,seq:seq,label:label};
  el.setAttribute("aria-selected","true");
  paint(); viewer.zoomTo({chain:chain,resi:[seq]}); viewer.render();
}

function renderSequences(){
  var host=document.getElementById("seqs"); host.innerHTML="";
  chains.forEach(function(c){
    var box=document.createElement("section"); box.className="seq";
    var h=document.createElement("h2"); h.appendChild(document.createTextNode("Chain "+c.id));
    var em=document.createElement("em"); em.textContent=c.n+" residues · "+c.interface.length+" at the interface";
    h.appendChild(em); box.appendChild(h);
    var track=document.createElement("div"); track.className="track";
    var row=document.createElement("div"); row.className="row";
    c.residues.forEach(function(r){
      var s=document.createElement("span"); s.className="res"; s.textContent=r.c;
      s.setAttribute("data-i",String(r.i)); s.title=r.t+" "+r.s+(r.i?" · interface":""); s.tabIndex=0;
      s.onclick=function(){pick(c.id,r.s,r.t+r.s,s);};
      s.onkeydown=function(e){if(e.key==="Enter"||e.key===" "){e.preventDefault();pick(c.id,r.s,r.t+r.s,s);}};
      row.appendChild(s);
    });
    track.appendChild(row);
    var leg=document.createElement("div"); leg.className="legend";
    leg.textContent="Orange = within "+CONTACT+" Å of another chain. Click a residue to focus it.";
    track.appendChild(leg); box.appendChild(track); host.appendChild(box);
  });
}

window.__render=function(payload, summary){
  if(!payload || payload.kind!=="structure" || !payload.content){
    gate("Nothing to show","That tool result carried no coordinates.");
    return;
  }
  document.getElementById("title").textContent=(summary && summary.tool ? summary.tool+" design" : "Structure");
  document.getElementById("did").textContent=payload.design_id||"";

  var text=payload.content;
  if(payload.format==="mmcif"){
    var conv=cifToPdb(text);
    if(!conv){ gate("Could not read coordinates","The mmCIF carried no _atom_site records."); return; }
    text=conv;
  }

  chains=analyse(text);
  renderSequences();

  var chipHost=document.getElementById("chips"); chipHost.innerHTML="";
  function chip(k,v){var d=document.createElement("div");d.className="chip";
    var s=document.createElement("span");s.textContent=k;var b=document.createElement("b");b.textContent=v;
    d.appendChild(s);d.appendChild(b);chipHost.appendChild(d);}
  chip("format",(payload.format||"pdb").toUpperCase());
  chains.forEach(function(c){ chip("chain "+c.id, c.n+" res"); });
  var it=0; chains.forEach(function(c){ it+=c.interface.length; });
  chip("interface", it+" res");

  if(typeof $3Dmol==="undefined"){ gate("Viewer did not load","The 3Dmol script was blocked or failed to parse."); return; }
  var host=document.getElementById("canvas");
  if(!host.clientWidth||!host.clientHeight){
    gate("Viewer has no size","The canvas measured "+host.clientWidth+"x"+host.clientHeight+"px.");
    return;
  }
  try{
    var ground=getComputedStyle(document.documentElement).getPropertyValue("--stage").trim();
    viewer=$3Dmol.createViewer(host,{backgroundColor:ground||"#ffffff"});
    var model=viewer.addModel(text,"pdb");
    var atoms=(model&&model.selectedAtoms)?model.selectedAtoms({}).length:0;
    if(!atoms){ gate("No atoms parsed","The coordinates did not parse into a structure."); return; }
    paint(); viewer.zoomTo(); viewer.render();
    document.getElementById("gate").hidden=true;
    document.getElementById("foot").textContent=atoms.toLocaleString()+" atoms. Interface computed here, from heavy-atom contacts within "+CONTACT+" Å.";
    if(window.ResizeObserver){
      var t=0;
      new ResizeObserver(function(){clearTimeout(t);t=setTimeout(function(){try{viewer.resize();viewer.render();}catch(e){}},80);}).observe(host);
    }
  }catch(e){ gate("Could not render",String(e&&e.message||e)); return; }

  function toggle(id,key){var b=document.getElementById(id);
    b.onclick=function(){on[key]=!on[key];b.setAttribute("aria-pressed",String(on[key]));paint();};}
  toggle("b-iface","iface"); toggle("b-side","side"); toggle("b-surf","surf");
  document.getElementById("b-reset").onclick=function(){
    selected=null;
    var prev=document.querySelectorAll('.res[aria-selected="true"]');
    for(var i=0;i<prev.length;i++) prev[i].removeAttribute("aria-selected");
    paint(); viewer.zoomTo(); viewer.render();
  };
};
`;

export const structureHtml = () => page('Structure', HEAD, BODY, SCRIPT);
