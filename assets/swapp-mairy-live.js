(()=>{'use strict';
const $=id=>document.getElementById(id),stage=$('ml-stage');if(!stage)return;
const KEY='swapp:mairy-points:v1';
let points=0;try{points=Math.max(0,parseInt(localStorage.getItem(KEY),10)||0)}catch{}
let s=null,mine=null,bet=null,cheered=false,key='',voice=false,frame=0,ends=0;
const el=(t,c,x)=>{const n=document.createElement(t);if(c)n.className=c;if(x!==undefined)n.textContent=x;return n};
const button=(txt,cls,fn)=>{const b=el('button',cls,txt);b.type='button';b.addEventListener('click',fn);return b};
const plural=(n,w)=>n.toLocaleString('fr-FR')+' '+w+(n>1?'s':'');
function speak(line){
 if(!voice||!window.speechSynthesis)return;
 speechSynthesis.cancel();
 const u=new SpeechSynthesisUtterance(line);u.lang='fr-FR';u.pitch=1.35;u.rate=1.08;
 const v=speechSynthesis.getVoices().find(x=>x.lang.toLowerCase().startsWith('fr'));if(v)u.voice=v;
 speechSynthesis.speak(u);
}
function clock(){
 const left=Math.max(0,ends-performance.now());
 $('ml-time').style.transform='scaleX('+(s?left/s.total:0)+')';
 frame=left>0?requestAnimationFrame(clock):0;
}
function drawDoors(){
 const box=$('ml-doors');box.replaceChildren();
 s.doors.forEach((d,i)=>{
  const b=button('','ml-door',()=>{if(s.phase!=='vote')return;mine=i;socket.emit('vote',i);update()});
  b.append(el('span','ml-icon',d.icon),el('strong','',d.label),el('small','',d.text),el('em','',d.chance===100?'Sans risque':d.chance+' % de réussite'),el('u',''));
  box.append(b);
 });
}
function update(){
 [...$('ml-doors').children].forEach((b,i)=>{
  const total=s.votes.reduce((a,x)=>a+x,0);
  b.disabled=s.phase!=='vote';b.setAttribute('aria-pressed',String(mine===i));
  b.classList.toggle('chosen',s.chosen===i);b.classList.toggle('faded',s.chosen!==null&&s.chosen!==i);
  b.lastChild.textContent=total?plural(s.votes[i],'vote'):'';
 });
 $('ml-viewers').textContent=plural(s.viewers,'spectateur');
 const b=$('ml-cheer');if(b){b.disabled=cheered;b.textContent=(cheered?'Encouragée':'Encourager')+(s.boost?' (+'+s.boost+' %)':'')}
}
function enter(){
 const acts=$('ml-actions');acts.replaceChildren();
 stage.dataset.phase=s.phase;stage.classList.toggle('boss',!!s.boss);stage.classList.remove('win','lose');
 stage.style.setProperty('--at',s.chosen===null||s.phase==='end'?1:s.chosen);
 $('ml-line').textContent=s.line;speak(s.line);
 $('ml-floor').textContent='Étage '+s.floor;$('ml-gold').textContent=s.gold+' or';$('ml-best').textContent=s.best?'Record : étage '+s.best:'';
 $('ml-hp').textContent='♥'.repeat(Math.max(0,s.hp))+'♡'.repeat(Math.max(0,s.maxHp-s.hp))+(s.shield?' 🛡️':'');
 $('ml-hp').setAttribute('aria-label',s.hp+' cœurs sur '+s.maxHp+(s.shield?', bouclier actif':''));
 const title=$('ml-step'),hint=$('ml-hint');
 if(s.phase==='vote'){mine=null;bet=null;cheered=false;drawDoors();title.textContent=s.boss?'Boss ! Quelle tactique ?':'Choisis une porte';hint.textContent='Clique sur une porte. Sans vote, Mairy décide seule.'}
 else if(s.phase==='bet'){
  if(!$('ml-doors').children.length)drawDoors();
  const safe=s.doors[s.chosen].chance===100;
  title.textContent=safe?'Aucun risque cette fois':'Va-t-elle réussir ?';hint.textContent=safe?'On souffle un peu.':'Une bonne réponse vaut 10 points.';
  if(!safe){
   const choose=v=>{bet=v;[...acts.children].slice(0,2).forEach((b,i)=>b.setAttribute('aria-pressed',String((i===0)===v)))};
   const cheer=button('Encourager','ml-btn',()=>{if(cheered)return;cheered=true;socket.emit('cheer');update()});cheer.id='ml-cheer';
   acts.append(button('Oui, elle passe','ml-btn ml-yes',()=>choose(true)),button('Non, elle tombe','ml-btn ml-no',()=>choose(false)),cheer);
  }
 }else if(s.phase==='play'){
  if(!$('ml-doors').children.length)drawDoors();
  const r=s.result;stage.classList.add(r.ok?'win':'lose');
  title.textContent=r.ok?(r.gold>0?'Réussi : +'+r.gold+' or':'C’est fait'):r.saved?'Raté, mais le bouclier a tenu':'Raté : un cœur en moins';
  if(bet===null)hint.textContent='Prochaine porte dans un instant.';
  else if(bet===r.ok){points+=10;try{localStorage.setItem(KEY,points)}catch{}hint.textContent='Bien vu : +10 points.'}
  else hint.textContent='Raté pour toi aussi. On retente.';
  $('ml-points').textContent=points.toLocaleString('fr-FR');
  if(r.ok&&r.gold>0){const box=$('ml-burst');box.replaceChildren();for(let i=0;i<16;i++){const c=el('i');c.style.setProperty('--a',(i/16*360)+'deg');c.style.setProperty('--d',(70+Math.random()*90)+'px');box.append(c)}}
 }else{
  title.textContent='Partie terminée à l’étage '+s.floor;hint.textContent=s.gold+' or ramassé. Une nouvelle partie démarre.';
  const a=el('a','ml-btn','Partager sur X');a.target='_blank';a.rel='noopener';
  a.href='https://x.com/intent/tweet?text='+encodeURIComponent('Mairy est tombée à l’étage '+s.floor+' de la tour. Viens choisir ses portes en direct :')+'&url='+encodeURIComponent('https://swapp.tv/mairy-live');
  acts.append(a);
 }
}
$('ml-points').textContent=points.toLocaleString('fr-FR');
$('ml-voice').addEventListener('click',e=>{voice=!voice;e.currentTarget.setAttribute('aria-pressed',String(voice));e.currentTarget.textContent=voice?'Couper sa voix':'Activer sa voix';if(voice&&s)speak(s.line);else window.speechSynthesis?.cancel()});
if(!window.speechSynthesis)$('ml-voice').hidden=true;
const offline=txt=>{$('ml-viewers').textContent=txt};
if(typeof io!=='function'){offline('Direct indisponible');return}
const socket=io('/mairy-live',{transports:['websocket','polling']});
socket.on('state',v=>{
 s=v;ends=performance.now()+s.left;if(!frame)frame=requestAnimationFrame(clock);
 const k=[s.run,s.floor,s.phase].join(':');if(k!==key){key=k;enter()}update();
});
socket.on('full',()=>offline('Salle pleine, réessaie bientôt'));
socket.on('disconnect',()=>offline('Reconnexion…'));
socket.on('connect_error',()=>offline('Reconnexion…'));
document.addEventListener('visibilitychange',()=>{if(document.hidden)window.speechSynthesis?.cancel()});
})();
