/* SWAPP Experience — couche d'effets posée sur l'accueil existant.
 * - Sillage de particules interactif dans le hero (#scl-feature)
 * - Cartes en 3D avec reflet lumineux au survol (souris uniquement)
 * - Apparition des rails au défilement, cartes en cascade
 * - Halo lumineux qui suit le curseur, éclats au clic, compteurs animés
 * Rien n'est retiré ni déplacé dans la page : en cas d'erreur, la page reste intacte.
 * Désactivation : ?fx=0 (mémorisé), réactivation : ?fx=1.
 * Coupé si prefers-reduced-motion, économie de données ou robot. */
(()=>{
'use strict';
if(window.SwappExperience)return;
let off=false;
try{
  const q=new URLSearchParams(location.search);
  if(q.get('fx')==='0')localStorage.setItem('swapp-fx','off');
  if(q.get('fx')==='1')localStorage.removeItem('swapp-fx');
  off=localStorage.getItem('swapp-fx')==='off';
}catch(_){}
const mm=s=>{try{return matchMedia(s).matches}catch(_){return false}};
const RM=mm('(prefers-reduced-motion: reduce)');
const SAVE=!!(navigator.connection&&navigator.connection.saveData);
const BOT=!!navigator.webdriver||/bot|crawl|spider|slurp|lighthouse/i.test(navigator.userAgent||'');
window.SwappExperience={version:'1',active:!(off||RM||SAVE||BOT),
  disable(){try{localStorage.setItem('swapp-fx','off')}catch(_){}location.reload()},
  enable(){try{localStorage.removeItem('swapp-fx')}catch(_){}location.reload()}};
if(off||RM||SAVE||BOT)return;

const FINE=mm('(pointer: fine)');
const SMALL=mm('(max-width: 760px)');
const DPR=Math.min(window.devicePixelRatio||1,1.5);
const safe=fn=>function(){try{return fn.apply(this,arguments)}catch(e){if(window.console)console.debug('[swapp-fx]',e)}};

/* =============== éclats (canvas plein écran, créé à la demande) =============== */
const fx={cv:null,ctx:null,parts:[],run:false};
function fxEnsure(){
  if(fx.cv&&fx.cv.isConnected)return;
  fx.cv=document.createElement('canvas');fx.cv.className='sxp-fx-canvas';fx.cv.setAttribute('aria-hidden','true');
  fx.ctx=fx.cv.getContext('2d');document.body.appendChild(fx.cv);fxSize();
}
function fxSize(){if(!fx.cv)return;fx.cv.width=Math.round(innerWidth*DPR);fx.cv.height=Math.round(innerHeight*DPR)}
const burst=safe(function(x,y,n,power){
  fxEnsure();
  for(let i=0;i<n;i++){
    const a=Math.random()*Math.PI*2,s=(1.5+Math.random()*5.5)*power;
    const c=Math.random();
    fx.parts.push({x:x*DPR,y:y*DPR,px:x*DPR,py:y*DPR,vx:Math.cos(a)*s*DPR,vy:Math.sin(a)*s*DPR-1.2*DPR,
      life:1,d:.014+Math.random()*.022,w:(1+Math.random()*1.8)*DPR,
      col:c<.62?'34,211,238':c<.86?'255,176,90':'235,248,255'});
  }
  if(!fx.run){fx.run=true;requestAnimationFrame(fxFrame)}
});
const fxFrame=safe(function(){
  const c=fx.ctx;c.clearRect(0,0,fx.cv.width,fx.cv.height);c.globalCompositeOperation='lighter';c.lineCap='round';
  for(let i=fx.parts.length-1;i>=0;i--){
    const p=fx.parts[i];p.px=p.x;p.py=p.y;p.x+=p.vx;p.y+=p.vy;p.vx*=.955;p.vy=p.vy*.955+.07*DPR;p.life-=p.d;
    if(p.life<=0){fx.parts.splice(i,1);continue}
    c.strokeStyle='rgba('+p.col+','+(p.life*.95).toFixed(3)+')';c.lineWidth=p.w*(.4+p.life*.6);
    c.beginPath();c.moveTo(p.x-(p.x-p.px)*3,p.y-(p.y-p.py)*3);c.lineTo(p.x,p.y);c.stroke();
  }
  if(fx.parts.length)requestAnimationFrame(fxFrame);else{fx.run=false;c.clearRect(0,0,fx.cv.width,fx.cv.height)}
});

/* =============== hero : sillage de particules =============== */
const hero={el:null,vis:null,cv:null,ctx:null,P:[],W:0,H:0,on:true,run:false,mx:-1e5,my:-1e5,io:null,ro:null,ema:16,last:0,n:0};
function mk(){return{t:Math.random()*1.1-.05,l:Math.random(),ox:0,oy:0,vx:0,vy:0,s:.5+Math.random()*1.4,sp:.0006+Math.random()*.0011,px:null,py:null}}
const heroSize=safe(function(){
  if(!hero.cv)return;const r=hero.el.getBoundingClientRect();if(!r.width||!r.height)return;
  hero.W=hero.cv.width=Math.round(r.width*DPR);hero.H=hero.cv.height=Math.round(r.height*DPR);
  const want=Math.round(Math.min(SMALL?200:460,Math.max(120,r.width*r.height/2600)));
  while(hero.P.length<want)hero.P.push(mk());hero.P.length=want;
});
function heroPos(p,t){
  const w=hero.W,h=hero.H;
  const wave=Math.sin(p.t*6.2+p.l*2.4+t*.00035)*h*.09+Math.sin(p.t*2.3-t*.0002)*h*.05;
  return[w*(-.05+p.t*1.1),h*.6+wave+(p.l-.5)*h*.52*(.1+Math.max(0,p.t)*.95)];
}
const heroAttach=safe(function(){
  const f=document.getElementById('scl-feature');
  if(!f){return}
  if(hero.el===f&&hero.cv&&hero.cv.isConnected)return;
  if(hero.io)hero.io.disconnect();if(hero.ro)hero.ro.disconnect();
  hero.el=f;hero.vis=document.getElementById('scl-feature-visual');
  const cv=document.createElement('canvas');cv.className='sxp-hero-canvas';cv.setAttribute('aria-hidden','true');
  const vig=f.querySelector(':scope > .scl-feature-vignette');
  const anchor=vig||(hero.vis&&hero.vis.parentNode===f?hero.vis:null);
  if(anchor){anchor.after(cv);const z=getComputedStyle(anchor).zIndex;if(z&&z!=='auto')cv.style.zIndex=z}
  else f.prepend(cv);
  hero.cv=cv;hero.ctx=cv.getContext('2d');hero.P=[];heroSize();
  if('ResizeObserver' in window){hero.ro=new ResizeObserver(heroSize);hero.ro.observe(f)}
  if('IntersectionObserver' in window){hero.io=new IntersectionObserver(es=>{hero.on=es[es.length-1].isIntersecting;heroStart()});hero.io.observe(f)}
  if(!f.__sxp){
    f.__sxp=true;
    f.addEventListener('pointermove',e=>{const r=f.getBoundingClientRect();hero.mx=(e.clientX-r.left)*DPR;hero.my=(e.clientY-r.top)*DPR},{passive:true});
    f.addEventListener('pointerleave',()=>{hero.mx=hero.my=-1e5});
    f.addEventListener('pointerdown',safe(e=>{
      if(e.target.closest('a,button,iframe,video,input'))return;
      const r=f.getBoundingClientRect();heroShock((e.clientX-r.left)*DPR,(e.clientY-r.top)*DPR);burst(e.clientX,e.clientY,22,1);
    }),{passive:true});
  }
  heroStart();
});
function heroShock(x,y){
  const R=200*DPR,t=performance.now();
  for(const p of hero.P){const[a,b]=heroPos(p,t);const dx=a+p.ox-x,dy=b+p.oy-y,d=Math.hypot(dx,dy)||1;if(d<R){const k=(1-d/R)*15;p.vx+=dx/d*k;p.vy+=dy/d*k}}
}
function heroStart(){if(!hero.run&&hero.on&&!document.hidden&&hero.cv){hero.run=true;hero.last=0;requestAnimationFrame(heroFrame)}}
const heroFrame=safe(function(t){
  if(!hero.cv||!hero.cv.isConnected||!hero.on||document.hidden){hero.run=false;return}
  if(hero.last){const dt=t-hero.last;hero.ema=hero.ema*.95+dt*.05;
    if(hero.ema>30&&hero.P.length>110){hero.P.length=Math.round(hero.P.length*.75);hero.ema=18}}
  hero.last=t;
  if((hero.n++%45)===0&&hero.vis)hero.cv.classList.toggle('sxp-dim',!!hero.vis.querySelector('iframe'));
  const c=hero.ctx,R=140*DPR;c.clearRect(0,0,hero.W,hero.H);c.globalCompositeOperation='lighter';c.lineCap='round';
  for(const p of hero.P){
    p.t+=p.sp;if(p.t>1.06){p.t=-.06;p.ox=p.oy=p.vx=p.vy=0;p.px=null}
    const[bx,by]=heroPos(p,t);let x=bx+p.ox,y=by+p.oy;
    const dx=x-hero.mx,dy=y-hero.my,d=Math.hypot(dx,dy);
    if(d<R&&d>0){const k=(1-d/R)*3.2;p.vx+=dx/d*k;p.vy+=dy/d*k}
    p.ox+=p.vx;p.oy+=p.vy;p.vx*=.9;p.vy*=.9;p.ox*=.965;p.oy*=.965;
    x=bx+p.ox;y=by+p.oy;
    const sc=Math.min(1,Math.hypot(p.ox,p.oy)/(44*DPR));
    if(p.px!==null){
      const hot=sc>.22;
      c.strokeStyle=hot?'rgba(255,176,90,'+(.55+sc*.45).toFixed(3)+')':'rgba(34,211,238,'+(.42+p.s*.3).toFixed(3)+')';
      c.lineWidth=p.s*DPR*(1.15+sc*.9);
      c.beginPath();c.moveTo(x-(x-p.px)*7,y-(y-p.py)*7);c.lineTo(x+.01,y);c.stroke();
      if(p.s>1.55||hot){c.fillStyle=hot?'rgba(255,214,160,.9)':'rgba(215,250,255,.85)';c.beginPath();c.arc(x,y,p.s*DPR*.85,0,6.2832);c.fill()}
    }
    p.px=x;p.py=y;
  }
  requestAnimationFrame(heroFrame);
});
document.addEventListener('visibilitychange',heroStart);

/* =============== parallaxe légère du hero =============== */
let pRaf=0;
const parallax=safe(function(){
  pRaf=0;const f=hero.el;if(!f||!f.isConnected)return;
  const r=f.getBoundingClientRect();if(r.bottom<0||r.top>innerHeight)return;
  const y=Math.max(0,-r.top);
  const copy=f.querySelector('.scl-feature-copy');if(copy)copy.style.translate=y?'0 '+(y*.16).toFixed(1)+'px':'';
  if(hero.cv)hero.cv.style.translate=y?'0 '+(y*.3).toFixed(1)+'px':'';
});
addEventListener('scroll',()=>{if(!pRaf)pRaf=requestAnimationFrame(parallax)},{passive:true});

/* =============== cartes 3D + reflet (souris) =============== */
const TILT='.scl-card,.scl-story-card,.scl-game-poster';
if(FINE){
  let cur=null,ev=null,raf=0,prev='';
  const untilt=el=>{el.classList.remove('sxp-tilting','sxp-glare');el.style.transform=prev;el.style.removeProperty('--sxp-gx');el.style.removeProperty('--sxp-gy')};
  const apply=safe(function(){
    raf=0;if(!cur||!ev||!cur.isConnected)return;
    const r=cur.getBoundingClientRect();if(!r.width)return;
    const px=Math.min(1,Math.max(0,(ev.clientX-r.left)/r.width)),py=Math.min(1,Math.max(0,(ev.clientY-r.top)/r.height));
    const m=cur.classList.contains('scl-game-poster')?11:7;
    cur.style.transform='perspective(900px) rotateX('+((.5-py)*m).toFixed(2)+'deg) rotateY('+((px-.5)*m*1.2).toFixed(2)+'deg) scale(1.025)';
    cur.style.setProperty('--sxp-gx',(px*100).toFixed(1)+'%');cur.style.setProperty('--sxp-gy',(py*100).toFixed(1)+'%');
  });
  document.addEventListener('pointermove',safe(e=>{
    if(e.pointerType&&e.pointerType!=='mouse')return;
    const t=e.target&&e.target.closest?e.target.closest(TILT):null;
    if(t!==cur){
      if(cur)untilt(cur);cur=t;
      if(cur){prev=cur.style.transform||'';cur.classList.add('sxp-tilting');if(getComputedStyle(cur).position!=='static')cur.classList.add('sxp-glare')}
    }
    if(cur){ev=e;if(!raf)raf=requestAnimationFrame(apply)}
  }),{passive:true});
  document.addEventListener('mouseout',e=>{if(!e.relatedTarget&&cur){untilt(cur);cur=null}});
  addEventListener('blur',()=>{if(cur){untilt(cur);cur=null}});
}

/* =============== halo qui suit le curseur =============== */
if(FINE){
  const g=document.createElement('div');g.className='sxp-glow';g.setAttribute('aria-hidden','true');document.body.appendChild(g);
  let gx=0,gy=0,gr=0;
  addEventListener('pointermove',e=>{if(e.pointerType!=='mouse')return;gx=e.clientX;gy=e.clientY;g.classList.add('sxp-on');
    if(!gr)gr=requestAnimationFrame(()=>{g.style.transform='translate3d('+gx+'px,'+gy+'px,0)';gr=0})},{passive:true});
  document.addEventListener('mouseout',e=>{if(!e.relatedTarget)g.classList.remove('sxp-on')});
}

/* =============== éclats au clic sur les actions =============== */
document.addEventListener('pointerdown',safe(e=>{
  const b=e.target&&e.target.closest?e.target.closest('.scl-actions a,.scl-actions button,.scl-surprise-actions a,.scl-surprise-actions button,.scl-feature-switch button'):null;
  if(!b)return;
  const big=/surpren/i.test(b.textContent||'');
  burst(e.clientX,e.clientY,big?70:28,big?1.5:1);
}),{passive:true});
addEventListener('resize',fxSize);

/* =============== apparition des rails au défilement =============== */
const REVEAL='#scl-surprise,.scl-rail,.scl-genre-section';
const seen=new WeakSet();
const rio=('IntersectionObserver' in window)?new IntersectionObserver(es=>{for(const e of es)if(e.isIntersecting){reveal(e.target);rio.unobserve(e.target)}},{rootMargin:'0px 0px -6% 0px',threshold:.02}):null;
function reveal(s){
  if(!s.classList.contains('sxp-pre'))return;
  [...s.querySelectorAll(TILT)].slice(0,12).forEach((c,i)=>{c.classList.add('sxp-card-in');c.style.setProperty('--sxp-i',i)});
  s.classList.add('sxp-in');s.classList.remove('sxp-pre');
  setTimeout(()=>{s.classList.remove('sxp-in');s.querySelectorAll('.sxp-card-in').forEach(c=>{c.classList.remove('sxp-card-in');c.style.removeProperty('--sxp-i')})},1900);
}
const scan=safe(function(){
  if(!rio)return;
  document.querySelectorAll(REVEAL).forEach(s=>{
    if(seen.has(s))return;const r=s.getBoundingClientRect();if(!r.height)return;
    seen.add(s);if(r.top>innerHeight*.95){s.classList.add('sxp-pre');rio.observe(s)}
  });
  document.querySelectorAll('.sxp-pre').forEach(s=>{const r=s.getBoundingClientRect();if(r.height&&r.top<innerHeight)reveal(s)});
});
addEventListener('beforeprint',()=>document.querySelectorAll('.sxp-pre').forEach(reveal));

/* =============== compteurs animés (#scl-status) =============== */
let counted=false;
const countUp=safe(function(){
  if(counted)return;const s=document.getElementById('scl-status');if(!s)return;
  const r=s.getBoundingClientRect();if(!r.height||r.top>innerHeight||r.bottom<0)return;
  const nodes=[],tw=document.createTreeWalker(s,NodeFilter.SHOW_TEXT);
  while(tw.nextNode()){const n=tw.currentNode;if(/\d/.test(n.nodeValue))nodes.push({n,orig:n.nodeValue,last:n.nodeValue,dead:false})}
  if(!nodes.length)return;counted=true;
  const t0=performance.now(),D=1400;
  (function step(now){
    const k=Math.min(1,(now-t0)/D),e=1-Math.pow(1-k,3);
    for(const o of nodes){
      if(o.dead)continue;if(!o.n.isConnected||o.n.nodeValue!==o.last){o.dead=true;continue}
      const v=k>=1?o.orig:o.orig.replace(/\d[\d   ]*\d|\d/g,m=>String(Math.round(parseInt(m.replace(/\D/g,''),10)*e)));
      o.n.nodeValue=v;o.last=v;
    }
    if(k<1)requestAnimationFrame(step);
  })(t0);
});

/* =============== boucle de surveillance (SPA) =============== */
const tick=safe(function(){if(document.hidden)return;heroAttach();scan();countUp()});
const boot=()=>{tick();setInterval(tick,1200)};
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
})();
