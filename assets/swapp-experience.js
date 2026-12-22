/* SWAPP Experience v2 — couche d'effets posée sur le site existant.
 * - Le curseur du système reste visible (aucune latence possible) ; un anneau, une traînée
 *   « comète » et des étincelles l'accompagnent,
 *   états selon ce qui est survolé (lien, carte « Lire / Voir », bouton aimanté, texte)
 * - Boutons aimantés qui suivent légèrement la souris
 * - Cartes en 3D avec reflet lumineux, rails qui apparaissent au défilement
 * - Transitions entre pages (View Transitions), entrée animée des vues et des filtres
 * - Préchargement des pages au survol des liens (Speculation Rules) pour des pages instantanées
 * Rien n'est retiré ni déplacé dans la page : en cas d'erreur, la page reste intacte.
 * Désactivation : ?fx=0 (mémorisé), réactivation : ?fx=1.
 * Coupé si prefers-reduced-motion, économie de données, robot ou page dans une iframe. */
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
let FRAMED=false;try{FRAMED=window.top!==window}catch(_){FRAMED=true}
const ACTIVE=!(off||RM||SAVE||BOT||FRAMED);
window.SwappExperience={version:'5',active:ACTIVE,
  disable(){try{localStorage.setItem('swapp-fx','off')}catch(_){}location.reload()},
  enable(){try{localStorage.removeItem('swapp-fx')}catch(_){}location.reload()}};

/* =============== préchargement au survol (indépendant des effets) =============== */
try{
  if(!BOT&&!SAVE&&!FRAMED&&window.HTMLScriptElement&&HTMLScriptElement.supports&&HTMLScriptElement.supports('speculationrules')&&!document.querySelector('script[data-sxp-speculation]')){
    const s=document.createElement('script');s.type='speculationrules';s.dataset.sxpSpeculation='1';
    s.textContent=JSON.stringify({prefetch:[{where:{and:[
      {href_matches:['/','/actus','/actus/*','/live/*','/jeux','/jeux/*','/explorer','/decouvrir','/tv','/serveurs','/serveurs/*','/social']},
      {not:{href_matches:['/actus/studio*','/actus/editeur*']}},
      {not:{selector_matches:'[download],[data-no-prefetch],[rel~="nofollow"]'}}]},eagerness:'moderate'}]});
    document.head.appendChild(s);
  }
}catch(_){}

if(!ACTIVE)return;

const FINE=mm('(pointer: fine)')&&mm('(hover: hover)');
const SMALL=mm('(max-width: 760px)');
const DPR=1; // traînée floue par nature : inutile de redessiner un canvas plein écran en haute densité
const html=document.documentElement;
const safe=fn=>function(){try{return fn.apply(this,arguments)}catch(e){if(window.console)console.debug('[swapp-fx]',e)}};
const TILT='.scl-card,.scl-story-card,.scl-game-poster';
const MAG='.scl-actions a,.scl-actions button,.scl-surprise-actions a,.scl-surprise-actions button,.scl-edge-arrow,.scl-feature-switch button,.scl-discovery-toolbar button,header.top a,header.top button';
const TEXT='input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]),textarea,[contenteditable=""],[contenteditable="true"]';
const LINK='a[href],button,[role=button],label,summary,select,[tabindex]:not([tabindex="-1"])';

/* =============== canvas plein écran partagé : traînée, étincelles, éclats =============== */
const fx={cv:null,ctx:null,parts:[],trail:[],run:false,dirty:false,last:0};
const TRAIL_MS=150;
function fxEnsure(){
  if(fx.cv&&fx.cv.isConnected)return true;
  if(!document.body)return false;
  fx.cv=document.createElement('canvas');fx.cv.className='sxp-fx-canvas';fx.cv.setAttribute('aria-hidden','true');
  fx.ctx=fx.cv.getContext('2d');document.body.appendChild(fx.cv);fxSize();return true;
}
function fxSize(){if(!fx.cv)return;fx.cv.width=Math.round(innerWidth*DPR);fx.cv.height=Math.round(innerHeight*DPR)}
function fxKick(){if(!fx.run&&fxEnsure()){fx.run=true;fx.last=0;requestAnimationFrame(fxFrame)}}
function spark(x,y,vx,vy,life,w,col,grav){if(fx.parts.length<520)fx.parts.push({x,y,px:x,py:y,vx,vy,life,d:.016+Math.random()*.024,w,col,g:grav})}
const burst=safe(function(x,y,n,power){
  for(let i=0;i<n;i++){
    const a=Math.random()*Math.PI*2,s=(1.5+Math.random()*5.5)*power*DPR,c=Math.random();
    spark(x*DPR,y*DPR,Math.cos(a)*s,Math.sin(a)*s-1.2*DPR,1,(1+Math.random()*1.8)*DPR,
      c<.62?'34,211,238':c<.86?'255,176,90':'235,248,255',.07*DPR);
  }
  fxKick();
});
function drawTrail(c,now){
  const tr=fx.trail;while(tr.length&&now-tr[0].t>TRAIL_MS)tr.shift();
  if(tr.length<3)return;
  const n=tr.length;
  for(let i=1;i<n-1;i++){
    const a=tr[i-1],b=tr[i],d=tr[i+1];
    const k=i/(n-1),life=Math.max(0,1-(now-b.t)/TRAIL_MS);
    c.strokeStyle='rgba('+(34+Math.round(150*(1-k)))+','+(211-Math.round(90*(1-k)))+',238,'+(k*k*.75*life).toFixed(3)+')';
    c.lineWidth=(.6+k*6.5)*DPR*(.35+life*.65);
    c.beginPath();c.moveTo((a.x+b.x)/2,(a.y+b.y)/2);c.quadraticCurveTo(b.x,b.y,(b.x+d.x)/2,(b.y+d.y)/2);c.stroke();
  }
}
const fxFrame=safe(function(now){
  const c=fx.ctx;if(fx.dirty)c.clearRect(0,0,fx.cv.width,fx.cv.height);
  fx.dirty=fx.trail.length>2||fx.parts.length>0;
  const dt=fx.last?Math.min(50,now-fx.last):16.7;fx.last=now;
  c.globalCompositeOperation='lighter';c.lineCap='round';c.lineJoin='round';
  drawTrail(c,now);
  for(let i=fx.parts.length-1;i>=0;i--){
    const p=fx.parts[i];p.px=p.x;p.py=p.y;p.x+=p.vx;p.y+=p.vy;p.vx*=.955;p.vy=p.vy*.955+p.g;p.life-=p.d;
    if(p.life<=0){fx.parts.splice(i,1);continue}
    c.strokeStyle='rgba('+p.col+','+(p.life*.95).toFixed(3)+')';c.lineWidth=p.w*(.4+p.life*.6);
    c.beginPath();c.moveTo(p.x-(p.x-p.px)*3,p.y-(p.y-p.py)*3);c.lineTo(p.x+.01,p.y);c.stroke();
  }
  const busy=cursorStep(dt);
  if(fx.trail.length>2||fx.parts.length||busy)requestAnimationFrame(fxFrame);
  else{fx.run=false;if(fx.dirty){c.clearRect(0,0,fx.cv.width,fx.cv.height);fx.dirty=false}}
});
addEventListener('resize',fxSize);

/* =============== curseur personnalisé =============== */
const cur={on:false,x:-200,y:-200,rx:-200,ry:-200,rw:34,rh:34,tw:34,th:34,trad:999,rad:999,tx:-200,ty:-200,
  state:'idle',target:null,radius:8,down:false,ring:null,label:null,text:'',lastT:0,lastX:0,lastY:0};
const magnets=new Map();
let cursorBroken=false;
function cursorBuild(){
  if(cur.ring||!document.body)return !!cur.ring;
  cur.ring=document.createElement('div');cur.ring.className='sxp-ring';cur.ring.setAttribute('aria-hidden','true');
  cur.label=document.createElement('span');cur.ring.appendChild(cur.label);
  document.body.append(cur.ring);return true;
}
function cursorKill(){
  cursorBroken=true;
  if(cur.ring)cur.ring.remove();
  magnets.forEach((m,el)=>{el.style.translate=''});magnets.clear();
}
function hideRing(){cur.shown=false;if(cur.ring)cur.ring.classList.remove('sxp-cur-on')}
function setState(s,el,label){
  // Classes posées sur l'anneau seul : les poser sur <html> recalculait les styles de toute la page.
  if(cur.state!==s){if(cur.ring){cur.ring.classList.remove('sxp-s-'+cur.state);cur.ring.classList.add('sxp-s-'+s)}cur.state=s}
  if(s==='mag'&&el!==cur.target)cur.radius=parseFloat(getComputedStyle(el).borderTopLeftRadius)||8;
  cur.target=el||null;
  // Le texte n'est réécrit que s'il change : chaque écriture réveille les observateurs du DOM.
  if(cur.label&&label&&cur.text!==label){cur.text=label;cur.label.textContent=label}
}
function classify(t){
  if(!t||!t.closest)return setState('idle');
  if(t.tagName==='IFRAME')return setState('frame');
  if(t.closest(TEXT))return setState('text');
  const card=t.closest(TILT);
  if(card)return setState('card',card,card.classList.contains('scl-story-card')?'Lire':card.classList.contains('scl-game-poster')?'Explorer':'Voir');
  const mag=t.closest(MAG);
  if(mag){const r=mag.getBoundingClientRect();if(r.width&&r.width<360&&r.height<120)return setState('mag',mag)}
  if(t.closest(LINK))return setState('link');
  setState('idle');
}
const cursorStep=function(dt){
  if(!cur.on||cursorBroken)return magnetStep();
  try{
    let tx=cur.x,ty=cur.y,tw=34,th=34,rad=999;
    if(cur.state==='link'){tw=th=54}
    else if(cur.state==='card'){tw=th=86}
    else if(cur.state==='mag'&&cur.target&&cur.target.isConnected){
      const r=cur.target.getBoundingClientRect();const cx=r.left+r.width/2,cy=r.top+r.height/2;
      tw=r.width+14;th=r.height+14;tx=cx+(cur.x-cx)*.12;ty=cy+(cur.y-cy)*.12;
      rad=Math.min(999,cur.radius+6);
      const m=magnets.get(cur.target)||{x:0,y:0};
      m.tx=Math.max(-10,Math.min(10,(cur.x-cx)*.28));m.ty=Math.max(-8,Math.min(8,(cur.y-cy)*.32));m.hold=true;
      magnets.set(cur.target,m);
    }
    if(cur.down){tw*=.82;th*=.82}
    // Inertie en millisecondes : même vitesse à 60, 120 ou 144 Hz.
    const L=1-Math.exp(-dt/22),S=1-Math.exp(-dt/45);
    cur.rx+=(tx-cur.rx)*L;cur.ry+=(ty-cur.ry)*L;cur.rw+=(tw-cur.rw)*S;cur.rh+=(th-cur.rh)*S;
    cur.rad=rad;
    cur.ring.style.width=cur.rw.toFixed(1)+'px';cur.ring.style.height=cur.rh.toFixed(1)+'px';
    cur.ring.style.borderRadius=rad>=999?'999px':rad.toFixed(1)+'px';
    cur.ring.style.transform='translate3d('+(cur.rx-cur.rw/2).toFixed(1)+'px,'+(cur.ry-cur.rh/2).toFixed(1)+'px,0)';
    const moving=Math.abs(tx-cur.rx)>.3||Math.abs(ty-cur.ry)>.3||Math.abs(tw-cur.rw)>.3||Math.abs(th-cur.rh)>.3;
    return magnetStep()||moving;
  }catch(e){cursorKill();return false}
};
function magnetStep(){
  let busy=false;
  magnets.forEach((m,el)=>{
    if(!(cur.state==='mag'&&cur.target===el)){m.tx=0;m.ty=0}
    m.x+=(m.tx-m.x)*.18;m.y+=(m.ty-m.y)*.18;
    if(Math.abs(m.x)<.05&&Math.abs(m.y)<.05&&!m.tx&&!m.ty){el.style.translate='';magnets.delete(el);return}
    el.style.translate=m.x.toFixed(2)+'px '+m.y.toFixed(2)+'px';busy=true;
  });
  return busy;
}
if(FINE){
  document.addEventListener('pointermove',safe(e=>{
    if(e.pointerType!=='mouse'||cursorBroken)return;
    if(!cur.on){if(!cursorBuild())return;cur.on=true;cur.rx=e.clientX;cur.ry=e.clientY}
    if(!cur.shown){cur.shown=true;cur.ring.classList.add('sxp-cur-on')}
    const now=performance.now();
    const evs=e.getCoalescedEvents?e.getCoalescedEvents():[];
    (evs.length?evs:[e]).forEach(ev=>fx.trail.push({x:ev.clientX*DPR,y:ev.clientY*DPR,t:now}));
    if(fx.trail.length>70)fx.trail.splice(0,fx.trail.length-70);
    const dt=Math.max(1,now-cur.lastT),sp=Math.hypot(e.clientX-cur.lastX,e.clientY-cur.lastY)/dt;
    if(sp>.7&&Math.random()<Math.min(.9,sp*.22)){
      const a=Math.random()*6.283,s=(.3+Math.random()*1.2)*DPR;
      spark(e.clientX*DPR,e.clientY*DPR,Math.cos(a)*s,Math.sin(a)*s,.9,(.8+Math.random()*1.2)*DPR,Math.random()<.75?'34,211,238':'235,248,255',.012*DPR);
    }
    cur.x=e.clientX;cur.y=e.clientY;cur.lastT=now;cur.lastX=e.clientX;cur.lastY=e.clientY;
    if(cur.state==='frame')classify(e.target);
    fxKick();
  }),{passive:true});
  document.addEventListener('pointerover',safe(e=>{if(e.pointerType==='mouse')classify(e.target)}),{passive:true});
  document.addEventListener('mouseout',e=>{if(!e.relatedTarget){hideRing();fx.trail.length=0}});
  document.addEventListener('pointerdown',safe(e=>{
    if(e.pointerType!=='mouse')return;cur.down=true;fxKick();
    if(!e.target.closest||!e.target.closest(TEXT)){
      for(let i=0;i<9;i++){const a=i/9*6.283,s=2.2*DPR;spark(e.clientX*DPR,e.clientY*DPR,Math.cos(a)*s,Math.sin(a)*s,.8,1.3*DPR,'34,211,238',0)}
    }
  }),{passive:true});
  addEventListener('pointerup',()=>{cur.down=false;fxKick()},{passive:true});
  addEventListener('blur',()=>{hideRing();cur.down=false});
}

/* =============== cartes 3D + reflet (souris) =============== */
if(FINE){
  let cur3=null,ev=null,raf=0,prev='';
  const untilt=el=>{el.classList.remove('sxp-tilting','sxp-glare');el.style.transform=prev;el.style.removeProperty('--sxp-gx');el.style.removeProperty('--sxp-gy')};
  const apply=safe(function(){
    raf=0;if(!cur3||!ev||!cur3.isConnected)return;
    const r=cur3.getBoundingClientRect();if(!r.width)return;
    const px=Math.min(1,Math.max(0,(ev.clientX-r.left)/r.width)),py=Math.min(1,Math.max(0,(ev.clientY-r.top)/r.height));
    const m=cur3.classList.contains('scl-game-poster')?11:7;
    cur3.style.transform='perspective(900px) rotateX('+((.5-py)*m).toFixed(2)+'deg) rotateY('+((px-.5)*m*1.2).toFixed(2)+'deg) scale(1.025)';
    cur3.style.setProperty('--sxp-gx',(px*100).toFixed(1)+'%');cur3.style.setProperty('--sxp-gy',(py*100).toFixed(1)+'%');
  });
  document.addEventListener('pointermove',safe(e=>{
    if(e.pointerType&&e.pointerType!=='mouse')return;
    const t=e.target&&e.target.closest?e.target.closest(TILT):null;
    if(t!==cur3){
      if(cur3)untilt(cur3);cur3=t;
      if(cur3){prev=cur3.style.transform||'';cur3.classList.add('sxp-tilting');if(getComputedStyle(cur3).position!=='static')cur3.classList.add('sxp-glare')}
    }
    if(cur3){ev=e;if(!raf)raf=requestAnimationFrame(apply)}
  }),{passive:true});
  document.addEventListener('mouseout',e=>{if(!e.relatedTarget&&cur3){untilt(cur3);cur3=null}});
  addEventListener('blur',()=>{if(cur3){untilt(cur3);cur3=null}});
}

/* =============== éclats au clic sur les actions =============== */
document.addEventListener('pointerdown',safe(e=>{
  const b=e.target&&e.target.closest?e.target.closest('.scl-actions a,.scl-actions button,.scl-surprise-actions a,.scl-surprise-actions button,.scl-feature-switch button'):null;
  if(!b)return;
  const big=/surpren/i.test(b.textContent||'');
  burst(e.clientX,e.clientY,big?70:28,big?1.5:1);
}),{passive:true});

/* =============== apparition des rails au défilement =============== */
const REVEAL='#scl-surprise,.scl-rail,.scl-genre-section';
const seen=new WeakSet();
const rio=('IntersectionObserver' in window)?new IntersectionObserver(es=>{for(const e of es)if(e.isIntersecting){reveal(e.target);rio.unobserve(e.target)}},{rootMargin:'0px 0px -6% 0px',threshold:.02}):null;
function stagger(s,cls){
  const cards=[...s.querySelectorAll(TILT)].filter(c=>{const r=c.getBoundingClientRect();return r.width&&r.left<innerWidth&&r.right>0}).slice(0,12);
  cards.forEach((c,i)=>{c.classList.add('sxp-card-in');c.style.setProperty('--sxp-i',i)});
  setTimeout(()=>{s.classList.remove(cls);cards.forEach(c=>{c.classList.remove('sxp-card-in');c.style.removeProperty('--sxp-i')})},1900);
}
function reveal(s){
  if(!s.classList.contains('sxp-pre'))return;
  s.classList.add('sxp-in');s.classList.remove('sxp-pre');stagger(s,'sxp-in');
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

/* =============== changement de module (filtres) et de vue =============== */
document.addEventListener('click',safe(e=>{
  const b=e.target&&e.target.closest?e.target.closest('.scl-discovery-toolbar button'):null;
  if(!b)return;
  setTimeout(safe(()=>{
    document.querySelectorAll('#scl-main > section, #scl-main > div').forEach(s=>{
      const r=s.getBoundingClientRect();if(!r.height||r.bottom<0||r.top>innerHeight)return;
      s.classList.remove('sxp-pre','sxp-swap');void s.offsetWidth;s.classList.add('sxp-swap');stagger(s,'sxp-swap');
    });
  }),60);
}),{passive:true});
const viewSeen=new WeakSet();
const vmo=('MutationObserver' in window)?new MutationObserver(ms=>{for(const m of ms){
  const v=m.target;const was=(m.oldValue||'').split(/\s+/).includes('active');
  if(v.classList.contains('active')&&!was){v.classList.remove('sxp-view-in');void v.offsetWidth;v.classList.add('sxp-view-in');setTimeout(()=>v.classList.remove('sxp-view-in'),700)}
}}):null;
const watchViews=safe(function(){
  if(!vmo)return;
  document.querySelectorAll('.view[id]').forEach(v=>{if(viewSeen.has(v))return;viewSeen.add(v);vmo.observe(v,{attributes:true,attributeFilter:['class'],attributeOldValue:true})});
});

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

/* =============== la carte qui devient la page =============== */
// Juste avant de quitter la page, l'image de la carte cliquée reçoit un nom de transition ;
// sur l'article, la grande image porte le même nom (CSS) : le navigateur la fait voler de l'une à l'autre.
addEventListener('pageswap',safe(e=>{
  document.querySelectorAll('[data-sxp-vt]').forEach(el=>{el.style.viewTransitionName='';el.removeAttribute('data-sxp-vt')});
  if(!e.viewTransition||!e.activation||!e.activation.entry)return;
  const to=new URL(e.activation.entry.url);if(to.origin!==location.origin)return;
  const link=[...document.querySelectorAll('.scl-story-card a[href]')].find(a=>{try{return new URL(a.href).pathname===to.pathname}catch(_){return false}});
  const media=link&&link.closest('.scl-story-card').querySelector('.scl-story-media');
  if(!media)return;
  const r=media.getBoundingClientRect();if(!r.width||r.bottom<0||r.top>innerHeight)return;
  media.style.viewTransitionName='sxp-media';media.setAttribute('data-sxp-vt','1');
}));
addEventListener('pageshow',e=>{if(e.persisted)document.querySelectorAll('[data-sxp-vt]').forEach(el=>{el.style.viewTransitionName='';el.removeAttribute('data-sxp-vt')})});

/* =============== aperçu du direct au survol =============== */
if(FINE&&!SAVE){
  const pv={card:null,timer:0,frame:null};
  let twitchScript=null;
  const loadTwitch=()=>{
    if(window.Twitch&&Twitch.Player)return Promise.resolve();
    if(twitchScript)return twitchScript;
    twitchScript=new Promise((ok,ko)=>{const sc=document.createElement('script');sc.src='https://player.twitch.tv/js/embed/v1.js';sc.async=true;
      sc.onload=ok;sc.onerror=()=>{twitchScript=null;ko()};document.head.appendChild(sc)});
    return twitchScript;
  };
  const clear=()=>{
    clearTimeout(pv.timer);pv.timer=0;pv.card=null;
    if(pv.frame){const f=pv.frame;pv.frame=null;f.classList.remove('sxp-peek-on');setTimeout(()=>f.remove(),300)}
  };
  document.addEventListener('pointerover',safe(e=>{
    if(e.pointerType!=='mouse')return;
    const card=e.target&&e.target.closest?e.target.closest('.scl-card[data-kind="live"]'):null;
    if(card===pv.card)return;
    clear();if(!card)return;
    const a=card.querySelector('a[href^="/live/twitch/"]'),media=card.querySelector('.scl-card-media');
    if(!a||!media)return;
    const login=(a.getAttribute('href').split('/')[3]||'').toLowerCase();
    if(!/^[a-z0-9_]{2,25}$/.test(login))return;
    pv.card=card;
    pv.timer=setTimeout(safe(()=>{
      if(pv.card!==card||!card.isConnected||document.hidden)return;
      // Le panneau de détails de la carte recouvre l'image au survol : la vidéo joue en fond de ce panneau.
      const det=card.querySelector('.scl-card-details');
      const panel=det&&card.matches(':hover')&&getComputedStyle(det).position==='absolute'&&det.getBoundingClientRect().height>40;
      const host=panel?det:media;
      const wrap=document.createElement('div');wrap.className='sxp-peek'+(panel?' sxp-peek-panel':'');wrap.setAttribute('aria-hidden','true');
      // Twitch ne lance la lecture automatique que dans un lecteur d'au moins 400×300 :
      // le lecteur garde cette taille et il est réduit à l'affichage pour couvrir la zone.
      const box=document.createElement('div');box.id='sxp-peek-'+Date.now();
      const r=host.getBoundingClientRect(),k=Math.max(r.width/534,r.height/300);
      box.style.transform='translate(-50%,-50%) scale('+k.toFixed(4)+')';
      wrap.appendChild(box);
      // L'aperçu n'apparaît que lorsque Twitch signale que la vidéo joue : jamais de lecteur figé.
      loadTwitch().then(safe(()=>{
        if(pv.frame!==wrap||!window.Twitch||!Twitch.Player)return;
        const player=new Twitch.Player(box.id,{width:534,height:300,channel:login,parent:[location.hostname],muted:true,autoplay:true,controls:false});
        player.addEventListener(Twitch.Player.PLAYING,()=>{if(pv.frame===wrap)wrap.classList.add('sxp-peek-on')});
      })).catch(()=>{});
      const img=media.querySelector(':scope > img');
      if(panel)det.prepend(wrap);else if(img)img.after(wrap);else media.prepend(wrap);
      pv.frame=wrap;
    }),650);
  }),{passive:true});
  addEventListener('blur',clear);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)clear()});
}

/* =============== boucle de surveillance (SPA) =============== */
const tick=safe(function(){if(document.hidden)return;scan();watchViews();countUp()});
const boot=()=>{tick();setInterval(tick,1200)};
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
})();
