/* SWAPP du jour — cinq petits lives réels, trente secondes chacun, on garde ou on passe.
 * Aucune donnée ne quitte le navigateur. Pas de série à entretenir, pas de compteur fictif :
 * s'il n'y a pas assez de directs confirmés, on le dit. */
(function(root,factory){
 const api=factory();
 if(typeof module==='object'&&module.exports)module.exports=api;
 if(root&&root.document)api.install(root);
})(typeof window!=='undefined'?window:null,function(){
'use strict';
const KEY='swapp:du-jour:v1',FOUND='swapp:pepites:v1',LIKES='oryon_v4_likes';
const COUNT=5,SECONDS=30,MAX_VIEWERS=150;
const API='/api/twitch/streams/small?lang=fr&min=1&max='+MAX_VIEWERS+'&discover=1&limit=60';
const GAMBLING=new Set(['slots','casino','virtual casino','online casino','poker','blackjack','roulette','sports betting','gambling']);
const text=(v,n)=>String(v??'').replace(/[\u0000-\u001f<>]/g,' ').replace(/\s+/g,' ').trim().slice(0,n);
const norm=v=>String(v||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/&/g,' and ').replace(/[^a-z0-9]+/g,' ').trim();
const dayKey=(d=new Date())=>d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
function hash(s){let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}
 h^=h>>>15;h=Math.imul(h,2246822507);h^=h>>>13;return (h>>>0)/4294967296}
function clean(raw){
 if(!raw||raw.platform!=='twitch')return null;
 const login=String(raw.login||'').toLowerCase(),viewers=Number(raw.viewer_count??raw.viewers);
 if(!/^[a-z0-9_]{2,25}$/.test(login)||!Number.isInteger(viewers)||viewers<0||viewers>MAX_VIEWERS)return null;
 if(GAMBLING.has(norm(raw.game_name||raw.game)))return null;
 let image='';
 try{const u=new URL(raw.thumbnail_url||raw.image||'');if(u.protocol==='https:'&&u.hostname.endsWith('.jtvnw.net'))image=u.href}catch{}
 return {platform:'twitch',login,name:text(raw.display_name||raw.name||login,40),title:text(raw.title,120),
  game:text(raw.game_name||raw.game,60),viewers,image};
}
/* Goûts d'abord, hasard du jour ensuite, deux chaînes au plus par jeu tant que c'est possible. */
function choose(items,{day,scores={},exclude=[],count=COUNT}={}){
 const out=new Set(exclude),seen=new Set(),pool=[];
 for(const raw of Array.isArray(items)?items:[]){
  const live=clean(raw);
  if(!live||out.has(live.login)||seen.has(live.login))continue;
  seen.add(live.login);
  pool.push({live,score:Math.min(3,Number(scores[norm(live.game)])||0)*.25+hash(day+live.login)});
 }
 pool.sort((a,b)=>b.score-a.score);
 const games=new Map(),picked=[],rest=[];
 for(const {live} of pool){
  const n=games.get(live.game)||0;
  if(n<2&&picked.length<count){games.set(live.game,n+1);picked.push(live)}else rest.push(live);
 }
 return picked.concat(rest.slice(0,count-picked.length));
}
function install(win){
 const doc=win.document;
 const store={
  get(k,fallback){try{return JSON.parse(win.localStorage.getItem(k))??fallback}catch{return fallback}},
  set(k,v){try{win.localStorage.setItem(k,JSON.stringify(v));return true}catch{return false}}
 };
 const $=id=>doc.getElementById(id);
 const el=(tag,cls,txt)=>{const n=doc.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=txt;return n};
 const btn=(txt,cls,fn)=>{const b=el('button',cls,txt);b.type='button';b.addEventListener('click',fn);return b};
 let session=null,dialog=null,timer=0,loading=false;
 function load(){
  const s=store.get(KEY,null),history=Array.isArray(s?.history)?s.history.slice(-60):[];
  if(s?.day===dayKey()&&Array.isArray(s.lives)&&Array.isArray(s.votes))
   return {day:s.day,lives:s.lives.map(clean).filter(Boolean),votes:s.votes.slice(0,COUNT).map(Boolean),history};
  return {day:dayKey(),lives:[],votes:[],history};
 }
 const save=()=>store.set(KEY,session);
 const done=()=>session.lives.length>0&&session.votes.length>=session.lives.length;
 const kept=()=>session.lives.filter((_,i)=>session.votes[i]);
 const pepites=()=>{const v=store.get(FOUND,[]);return Array.isArray(v)?v.filter(x=>x&&/^[a-z0-9_]{2,25}$/.test(x.login)):[]};
 function band(){
  const box=$('swapp-du-jour');if(!box)return;
  if(!loading&&(!session||session.day!==dayKey())&&!dialog?.open)session=load();
  $('sdj-date').textContent='SWAPP DU JOUR · '+new Date().toLocaleDateString('fr-FR',{day:'numeric',month:'long'}).toUpperCase();
  [...$('sdj-slots').children].forEach((slot,i)=>{slot.className=i<session.votes.length?(session.votes[i]?'kept':'passed'):'';slot.textContent=session.votes[i]?'♥':''});
  const n=kept().length;
  if(done()){
   $('sdj-title').textContent=n?n+(n>1?' pépites trouvées aujourd’hui.':' pépite trouvée aujourd’hui.'):'Swapp du jour terminé.';
   $('sdj-lead').textContent='Cinq nouveaux streamers t’attendent demain.';
   $('sdj-start').textContent='Voir ma carte';
  }else{
   $('sdj-title').textContent='5 petits streamers. 30 secondes chacun.';
   $('sdj-lead').textContent='Garde ceux qui te plaisent : tu pourras dire que tu étais là avant.';
   $('sdj-start').textContent=session.votes.length?'Reprendre mon Swapp':'Lancer mon Swapp';
  }
  box.hidden=false;
 }
 function build(){
  if(dialog)return;
  dialog=el('dialog','sdj-dialog');dialog.setAttribute('aria-label','Swapp du jour');
  dialog.append(btn('×','sdj-close',()=>dialog.close()),el('div','sdj-stage'));
  dialog.firstChild.setAttribute('aria-label','Fermer');
  dialog.addEventListener('close',()=>{clearInterval(timer);stage().replaceChildren();doc.documentElement.classList.remove('sdj-open');band()});
  dialog.addEventListener('keydown',e=>{
   if(!dialog.querySelector('.sdj-play'))return;
   if(e.key==='ArrowRight'){e.preventDefault();vote(true)}
   if(e.key==='ArrowLeft'){e.preventDefault();vote(false)}
  });
  doc.body.append(dialog);
 }
 const stage=()=>dialog.querySelector('.sdj-stage');
 function message(title,body,...actions){
  clearInterval(timer);
  const box=el('div','sdj-message');box.append(el('h2','',title),el('p','',body));
  const row=el('div','sdj-actions');row.append(...actions);box.append(row);stage().replaceChildren(box);
 }
 async function open(){
  if(loading)return;
  if(!session||session.day!==dayKey())session=load();
  build();if(!dialog.open)dialog.showModal();
  doc.documentElement.classList.add('sdj-open');
  if(done())return result();
  loading=true;message('On cherche tes 5 streamers…','Uniquement des chaînes réellement en direct.');
  try{
   const ctl=new AbortController(),t=setTimeout(()=>ctl.abort(),20000);
   let data;
   try{const r=await fetch(API,{signal:ctl.signal,headers:{Accept:'application/json'}});if(!r.ok)throw Error(String(r.status));data=await r.json()}
   finally{clearTimeout(t)}
   const items=Array.isArray(data.items)?data.items:[];
   // À la reprise, les chaînes déjà jugées restent ; les suivantes sont revérifiées en direct.
   const judged=session.lives.slice(0,session.votes.length),online=new Set(items.map(x=>String(x.login||'').toLowerCase()));
   const pending=session.lives.slice(session.votes.length).filter(x=>online.has(x.login));
   const exclude=[...session.history,...judged.map(x=>x.login),...pending.map(x=>x.login)];
   let scores={};try{scores=win.SwappLocalTastes?.getScores()||{}}catch{}
   const need=COUNT-judged.length-pending.length;
   let fresh=choose(items,{day:session.day,scores,exclude,count:need});
   if(fresh.length<need)fresh=fresh.concat(choose(items,{day:session.day,scores,count:need-fresh.length,
    exclude:[...judged,...pending,...fresh].map(x=>x.login)}));
   session.lives=[...judged,...pending,...fresh];
   save();loading=false;
   if(!dialog.open)return;
   if(!session.lives.length)return message('Pas assez de lives pour l’instant','Aucun petit streamer confirmé en direct à cette minute. Reviens un peu plus tard.',btn('Fermer','sdj-btn',()=>dialog.close()));
   if(done())return result();
   play();
  }catch{
   loading=false;
   if(dialog.open)message('Connexion impossible','Les directs n’ont pas pu être chargés.',btn('Réessayer','sdj-btn sdj-main',open),btn('Fermer','sdj-btn',()=>dialog.close()));
  }
 }
 function play(){
  clearInterval(timer);
  const i=session.votes.length,live=session.lives[i];if(!live)return result();
  const box=el('div','sdj-play');
  const steps=el('div','sdj-steps');steps.setAttribute('aria-label','Streamer '+(i+1)+' sur '+session.lives.length);
  session.lives.forEach((_,k)=>{const s=el('i',k<i?(session.votes[k]?'kept':'passed'):k===i?'now':'');s.append(el('b'));steps.append(s)});
  const screen=el('div','sdj-screen');if(live.image)screen.style.backgroundImage='url("'+encodeURI(live.image)+'")';
  const frame=el('iframe');frame.title='Direct de '+live.name;frame.allow='autoplay; fullscreen';
  frame.src='https://player.twitch.tv/?channel='+live.login+'&parent='+encodeURIComponent(win.location.hostname)+'&muted=true&autoplay=true';
  screen.append(frame);
  const info=el('div','sdj-info'),who=el('div');
  who.append(el('h2','',live.name),el('p','sdj-meta',[live.game,live.viewers+(live.viewers>1?' spectateurs':' spectateur')].filter(Boolean).join(' · ')),el('p','sdj-live-title',live.title));
  const full=el('a','sdj-full','Voir en grand ↗');full.href='/live/twitch/'+live.login;full.target='_blank';full.rel='noopener';
  const row=el('div','sdj-actions');
  row.append(btn('Passer','sdj-btn',()=>vote(false)),btn('♥ Garder','sdj-btn sdj-main',()=>vote(true)),full);
  info.append(who,row);box.append(steps,screen,info);stage().replaceChildren(box);
  row.children[1].focus({preventScroll:true});
  const bar=steps.children[i].firstChild;let elapsed=0,begun=false;
  frame.addEventListener('load',()=>{begun=true},{once:true});
  timer=setInterval(()=>{
   if(doc.hidden||!begun)return;
   elapsed+=.25;bar.style.transform='scaleX('+Math.min(1,elapsed/SECONDS)+')';
   if(elapsed>=SECONDS){clearInterval(timer);box.classList.add('sdj-time')}
  },250);
 }
 function vote(keep){
  const live=session.lives[session.votes.length];if(!live)return;
  session.votes.push(keep);session.history=[...session.history,live.login].slice(-60);save();
  if(keep){
   const list=pepites();
   if(!list.some(x=>x.login===live.login))store.set(FOUND,[{login:live.login,name:live.name,game:live.game,viewers:live.viewers,day:session.day},...list].slice(0,200));
   const raw=store.get(LIKES,[]),likes=Array.isArray(raw)?raw:[];
   if(!likes.some(x=>x?.platform==='twitch'&&x.login===live.login))
    store.set(LIKES,[{platform:'twitch',login:live.login,name:live.name,game:live.game,ts:Date.now()},...likes].slice(0,100));
   win.dispatchEvent(new Event('swapp:library-changed'));
   try{win.SwappLocalTastes?.record(live.game)}catch{}
  }
  done()?result():play();
 }
 function drawCard(){
  const c=el('canvas','sdj-card');c.width=1200;c.height=630;const g=c.getContext('2d'),list=kept();
  const accent=(getComputedStyle(doc.body).getPropertyValue('--swapp-page-accent')||'').trim()||'#68e8e1';
  g.fillStyle='#050608';g.fillRect(0,0,1200,630);
  const glow=g.createRadialGradient(1010,90,0,1010,90,620);glow.addColorStop(0,'rgba(104,232,225,.34)');glow.addColorStop(1,'rgba(104,232,225,0)');
  g.fillStyle=glow;g.fillRect(0,0,1200,630);
  const font=(w,s)=>w+' '+s+'px Inter,system-ui,sans-serif';
  const fit=(t,max)=>{let s=t;while(s.length>1&&g.measureText(s).width>max)s=s.slice(0,-1);return s===t?t:s.trimEnd()+'…'};
  g.fillStyle='#fff';g.font=font(900,44);g.fillText('SWAPP',70,100);const w=g.measureText('SWAPP').width;g.fillStyle=accent;g.fillText('.',70+w,100);
  g.font=font(700,24);g.textAlign='right';g.fillStyle='#c5d3dc';g.fillText('Swapp du jour · '+new Date(session.day+'T12:00').toLocaleDateString('fr-FR',{day:'numeric',month:'long',year:'numeric'}),1130,98);g.textAlign='left';
  g.fillStyle='#fff';g.font=font(900,60);
  g.fillText(list.length?'J’ai trouvé '+list.length+(list.length>1?' pépites':' pépite'):'Rien gardé aujourd’hui',70,205);
  list.forEach((x,i)=>{const y=278+i*58;
   g.fillStyle=accent;g.font=font(900,28);g.fillText('♥',70,y);
   g.fillStyle='#fff';g.font=font(800,34);g.fillText(fit(x.name,470),118,y);
   g.fillStyle='#a9b9c8';g.font=font(500,24);g.textAlign='right';g.fillText(fit(x.game,350)+' · '+x.viewers+' spect.',1130,y);g.textAlign='left'});
  g.fillStyle='#a9b9c8';g.font=font(600,24);g.fillText('Découverts en direct sur swapp.tv',70,585);
  return c;
 }
 function result(){
  clearInterval(timer);
  const list=kept(),box=el('div','sdj-result'),card=drawCard();
  const caption=list.length?'Mes pépites du jour sur SWAPP : '+list.map(x=>x.name).join(', '):'J’ai fait mon Swapp du jour';
  const link='https://swapp.tv/#swapp-du-jour';
  card.setAttribute('role','img');card.setAttribute('aria-label',caption);
  const row=el('div','sdj-actions');
  row.append(btn('Télécharger ma carte','sdj-btn sdj-main',()=>card.toBlob(blob=>{
   if(!blob)return;const a=el('a');a.href=URL.createObjectURL(blob);a.download='swapp-du-jour-'+session.day+'.png';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)},'image/png')));
  const x=el('a','sdj-btn','Partager sur X');x.target='_blank';x.rel='noopener';x.href='https://x.com/intent/tweet?text='+encodeURIComponent(caption)+'&url='+encodeURIComponent(link);
  row.append(x,btn('Fermer','sdj-btn',()=>dialog.close()));
  box.append(card,row);
  if(list.length){
   const live=el('div','sdj-again');live.append(el('span','','Continuer avec '));
   list.forEach(p=>{const a=el('a','',p.name);a.href='/live/twitch/'+p.login;live.append(a)});box.append(live);
  }
  const old=pepites().filter(p=>p.day!==session.day).slice(0,8);
  if(old.length){
   const past=el('div','sdj-past');past.append(el('h3','','Découverts par toi'));
   old.forEach(p=>{const a=el('a','');a.href='/live/twitch/'+p.login;
    a.append(el('b','',text(p.name,40)),el('span','','le '+new Date(p.day+'T12:00').toLocaleDateString('fr-FR',{day:'numeric',month:'short'})+' · '+(Number(p.viewers)||0)+' spectateurs ce jour-là'));past.append(a)});
   box.append(past);
  }
  box.append(el('p','sdj-note','Les chaînes gardées sont dans « Ma liste ». Prochain Swapp demain.'));
  stage().replaceChildren(box);
 }
 function boot(){
  if(!$('swapp-du-jour'))return;
  if(typeof win.HTMLDialogElement!=='function')return;
  session=load();band();
  $('sdj-start').addEventListener('click',open);
  doc.addEventListener('visibilitychange',()=>{if(!doc.hidden)band()});
 }
 if(doc.readyState==='loading')doc.addEventListener('DOMContentLoaded',boot);else boot();
}
return {install,choose,clean,dayKey};
});
