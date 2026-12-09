#!/usr/bin/env node
// Contrôle avant déploiement, lancé par Hostinger comme étape de build (npm run build).
// Il échoue uniquement sur une erreur qui ferait planter le serveur (syntaxe JS) :
// le build s'arrête alors et la version en ligne reste en place.
// Le manifeste éditorial n'est jamais bloquant : le serveur ignore les entrées invalides,
// elles sont seulement signalées ici.
'use strict';
const {execFileSync}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
const files=['server.js','app.js','index_script.js','assets/swapp-experience.js'];
(function walk(dir){
  for(const entry of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){
    const rel=path.join(dir,entry.name);
    if(entry.isDirectory()){if(entry.name!=='node_modules')walk(rel)}
    else if(/\.c?js$/.test(entry.name))files.push(rel);
  }
})('modules');
let bad=0,checked=0;
for(const rel of files){
  const abs=path.join(root,rel);
  if(!fs.existsSync(abs))continue;
  checked++;
  try{execFileSync(process.execPath,['--check',abs],{stdio:'pipe'})}
  catch(error){bad++;console.error('✗ Syntaxe invalide : '+rel+'\n'+String(error.stderr||error.message).split('\n').slice(0,5).join('\n'))}
}
try{
  const {loadEditorialReleases}=require('../modules/swapp-news/editorial-release-sync.js');
  const warnings=[];
  const articles=loadEditorialReleases({strict:false,onWarn:m=>warnings.push(m)});
  warnings.forEach(w=>console.warn('⚠ Éditorial (ignoré en ligne) : '+w));
  console.log('Éditorial : '+articles.length+' articles chargés'+(warnings.length?', '+warnings.length+' entrée(s) ignorée(s)':''));
}catch(error){console.warn('⚠ Éditorial : '+error.message)}
if(bad){
  console.error('\n'+bad+' fichier(s) invalide(s) : déploiement bloqué, la version en ligne reste en place.');
  process.exit(1);
}
console.log('Contrôle avant déploiement OK ('+checked+' fichiers vérifiés).');
