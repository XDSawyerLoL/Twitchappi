'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');

test('le curseur du système n’est jamais masqué par la couche d’effets',()=>{
 assert.doesNotMatch(read('assets/swapp-experience.css'),/cursor:\s*none/);
 assert.doesNotMatch(read('assets/swapp-experience.js'),/html\.classList\.(add|remove)\('sxp-(s-|cur)/);
});
test('les nettoyages du DOM sont regroupés, jamais lancés à chaque mutation',()=>{
 const js=read('index_script.js');
 assert.equal((js.match(/new MutationObserver\(window\.swappCoalesce\(/g)||[]).length,4);
 assert.doesNotMatch(js,/new MutationObserver\(\(\)=>/);
});
