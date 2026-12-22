'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createGame,page,TIMES}=require('../modules/swapp-mairy-live');
const {normalizeLive,normalizeGame}=require('../assets/swapp-catalogue-lab');
const {clean}=require('../assets/swapp-du-jour');
test('1500 parties restent valides : cœurs, or, portes, progression, boss jamais sauté',()=>{
 let seed=7;const random=()=>(seed=(seed*16807)%2147483647)/2147483647;
 const g=createGame({random});let ends=0,floors=[],prev=null;
 for(let i=0;i<200000&&ends<1500;i++){
  const v=g.view();
  assert.ok(v.hp>=0&&v.hp<=3&&v.gold>=0&&v.doors.length===3&&v.line);
  assert.equal(new Set(v.doors.map(d=>d.id)).size,3);
  if(v.phase==='vote'){assert.equal(v.boss,v.floor%5===0);if(prev&&prev.run===v.run)assert.ok(Math.floor((v.floor-1)/5)===Math.floor((prev.floor-1)/5)||prev.floor%5===0);prev=v}
  if(v.phase==='end'){ends++;floors.push(v.floor);assert.equal(v.hp,0)}
  g.step();
 }
 const mean=floors.reduce((a,b)=>a+b)/ends;console.log('étage moyen',mean.toFixed(1));
 assert.equal(ends,1500);assert.ok(mean>6&&mean<60);
});
test('un vote par spectateur, la majorité décide, encouragement plafonné',()=>{
 const g=createGame({random:()=>.5});
 assert.equal(g.vote('a',9),false);assert.equal(g.vote('a','1'),false);
 g.vote('a',0);g.vote('a',2);g.vote('b',2);g.vote('c',1);
 assert.deepEqual(g.view().votes,[0,1,2]);g.step();
 assert.equal(g.view().chosen,2);assert.equal(g.vote('a',0),false);
 if(g.view().doors[2].chance<100){for(let i=0;i<20;i++)g.cheer('v'+i);g.cheer('v1');assert.equal(g.view().boost,10)}
});
test('le temps fait avancer la partie sans aucun vote',()=>{
 let t=0;const g=createGame({now:()=>t});assert.equal(g.tick(),false);t=TIMES.vote;assert.equal(g.tick(),true);assert.equal(g.view().phase,'bet');
});
test('la page dit clairement que Mairy est virtuelle et que les points ne valent rien',()=>{
 assert.match(page(),/personnage virtuel automatique/);assert.match(page(),/aucune valeur en argent/);
});
test('les jeux d’argent sont absents de la vitrine et du Swapp du jour',()=>{
 for(const game_name of ['Slots','Virtual Casino','Poker']){
  assert.equal(normalizeLive({login:'abc',game_name,viewer_count:5}),null);assert.equal(normalizeGame({name:game_name}),null);
  assert.equal(clean({platform:'twitch',login:'abc',game_name,viewer_count:5}),null);
 }
 assert.ok(normalizeLive({login:'abc',game_name:'Minecraft',viewer_count:5}));
});
