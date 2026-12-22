'use strict';
/* Petits lives réels, partagés entre tous les visiteurs.
 * Twitch classe les lives du plus gros au plus petit : lire la seule première page
 * (100 chaînes) ne montrait presque aucun petit streamer. On descend donc page par page
 * jusqu'à avoir assez de chaînes sous le seuil. Un seul parcours à la fois par langue,
 * réutilisé 2 minutes : le coût ne dépend pas du nombre de visiteurs. */
const TTL=120000,MAX_PAGES=8,MAX_LANGS=12;
function createSmallPool({fetchPage,now=Date.now,ceiling=150,want=240}){
 const cache=new Map();
 async function walk(lang){
  const streams=[];let cursor='',small=0;
  for(let page=0;page<MAX_PAGES;page++){
   let data;
   try{data=await fetchPage(lang,cursor)}
   catch(error){if(page===0)throw error;break}
   const rows=Array.isArray(data?.data)?data.data:[];
   streams.push(...rows);
   small+=rows.filter(s=>Number(s?.viewer_count)<=ceiling).length;
   cursor=data?.pagination?.cursor||'';
   if(!cursor||!rows.length||small>=want)break;
  }
  return streams;
 }
 return function get(rawLang){
  const lang=/^[a-z]{2}$/.test(rawLang)?rawLang:'fr';
  const hit=cache.get(lang);
  if(hit&&now()-hit.at<TTL)return hit.promise;
  const promise=walk(lang);
  cache.delete(lang);cache.set(lang,{at:now(),promise});
  promise.catch(()=>{if(cache.get(lang)?.promise===promise)cache.delete(lang)});
  if(cache.size>MAX_LANGS)cache.delete(cache.keys().next().value);
  return promise;
 };
}
module.exports={createSmallPool};
