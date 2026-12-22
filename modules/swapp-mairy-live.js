'use strict';
/* Mairy en direct : un personnage virtuel joue « La Tour », le public vote ses choix.
 * Aucune vidéo n'est transmise : seul l'état de la partie circule, chaque navigateur dessine la scène.
 * La partie est en pause quand personne ne regarde. Audience et votes sont toujours réels.
 * Les répliques sont écrites à l'avance ; sans vote, Mairy choisit elle-même. */
const {renderPage,SHARED_HEAD_SLOT}=require('./swapp-page-shell');
const TIMES={vote:14000,bet:7000,play:6500,end:11000};
const MAX_HP=3,BOOST_MAX=10;
const DOORS={
 monstre:{label:'Combattre',icon:'⚔️',chance:68,gold:18,text:'Un monstre garde un sac d’or'},
 coffre:{label:'Ouvrir le coffre',icon:'🎁',chance:52,gold:40,text:'Gros butin, peut-être piégé'},
 raccourci:{label:'Prendre le raccourci',icon:'🪜',chance:58,gold:6,climb:3,text:'Trois étages d’un coup'},
 enigme:{label:'Résoudre l’énigme',icon:'🧩',chance:74,gold:12,text:'Une voix pose une question'},
 repos:{label:'Se reposer',icon:'🔥',chance:100,gold:0,heal:1,text:'Un cœur récupéré, aucun or'},
 bouclier:{label:'Acheter un bouclier',icon:'🛡️',chance:100,gold:-30,shield:true,text:'Annule le prochain échec'}
};
const BOSS=[
 {id:'force',label:'Attaquer de front',icon:'⚔️',chance:50,gold:80,text:'Risqué, très bien payé'},
 {id:'ruse',label:'Lui tendre un piège',icon:'🕸️',chance:64,gold:50,text:'Équilibré'},
 {id:'fuite',label:'Filer entre ses jambes',icon:'💨',chance:80,gold:10,text:'Prudent, presque rien à gagner'}
];
const LINES={
 start:['Nouvelle partie. Trois cœurs, zéro or, et beaucoup trop de confiance.','On repart d’en bas. Cette fois, je le sens bien. J’ai dit ça hier aussi.'],
 vote:['Je vous laisse choisir. Je sais, c’est une très mauvaise idée.','Trois portes. Une seule bonne raison de me faire souffrir.','Votez vite, il fait froid ici.','Je fais semblant d’hésiter, mais j’attends vos votes.','Quelle porte ? Soyez gentils. Ou au moins drôles.'],
 boss:['Ah. C’est un boss. J’avais presque oublié qu’ils existaient.','Il est grand. Il est vraiment très grand. Votre avis ?'],
 crowd:['D’accord, d’accord, je vous écoute.','Vous êtes sûrs ? Bon. Vous êtes sûrs.','C’est noté : si je tombe, c’est de votre faute.'],
 alone:['Personne ne vote ? Je décide, alors.','Je suis mon instinct. Il a tort une fois sur deux.'],
 win:['Et voilà ! Applaudissez, je vous entends presque.','Facile. Enfin, facile à raconter.','Ça passe ! Je prends l’or et je file.','Vous avez vu ça ? Dites-moi que vous avez vu ça.'],
 lose:['Aïe. On ne parlera à personne de ce moment.','C’était un piège. Évidemment que c’était un piège.','Un cœur en moins. Merci pour le conseil.'],
 shield:['Le bouclier a tout pris. Meilleur achat de ma vie.'],
 safe:['Rien n’a explosé. Je suis presque déçue.','Une décision raisonnable. Qui êtes-vous ?'],
 over:['Fin de la partie. La tour gagne, mais je reviens.','Je tombe, mais avec élégance. On recommence ?']
};
function createGame({random=Math.random,now=Date.now}={}){
 const pick=list=>list[Math.min(list.length-1,Math.floor(random()*list.length))];
 let run=0,best=0,s;
 const votes=new Map(),cheers=new Set(),lastSay={};
 function say(kind){
  const options=LINES[kind].filter(x=>x!==lastSay[kind]);
  return lastSay[kind]=pick(options.length?options:LINES[kind]);
 }
 function offer(){
  const harder=x=>x.chance===100?{...x}:{...x,chance:Math.max(20,Math.round(x.chance-s.floor*1.5))};
  if(s.floor%5===0)return BOSS.map(harder);
  const pool=Object.keys(DOORS).filter(id=>
   !(id==='repos'&&(s.hp>=MAX_HP||s.last==='repos'||random()<.45))&&!(id==='bouclier'&&(s.gold<30||s.shield)));
  const out=[];
  while(out.length<3){const id=pool.splice(Math.floor(random()*pool.length)%pool.length,1)[0];out.push({id,...DOORS[id]})}
  // Plus on monte, plus c'est difficile, sans jamais descendre sous 20 %.
  return out.map(harder);
 }
 function vote(){
  votes.clear();cheers.clear();
  s.phase='vote';s.doors=offer();s.chosen=null;s.result=null;s.boss=s.floor%5===0;
  s.line=say(s.boss?'boss':'vote');s.until=now()+TIMES.vote;
 }
 function begin(){
  s={run:++run,floor:1,hp:MAX_HP,gold:0,shield:false,last:'',phase:'vote'};
  vote();s.line=say('start');
 }
 const tally=()=>s.doors.map((_,i)=>[...votes.values()].filter(v=>v===i).length);
 const boost=()=>Math.min(BOOST_MAX,cheers.size*2);
 function decide(){
  const counts=tally(),top=Math.max(...counts);
  if(top>0){
   const tied=counts.map((n,i)=>n===top?i:-1).filter(i=>i>=0);
   s.chosen=pick(tied);s.line=say('crowd');
  }else{
   // Choix de Mairy : gain espéré, prudence quand il reste peu de cœurs.
   const worth=x=>x.chance/100*(Math.max(0,x.gold)+(x.climb||1)*8)-(1-x.chance/100)*(s.hp===1?70:22)+(x.heal?(MAX_HP-s.hp)*16:0)+(x.shield?18:0);
   s.chosen=s.doors.map((x,i)=>[worth(x),i]).sort((a,b)=>b[0]-a[0])[0][1];s.line=say('alone');
  }
  s.phase='bet';s.until=now()+TIMES.bet;
 }
 function play(){
  const door=s.doors[s.chosen],chance=door.chance===100?100:Math.min(95,door.chance+boost());
  const ok=random()*100<chance;let saved=false;
  if(ok){
   s.gold=Math.max(0,s.gold+door.gold);s.hp=Math.min(MAX_HP,s.hp+(door.heal||0));if(door.shield)s.shield=true;
   s.line=say(door.chance===100?'safe':'win');
  }else if(s.shield){s.shield=false;saved=true;s.line=say('shield')}
  else{s.hp--;s.line=say('lose')}
  s.last=door.id;s.result={ok,saved,chance,gold:ok?door.gold:0,climb:ok?(door.climb||1):1};
  s.phase='play';s.until=now()+TIMES.play;
 }
 function next(){
  best=Math.max(best,s.floor);
  if(s.hp<=0){s.phase='end';s.line=say('over');s.until=now()+TIMES.end;return}
  // Un raccourci ne saute jamais un boss.
  const boss=Math.ceil((s.floor+1)/5)*5;
  s.floor=Math.min(s.floor+s.result.climb,boss);best=Math.max(best,s.floor);vote();
 }
 function step(){({vote:decide,bet:play,play:next,end:begin})[s.phase]()}
 begin();
 return {
  step,
  tick(){if(now()<s.until)return false;step();return true},
  resume(){s.until=now()+TIMES[s.phase]},
  vote(id,i){if(s.phase!=='vote'||!Number.isInteger(i)||!s.doors[i])return false;votes.set(id,i);return true},
  cheer(id){if(s.phase!=='bet'||s.doors[s.chosen].chance===100||cheers.has(id))return false;cheers.add(id);return true},
  leave(id){votes.delete(id);cheers.delete(id)},
  view(){return {run:s.run,floor:s.floor,hp:s.hp,maxHp:MAX_HP,gold:s.gold,shield:s.shield,phase:s.phase,boss:s.boss,
   doors:s.doors.map(({id,label,icon,chance,text})=>({id,label,icon,chance,text})),votes:tally(),chosen:s.chosen,boost:boost(),
   result:s.result,line:s.line,left:Math.max(0,s.until-now()),total:TIMES[s.phase],best}}
 };
}
function attach(io,{maxViewers=400,maxPerIp=8}={}){
 const room=io.of('/mairy-live'),game=createGame(),ips=new Map();
 let loop=null,push=null;
 const send=()=>room.emit('state',{...game.view(),viewers:room.sockets.size});
 const soon=()=>{if(!push){push=setTimeout(()=>{push=null;send()},250);push.unref?.()}};
 room.on('connection',socket=>{
  const ip=String(socket.handshake.headers['x-forwarded-for']||socket.handshake.address||'').split(',')[0].trim();
  if(room.sockets.size>maxViewers||(ips.get(ip)||0)>=maxPerIp){socket.emit('full');socket.disconnect(true);return}
  ips.set(ip,(ips.get(ip)||0)+1);
  if(!loop){game.resume();loop=setInterval(()=>{if(game.tick())send()},250);loop.unref?.()}
  let last=0;const calm=()=>{const t=Date.now();if(t-last<200)return false;last=t;return true};
  socket.on('vote',i=>{if(calm()&&game.vote(socket.id,i))soon()});
  socket.on('cheer',()=>{if(calm()&&game.cheer(socket.id))soon()});
  socket.on('disconnect',()=>{
   game.leave(socket.id);
   const left=(ips.get(ip)||1)-1;if(left>0)ips.set(ip,left);else ips.delete(ip);
   if(!room.sockets.size){clearInterval(loop);loop=null}else soon();
  });
  soon();
 });
 return room;
}
const V='20261222-mairy-live-v2';
function page(){
 const title='Mairy en direct : elle joue, tu décides | SWAPP',desc='Mairy, le personnage virtuel de SWAPP, grimpe une tour en direct. Vote pour choisir sa porte et parie sur sa réussite.';
 const head='<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0b0716">'+
  '<title>'+title+'</title><meta name="description" content="'+desc+'"><link rel="canonical" href="https://swapp.tv/mairy-live">'+
  '<meta property="og:type" content="website"><meta property="og:site_name" content="SWAPP"><meta property="og:url" content="https://swapp.tv/mairy-live">'+
  '<meta property="og:title" content="'+title+'"><meta property="og:description" content="'+desc+'">'+
  '<meta property="og:image" content="https://swapp.tv/swapp-share-card.png"><meta name="twitter:card" content="summary_large_image">'+
  SHARED_HEAD_SLOT+'<link rel="stylesheet" href="/assets/swapp-mairy-live.css?v='+V+'">';
 const face='<div class="ml-mairy" id="ml-mairy" aria-hidden="true"><span class="ml-shadow"></span><span class="ml-body"><i class="ml-eye"></i><i class="ml-eye"></i><b class="ml-mouth"></b></span></div>';
 const content='<main class="ml" id="mairy-live"><header class="ml-head"><div><h1>Mairy en direct</h1><p>Elle grimpe la tour. Tu choisis la porte.</p></div>'+
  '<div class="ml-tools"><span id="ml-viewers" class="ml-pill">Connexion…</span><button type="button" id="ml-voice" class="ml-btn" aria-pressed="false">Activer sa voix</button></div></header>'+
  '<section class="ml-play" aria-label="Participer"><div class="ml-now"><h2 id="ml-step">On t’attend</h2><p id="ml-hint">La partie reprend dès que tu es connecté.</p></div>'+
  '<div class="ml-actions" id="ml-actions"></div><div class="ml-score"><strong id="ml-points">0</strong><span>tes points de flair</span></div></section>'+
  '<section class="ml-stage" id="ml-stage" data-phase="wait" aria-label="Partie en cours">'+
  '<div class="ml-hud"><span id="ml-floor">Étage 1</span><span id="ml-hp" aria-label="3 cœurs sur 3">♥♥♥</span><span id="ml-gold">0 or</span><span id="ml-best"></span></div>'+
  '<div class="ml-line" id="ml-line" role="status" aria-live="polite">J’arrive…</div>'+
  '<div class="ml-doors" id="ml-doors"></div>'+face+'<div class="ml-burst" id="ml-burst" aria-hidden="true"></div>'+
  '<div class="ml-time" aria-hidden="true"><i id="ml-time"></i></div></section>'+
  '<section class="ml-more"><div><h2>Comment ça marche</h2><p>Vote pour une porte, encourage Mairy pour augmenter ses chances, puis devine si elle va réussir : une bonne réponse vaut 10 points. Les points n’ont aucune valeur en argent et restent sur ton appareil.</p>'+
  '<p>Mairy est un personnage virtuel automatique : ses répliques sont écrites à l’avance. Les spectateurs et les votes affichés sont réels.</p></div>'+
  '<div><h2>Studios, marques, streamers</h2><p>Ton jeu, ton personnage ou ton univers peut devenir un étage de la tour. Tout partenariat est signalé comme tel à l’écran.</p><a class="ml-btn" href="/contact">Proposer un partenariat</a></div></section></main>';
 return renderPage({head,content,active:'tv',bodyClass:'swapp-editorial-route swapp-mairy-live-page',
  scripts:'<script src="/socket.io/socket.io.js" defer></script><script src="/assets/swapp-mairy-live.js?v='+V+'" defer></script>'});
}
function register(app){
 app.get('/mairy-live',(_req,res)=>{res.set('Cache-Control','public, max-age=60');res.set('X-Content-Type-Options','nosniff');res.type('html').send(page())});
}
module.exports={createGame,attach,register,page,TIMES,DOORS,BOSS};
