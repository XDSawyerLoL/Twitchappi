'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {choose,clean}=require('../assets/swapp-du-jour');
const {createSmallPool}=require('../modules/swapp-small-pool');
const live=(login,game='Jeu '+login,viewer_count=20)=>({platform:'twitch',login,game_name:game,viewer_count});

test('seuls des petits lives Twitch valides entrent dans le Swapp du jour',()=>{
 assert.equal(clean(live('ok_1')).viewers,20);
 assert.equal(clean(live('gros','X',151)),null);
 assert.equal(clean(live('a"b')),null);
 assert.equal(clean({...live('ok'),viewer_count:undefined}),null);
});
test('sélection stable dans la journée, variée, sans répétition ni exclus',()=>{
 const items=[...'abcdefgh'].map(x=>live('meme_'+x,'Même jeu')).concat([...'ijkl'].map(x=>live('autre_'+x)));
 const a=choose(items,{day:'2026-12-22',exclude:['autre_i']}),b=choose([...items].reverse(),{day:'2026-12-22',exclude:['autre_i']});
 assert.deepEqual(a.map(x=>x.login),b.map(x=>x.login));
 assert.equal(a.length,5);assert.equal(new Set(a.map(x=>x.login)).size,5);
 assert.ok(!a.some(x=>x.login==='autre_i'));
 assert.equal(a.filter(x=>x.game==='Même jeu').length,2);
 assert.equal(choose(items.slice(0,3),{day:'d'}).length,3,'aucun live inventé');
});
test('le vivier descend sous les 100 premiers lives et partage un seul parcours',async()=>{
 let calls=0,t=0;
 const pool=createSmallPool({now:()=>t,want:100,fetchPage:async(_,cursor)=>{calls++;const p=Number(cursor||0);
  return {data:Array.from({length:100},(_,i)=>({user_login:'u'+p+'_'+i,viewer_count:p<2?900:40})),pagination:{cursor:String(p+1)}}}});
 const [a,b]=await Promise.all([pool('fr'),pool('fr')]);
 assert.equal(a,b);assert.equal(calls,3);assert.equal(a.filter(x=>x.viewer_count<=150).length,100);
 t=130000;await pool('fr');assert.equal(calls,6);
});
test('une panne Twitch n’est pas conservée en cache',async()=>{
 let n=0;const pool=createSmallPool({fetchPage:async()=>{if(!n++)throw Error('x');return {data:[],pagination:{}}}});
 await assert.rejects(pool('fr'));assert.deepEqual(await pool('fr'),[]);
});
