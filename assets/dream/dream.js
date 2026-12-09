(()=>{
'use strict';
const RM=matchMedia('(prefers-reduced-motion: reduce)').matches;
const FINE=matchMedia('(pointer: fine)').matches;
const $=(s,r=document)=>r.querySelector(s);

/* ---------- apparition au défilement ---------- */
const rvEls=[...document.querySelectorAll('.rv')];
rvEls.forEach((el,i)=>{el.style.setProperty('--d',((i%4)*0.08)+'s')});
if('IntersectionObserver' in window&&!RM){
  const io=new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting){e.target.classList.add('in');io.unobserve(e.target)}}),{threshold:.12});
  rvEls.forEach(el=>io.observe(el));
}else rvEls.forEach(el=>el.classList.add('in'));

/* ---------- barre de navigation ---------- */
const nav=$('#nav');
const onScroll=()=>nav.classList.toggle('solid',scrollY>40);
addEventListener('scroll',onScroll,{passive:true});onScroll();

/* ---------- halo qui suit le curseur ---------- */
const glow=$('.cursor-glow');
if(FINE&&!RM&&glow){
  let gx=0,gy=0,raf=0;
  addEventListener('pointermove',e=>{gx=e.clientX;gy=e.clientY;glow.classList.add('on');if(!raf)raf=requestAnimationFrame(()=>{glow.style.transform='translate3d('+gx+'px,'+gy+'px,0)';raf=0})},{passive:true});
  document.addEventListener('pointerleave',()=>glow.classList.remove('on'));
}

/* ---------- hero : champ de particules « sillage » ---------- */
const cv=$('#hero-canvas'),ctx=cv.getContext('2d');
const hero=$('.hero');
let W=0,H=0,DPR=1,P=[],T=0,heroVisible=true,tabVisible=true;
const mouse={x:-9999,y:-9999};
function mk(){return{t:Math.random(),l:Math.random(),ox:0,oy:0,vx:0,vy:0,s:.5+Math.random()*1.5,sp:.0007+Math.random()*.0012}}
function resize(){
  DPR=Math.min(devicePixelRatio||1,2);
  const r=hero.getBoundingClientRect();
  W=cv.width=Math.max(1,Math.floor(r.width*DPR));
  H=cv.height=Math.max(1,Math.floor(r.height*DPR));
  const n=Math.round(Math.min(620,Math.max(170,(r.width*r.height)/2400)));
  P=[];for(let i=0;i<n;i++)P.push(mk());
  ctx.fillStyle='#04060c';ctx.fillRect(0,0,W,H);
}
function pos(p){
  const w=W,h=H;
  const x=w*(-.04+p.t*1.08);
  const wave=Math.sin(p.t*6.2+p.l*2.4+T*.00035)*h*.085+Math.sin(p.t*2.3-T*.0002)*h*.05;
  const spread=h*.46*(.12+p.t*.95);
  return[x,h*.56+wave+(p.l-.5)*spread];
}
function burst(x,y){
  const R=190*DPR;
  for(const p of P){
    const[px,py]=pos(p);const dx=px+p.ox-x,dy=py+p.oy-y,d=Math.hypot(dx,dy)||1;
    if(d<R){const k=(1-d/R)*16;p.vx+=dx/d*k;p.vy+=dy/d*k}
  }
}
function frame(now){
  T=now;
  if(heroVisible&&tabVisible){
    ctx.fillStyle='rgba(4,6,12,'+(RM?1:.2)+')';ctx.fillRect(0,0,W,H);
    const R=130*DPR;
    for(const p of P){
      if(!RM)p.t+=p.sp;if(p.t>1.04){p.t=-.04;p.ox=p.oy=p.vx=p.vy=0}
      const[bx,by]=pos(p);const tx=bx+p.ox,ty=by+p.oy;
      const dx=tx-mouse.x,dy=ty-mouse.y,d=Math.hypot(dx,dy);
      if(d<R&&d>0){const k=(1-d/R)*3.4;p.vx+=dx/d*k;p.vy+=dy/d*k}
      p.ox+=p.vx;p.oy+=p.vy;p.vx*=.9;p.vy*=.9;p.ox*=.965;p.oy*=.965;
      const sc=Math.min(1,Math.hypot(p.ox,p.oy)/(46*DPR));
      ctx.fillStyle=sc>.22?'rgba(255,170,80,'+(.45+sc*.55)+')':'rgba(120,175,255,'+(.4+p.s*.28)+')';
      ctx.beginPath();ctx.arc(tx,ty,p.s*DPR*(1+sc*.9),0,6.2832);ctx.fill();
    }
    if(!RM){
      ctx.strokeStyle='rgba(120,175,255,.07)';ctx.lineWidth=DPR;
      for(let i=0;i<P.length;i+=9){const a=P[i],b=P[(i+37)%P.length];const[ax,ay]=pos(a),[bx2,by2]=pos(b);
        if(Math.hypot(ax-bx2,ay-by2)<130*DPR){ctx.beginPath();ctx.moveTo(ax+a.ox,ay+a.oy);ctx.lineTo(bx2+b.ox,by2+b.oy);ctx.stroke()}}
    }
  }
  if(!RM)requestAnimationFrame(frame);
}
resize();
let rz=0;addEventListener('resize',()=>{clearTimeout(rz);rz=setTimeout(resize,150)});
hero.addEventListener('pointermove',e=>{const r=cv.getBoundingClientRect();mouse.x=(e.clientX-r.left)*DPR;mouse.y=(e.clientY-r.top)*DPR},{passive:true});
hero.addEventListener('pointerleave',()=>{mouse.x=mouse.y=-9999});
hero.addEventListener('pointerdown',e=>{const r=cv.getBoundingClientRect();burst((e.clientX-r.left)*DPR,(e.clientY-r.top)*DPR)});
if('IntersectionObserver' in window)new IntersectionObserver(es=>{heroVisible=es[0].isIntersecting}).observe(hero);
document.addEventListener('visibilitychange',()=>{tabVisible=!document.hidden});
requestAnimationFrame(frame);

/* ---------- données réelles ---------- */
const fmt=n=>new Intl.NumberFormat('fr-FR').format(Math.round(n));
const safeImg=u=>{try{const x=new URL(u);return(x.protocol==='https:'||x.origin===location.origin)?x.href:''}catch(_){return''}};
const slugOk=s=>/^[a-z0-9_][a-z0-9_-]{1,39}$/i.test(s||'');
function countUp(el,to,suffix){
  if(RM){el.textContent=fmt(to)+suffix;return}
  const t0=performance.now(),d=1200;
  (function s(n){const k=Math.min(1,(n-t0)/d),e=1-Math.pow(1-k,3);el.textContent=fmt(to*e)+suffix;if(k<1)requestAnimationFrame(s)})(t0);
}
function el(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e}

function tilt(card){
  if(!FINE||RM)return;
  card.addEventListener('pointermove',e=>{
    const r=card.getBoundingClientRect(),px=(e.clientX-r.left)/r.width,py=(e.clientY-r.top)/r.height;
    card.classList.add('hot');
    card.style.setProperty('--ry',((px-.5)*12).toFixed(2)+'deg');
    card.style.setProperty('--rx',((.5-py)*10).toFixed(2)+'deg');
    card.style.setProperty('--gx',(px*100).toFixed(1)+'%');
    card.style.setProperty('--gy',(py*100).toFixed(1)+'%');
  });
  card.addEventListener('pointerleave',()=>{card.classList.remove('hot');card.style.setProperty('--rx','0deg');card.style.setProperty('--ry','0deg')});
}

const cards=$('#cards'),stat=$('#hero-stat');
for(let i=0;i<6;i++)cards.appendChild(el('div','skel'));
fetch('/api/twitch/streams/top?limit=24&lang=fr',{headers:{accept:'application/json'}})
  .then(r=>{if(!r.ok)throw new Error('http '+r.status);return r.json()})
  .then(d=>{
    const items=(d&&d.items||[]).filter(s=>slugOk(s.user_login)).slice(0,12);
    if(!items.length)throw new Error('vide');
    cards.textContent='';
    const total=(d.items||[]).reduce((a,s)=>a+(+s.viewer_count||0),0);
    stat.textContent='';const n1=el('b');const n2=el('b');
    stat.append(n1,' directs · ',n2,' spectateurs');
    countUp(n1,(d.items||[]).length,'');countUp(n2,total,'');
    items.forEach((s,i)=>{
      const a=el('a','card rv');a.href='/'+encodeURIComponent(String(s.user_login).toLowerCase());
      a.style.setProperty('--d',((i%4)*0.07)+'s');
      const shot=el('div','shot');
      const src=safeImg(String(s.thumbnail_url||'').replace('{width}','440').replace('{height}','248'));
      if(src){const im=new Image();im.alt='';im.loading='lazy';im.decoding='async';im.src=src;shot.appendChild(im)}
      shot.append(el('span','badge','LIVE'),el('span','viewers',fmt(s.viewer_count||0)+' spectateurs'),el('span','glare'));
      const meta=el('div','meta');
      meta.append(el('div','who',s.user_name||s.user_login),el('div','game',s.game_name||'En direct'),el('div','ttl',s.title||''));
      a.append(shot,meta);cards.appendChild(a);tilt(a);
      if('IntersectionObserver' in window&&!RM){const o=new IntersectionObserver(es=>{if(es[0].isIntersecting){a.classList.add('in');o.disconnect()}},{threshold:.1});o.observe(a)}else a.classList.add('in');
    });
  })
  .catch(()=>{
    cards.textContent='';cards.appendChild(el('div','empty','Les directs ne se chargent pas pour le moment. Reviens dans un instant.'));
    stat.textContent='SWAPP · aperçu';
  });

const games=$('#games');
fetch('/api/categories/top',{headers:{accept:'application/json'}})
  .then(r=>{if(!r.ok)throw new Error('http '+r.status);return r.json()})
  .then(d=>{
    const cats=(d&&d.categories||[]).slice(0,12);
    if(!cats.length)throw new Error('vide');
    cats.forEach((g,i)=>{
      const a=el('a','game-tile rv');a.href='/explorer';a.style.setProperty('--d',((i%6)*0.06)+'s');
      const src=safeImg(g.box_art_url);
      if(src){const im=new Image();im.alt='';im.loading='lazy';im.decoding='async';im.src=src;a.appendChild(im)}
      a.appendChild(el('span','',g.name||''));games.appendChild(a);
      if('IntersectionObserver' in window&&!RM){const o=new IntersectionObserver(es=>{if(es[0].isIntersecting){a.classList.add('in');o.disconnect()}},{threshold:.1});o.observe(a)}else a.classList.add('in');
    });
  })
  .catch(()=>{games.appendChild(el('div','empty','Les catégories ne se chargent pas pour le moment.'))});
})();
