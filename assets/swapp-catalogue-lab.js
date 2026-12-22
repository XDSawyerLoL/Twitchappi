/* SWAPP Catalogue Lab: real game and live feeds, no invented sessions.
 * Visual previews on focus/hover; video previews only on explicit click.
 * Uses existing Mes jeux library action and storage schema (30 games max).
 */
(function(){
'use strict';
const LAB_VERSION='20261222-vitrine-v34';
const API=Object.freeze({
 home:'/api/discovery/home-lives?limit=24&lang=fr',
 top:'/api/twitch/streams/top?limit=100&lang=fr',
 games:'/api/categories/top?limit=180',
 articles:'/api/actus',
 small:'/api/oryon/discover/find-live?mood=petite-commu&max=150&lang=fr&source=twitch&discover=1',
 smallBackup:'/api/twitch/streams/small?lang=fr&min=0&max=150&discover=1'
});
// Revalidate real on-air inventory without reloading the editorial magazine.
const LIVE_RECHECK_MS=5*60*1000;
const genreApi=typeof window!=='undefined'?window.SwappGenreDiscovery:null;
const surpriseApi=typeof window!=='undefined'?window.SwappLiveSurprise:null;
const FAVORITES_KEY='swapp:followed-games:v1';
const CHANNEL_KEY='oryon_v4_likes';
const GAME_COPY=Object.freeze({
 'fortnite':'Battle royale et expériences créatives : des parties en équipe, des constructions et des modes imaginés par les joueurs.',
 'minecraft':'Explore, collecte des ressources et construis dans un univers de blocs, en survie comme en création.',
 'grand theft auto v':'Un monde ouvert à Los Santos, entre missions, conduite et aventures improvisées en ligne.',
 'gta v':'Un monde ouvert à Los Santos, entre missions, conduite et aventures improvisées en ligne.',
 'league of legends':'Jeu de stratégie compétitif en équipes où chaque champion joue un rôle dans la conquête de la carte.',
 'valorant':'Jeu de tir tactique en équipes combinant précision, coordination et compétences propres à chaque agent.',
 'counter-strike':'Affrontements tactiques où la maîtrise des armes et les objectifs d’équipe font la différence.',
 'counter-strike 2':'Affrontements tactiques où la maîtrise des armes et les objectifs d’équipe font la différence.',
 'world of warcraft':'Explore Azeroth dans un MMORPG mêlant quêtes, donjons, raids et affrontements entre joueurs.',
 'elden ring':'Aventure et combats dans un vaste monde de dark fantasy, à explorer librement.',
 'cyberpunk 2077':'Jeu de rôle en monde ouvert dans Night City, mégalopole futuriste dominée par les corporations.',
 'the elder scrolls online':'Parcours Tamriel dans un MMORPG mêlant exploration, quêtes et activités en groupe.',
 'where winds meet':'Aventure d’arts martiaux en monde ouvert inspirée de la Chine ancienne.',
 'marvel rivals':'Affrontements en équipes entre héros et antagonistes de l’univers Marvel.',
 'apex legends':'Battle royale en escouades centré sur des personnages aux capacités complémentaires.',
 'rocket league':'Football automobile compétitif, entre acrobaties et jeu collectif.',
 'call of duty':'Jeu de tir d’action avec des expériences multijoueurs qui varient selon les épisodes.',
 'dead by daylight':'Jeu d’horreur asymétrique où des survivants tentent d’échapper à un tueur.',
 'escape from tarkov':'Survie et extraction dans des zones hostiles où chaque sortie comporte un risque.',
 'dota 2':'Arène de combat stratégique opposant deux équipes aux héros et capacités variés.',
 'roblox':'Plateforme d’expériences interactives créées par ses utilisateurs, mêlant exploration, défis et jeu en groupe.',
 'final fantasy xiv online':'MMORPG centré sur une aventure narrative, avec donjons, raids et professions.',
 'final fantasy xiv':'MMORPG centré sur une aventure narrative, avec donjons, raids et professions.',
 'rust':'Jeu de survie multijoueur où l’on collecte des ressources, construit une base et négocie des alliances.',
 'dayz':'Survie en monde ouvert dans un environnement hostile, où les rencontres entre joueurs restent imprévisibles.',
 'overwatch 2':'Jeu de tir en équipes basé sur des héros aux capacités complémentaires et des objectifs à coordonner.',
 'baldur\'s gate 3':'Jeu de rôle en groupe mêlant exploration, dialogues, tactique et conséquences durables des décisions.',
 'the witcher 3: wild hunt':'Aventure de Geralt dans un monde de fantasy ouvert, mêlant enquêtes, combats et choix narratifs.',
 'path of exile 2':'Action-RPG fantastique axé sur la progression du personnage, les combats et la recherche d’équipement.',
 'crusader kings iii':'Grande stratégie médiévale centrée sur les dynasties, la diplomatie, les intrigues et les successions.',
 'sea of thieves':'Aventure pirate coopérative : navigation, trésors, combats maritimes et rencontres imprévues.',
 'the sims 4':'Simulation de vie où l’on crée des personnages, construit des maisons et organise leur quotidien.',
 'stardew valley':'Simulation de ferme alliant culture, artisanat, exploration et relations avec un village.',
 'rainbow six siege':'Jeu de tir tactique où gadgets, information et coordination conditionnent chaque assaut.',
 'tom clancy\'s rainbow six siege':'Jeu de tir tactique où gadgets, information et coordination conditionnent chaque assaut.',
 'diablo iv':'Action-RPG de dark fantasy centré sur les donjons, la progression et les combats contre des hordes.',
 'red dead redemption 2':'Aventure en monde ouvert dans l’Ouest américain, entre cavale, exploration et vie de bande.',
 'destiny 2':'Jeu de tir et d’action partagé mêlant missions, raids et affrontements compétitifs.',
 'the finals':'Jeu de tir compétitif où l’environnement destructible transforme les affrontements.',
 'arc raiders':'Jeu d’extraction coopératif où des équipes récupèrent des ressources tout en affrontant des menaces.',
 'fall guys':'Courses et épreuves d’obstacles multijoueurs, avec des manches éliminatoires.',
 'terraria':'Jeu de construction et d’exploration en 2D mêlant combat, artisanat et progression.',
 'palworld':'Survie, construction et exploration avec des créatures à capturer et à faire évoluer dans sa base.',
 'hollow knight':'Aventure d’exploration en 2D, au rythme de combats exigeants et de découvertes progressives.',
 'just chatting':'Diffusions centrées sur les échanges et la discussion avec la communauté.'
});
const NOT_GAMES=new Set(['just chatting','music','asmr','irl','sports','art','talk shows & podcasts','food & drink','pools, hot tubs, and beaches','special events','always on','software and game development']);
/* Jeux d'argent : jamais mis en avant sur la vitrine SWAPP. */
const GAMBLING=new Set(['slots','casino','virtual casino','online casino','poker','blackjack','roulette','sports betting','gambling']);
const escapeName=value=>String(value??'').replace(/[\u0000-\u001f<>]/g,'').trim().slice(0,140);
const latin=value=>escapeName(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const gameSlug=value=>latin(value).replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,90).replace(/-+$/,'');
const isValidSlug=s=>typeof s==='string'&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s)&&s.length>=3&&s.length<=90;
function safeImage(value,width=640,height=360){
 try{
  const source=String(value||'').replaceAll('{width}',String(width)).replaceAll('{height}',String(height));
  const url=new URL(source);
  const host=url.hostname.toLowerCase();
  const allowed=host==='swapp.tv'||host==='www.swapp.tv'||
   host==='static-cdn.jtvnw.net'||host.endsWith('.jtvnw.net')||
   host==='images.igdb.com'||host.endsWith('.twitchcdn.net');
  return url.protocol==='https:'&&!url.username&&!url.password&&allowed?url.href:'';
 }catch{return ''}
}
// Twitch emits both template and fixed-size box-art URLs. For high-DPI
// catalogue posters, upgrade only validated official Twitch box-art sources.
function sharpGameArt(value){
 const source=safeImage(value,720,960);
 if(!source)return '';
 const url=new URL(source);
 if(url.hostname==='static-cdn.jtvnw.net'&&url.pathname.startsWith('/ttv-boxart/')){
  url.pathname=url.pathname.replace(/-\d{2,4}x\d{2,4}(?=\.(?:jpe?g|png|webp)$)/i,'-720x960');
 }
 return url.href;
}
/* Game artwork is real Twitch box art; wide cinematic scenes come only from
 * thumbnail images of independently verified currently live matching games. */
function gameBannerSources(game,lives=[]){
 const poster=sharpGameArt(game?.cover||game?.image||'');
 const slug=gameSlug(game?.game||game?.name||'');
 const live=(Array.isArray(lives)?lives:[]).find(item=>
  item?.kind==='live'&&item.gameSlug===slug&&item.image&&safeImage(item.image,1280,720));
 return {poster,backdrop:live?safeImage(live.image,1280,720):'',source:live?'live':'poster'};
}
function synopsis(game){
 const key=latin(game).replace(/\s+/g,' ');
 return GAME_COPY[key]||'Retrouve les créateurs qui explorent ce jeu. Présentation éditoriale à compléter.';
}
function parseAudience(value){
 if(typeof value==='number')return Number.isSafeInteger(value)&&value>=0?value:null;
 if(typeof value==='string'&&/^(?:0|[1-9]\d*)$/.test(value)&&value.length<=16){
  const amount=Number(value);
  return Number.isSafeInteger(amount)?amount:null;
 }
 return null;
}
function normalizeLive(item,defaultPlatform='twitch'){
 if(!item||typeof item!=='object')return null;
 const rawPlatform=latin(item.platform||defaultPlatform);
 const platform=['oryon','swapp','native'].includes(rawPlatform)?'swapp':'twitch';
 const login=String(item.login||item.user_login||item.host_login||item.room||'').trim().toLowerCase();
 const valid=platform==='twitch'?/^[a-z0-9_]{2,25}$/:/^[a-z0-9_][a-z0-9_-]{1,39}$/;
 if(!valid.test(login))return null;
 const game=escapeName(item.game_name||item.category||item.game||'').slice(0,90);
 if(GAMBLING.has(latin(game)))return null;
 const title=escapeName(item.title||('En direct avec '+login)).slice(0,140);
 const audience=parseAudience(item.viewer_count??item.viewers);
 // Only trustworthy integer counts qualify for small-community discovery.
 const audienceVerified=audience!==null;
 return {
  id:platform+':'+login,kind:'live',platform,login,
  name:escapeName(item.display_name||item.user_name||item.host_name||login)||login,
  title,game,gameSlug:gameSlug(game),summary:synopsis(game),
  viewers:audience,audienceVerified,
  image:safeImage(item.thumbnail_url||item.img||item.banner_url||''),
  watchUrl:platform==='twitch'?'/live/twitch/'+encodeURIComponent(login):'/'+encodeURIComponent(login)
 };
}
function normalizeGame(item){
 if(!item||typeof item!=='object')return null;
 const game=escapeName(item.name||item.game_name||'').slice(0,90);
 if(!game||NOT_GAMES.has(latin(game))||GAMBLING.has(latin(game)))return null;
 const slug=gameSlug(game);
 if(!isValidSlug(slug))return null;
 return {id:'game:'+slug,kind:'game',name:game,game,gameSlug:slug,
  summary:synopsis(game),image:sharpGameArt(item.box_art_url||item.thumbnail_url||'')};
}
function mergeLives(home,top){
 const all=[],seen=new Set();
 for(const [arr,platform] of [[home,'swapp'],[top,'twitch']]){
  for(const raw of Array.isArray(arr)?arr:[]){
   const item=normalizeLive(raw,platform);
   if(!item||seen.has(item.id))continue;
   seen.add(item.id);all.push(item);
  }
 }
 return all.slice(0,140);
}
function mergeGames(categories,lives){
 const result=[],seen=new Set();
 for(const raw of Array.isArray(categories)?categories:[]){
  const game=normalizeGame(raw);if(!game||seen.has(game.gameSlug))continue;
  seen.add(game.gameSlug);result.push(game);
  if(result.length>=1500)break;
 }
 for(const live of lives){
  if(!isValidSlug(live.gameSlug)||seen.has(live.gameSlug)||NOT_GAMES.has(latin(live.game)))continue;
  const fallback=normalizeGame({name:live.game});
  if(!fallback)continue;
  seen.add(fallback.gameSlug);result.push(fallback);
 }
 return result;
}
/* SWAPP ACTUS content is fetched from the published MySQL-backed catalogue,
 * never generated from unverified feeds or off-site article URLs.
 */
function cleanArticleImage(value){
 try{
  const uri=new URL(String(value||''));
  return uri.protocol==='https:'&&!uri.username&&!uri.password&&uri.hostname&&
   !/\.(?:svg|svgz)(?:$|\?)/i.test(uri.pathname)?uri.href:'';
 }catch{return ''}
}
function normalizeArticle(article){
 if(!article||typeof article!=='object'||(article.status&&article.status!=='published'))return null;
 const slug=String(article.slug||'').trim();
 if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)||slug.length>150)return null;
 const title=escapeName(article.title).slice(0,150);
 if(!title)return null;
 const category=escapeName(article.category||'Actualité').slice(0,55);
 const summary=escapeName(article.summary||article.description||'').slice(0,190);
 const publishedAt=String(article.publishedAt||article.originalPublishedAt||'');
 const timestamp=Date.parse(publishedAt);
 const rawCover=[article.thumbnail?.url,article.image?.url,article.imageUrl]
  .map(cleanArticleImage).find(Boolean)||'';
 return {
  id:'article:'+slug,kind:'article',slug,title,category,summary,
  game:escapeName(article.game||''),url:'/actus/'+encodeURIComponent(slug),
  publishedAt:Number.isFinite(timestamp)?timestamp:0,image:rawCover,
  original:article
 };
}
function normalizeArticles(values){
 if(!Array.isArray(values))return [];
 const seen=new Set(),articles=[];
 for(const raw of values){
  const article=normalizeArticle(raw);
  if(!article||seen.has(article.slug))continue;
  seen.add(article.slug);articles.push(article);
 }
 return articles.sort((a,b)=>b.publishedAt-a.publishedAt).slice(0,20);
}
/* Small communities are verified active sessions only. A dedicated discovery
 * source is essential: top-ranked Twitch streams rarely have <50 viewers.
 * Prefer <=50; if too few exist, include <=150 and update the label honestly.
 */
function chooseSmallCommunities(main,discovered,backup,limit=12){
 const seen=new Set(),candidates=[];
 for(const input of [[discovered,'twitch'],[backup,'twitch'],[main,'twitch']]){
  for(const raw of Array.isArray(input[0])?input[0]:[]){
   const platform=String(raw?.platform||'twitch').toLowerCase();
   if(!['twitch','oryon','swapp','native'].includes(platform))continue;
   const item=raw?.kind==='live'?raw:normalizeLive(raw,input[1]);
   if(!item||item.audienceVerified!==true||!Number.isFinite(item.viewers)||item.viewers<0||item.viewers>150||seen.has(item.id))continue;
   seen.add(item.id);candidates.push(item);
  }
 }
 const verySmall=candidates.filter(x=>x.viewers<=50);
 const max=verySmall.length>=4?50:150;
 const active=candidates.filter(x=>x.viewers<=max);
 const mainKeys=new Set((Array.isArray(main)?main:[]).map(x=>x.id));
 active.sort((a,b)=>{
  const an=a.platform==='swapp'?0:1,bn=b.platform==='swapp'?0:1;
  const au=mainKeys.has(a.id)?1:0,bu=mainKeys.has(b.id)?1:0;
  return an-bn||au-bu||Math.abs(a.viewers-25)-Math.abs(b.viewers-25);
 });
 const count=new Map(),selected=[];
 for(const item of active){
  const key=item.gameSlug||'unknown';
  if((count.get(key)||0)>=3)continue;
  count.set(key,(count.get(key)||0)+1);
  selected.push(item);
  if(selected.length>=Math.max(1,Math.min(24,limit)))break;
 }
 // When all verified small creators play the same game, show those real
 // streams instead of leaving a rail artificially half-empty.
 if(selected.length<Math.min(6,active.length,limit)){
  const chosen=new Set(selected.map(x=>x.id));
  for(const item of active){
   if(chosen.has(item.id))continue;
   selected.push(item);chosen.add(item.id);
   if(selected.length>=Math.min(6,active.length,limit))break;
  }
 }
 return {items:selected,max};
}
function readFavorites(storage){
 try{
  const saved=JSON.parse(storage.getItem(FAVORITES_KEY)||'null');
  if(!saved||saved.version!==1||!Array.isArray(saved.games))return [];
  const seen=new Set();
  return saved.games.filter(x=>{
   const slug=String(x?.slug||'');
   if(!isValidSlug(slug)||seen.has(slug))return false;
   seen.add(slug);return true;
  }).slice(0,30).map(x=>({slug:x.slug,game:escapeName(x.game)||x.slug}));
 }catch{return []}
}
function readChannelFavorites(storage){
 try{
  const data=JSON.parse(storage.getItem(CHANNEL_KEY)||'[]');
  if(!Array.isArray(data))return [];
  const seen=new Set();
  return data.filter(item=>{
   const platform=item?.platform==='twitch'?'twitch':item?.platform==='oryon'?'oryon':'';
   const login=String(item?.login||'').toLowerCase();
   const valid=platform==='twitch'?/^[a-z0-9_]{2,25}$/:/^[a-z0-9_][a-z0-9_-]{1,39}$/;
   const key=platform+':'+login;
   if(!platform||!valid.test(login)||seen.has(key))return false;
   seen.add(key);return true;
  }).slice(0,100).map(item=>({platform:item.platform,login:String(item.login).toLowerCase(),name:escapeName(item.name),game:escapeName(item.game),ts:Number.isFinite(Number(item.ts))?Number(item.ts):0}));
 }catch{return []}
}
if(typeof module==='object'&&module.exports)
 module.exports={API,LAB_VERSION,LIVE_RECHECK_MS,parseAudience,normalizeLive,normalizeGame,normalizeArticle,normalizeArticles,mergeLives,mergeGames,chooseSmallCommunities,gameSlug,synopsis,readFavorites,readChannelFavorites,safeImage,sharpGameArt,gameBannerSources,cleanArticleImage};
if(typeof document==='undefined')return;
const root=document.getElementById('swapp-catalogue-lab');
if(!root)return;
// SPA keeps its hidden homepage in the DOM after changing views.
 // The global halo remains available on other pages; on Home it sits behind posters.
 const homeView=root.closest('#home.view');
 const syncCatalogueLight=()=>document.documentElement.classList.toggle(
  'swapp-catalogue-spotlight',!homeView||homeView.classList.contains('active'));
 syncCatalogueLight();
 if(homeView&&typeof MutationObserver!=='undefined')
  new MutationObserver(syncCatalogueLight).observe(homeView,{attributes:true,attributeFilter:['class','style','hidden']});
const $=id=>document.getElementById(id);
const storage=()=>{try{return window.localStorage}catch{return {getItem(){return null},setItem(){throw Error('storage_unavailable')}}}};
const create=(tag,className,text)=>{
 const node=document.createElement(tag);
 if(className)node.className=className;
 if(text!==undefined)node.textContent=String(text);
 return node;
};
const state={lives:[],games:[],baseCategories:[],liveLastCheck:0,liveRefreshing:false,liveEpoch:0,articles:[],small:[],smallCandidates:[],smallLoading:false,smallError:false,smallMax:50,smallEpoch:0,newsError:false,newsLoading:false,newsEpoch:0,featured:null,filter:'all',genre:'',query:'',loading:false,failed:[],previewTimer:0,abort:null,heroItems:[],heroIndex:0,heroTimer:null,hoverTimer:null,hoverIframe:null,hoverCard:null};
const status=$('scl-status'),hero=$('scl-feature'),featureVisual=$('scl-feature-visual'),dialog=$('scl-dialog');
// The user's choice and recent history are local to this view; nothing is
// fabricated or persisted about the audience, game or stream status.
let surpriseCurrent=null;
let surpriseHistory=[];
function renderSurprise(advance=false){
 const section=$('scl-surprise');
 if(!section)return;
 const output=$('scl-surprise-result');
 const image=$('scl-surprise-cover');
 const shuffle=$('scl-surprise-pick');
 const watchButton=$('scl-surprise-watch');
 const pool=state.lives.filter(item=>item.kind==='live'&&matching(item));
 if(!pool.length){
  surpriseCurrent=null;
  section.dataset.hasLive='false';
  image.removeAttribute('src');
  output.textContent=state.loading?'Recherche des vrais directs…':
   'Aucun live confirmé pour cette sélection actuellement.';
  shuffle.disabled=true;
  watchButton.disabled=true;
  return;
 }
 const valid=surpriseCurrent&&pool.some(item=>item.id===surpriseCurrent.id);
 if(advance||!valid){
  surpriseCurrent=surpriseApi?.pickSurprise(pool,{
   recentIds:surpriseHistory,
   genre:state.genre,
   genreForGame:genreApi?.genreForGame,
   random:Math.random
  })||null;
  if(surpriseCurrent)surpriseHistory=[...surpriseHistory,surpriseCurrent.id].slice(-8);
 }
 const chosen=surpriseCurrent;
 if(!chosen){
  section.dataset.hasLive='false';
  output.textContent='Impossible de sélectionner un direct vérifié.';
  watchButton.disabled=true;shuffle.disabled=true;
  return;
 }
 section.dataset.hasLive='true';
 const name=create('strong','scl-surprise-creator',chosen.name||chosen.login);
 const subtitle=create('span','scl-surprise-game',[
  chosen.game||'Jeu non renseigné',
  chosen.audienceVerified?chosen.viewers.toLocaleString('fr-FR')+' spectateurs':'Audience indisponible'
 ].join(' · '));
 output.replaceChildren(name,subtitle);
 if(chosen.image){
  if(image.getAttribute('src')!==chosen.image)image.src=chosen.image;
 }else image.removeAttribute('src');
 shuffle.disabled=false;
 watchButton.disabled=false;
 watchButton.setAttribute('aria-label','Regarder le direct de '+(chosen.name||chosen.login));
}
$('scl-surprise-pick')?.addEventListener('click',()=>renderSurprise(true));
$('scl-surprise-watch')?.addEventListener('click',()=>watch(surpriseCurrent));
$('scl-surprise-cover')?.addEventListener('error',event=>{
 event.target.removeAttribute('src');
});

const heroDots=$('scl-feature-dots');
const visNode=item=>{
 const frame=create('div','scl-card-media');
 if(item.image){
  const image=create('img');
  image.src=item.image;
  image.alt='';
  image.loading='lazy';
  image.decoding='async';
  image.referrerPolicy='no-referrer';
  image.onerror=()=>{image.remove();frame.append(create('div','scl-no-art','Aperçu indisponible'))};
  frame.append(image);
 }else frame.append(create('div','scl-no-art','Image indisponible'));
 if(item.kind==='live'){
  frame.append(create('span','scl-live-pill','DIRECT'));
  frame.append(create('span','scl-viewer-pill',item.audienceVerified?item.viewers.toLocaleString('fr-FR')+' spectateurs':'Audience indisponible'));
 }
 return frame;
};
const stopPreview=()=>{const node=$('scl-preview-frame');if(node)node.remove()};
/* Only one tiny muted live preview is permitted, after deliberate desktop hover.
 * Touch, reduced-motion, data-saver and native SWAPP streams keep still posters.
 */
function stopHoverPreview(){
 if(state.hoverTimer){clearTimeout(state.hoverTimer);state.hoverTimer=null}
 if(state.hoverIframe){state.hoverIframe.remove();state.hoverIframe=null}
 if(state.hoverCard){state.hoverCard.classList.remove('scl-is-playing');state.hoverCard=null}
}
function scheduleHoverPreview(item,card,frame){
 stopHoverPreview();
 if(item.kind!=='live'||item.platform!=='twitch'||!item.image)return;
 if(!window.matchMedia?.('(hover: hover) and (pointer: fine)').matches||
     window.matchMedia?.('(prefers-reduced-motion: reduce)').matches||
     navigator.connection?.saveData||document.hidden)return;
 const host=String(window.location.hostname||'').toLowerCase();
 if(!/^[a-z0-9.-]+$/.test(host))return;
 state.hoverCard=card;
 state.hoverTimer=setTimeout(()=>{
  state.hoverTimer=null;
  if(!card.isConnected||!card.matches(':hover')||document.hidden||dialog.open)return;
  const iframe=create('iframe','scl-card-hover-player');
  const address=new URL('https://player.twitch.tv/');
  address.searchParams.set('channel',item.login);
  address.searchParams.set('parent',host);
  address.searchParams.set('autoplay','true');
  address.searchParams.set('muted','true');
  iframe.src=address.href;
  iframe.title='Aperçu muet de '+item.name;
  iframe.allow='autoplay; fullscreen';
  iframe.referrerPolicy='strict-origin-when-cross-origin';
  iframe.setAttribute('aria-hidden','true');
  iframe.tabIndex=-1;
  iframe.addEventListener('error',stopHoverPreview,{once:true});
  frame.append(iframe);
  state.hoverIframe=iframe;
  card.classList.add('scl-is-playing');
 },1250);
}
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopHoverPreview()});
document.addEventListener('scroll',stopHoverPreview,true);
window.addEventListener('pagehide',stopHoverPreview);
function showDialog(node,variant=''){
 stopHoverPreview();
 stopPreview();
 dialog.classList.toggle('scl-dialog-game',variant==='game');
 const host=$('scl-dialog-content');
 host.replaceChildren(node);
 if(typeof dialog.showModal==='function'&&!dialog.open)dialog.showModal();
 else dialog.setAttribute('open','');
}
function closeDialog(){
 stopHoverPreview();
 stopPreview();
 if(typeof dialog.close==='function'&&dialog.open)dialog.close();
 else dialog.removeAttribute('open');
 $('scl-dialog-content').replaceChildren();
}
$('scl-dialog-close').addEventListener('click',closeDialog);
dialog.addEventListener('click',event=>{if(event.target===dialog)closeDialog()});
dialog.addEventListener('close',()=>{$('scl-dialog-content').replaceChildren()});
function channelPlatform(item){return item.platform==='swapp'?'oryon':'twitch'}
function isSavedChannel(item){
 try{return readChannelFavorites(storage()).some(x=>x.platform===channelPlatform(item)&&x.login===item.login)}
 catch{return false}
}
function toggleChannelFavorite(item){
 try{
  const saved=readChannelFavorites(storage());
  const platform=channelPlatform(item);
  const exists=saved.some(x=>x.platform===platform&&x.login===item.login);
  const next=exists?saved.filter(x=>!(x.platform===platform&&x.login===item.login)):
   [{platform,login:item.login,name:item.name,game:item.game,ts:Date.now()},...saved].slice(0,100);
  storage().setItem(CHANNEL_KEY,JSON.stringify(next));
  refreshFavorites();
  status.textContent=exists?'Chaîne retirée des favoris.':'Chaîne ajoutée aux favoris locaux.';
 }catch{
  status.textContent='Impossible de modifier les favoris sur cet appareil.';
 }
}
function watch(item){if(!item||item.kind!=='live')return;window.location.assign(item.watchUrl)}
// Twitch publishes several preview sizes: the 640px card thumbnail must
// not be stretched across the 1600px homepage hero.
function largeHeroImage(image){
 const source=String(image||'');
 try{
  const url=new URL(source);
  if((url.hostname==='static-cdn.jtvnw.net'||url.hostname.endsWith('.jtvnw.net'))&&
    /\/previews-ttv\//.test(url.pathname))
   url.pathname=url.pathname.replace(/-640x360(?=\.(?:jpg|jpeg|png|webp)$)/i,'-1280x720');
  return url.href;
 }catch{return ''}
}
function feature(item){
 state.featured=item||null;
 featureVisual.style.backgroundImage=item?.image?'url("'+largeHeroImage(item.image)+'")':'';
 hero.dataset.kind=item?.kind||'empty';
 hero.dataset.image=item?.image?'available':'missing';
 $('scl-feature-kicker').textContent=item?(item.kind==='live'?'EN DIRECT / '+(item.platform==='swapp'?'SWAPP':'TWITCH'):'UNIVERS À DÉCOUVRIR'):'CATALOGUE / SWAPP';
 $('scl-feature-title').textContent=item?(item.kind==='live'?item.name:item.game):'Trouver ton prochain live.';
 $('scl-feature-desc').textContent=item?(item.kind==='live'?(item.title+(item.game?' · '+item.game:'')):item.summary):
  'Le catalogue affiche uniquement des directs réellement disponibles. Aucune diffusion fictive.';
 $('scl-feature-meta').textContent=item?(item.kind==='live'?(item.audienceVerified?item.viewers.toLocaleString('fr-FR')+' spectateurs':'Audience indisponible')+' · '+(item.platform==='swapp'?'SWAPP LIVE':'Twitch'):'FICHE JEU · '+(state.lives.filter(x=>x.gameSlug===item.gameSlug).length)+' directs repérés'):'';
 $('scl-feature-watch').textContent=item?.kind==='game'?'Voir les directs':'Regarder';
 $('scl-feature-watch').disabled=!item;
 $('scl-feature-preview').disabled=!item||item.kind!=='live';
 $('scl-feature-details').disabled=!item;
}
/* Curated from current verified sources only. No autoplay of live media in the hero. */
function setHeroItems(){
 const order=[...state.lives.filter(x=>x.platform==='swapp'&&x.image).slice(0,2),
  ...state.lives.filter(x=>x.image).slice(0,5),
  ...state.games.filter(x=>x.image).slice(0,2)];
 const seen=new Set();
 state.heroItems=order.filter(x=>{
  if(!x||seen.has(x.id))return false;
  seen.add(x.id);return true;
 }).slice(0,6);
 if(!state.heroItems.length)state.heroItems=[...state.lives,...state.games].slice(0,6);
 state.heroIndex=0;
 showHero(0);
}
function showHero(index){
 const total=state.heroItems.length;
 if(!total){heroDots.replaceChildren();feature(null);return}
 state.heroIndex=(index%total+total)%total;
 const item=state.heroItems[state.heroIndex];
 feature(item);
 heroDots.replaceChildren();
 for(let i=0;i<total;i++){
  const dot=create('button','scl-feature-dot');
  dot.type='button';
  dot.setAttribute('aria-label','Afficher la sélection '+(i+1)+' sur '+total);
  dot.setAttribute('aria-pressed',String(i===state.heroIndex));
  dot.addEventListener('click',()=>showHero(i));
  heroDots.append(dot);
 }
 $('scl-feature-prev').disabled=total<2;
 $('scl-feature-next').disabled=total<2;
}
$('scl-feature-prev').addEventListener('click',()=>showHero(state.heroIndex-1));
$('scl-feature-next').addEventListener('click',()=>showHero(state.heroIndex+1));
const prefersLessMotion=()=>window.matchMedia?.('(prefers-reduced-motion: reduce)').matches||false;
function startHeroRotation(){
 if(state.heroTimer)clearInterval(state.heroTimer);
 if(state.heroItems.length<2)return;
 state.heroTimer=setInterval(()=>{
  if(document.hidden||dialog.open||hero.matches(':hover')||hero.matches(':focus-within')||prefersLessMotion())return;
  showHero(state.heroIndex+1);
 },10000);
}
$('scl-feature-watch').addEventListener('click',()=>{const item=state.featured;if(!item)return;if(item.kind==='live')watch(item);else void showGameLives(item)});
$('scl-feature-preview').addEventListener('click',()=>{if(state.featured?.kind==='live')preview(state.featured)});
$('scl-feature-details').addEventListener('click',()=>{if(state.featured)details(state.featured)});
const button=(label,cls,handler)=>{
 const el=create('button',cls,label);el.type='button';el.addEventListener('click',handler);return el;
};
function actionsFor(item){
 const actions=create('div','scl-actions');
 if(item.kind==='live'){
  actions.append(button('Regarder le direct','scl-btn scl-btn-primary',()=>watch(item)));
  actions.append(button('Prévisualiser','scl-btn scl-btn-neutral',()=>preview(item)));
  const save=button('♡ Ajouter aux favoris','scl-btn scl-btn-outline',()=>toggleChannelFavorite(item));
  save.dataset.sclChannelFavorite=item.id;
  save.dataset.labelMode='full';
  actions.append(save);
 }else{
  actions.append(button('Voir les directs','scl-btn scl-btn-primary',()=>{void showGameLives(item)}));
  const followed=button('＋ Suivre ce jeu','scl-btn scl-btn-neutral',()=>{});
  followed.dataset.swappFollowGame='1';
  followed.dataset.gameSlug=item.gameSlug;
  followed.dataset.gameName=item.game;
  followed.setAttribute('aria-pressed',String(readFavorites(storage()).some(x=>x.slug===item.gameSlug)));
  actions.append(followed);
 }
 return actions;
}
function modalBody(item){
 const container=create('div','scl-dialog-content');
 if(item.image){
  const poster=create('img','scl-dialog-image');poster.src=item.image;poster.alt='';poster.referrerPolicy='no-referrer';container.append(poster);
 }
 const body=create('div','scl-dialog-body');
 body.append(create('div','scl-dialog-meta',item.kind==='live'?'DIFFUSION EN DIRECT':'UNIVERS / JEU'));
 const title=create('h2','',item.kind==='live'?item.name:item.game);
 title.id='scl-dialog-title';
 body.append(title);
 body.append(create('p','',item.kind==='live'?(item.title+(item.game?' · '+item.game:'')):item.summary));
 if(item.kind==='live'){
  body.append(create('p','scl-dialog-meta',(item.audienceVerified?item.viewers.toLocaleString('fr-FR')+' spectateurs':'Audience indisponible')+' · '+(item.platform==='swapp'?'SWAPP LIVE':'Twitch')));
 }
 body.append(actionsFor(item));
 container.append(body);
 return container;
}
/* The creator's own biography, fetched only in an opened preview/details.
 * User-supplied text is inserted via textContent, never interpreted as HTML.
 */
const streamerBioCache=new Map();
function streamerBioEndpoint(item){
 if(!item||item.kind!=='live')return '';
 const login=String(item.login||'').toLowerCase();
 if(item.platform==='twitch'&&/^[a-z0-9_]{2,25}$/.test(login))
  return '/api/twitch/channels/'+encodeURIComponent(login)+'/bio';
 if(item.platform==='swapp'&&/^[a-z0-9_][a-z0-9_-]{1,39}$/.test(login))
  return '/api/oryon/profile/'+encodeURIComponent(login);
 return '';
}
async function loadStreamerBiography(item,content){
 const endpoint=streamerBioEndpoint(item);
 const body=content?.querySelector('.scl-dialog-body');
 if(!endpoint||!body)return;
 const box=create('section','scl-streamer-bio');
 const heading=create('h3','','À propos de '+item.name);
 const description=create('p','','');
 box.append(heading,description);
 box.hidden=true;
 body.insertBefore(box,body.querySelector('.scl-actions'));
 const key=item.platform+':'+item.login;
 const cached=streamerBioCache.get(key);
 let biography='';
 if(cached&&Date.now()-cached.at<10*60*1000)biography=cached.bio;
 else{
  try{
   const response=await fetch(endpoint,{method:'GET',
    headers:{Accept:'application/json'},credentials:'same-origin',
    signal:typeof AbortSignal!=='undefined'&&AbortSignal.timeout?AbortSignal.timeout(6500):undefined});
   if(!response.ok)return box.remove();
   const data=await response.json();
   const raw=item.platform==='swapp'?
    (data?.success&&data?.user?.channel_public!==false?data.user.bio:null):
    (data?.success&&data?.login===item.login?data.bio:null);
   biography=typeof raw==='string'?raw.trim().slice(0,500):'';
   if(streamerBioCache.size>=100)
    streamerBioCache.delete(streamerBioCache.keys().next().value);
   streamerBioCache.set(key,{at:Date.now(),bio:biography});
  }catch(_error){return box.remove()}
 }
 if(!content.isConnected||$('scl-dialog-content')?.firstElementChild!==content)return;
 if(!biography)return box.remove();
 description.textContent=biography;
 box.hidden=false;
}
function details(item){const node=modalBody(item);showDialog(node);if(item.kind==='live')void loadStreamerBiography(item,node);window.dispatchEvent(new Event('swapp:account-rendered'))}
function preview(item){
 const content=modalBody(item);
 const body=content.querySelector('.scl-dialog-body');
 if(item.platform==='twitch'){
  const iframe=create('iframe','scl-preview-frame');
  iframe.id='scl-preview-frame';
  const host=window.location.hostname.toLowerCase();
  if(!/^[a-z0-9.-]+$/.test(host))return details(item);
  const url=new URL('https://player.twitch.tv/');
  url.searchParams.set('channel',item.login);
  url.searchParams.set('parent',host);
  url.searchParams.set('muted','true');
  url.searchParams.set('autoplay','true');
  iframe.src=url.href;
  iframe.title='Prévisualisation Twitch : '+item.name;
  iframe.allow='autoplay; fullscreen';
  iframe.referrerPolicy='strict-origin-when-cross-origin';
  body.insertBefore(iframe,body.querySelector('.scl-actions'));
  body.append(create('p','scl-preview-note','Aperçu muet chargé à ta demande. Le lecteur complet et le tchat restent sur SWAPP.'));
 }else{
  body.append(create('p','scl-preview-note','Ce live SWAPP ne propose pas encore de lecteur miniature ici. Utilise « Regarder le direct » pour ouvrir le flux complet.'));
 }
 showDialog(content);
 if(item.kind==='live')void loadStreamerBiography(item,content);
 refreshFavorites();
}
function createCard(item){
 const card=create('article','scl-card');
 card.dataset.kind=item.kind;
 const media=visNode(item),body=create('div','scl-card-details');
 const kicker=create('span','',item.kind==='live'?(item.platform==='swapp'?'SWAPP LIVE':'TWITCH'):'JEU VIDÉO');
 const title=create('h3','',item.kind==='live'?item.name:item.game);
 const summary=create('p','',item.kind==='live'?(item.game?item.game+' · '+item.title:item.title):item.summary);
 body.append(kicker,title,summary);
 const actions=create('div','scl-card-action-row');
 if(item.kind==='live'){
  const link=create('a','scl-card-watch', '▶ Regarder');
  link.href=item.watchUrl;
  actions.append(link);
  if(item.platform==='twitch'){
   const peek=button('▣','scl-card-peek',()=>preview(item));
   peek.setAttribute('aria-label','Prévisualiser '+item.name);
   actions.append(peek);
  }
  const save=button('♡','scl-channel-fav',()=>toggleChannelFavorite(item));
  save.dataset.sclChannelFavorite=item.id;
  save.setAttribute('aria-label','Ajouter '+item.name+' aux favoris');
  actions.append(save);
 }else{
  const fav=button('＋ Suivre ce jeu','scl-fav-button',()=>{});
  fav.dataset.swappFollowGame='1';
  fav.dataset.gameSlug=item.gameSlug;
  fav.dataset.gameName=item.game;
  fav.setAttribute('aria-pressed',String(readFavorites(storage()).some(x=>x.slug===item.gameSlug)));
  actions.append(fav);
 }
 const info=button('ⓘ','scl-card-info',()=>details(item));info.setAttribute('aria-label','En savoir plus sur '+(item.kind==='live'?item.name:item.game));
 actions.append(info);body.append(actions);
 card.append(media,body);
 // Netflix-style reveal remains inside this card. Never move the global
 // featured hero when a user merely passes over a thumbnail.
 card.addEventListener('mouseenter',()=>scheduleHoverPreview(item,card,media));
 card.addEventListener('mouseleave',stopHoverPreview);
 card.addEventListener('focusin',()=>card.classList.add('scl-is-focused'));
 card.addEventListener('focusout',event=>{
  if(!card.contains(event.relatedTarget))card.classList.remove('scl-is-focused');
 });
 return card;
}
/* Article rail: on-site cards only. Sharing is an independent button, not
 * a link that accidentally navigates to the article or its source publisher.
 */
function articleCover(article){
 const area=create('div','scl-story-media');
 const shared=window.SwappArticleExtras?.cardImageSources?.(article.original)||[];
 const urls=[article.image,...shared].map(cleanArticleImage).filter(Boolean);
 if(!urls.length){
  area.append(create('div','scl-story-no-art','SWAPP · ACTUALITÉ'));
  return area;
 }
 let index=0;
 const image=create('img');
 image.loading='lazy';image.decoding='async';image.alt='';
 image.referrerPolicy='no-referrer';
 image.addEventListener('error',()=>{
  index++;
  if(index<urls.length){image.src=urls[index];return}
  image.remove();area.append(create('div','scl-story-no-art','SWAPP · ACTUALITÉ'));
 });
 image.src=urls[0];area.append(image);
 return area;
}
function shareArticle(article){
 const slug=String(article?.slug||'');
 if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))return '';
 return 'https://x.com/intent/tweet?'+new URLSearchParams({
  text:String(article.title||'Actualité SWAPP').slice(0,190),
  url:'https://swapp.tv/actus/'+encodeURIComponent(slug)
 }).toString();
}
function createArticleCard(article){
 const card=create('article','scl-story-card');
 const link=create('a','scl-story-link');
 link.href=article.url;
 link.setAttribute('aria-label','Lire sur SWAPP : '+article.title);
 const media=articleCover(article);
 const body=create('div','scl-story-info');
 const category=create('span','scl-story-category',article.category);
 const title=create('h3','',article.title);
 const summary=create('p','',article.summary||'Lire l’article complet sur SWAPP.');
 const date=create('small','scl-story-date',article.publishedAt?
  new Date(article.publishedAt).toLocaleDateString('fr-FR',{day:'numeric',month:'short',year:'numeric'}):
  'ACTUALITÉ SWAPP');
 body.append(category,title,summary,date);
 link.append(media,body);
 const actions=create('div','scl-story-actions');
 const buttonShare=create('a','scl-story-share','Partager sur X');
 buttonShare.href=shareArticle(article);
 buttonShare.target='_blank';buttonShare.rel='noopener noreferrer';
 buttonShare.setAttribute('aria-label','Partager cet article sur X : '+article.title);
 actions.append(buttonShare);
 card.append(link,actions);
 return card;
}
function fillArticleRail(items,unavailable=false){
 const host=$('scl-article-cards'),fragment=document.createDocumentFragment();
 if(items.length)items.forEach(item=>fragment.append(createArticleCard(item)));
 else fragment.append(empty(unavailable?
  'Les actualités sont temporairement indisponibles. Consulte le magazine SWAPP.':
  state.newsLoading?'Chargement des articles publiés…':
  'Aucun article publié ne correspond à cette recherche.'));
 host.replaceChildren(fragment);
}
const matching=item=>{
 if(state.genre&&genreApi?.genreForGame?.(item.game||item.name)!==state.genre)return false;
 const q=latin(state.query);
 return !q||latin([item.name,item.title,item.game,item.summary,item.category].join(' ')).includes(q);
};
function setGenre(value,{scroll=true}={}){
 const valid=genreApi?.GENRES?.some(item=>item.id===value);
 state.genre=valid?value:'';
 // A genre opens the actual live/game shelves even if the user was looking
 // at an Article-only filter before selecting a card.
 state.filter='all';
 document.querySelectorAll('[data-scl-filter]').forEach(tab=>{
  tab.setAttribute('aria-pressed',String(tab.dataset.sclFilter==='all'));
 });
 if(location.pathname==='/'||location.pathname==='/catalogue-test'){
  const url=new URL(location.href);
  if(state.genre)url.searchParams.set('genre',state.genre);
  else url.searchParams.delete('genre');
  if(scroll)url.hash='scl-genre-shelves';
  try{history.replaceState(history.state,'',url.pathname+url.search+url.hash)}catch(_error){}
 }
 render();
 if(state.genre)void hydrateGenreCatalogue(state.genre);
 if(scroll)$('scl-genre-shelves')?.scrollIntoView?.({behavior:prefersLessMotion()?'auto':'smooth',block:'start'});
}
function renderGenres(){
 const host=$('scl-genre-cards');
 if(!host||!genreApi)return;
 const groups=genreApi.rankGenres(state.games,state.lives);
 const fragment=document.createDocumentFragment();
 for(const group of groups){
  const card=create('button','scl-genre-card'+(group.liveCount?' has-live':''));
  card.type='button';card.dataset.genre=group.id;
  card.setAttribute('aria-pressed',String(state.genre===group.id));
  card.setAttribute('aria-label','Voir les jeux '+group.label);
  // Genre cover comes only from real game art or an actual live thumbnail.
  const media=create('span','scl-genre-visual');
  if(group.image){
   const image=create('img');image.src=group.image;image.alt='';
   image.loading='lazy';image.decoding='async';image.referrerPolicy='no-referrer';
   image.addEventListener('error',()=>image.remove(),{once:true});
   media.append(image);
  }
  const detail=create('span','scl-genre-content');
  detail.append(create('strong','',group.label));
  const count=group.liveCount?
   group.liveCount+' direct'+(group.liveCount>1?'s':'')+' confirmé'+(group.liveCount>1?'s':''):
   group.gameCount?group.gameCount+' jeu'+(group.gameCount>1?'x':''):
   'Explorer';
  detail.append(create('small','scl-genre-metric',count));
  card.append(media,detail);
  card.addEventListener('click',()=>setGenre(state.genre===group.id?'':group.id));
  fragment.append(card);
 }
 const offset=host.scrollLeft;
 host.replaceChildren(fragment);
 host.scrollLeft=offset;
 const reset=$('scl-genre-reset');if(reset)reset.hidden=!state.genre;
}
function createGamePoster(item,rank){
 const card=create('button','scl-game-poster');
 card.type='button';card.dataset.gameSlug=item.gameSlug;
 card.setAttribute('aria-label','Voir les directs de '+item.game);
 const media=create('span','scl-game-poster-image');
 if(item.cover){
  const image=create('img');
  image.src=item.cover;image.alt='';image.loading='lazy';
  image.decoding='async';image.referrerPolicy='no-referrer';
  image.addEventListener('error',()=>{
   image.remove();
   media.append(create('span','scl-game-poster-no-art',item.game));
  },{once:true});
  media.append(image);
 }else media.append(create('span','scl-game-poster-no-art',item.game));
 card.append(media);
 if(Number.isSafeInteger(rank)&&rank>=1&&rank<=99)
  card.append(create('span','scl-game-poster-rank',String(rank)));
 const info=create('span','scl-game-poster-details');
 card.append(create('span','scl-game-poster-kind',item.liveCount?'LIVE':'JEU'));
 info.append(create('strong','scl-game-poster-title',item.game));
 const metric=item.liveCount?
  item.liveCount+' direct'+(item.liveCount>1?'s':'')+
   (item.audienceVerifiedCount?
    ' · '+item.audience.toLocaleString('fr-FR')+' spectateurs vérifiés':''):
  'Voir les créateurs';
 info.append(create('span','scl-game-poster-metric',metric));
 card.append(info);
 card.addEventListener('click',()=>{void showGameLives(item)});
 return card;
}
function renderTopGames(){
 const host=$('scl-top-games-cards'),heading=$('scl-top-games-title');
 const subtitle=$('scl-top-games-explainer');
 if(!host||!genreApi)return;
 const ranked=genreApi.rankGames(state.games,state.lives)
  .filter(game=>!state.genre||game.genre===state.genre)
  .filter(matching);
 const active=ranked.filter(game=>game.liveCount>0).slice(0,16);
 // Keep the live-only Top independent from the rest of the catalogue.
 state.topGameSlugs=new Set(active.map(game=>game.gameSlug));
 heading.textContent='Top des jeux en ce moment';
 subtitle.textContent=active.length?
  'Selon les directs confirmés, puis les audiences vérifiées. Actualisé avec les lives.':
  'Aucun classement live confirmé pour le moment.';
 const offset=host.scrollLeft,fragment=document.createDocumentFragment();
 active.forEach((item,index)=>fragment.append(createGamePoster(item,index+1)));
 if(!active.length)fragment.append(create('p','scl-empty',state.loading?
  'Recherche des directs…':'Aucun direct confirmé pour ce classement.'));
 host.replaceChildren(fragment);
 host.scrollLeft=offset;
}
function renderAllGames(games){
 const host=$('scl-game-cards');if(!host||!genreApi)return;
 // Discover different titles, not the games already displayed in the Top.
 const ranked=genreApi.rankGames(games,[])
  .filter(item=>!state.topGameSlugs?.has(item.gameSlug));
 const offset=host.scrollLeft,fragment=document.createDocumentFragment();
 ranked.slice(0,180).forEach(item=>fragment.append(createGamePoster(item,null)));
 if(!fragment.childNodes.length)
  fragment.append(create('p','scl-empty',state.loading?'Chargement des jeux…':
   'Tous les jeux disponibles figurent déjà dans le Top, ou aucun autre jeu ne correspond.'));
 host.replaceChildren(fragment);
 host.scrollLeft=offset;
}
// Twitch's top-games list is not a complete genre library. Shelves fetch
// authentic verified Twitch game categories on demand, only when near view.
const genreLoadStatus=new Map();
let genreShelfObserver=null;
async function hydrateGenreCatalogue(genre){
 if(!genre||genre==='autres'||!genreApi?.GENRES?.some(item=>item.id===genre))return;
 if(genreLoadStatus.has(genre))return;
 genreLoadStatus.set(genre,'loading');
 try{
  const result=await fetchJson('/api/categories/genre?genre='+encodeURIComponent(genre),18000);
  if(!result?.success||!Array.isArray(result.categories))throw new Error('Genre indisponible');
  const existing=new Set(state.baseCategories.map(item=>gameSlug(item?.name||'')));
  for(const category of result.categories){
   const item=normalizeGame(category);
   if(!item||genreApi.genreForGame(item.game)!==genre||existing.has(item.gameSlug))continue;
   state.baseCategories.push(category);existing.add(item.gameSlug);
  }
  state.games=mergeGames(state.baseCategories,state.lives);
  genreLoadStatus.set(genre,'ready');
 }catch(_error){genreLoadStatus.set(genre,'unavailable')}
 renderGenres();
 renderTopGames();
 renderAllGames(state.games.filter(matching));
 renderGenreShelves();
 updateCatalogueStatus();
}
function observeGenreShelves(){
 if(genreShelfObserver)genreShelfObserver.disconnect();
 if(typeof IntersectionObserver==='undefined')return;
 genreShelfObserver=new IntersectionObserver(entries=>{
  for(const entry of entries){
   if(!entry.isIntersecting)continue;
   const genre=entry.target.dataset.genre;
   genreShelfObserver.unobserve(entry.target);
   if(genre&&!genreLoadStatus.has(genre))void hydrateGenreCatalogue(genre);
  }
 },{rootMargin:'550px 0px'});
 for(const shelf of document.querySelectorAll('#scl-genre-shelves .scl-genre-game-rail')){
  if(!genreLoadStatus.has(shelf.dataset.genre))genreShelfObserver.observe(shelf);
 }
}
function renderGenreShelves(){
 const host=$('scl-genre-shelves');if(!host||!genreApi)return;
 const available=new Map(genreApi.groupGamesByGenre(state.games,state.lives)
  .map(group=>[group.id,group]));
 const groups=genreApi.GENRES.map(g=>available.get(g.id)||{...g,games:[],liveCount:0})
  .filter(group=>(group.id!=='autres'||group.games.length>0)&&
    (!state.genre||group.id===state.genre));
 const fragment=document.createDocumentFragment();
 for(const group of groups){
  const games=group.games.filter(matching);
  if(!games.length&&group.id==='autres')continue;
  const section=create('section','scl-rail scl-genre-game-rail');
  section.dataset.sclSection='game';section.id='scl-games-'+group.id;
  section.dataset.genre=group.id;
  const head=create('div','scl-rail-head'),text=create('div');
  const title=create('h2','',group.label.toLocaleUpperCase('fr-FR'));
  title.id='scl-games-title-'+group.id;text.append(title);
  const navigation=create('div','scl-rail-nav');
  const cards=create('div','scl-cards scl-game-poster-rail scl-genre-poster-rail');
  cards.id='scl-game-cards-'+group.id;cards.tabIndex=0;
  cards.setAttribute('aria-labelledby',title.id);
  function move(direction){
   cards.scrollBy({left:direction*Math.max(240,cards.clientWidth*.76),
    behavior:prefersLessMotion()?'auto':'smooth'});
  }
  const left=button('‹','scl-genre-arrow',()=>move(-1));
  const right=button('›','scl-genre-arrow',()=>move(1));
  left.setAttribute('aria-label','Défiler '+group.label+' vers la gauche');
  right.setAttribute('aria-label','Défiler '+group.label+' vers la droite');
  navigation.append(left,right);
  head.append(text,navigation);
  games.forEach(game=>cards.append(createGamePoster(game,null)));
  if(!games.length){
   const status=genreLoadStatus.get(group.id);
   const message=status==='ready'?'Aucun jeu vérifié pour cette catégorie actuellement.':
    status==='unavailable'?'Catalogue du genre temporairement indisponible.':
    'Recherche de jeux vérifiés pour '+group.label+'…';
   cards.append(create('p','scl-genre-loading',message));
   if(status==='unavailable'){
    const retry=button('Réessayer','scl-genre-retry',()=>{
     genreLoadStatus.delete(group.id);
     void hydrateGenreCatalogue(group.id);
    });
    cards.append(retry);
   }
  }
  cards.addEventListener('keydown',event=>{
   if(event.target!==cards||!['ArrowLeft','ArrowRight'].includes(event.key))return;
   event.preventDefault();move(event.key==='ArrowRight'?1:-1);
  });
  section.append(head,cards);fragment.append(section);
 }
 if(!fragment.childNodes.length&&state.genre)
  fragment.append(create('p','scl-empty','Aucun jeu référencé dans ce genre. Choisis une autre catégorie.'));
 const offsets=new Map([...host.querySelectorAll('.scl-genre-game-rail .scl-game-poster-rail')]
  .map(el=>[el.id,el.scrollLeft]));
 host.replaceChildren(fragment);
 for(const rail of host.querySelectorAll('.scl-genre-game-rail .scl-game-poster-rail'))
  rail.scrollLeft=offsets.get(rail.id)||0;
 observeGenreShelves();
}
$('scl-genre-reset')?.addEventListener('click',()=>setGenre(''));
const initialGenre=new URLSearchParams(window.location.search).get('genre');
if(genreApi?.GENRES?.some(item=>item.id===initialGenre))state.genre=initialGenre;
const empty=(message)=>create('p','scl-empty',message);
function fill(id,items,placeholder){
 const host=$(id);const fragment=document.createDocumentFragment();
 if(items.length)items.forEach(item=>fragment.append(createCard(item)));
 else fragment.append(empty(placeholder));
 host.replaceChildren(fragment);
}
function refreshFavorites(){
 const saved=readFavorites(storage());
 const savedChannels=readChannelFavorites(storage());
 const games=saved.map(x=>state.games.find(g=>g.gameSlug===x.slug)||normalizeGame({name:x.game})).filter(Boolean);
 const liveKeys=new Set(savedChannels.map(x=>(x.platform==='oryon'?'swapp':'twitch')+':'+x.login));
 const followedLives=state.lives.filter(x=>liveKeys.has(x.id));
 fill('scl-favorite-cards',[...followedLives,...games].filter(matching),
  'Aucun favori actuellement en direct. Suis un jeu ou ajoute une chaîne aux favoris.');
 const counter=document.querySelector('[data-scl-favorites-count]');
 if(counter)counter.textContent=String(saved.length+savedChannels.length);
 const selected=new Set(saved.map(x=>x.slug));
 document.querySelectorAll('[data-swapp-follow-game]').forEach(el=>{
  const pressed=selected.has(el.dataset.gameSlug);
  el.setAttribute('aria-pressed',String(pressed));
  el.textContent=pressed?'✓ Jeu suivi':'＋ Suivre ce jeu';
 });
 const streamKeys=new Set(savedChannels.map(x=>(x.platform==='oryon'?'swapp':'twitch')+':'+x.login));
 document.querySelectorAll('[data-scl-channel-favorite]').forEach(el=>{
  const pressed=streamKeys.has(el.dataset.sclChannelFavorite);
  el.setAttribute('aria-pressed',String(pressed));
  el.textContent=el.dataset.labelMode==='full'?(pressed?'♥ Dans les favoris':'♡ Ajouter aux favoris'):(pressed?'♥':'♡');
  const item=state.lives.find(x=>x.id===el.dataset.sclChannelFavorite);
  if(item)el.setAttribute('aria-label',(pressed?'Retirer ':'Ajouter ')+item.name+(pressed?' des favoris':' aux favoris'));
 });
}
function refreshSmallRail(){
 const result=chooseSmallCommunities(state.lives,state.smallCandidates,[],12);
 state.small=result.items;
 state.smallMax=result.max;
 const label=$('scl-small-eyebrow');
 if(label)label.textContent=result.max===50?'JUSQU’À 50 SPECTATEURS':'JUSQU’À 150 SPECTATEURS';
 const visible=state.small.filter(matching);
 fill('scl-small-cards',visible,state.smallLoading?
  'Recherche de petites communautés réellement en direct…':
  'Aucun petit live disponible pour cette recherche en ce moment.');
 const area=$('scl-small-cards');
 if(visible.length||state.smallLoading)return;
 const info=area.querySelector('.scl-empty');
 if(info){
  const link=create('a','scl-small-discover','Découvrir tous les lives SWAPP');
  link.href='/decouvrir';
  info.append(create('span','',' '),link);
 }
}
async function loadSmallCommunities(){
 if(state.smallLoading)return;
 const epoch=++state.smallEpoch;
 state.smallLoading=true;state.smallError=false;state.smallCandidates=[];
 refreshSmallRail();
 const sources=[API.smallBackup,API.small];
 // Independent, progressive feeds. A slow community search must not delay
 // the homepage hero, article rail or top live rows.
 const results=await Promise.allSettled(sources.map(async route=>{
  const response=await fetchJson(route,route===API.small?16000:8500);
  return Array.isArray(response.items)?response.items:[];
 }).map(promise=>promise.then(items=>{
  if(epoch!==state.smallEpoch)return items;
  state.smallCandidates.push(...items);
  refreshSmallRail();
  return items;
 })));
 if(epoch!==state.smallEpoch)return;
 state.smallError=results.every(x=>x.status==='rejected');
 state.smallLoading=false;
 refreshSmallRail();
}
function render(){
 stopHoverPreview();
 renderSurprise();
 renderGenres();
 renderTopGames();
 renderGenreShelves();
 const lives=state.lives.filter(matching),games=state.games.filter(matching);
 fillArticleRail(state.articles.filter(matching),state.newsError);
 fill('scl-live-cards',lives,state.genre?'Aucun direct confirmé pour ce genre en ce moment.':'Aucun direct confirmé pour cette recherche.');
 renderAllGames(games);
 refreshSmallRail();
 refreshFavorites();
 document.querySelectorAll('[data-scl-section]').forEach(sec=>{
  sec.hidden=state.filter!=='all'&&sec.dataset.sclSection!==state.filter;
 });
 if(!state.featured||!matching(state.featured))feature(lives[0]||games[0]||null);
 // Rebind existing SWAPP Mes jeux controller to dynamically created cards.
 window.dispatchEvent(new Event('swapp:account-rendered'));
 scheduleRailArrowState();
}
async function fetchJson(path,maxWaitMs=8500){
 const control=new AbortController();
 const timeout=setTimeout(()=>control.abort(),maxWaitMs);
 try{
  const response=await fetch(path,{credentials:'same-origin',headers:{Accept:'application/json'},signal:control.signal,cache:'no-store'});
  if(!response.ok)throw new Error('HTTP '+response.status);
  const data=await response.json();
  if(!data?.success||typeof data!=='object')throw new Error('Réponse indisponible');
  return data;
 }finally{clearTimeout(timeout)}
}
async function fetchLiveInventory(path){
 const response=await fetchJson(path);
 if(!Array.isArray(response.items))throw new Error('Inventaire de directs invalide');
 return response.items;
}
async function fetchGameInventory(){
 // The Twitch categories endpoint is cursor-paginated (100 items per page).
 // Request two real pages rather than truncating discovery to the first 60.
 const games=[],seenCursors=new Set();
 let cursor='';
 for(let page=0;page<2&&games.length<180;page++){
  const uri=new URL(API.games,window.location.origin);
  if(cursor)uri.searchParams.set('cursor',cursor);
  let response;
  try{response=await fetchJson(uri.pathname+uri.search)}
  catch(error){if(games.length)break;throw error}
  if(!Array.isArray(response.categories)){
   if(games.length)break;
   throw new Error('Catalogue de jeux invalide');
  }
  games.push(...response.categories.slice(0,180-games.length));
  const next=String(response.cursor||'');
  if(!next||seenCursors.has(next))break;
  seenCursors.add(next);cursor=next;
 }
 return games;
}
async function fetchArticles(){
 const control=new AbortController();
 const timeout=setTimeout(()=>control.abort(),9500);
 try{
  const response=await fetch(API.articles,{
   credentials:'same-origin',
   headers:{Accept:'application/json'},signal:control.signal,cache:'no-store'
  });
  if(!response.ok)throw new Error('Actualités HTTP '+response.status);
  const payload=await response.json();
  // Native magazine API intentionally has no success:true field.
  if(!payload||!Array.isArray(payload.articles))throw new Error('Catalogue ACTUS invalide');
  return payload.articles;
 }finally{clearTimeout(timeout)}
}
function updateCatalogueStatus(){
 if(state.loading){
  status.textContent='Chargement des directs et des jeux…';
  return;
 }
 status.replaceChildren();
 status.dataset.error='false';
 if(!state.lives.length&&!state.games.length&&!state.articles.length){
  if(state.newsLoading){
   status.textContent='Recherche des derniers articles publiés…';
   return;
  }
  status.dataset.error='true';
  status.append(create('span','','Aucun contenu disponible. Vérifie la connexion ou les catalogues SWAPP.'));
  status.append(button('Réessayer','',()=>{void load()}));
  return;
 }
 if(state.failed.length||state.newsError){
  status.textContent='Catalogue partiel : certaines sources sont temporairement indisponibles. Les contenus affichés sont réels.';
  return;
 }
 status.textContent=state.articles.length+' articles publiés · '+state.lives.length+
  ' directs confirmés · '+state.games.length+' jeux à explorer'+
  (state.newsLoading?' · Actualités en cours de chargement':'');
}
async function load(){
 if(state.loading)return;
 state.loading=true;
 ++state.liveEpoch; // Invalidate a previous background refresh before the manual retry.
 state.newsLoading=true;
 void loadSmallCommunities();
 state.newsError=false;
 state.failed=[];
 state.articles=[];
 const newsEpoch=++state.newsEpoch;
 status.dataset.error='false';
 status.replaceChildren(create('span','','Recherche des vrais lives et jeux…'));
 // A slow or unavailable MySQL-backed ACTUS API must never delay live discovery.
 void fetchArticles().then(published=>{
  if(newsEpoch!==state.newsEpoch)return;
  state.articles=normalizeArticles(published);
  state.newsError=false;
 }).catch(()=>{
  if(newsEpoch!==state.newsEpoch)return;
  state.newsError=true;
  state.articles=[];
 }).finally(()=>{
  if(newsEpoch!==state.newsEpoch)return;
  state.newsLoading=false;
  fillArticleRail(state.articles.filter(matching),state.newsError);
  updateCatalogueStatus();
 });
 const results=await Promise.allSettled([fetchLiveInventory(API.home),fetchLiveInventory(API.top),fetchGameInventory()]);
 const home=results[0].status==='fulfilled'?results[0].value:[];
 const top=results[1].status==='fulfilled'?results[1].value:[];
 const categories=results[2].status==='fulfilled'?results[2].value:[];
 state.failed=results.map((result,i)=>result.status==='rejected'?Object.keys(API)[i]:null).filter(Boolean);
 state.lives=mergeLives(home,top);
 state.baseCategories=categories;
 state.games=mergeGames(state.baseCategories,state.lives);
 // "Course" is underrepresented in global Twitch trends. Warm the
 // real racing catalogue proactively; other genres load when visible.
 if(genreApi&&genreApi.rankGames(state.games,state.lives)
  .filter(game=>game.genre==='course').length<10)void hydrateGenreCatalogue('course');
 if(state.genre&&state.genre!=='course')void hydrateGenreCatalogue(state.genre);
 state.liveLastCheck=Date.now();
 setHeroItems();
 render();
 startHeroRotation();
 state.loading=false;
 updateCatalogueStatus();
}

// Every five minutes while the catalogue is visible, verify that advertised
// channels are STILL live. Drop unreachable sources rather than keeping stale
// posters, and leave the published ACTUS rail untouched during this refresh.
async function refreshLiveInventory(){
 if(state.loading||state.liveRefreshing||document.hidden||navigator.onLine===false)return;
 const now=Date.now();
 if(now-state.liveLastCheck<LIVE_RECHECK_MS)return;
 state.liveLastCheck=now;
 state.liveRefreshing=true;
 const epoch=++state.liveEpoch;
 try{
  const results=await Promise.allSettled([fetchLiveInventory(API.home),fetchLiveInventory(API.top)]);
  if(epoch!==state.liveEpoch)return;
  const home=results[0].status==='fulfilled'?results[0].value:[];
  const top=results[1].status==='fulfilled'?results[1].value:[];
  const nextLives=mergeLives(home,top);
  const nextGames=mergeGames(state.baseCategories,nextLives);
  const changed=JSON.stringify(state.lives)!==JSON.stringify(nextLives)||
   JSON.stringify(state.games)!==JSON.stringify(nextGames);
  state.lives=nextLives;
  state.games=nextGames;
  state.failed=state.failed.filter(x=>x==='games').concat(results.flatMap((result,i)=>
   result.status==='rejected'?[i===0?'home':'top']:[]));
  if(changed){
   setHeroItems();
   render();
   startHeroRotation();
  }
  // Small communities have their own dedicated verified discovery sources.
  void loadSmallCommunities();
  updateCatalogueStatus();
 }finally{state.liveRefreshing=false}
}
let liveRefreshTimer=0;
function refreshWhenVisible(){
 const view=root.closest?.('#home.view');
 if(!view||view.classList.contains('active'))void refreshLiveInventory();
}
function installLiveRecheck(){
 if(liveRefreshTimer)return;
 liveRefreshTimer=setInterval(refreshWhenVisible,LIVE_RECHECK_MS);
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshWhenVisible()});
window.addEventListener('online',refreshWhenVisible);
window.addEventListener('pageshow',()=>{installLiveRecheck();refreshWhenVisible()});
window.addEventListener('pagehide',()=>{
 if(liveRefreshTimer)clearInterval(liveRefreshTimer);
 liveRefreshTimer=0;
});

async function showGameLives(game){
 const section=create('div','scl-dialog-content scl-game-live-modal');
 const body=create('div','scl-dialog-body');
 const hero=create('header','scl-game-live-hero');
 const imageLayer=create('div','scl-game-live-artwork');
 const posterHolder=create('div','scl-game-live-poster-holder');
 const text=create('div','scl-game-live-hero-copy');
 const kicker=create('div','scl-dialog-meta','SWAPP · UNIVERS DE JEU');
 const title=create('h2','',game.game);
 title.id='scl-dialog-title';
 const summary=String(game.summary||'');
 text.append(kicker,title);
 if(summary&&!summary.includes('Présentation éditoriale à compléter'))
  text.append(create('p','scl-game-live-description',summary));
 const genre=genreApi?.genreForGame?.(game.game);
 if(genre&&genreApi?.GENRES?.some(item=>item.id===genre)){
  const name=genreApi.GENRES.find(item=>item.id===genre).label;
  const link=create('a','scl-game-live-explore','Explorer la collection '+name+' →');
  link.href='/explorer/collections/'+encodeURIComponent(genre);
  text.append(link);
 }
 hero.append(imageLayer,text,posterHolder);
 function paintBanner(lives){
  const art=gameBannerSources(game,lives);
  imageLayer.replaceChildren();
  posterHolder.replaceChildren();
  if(art.backdrop){
   const image=create('img','scl-game-live-backdrop');
   image.src=art.backdrop;image.alt='';
   image.decoding='async';image.referrerPolicy='no-referrer';
   image.addEventListener('error',()=>image.remove(),{once:true});
   imageLayer.append(image);
  }
  if(art.poster){
   const poster=create('img','scl-game-live-poster');
   poster.src=art.poster;poster.alt='Jaquette de '+game.game;
   poster.decoding='async';poster.referrerPolicy='no-referrer';
   poster.addEventListener('error',()=>poster.remove(),{once:true});
   posterHolder.append(poster);
  }
  hero.dataset.backdrop=art.backdrop?'live':'none';
 }
 paintBanner(state.lives);
 const notice=create('p','scl-preview-note scl-game-live-notice','Recherche des créateurs en direct…');
 const row=create('div','scl-game-live-toolbar');
 const controls=create('div','scl-game-live-controls');
 const list=create('div','scl-cards scl-game-live-cards');
 list.tabIndex=0;
 list.setAttribute('role','region');
 list.setAttribute('aria-label','Créateurs actuellement en direct sur '+game.game);
 const left=button('‹','scl-game-live-arrow',()=>list.scrollBy({left:-Math.max(240,list.clientWidth*.75),
  behavior:prefersLessMotion()?'auto':'smooth'}));
 const right=button('›','scl-game-live-arrow',()=>list.scrollBy({left:Math.max(240,list.clientWidth*.75),
  behavior:prefersLessMotion()?'auto':'smooth'}));
 left.setAttribute('aria-label','Créateurs précédents');
 right.setAttribute('aria-label','Créateurs suivants');
 controls.append(left,right);row.append(notice,controls);
 function updateArrows(){
  const max=Math.max(0,list.scrollWidth-list.clientWidth);
  left.disabled=max<4||list.scrollLeft<=3;
  right.disabled=max<4||list.scrollLeft>=max-3;
 }
 list.addEventListener('scroll',updateArrows,{passive:true});
 list.addEventListener('keydown',event=>{
  if(event.target!==list||!['ArrowLeft','ArrowRight'].includes(event.key))return;
  event.preventDefault();(event.key==='ArrowLeft'?left:right).click();
 });
 body.append(row,list);section.append(hero,body);showDialog(section,'game');
 requestAnimationFrame(updateArrows);
 let found=state.lives.filter(x=>x.gameSlug===game.gameSlug);
 try{
  const result=await fetchJson('/api/discovery/game-lives?game='+encodeURIComponent(game.game)+'&limit=12');
  const candidates=(result.items||[]).map(raw=>normalizeLive(raw)).filter(Boolean);
  const seen=new Set(found.map(x=>x.id));
  for(const live of candidates)if(!seen.has(live.id)){seen.add(live.id);found.push(live)}
 }catch{
  notice.textContent=found.length?'Résultats locaux uniquement : recherche étendue indisponible.':'Recherche des créateurs indisponible pour le moment.';
 }
 if(!dialog.open||!section.isConnected||$('scl-dialog-content')?.firstElementChild!==section)return;
 paintBanner(found);
 if(found.length){
  notice.textContent=found.length+' créateur'+(found.length>1?'s':'')+' réellement en direct sur '+game.game+'.';
  list.replaceChildren(...found.slice(0,12).map(createCard));
  requestAnimationFrame(updateArrows);
 }else{
  notice.textContent='Aucun live confirmé pour ce jeu actuellement.';
  list.replaceChildren();
  requestAnimationFrame(updateArrows);
 }
 window.dispatchEvent(new Event('swapp:account-rendered'));
}
$('scl-search').addEventListener('input',event=>{
 state.query=event.target.value.trim().slice(0,120);
 feature(null);render();
});
// Apply cross-page header searches after the catalogue's own listener exists.
const initialSearch=new URLSearchParams(window.location.search).get('q');
if(initialSearch){
 const nativeSearch=$('scl-search');
 nativeSearch.value=initialSearch.slice(0,120);
 nativeSearch.dispatchEvent(new Event('input',{bubbles:true}));
}
document.querySelectorAll('[data-scl-filter]').forEach(button=>{
 button.addEventListener('click',()=>{
  state.filter=button.dataset.sclFilter;
  document.querySelectorAll('[data-scl-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
  render();
 });
});

/* Rails: moving a mouse toward the sides scrolls that one shelf.
 * No automatic motion on touch, with reduced-motion or when the page is hidden.
 */
function installRailHoverScroll(){
 const canHoverScroll=()=>window.matchMedia?.('(hover: hover) and (pointer: fine)').matches&&
  !prefersLessMotion()&&!navigator.connection?.saveData;
 document.querySelectorAll('.scl-rail > .scl-cards').forEach(rail=>{
  if(rail.dataset.sclHoverScroll==='ready')return;
  rail.dataset.sclHoverScroll='ready';
  rail.tabIndex=0;
  const heading=rail.closest('.scl-rail')?.querySelector('h2');
  if(heading?.id)rail.setAttribute('aria-labelledby',heading.id);
  let pointerX=null,frameId=0,previousTime=0;
  function stop(){
   if(frameId)cancelAnimationFrame(frameId);
   frameId=0;pointerX=null;previousTime=0;
   rail.classList.remove('scl-is-edge-scrolling');
  }
  function animate(now){
   frameId=0;
   if(pointerX===null||document.hidden||dialog.open||!canHoverScroll()){stop();return}
   const rect=rail.getBoundingClientRect();
   const maxScroll=Math.max(0,rail.scrollWidth-rail.clientWidth);
   if(maxScroll<1){stop();return}
   const edge=Math.min(140,Math.max(65,rect.width*.22));
   const left=Math.min(1,Math.max(0,(rect.left+edge-pointerX)/edge));
   const right=Math.min(1,Math.max(0,(pointerX-(rect.right-edge))/edge));
   const intensity=right>0?right:-left;
   if(!intensity||intensity<0&&rail.scrollLeft<=0||intensity>0&&rail.scrollLeft>=maxScroll){
    rail.classList.remove('scl-is-edge-scrolling');
    previousTime=0;
    return;
   }
   rail.classList.add('scl-is-edge-scrolling');
   const elapsed=previousTime?Math.min(32,Math.max(1,now-previousTime)):16;
   previousTime=now;
   rail.scrollLeft=Math.min(maxScroll,Math.max(0,rail.scrollLeft+
    intensity*(130+240*Math.abs(intensity))*elapsed/1000));
   frameId=requestAnimationFrame(animate);
  }
  function track(event){
   if(event.pointerType&&event.pointerType!=='mouse'){stop();return}
   if(!canHoverScroll()||document.hidden||dialog.open){stop();return}
   pointerX=event.clientX;
   if(!frameId)frameId=requestAnimationFrame(animate);
  }
  rail.addEventListener('pointerenter',track);
  rail.addEventListener('pointermove',track);
  rail.addEventListener('pointerleave',stop);
  rail.addEventListener('pointercancel',stop);
  rail.addEventListener('focusin',stop);
  rail.addEventListener('keydown',event=>{
   if(event.target!==rail||!['ArrowLeft','ArrowRight'].includes(event.key))return;
   event.preventDefault();
   stop();
   rail.scrollBy({left:(event.key==='ArrowRight'?1:-1)*Math.max(200,rail.clientWidth*.7),
    behavior:prefersLessMotion()?'auto':'smooth'});
  });
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop()});
  window.addEventListener('pagehide',stop);
 });
}

/* Subtle overlaid controls show that every catalogue rail scrolls.
 * They also work as actual buttons and disappear at each boundary.
 */
function installRailEdgeHints(){
 document.querySelectorAll('.scl-rail > .scl-cards').forEach(cards=>{
  if(cards.dataset.sclEdgeHints==='ready')return;
  cards.dataset.sclEdgeHints='ready';
  const rail=cards.closest('.scl-rail');
  if(!rail)return;
  const title=rail.querySelector('h2')?.textContent||'les contenus';
  const make=(direction)=>{
   const control=create('button','scl-edge-arrow scl-edge-arrow-'+direction,
     direction==='left'?'‹':'›');
   control.type='button';
   control.setAttribute('aria-label','Défiler '+title+' vers la '+(direction==='left'?'gauche':'droite'));
   control.hidden=true;
   control.addEventListener('click',()=>{
    cards.scrollBy({left:(direction==='right'?1:-1)*Math.max(230,cards.clientWidth*.76),
     behavior:prefersLessMotion()?'auto':'smooth'});
   });
   rail.append(control);
   return control;
  };
  const left=make('left'),right=make('right');
  function refresh(){
   const max=Math.max(0,cards.scrollWidth-cards.clientWidth);
   left.hidden=max<=8||cards.scrollLeft<=6;
   right.hidden=max<=8||cards.scrollLeft>=max-6;
  }
  cards.addEventListener('scroll',refresh,{passive:true});
  window.addEventListener('resize',refresh,{passive:true});
  if(typeof ResizeObserver!=='undefined')new ResizeObserver(refresh).observe(cards);
  if(typeof MutationObserver!=='undefined')
   new MutationObserver(refresh).observe(cards,{childList:true});
  requestAnimationFrame(refresh);
 });
}


/* Event delegation handles game genre shelves created AFTER the initial load,
 * and the separate "Trouve ton contenu par genre" carousel. */
function installDynamicRailHoverScroll(){
 const allowed=()=>window.matchMedia?.('(hover: hover) and (pointer: fine)').matches&&
  !prefersLessMotion()&&!navigator.connection?.saveData;
 let rail=null,x=null,frame=0,previous=0;
 function stop(){
  if(frame)cancelAnimationFrame(frame);
  frame=0;x=null;previous=0;
  rail?.classList.remove('scl-is-edge-scrolling');rail=null;
 }
 function tick(now){
  frame=0;
  if(!rail||x===null||document.hidden||dialog.open||!allowed()||!rail.isConnected){stop();return}
  const box=rail.getBoundingClientRect();
  const max=Math.max(0,rail.scrollWidth-rail.clientWidth);
  if(max<1){stop();return}
  const edge=Math.min(140,Math.max(55,box.width*.22));
  const left=Math.min(1,Math.max(0,(box.left+edge-x)/edge));
  const right=Math.min(1,Math.max(0,(x-(box.right-edge))/edge));
  const speed=right>0?right:-left;
  if(!speed||speed<0&&rail.scrollLeft<=0||speed>0&&rail.scrollLeft>=max){
   rail.classList.remove('scl-is-edge-scrolling');previous=0;return;
  }
  rail.classList.add('scl-is-edge-scrolling');
  const dt=previous?Math.min(32,Math.max(1,now-previous)):16;
  previous=now;
  rail.scrollLeft=Math.max(0,Math.min(max,rail.scrollLeft+speed*(160+300*Math.abs(speed))*dt/1000));
  frame=requestAnimationFrame(tick);
 }
 root.addEventListener('pointermove',event=>{
  if(event.pointerType&&event.pointerType!=='mouse'){stop();return}
  const next=event.target.closest?.('#scl-genre-cards, .scl-genre-game-rail > .scl-cards')||null;
  if(!next||!allowed()||document.hidden||dialog.open){stop();return}
  if(next!==rail){stop();rail=next}
  x=event.clientX;
  if(!frame)frame=requestAnimationFrame(tick);
 },{passive:true});
 root.addEventListener('pointerleave',stop);
 root.addEventListener('pointercancel',stop);
 root.addEventListener('focusin',stop);
 document.addEventListener('visibilitychange',()=>{if(document.hidden)stop()});
 window.addEventListener('pagehide',stop);
}
/* Disabled buttons accurately indicate an empty or non-overflowing rail. */
let railArrowTimer=0;
function syncRailArrowState(){
 root.querySelectorAll('.scl-rail').forEach(section=>{
  const track=section.querySelector(':scope > .scl-cards');
  const buttons=section.querySelectorAll('.scl-rail-nav button');
  if(!track||buttons.length<2)return;
  const max=Math.max(0,track.scrollWidth-track.clientWidth);
  buttons[0].disabled=max<=5||track.scrollLeft<=4;
  buttons[1].disabled=max<=5||track.scrollLeft>=max-4;
 });
 const genres=$('scl-genre-cards');
 if(genres){
  const max=Math.max(0,genres.scrollWidth-genres.clientWidth);
  root.querySelectorAll('.scl-genre-actions button[data-scroll-left],.scl-genre-actions button[data-scroll-right]').forEach(control=>{
   control.disabled=max<=5||(control.dataset.scrollLeft?genres.scrollLeft<=4:genres.scrollLeft>=max-4);
  });
 }
}
function scheduleRailArrowState(){
 if(railArrowTimer)return;
 railArrowTimer=setTimeout(()=>{railArrowTimer=0;syncRailArrowState()},120);
}
function installRailArrowState(){
 root.addEventListener('scroll',scheduleRailArrowState,true);
 window.addEventListener('resize',scheduleRailArrowState,{passive:true});
 if(typeof MutationObserver!=='undefined')
  new MutationObserver(scheduleRailArrowState).observe(root,{subtree:true,childList:true});
 scheduleRailArrowState();
}

document.querySelectorAll('[data-scroll-left],[data-scroll-right]').forEach(button=>{
 button.addEventListener('click',()=>{
  const target=$(button.dataset.scrollLeft||button.dataset.scrollRight);
  if(!target)return;
  const direction=button.dataset.scrollLeft?-1:1;
  if(target.id==='scl-genre-cards'){
   const first=target.querySelector('.scl-genre-card');
   if(!first)return;
   const gap=parseFloat(window.getComputedStyle(target).columnGap)||0;
   const step=first.getBoundingClientRect().width+gap;
   const count=Math.max(1,Math.floor(target.clientWidth/Math.max(step,1)));
   target.scrollBy({left:direction*count*step,behavior:prefersLessMotion()?'auto':'smooth'});
   return;
  }
  target.scrollBy({left:direction*Math.max(250,target.clientWidth*.74),
   behavior:prefersLessMotion()?'auto':'smooth'});
 });
});
const genreRail=$('scl-genre-cards');
genreRail?.addEventListener('keydown',event=>{
 if(event.target!==genreRail||!['ArrowLeft','ArrowRight'].includes(event.key))return;
 event.preventDefault();
 const card=genreRail.querySelector('.scl-genre-card');
 const gap=parseFloat(window.getComputedStyle(genreRail).columnGap)||0;
 const step=(card?.getBoundingClientRect().width||140)+gap;
 genreRail.scrollBy({left:(event.key==='ArrowRight'?1:-1)*step,
  behavior:prefersLessMotion()?'auto':'smooth'});
});
window.addEventListener('swapp:library-changed',refreshFavorites);
window.addEventListener('storage',event=>{if(event.key===FAVORITES_KEY||event.key===CHANNEL_KEY||event.key===null)refreshFavorites()});
document.addEventListener('click',event=>{
 if(event.target.closest('[data-swapp-follow-game]')){
  requestAnimationFrame(refreshFavorites);
  setTimeout(refreshFavorites,300);
 }
});
installRailHoverScroll();
installDynamicRailHoverScroll();
installRailEdgeHints();
installRailArrowState();
window.SwappCatalogueLab=Object.freeze({version:LAB_VERSION,load});
installLiveRecheck();
const spaHome=root.closest?.('#home.view');
if(spaHome){
 const refreshWhenActive=()=>{
  if(!spaHome.classList.contains('active'))return;
  if(!state.liveLastCheck&&!state.loading)void load();
  else refreshWhenVisible();
 };
 new MutationObserver(refreshWhenActive).observe(spaHome,{attributes:true,attributeFilter:['class']});
 refreshWhenActive();
}else void load();
})();
