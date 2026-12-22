'use strict';
/* SWAPP cinematic homepage and reversible noindex /catalogue-test laboratory. */
const {renderPage,SHARED_HEAD_SLOT}=require('./swapp-page-shell');
const html=source=>String(source||'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const ROUTE='/catalogue-test';
function catalogueContent({publicHome=false}={}){
 return '<div class="scl-shell" id="swapp-catalogue-lab">'+
  (publicHome?'':'<aside class="scl-side" aria-label="Rubriques du catalogue">'+
   '<div class="scl-side-brand">SWAPP<span>.</span><small>'+(publicHome?'EN DIRECT / ACTUALITÉ':'CATALOGUE / LAB')+'</small></div>'+
   '<a href="#scl-feature" class="scl-side-link is-current">À la une</a>'+
   '<a href="#scl-articles" class="scl-side-link">Articles</a><a href="#scl-live" class="scl-side-link">Directs</a>'+
   '<a href="#scl-games" class="scl-side-link">Jeux</a>'+
   '<a href="#scl-small" class="scl-side-link">Petites communautés</a>'+
   ''+
   '<a href="#scl-favorites" class="scl-side-link">Ma liste <span data-scl-favorites-count>0</span></a>'+
  '</aside>')+
  '<main class="scl-main" id="scl-main">'+
   '<section class="scl-feature" id="scl-feature" aria-label="Sélection du jour">'+
    '<div class="scl-feature-visual" id="scl-feature-visual" aria-hidden="true"></div><div class="scl-feature-vignette" aria-hidden="true"></div>'+
    '<div class="scl-feature-copy"><span class="scl-home-eyebrow">SWAPP · LIVE, JEUX &amp; ACTUALITÉS</span><span class="scl-feature-kicker" id="scl-feature-kicker">SÉLECTION EN DIRECT</span>'+
     '<h1 id="scl-feature-title">À toi de choisir la suite.</h1>'+
     '<p id="scl-feature-desc">Le catalogue présente uniquement des émissions et des jeux réellement disponibles. Aucune session fictive.</p>'+
     '<p id="scl-feature-meta" class="scl-feature-meta" aria-live="polite"></p>'+
     '<div class="scl-actions"><button class="scl-btn scl-btn-primary" id="scl-feature-watch" type="button" disabled>Regarder</button>'+
      '<button class="scl-btn scl-btn-neutral" id="scl-feature-preview" type="button" disabled>Prévisualiser</button>'+
      '<button class="scl-btn scl-btn-outline" id="scl-feature-details" type="button" disabled>Plus d’informations</button></div>'+
    '</div><div class="scl-feature-switch" role="group" aria-label="Sélection à la une"><button type="button" id="scl-feature-prev" aria-label="Sélection précédente">‹</button><div class="scl-feature-dots" id="scl-feature-dots" aria-label="Sélections disponibles"></div><button type="button" id="scl-feature-next" aria-label="Sélection suivante">›</button></div></section>'+
   '<div class="scl-discovery-toolbar" aria-label="Parcourir les contenus">'+
   '<div class="scl-topline"><label class="scl-search"><span class="scl-visually-hidden">Rechercher un jeu ou un créateur</span>'+
    '<input id="scl-search" type="search" placeholder="Rechercher un jeu ou un créateur" autocomplete="off" aria-label="Rechercher un jeu ou un créateur"></label></div>'+
   '<div class="scl-tabs" role="group" aria-label="Afficher"><button type="button" data-scl-filter="all" aria-pressed="true">Tout</button>'+
    '<button type="button" data-scl-filter="live" aria-pressed="false">Directs</button><button type="button" data-scl-filter="article" aria-pressed="false">Articles</button>'+
    '<button type="button" data-scl-filter="game" aria-pressed="false">Jeux</button>'+
    '<button type="button" data-scl-filter="fav" aria-pressed="false">Favoris</button></div>'+
   '<a class="scl-explorer-shortcut" href="/explorer">Explorer les univers</a></div>'+
   '<div id="scl-status" class="scl-status" role="status" aria-live="polite">Chargement des directs et des jeux…</div>'+
   '<section class="sdj-band" id="swapp-du-jour" data-scl-section="live" aria-labelledby="sdj-title" hidden>'+
    '<div class="sdj-band-copy"><span class="sdj-kicker" id="sdj-date">SWAPP DU JOUR</span>'+
    '<h2 id="sdj-title">5 petits streamers. 30 secondes chacun.</h2>'+
    '<p id="sdj-lead">Garde ceux qui te plaisent : tu pourras dire que tu étais là avant.</p></div>'+
    '<div class="sdj-slots" id="sdj-slots" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>'+
    '<button type="button" class="sdj-start" id="sdj-start">Lancer mon Swapp</button></section>'+
   '<section class="scl-surprise" id="scl-surprise" data-scl-section="live" aria-labelledby="scl-surprise-title">'+
    '<div class="scl-surprise-art" aria-hidden="true"><img id="scl-surprise-cover" alt="" loading="lazy" decoding="async"></div>'+
    '<div class="scl-surprise-shade" aria-hidden="true"></div>'+
    '<div class="scl-surprise-content"><span class="scl-surprise-eyebrow">DÉCOUVERTE ALÉATOIRE · 100 % EN DIRECT</span>'+
     '<h2 id="scl-surprise-title">Trouvez votre prochaine obsession</h2>'+
     '<p class="scl-surprise-lead">Un jeu, un créateur, une découverte. Laisse SWAPP choisir un vrai live pour toi.</p>'+
     '<div class="scl-surprise-result" id="scl-surprise-result" role="status" aria-live="polite">Recherche de créateurs réellement en direct…</div>'+
     '<div class="scl-surprise-actions"><button type="button" class="scl-surprise-shuffle" id="scl-surprise-pick">↻ Surprends-moi</button>'+
     '<button type="button" class="scl-surprise-watch" id="scl-surprise-watch" disabled>Regarder ce live</button></div>'+
    '</div></section>'+
   '<section class="sdj-band sdj-mairy" data-scl-section="live" aria-labelledby="sdj-mairy-title">'+
    '<div class="sdj-band-copy"><h2 id="sdj-mairy-title">Mairy joue. Tu décides.</h2>'+
    '<p>Le personnage virtuel de SWAPP grimpe une tour et le public choisit ses portes. La partie reprend dès que quelqu’un arrive.</p></div>'+
    '<div class="sdj-mairy-face" aria-hidden="true"><i></i><i></i></div>'+
    '<a class="sdj-start" href="/mairy-live">Rejoindre la partie</a></section>'+
   '<section class="scl-rail scl-article-rail" id="scl-articles" data-scl-section="article" aria-labelledby="scl-articles-title"><div class="scl-rail-head"><div><span class="scl-rail-eyebrow">LE MAGAZINE SWAPP</span><h2 id="scl-articles-title">À la une sur SWAPP</h2></div><div class="scl-rail-head-actions"><a class="scl-all-news" href="/actus">Toutes les actualités</a><div class="scl-rail-nav"><button type="button" data-scroll-left="scl-article-cards" aria-label="Défiler les articles vers la gauche">‹</button><button type="button" data-scroll-right="scl-article-cards" aria-label="Défiler les articles vers la droite">›</button></div></div></div><div class="scl-cards scl-article-cards" id="scl-article-cards" aria-live="polite"></div></section>'+ 
   '<section class="scl-rail" id="scl-favorites" data-scl-section="fav" aria-labelledby="scl-favorites-title"><div class="scl-rail-head"><div><span class="scl-rail-eyebrow">TA SÉLECTION</span><h2 id="scl-favorites-title">Ma liste</h2></div><a href="/mes-jeux" class="scl-library-link">Ma bibliothèque</a></div><div class="scl-cards scl-cards-favorites" id="scl-favorite-cards"></div></section>'+
   '<section class="scl-rail scl-top-games" id="scl-top-games" data-scl-section="game" aria-labelledby="scl-top-games-title">'+
    '<div class="scl-rail-head"><div><h2 id="scl-top-games-title">LES JEUX DU MOMENT</h2><p class="scl-rail-explainer" id="scl-top-games-explainer">Classement calculé sur les directs confirmés.</p></div><div class="scl-rail-nav"><button type="button" data-scroll-left="scl-top-games-cards" aria-label="Défiler les jeux tendance vers la gauche">‹</button><button type="button" data-scroll-right="scl-top-games-cards" aria-label="Défiler les jeux tendance vers la droite">›</button></div></div>'+
    '<div class="scl-cards scl-game-poster-rail" id="scl-top-games-cards" aria-live="polite"></div></section>'+

   '<section class="scl-rail" id="scl-live" data-scl-section="live" aria-labelledby="scl-live-title"><div class="scl-rail-head"><div><span class="scl-rail-eyebrow">À REGARDER MAINTENANT</span><h2 id="scl-live-title">En direct sur SWAPP</h2></div><div class="scl-rail-nav"><button type="button" data-scroll-left="scl-live-cards" aria-label="Défiler les directs vers la gauche">‹</button><button type="button" data-scroll-right="scl-live-cards" aria-label="Défiler les directs vers la droite">›</button></div></div><div class="scl-cards" id="scl-live-cards"></div></section>'+
   '<section class="scl-rail" id="scl-small" data-scl-section="live" aria-labelledby="scl-small-title"><div class="scl-rail-head"><div><span class="scl-rail-eyebrow" id="scl-small-eyebrow">JUSQU’À 50 SPECTATEURS</span><h2 id="scl-small-title">Petites communautés à découvrir</h2></div><div class="scl-rail-nav"><button type="button" data-scroll-left="scl-small-cards" aria-label="Défiler les petits streams vers la gauche">‹</button><button type="button" data-scroll-right="scl-small-cards" aria-label="Défiler les petits streams vers la droite">›</button></div></div><div class="scl-cards" id="scl-small-cards"></div></section>'+
   '<section class="scl-genre-section" id="scl-genres" aria-labelledby="scl-genres-heading">'+
   '<div class="scl-genre-heading"><div><h2 id="scl-genres-heading">TROUVE TON CONTENU PAR GENRE</h2></div><div class="scl-genre-actions"><button class="scl-genre-clear" id="scl-genre-reset" type="button" hidden>Tous les genres</button><button type="button" data-scroll-left="scl-genre-cards" aria-label="Genres précédents">‹</button><button type="button" data-scroll-right="scl-genre-cards" aria-label="Genres suivants">›</button></div></div>'+
   '<div id="scl-genre-cards" class="scl-genre-cards" role="group" tabindex="0" aria-label="Choisir un genre de jeu ; faire défiler horizontalement pour tous les voir"></div></section>'+
   '<section class="scl-rail scl-all-games" id="scl-games" data-scl-section="game" aria-labelledby="scl-games-title"><div class="scl-rail-head"><div><h2 id="scl-games-title">JEUX À DÉCOUVRIR</h2></div><div class="scl-rail-nav"><button type="button" data-scroll-left="scl-game-cards" aria-label="Défiler les jeux vers la gauche">‹</button><button type="button" data-scroll-right="scl-game-cards" aria-label="Défiler les jeux vers la droite">›</button></div></div><div class="scl-cards scl-game-poster-rail" id="scl-game-cards"></div></section>'+
   '<div class="scl-genre-shelves" id="scl-genre-shelves" aria-label="Jeux classés par genre" aria-live="polite"></div>'+



   (publicHome?'':'<footer class="scl-footer">Prototype expérimental SWAPP. Les images, articles et flux proviennent de sources publiées ou de directs disponibles. Aucun live fictif ni vidéo lancée sans interaction. <nav class="scl-legal" aria-label="Informations SWAPP"><a href="/a-propos">À propos</a><a href="/contact">Contact</a><a href="/mentions-legales">Mentions légales</a><a href="/confidentialite">Confidentialité</a><a href="/cookies">Cookies</a><a href="/cgu">CGU</a></nav></footer>')+
  '</main></div>'+
  '<dialog class="scl-dialog" id="scl-dialog" aria-labelledby="scl-dialog-title"><button class="scl-dialog-close" type="button" id="scl-dialog-close" aria-label="Fermer">×</button><div id="scl-dialog-content"></div></dialog>';
}
function page({publicHome=false}={}){
 const head='<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'+
   (publicHome?'<link rel="canonical" href="https://swapp.tv/"><meta property="og:type" content="website"><meta property="og:url" content="https://swapp.tv/">'+
   '<meta name="google-site-verification" content="G7mGoV76GdKsvAMEGkyKILyzsiW4U-GXIfuWza9G4N4">'+
   '<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-6082969821681414" crossorigin="anonymous"></script>':
   '<meta name="robots" content="noindex,nofollow,noarchive">')+
  '<meta name="theme-color" content="#0b0d12">'+
  '<title>'+(publicHome?'SWAPP — Directs, jeux et actualités':'Catalogue immersif · Laboratoire SWAPP')+'</title>'+
  '<meta name="description" content="'+(publicHome?'SWAPP réunit les créateurs en direct, les jeux à découvrir et les actualités gaming dans un catalogue immersif.':'Page de démonstration : explorer les lives et les jeux SWAPP par affiches, prévisualisations et favoris.')+'">'+
  '<script src="/assets/swapp-editorial-color.js?v=20261114-native-accent-v1"></script>'+SHARED_HEAD_SLOT+
  '<link rel="stylesheet" href="/assets/swapp-visual-polish.css?v=20261016-mobile-swipe-40">'+
  '<link rel="stylesheet" href="/assets/swapp-catalogue-lab.css?v=20261115-magazine-first-v29"><link rel="stylesheet" href="/assets/swapp-genre-discovery.css?v=20261115-hidpi-genre-v8">';
 const content=catalogueContent({publicHome});
 return renderPage({
  head,content,active:publicHome?'home':'categories',
  bodyClass:'swapp-editorial-route swapp-catalogue-lab-page'+(publicHome?' swapp-catalogue-home':''),
  scripts:'<script src="/assets/swapp-article-extras.js?v=20261113-actus-rail-v3" defer></script>'+
  '<script src="/assets/swapp-genre-discovery.js?v=20261115-hidpi-genre-v8" defer></script>'+ 
  '<script src="/assets/swapp-live-surprise.js?v=20261115-obsession-v1" defer></script>'+ 
  '<script src="/assets/swapp-catalogue-lab.js?v=20261222-vitrine-v34" defer></script>'+
  '<script src="/assets/swapp-my-games.js?v=20261021-account-hub-v1" defer></script>'+
  '<script src="/assets/swapp-navigation.js?v=20261115-servers-menu-v5" defer></script>'+
  '<script src="/assets/swapp-nav-session.js?v=20261114-native-account-v1" defer></script>'
 });
}
function register(app){
 app.get(ROUTE,(_req,res)=>{
  res.set('Cache-Control','private, no-store');
  res.set('X-Robots-Tag','noindex, nofollow, noarchive');
  res.set('X-Content-Type-Options','nosniff');
  return res.type('html').send(page());
 });
}
module.exports={ROUTE,page,register,html,catalogueContent};
