/**
 * STREAMER & NICHE AI HUB - BACKEND (ULTIMATE AUDIO + INFINITE SCROLL)
 * =========================================================
 * Updates:
 * - /api/categories/top : Supporte pagination (cursor) + fetch 100 items
 * - Chat force dark mode param check
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const bodyParser = require('body-parser');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const session = require('express-session');
const MemoryStore = require('memorystore')(session);
const { TWITCH_OAUTH_COOKIE_NAME, TWITCH_OAUTH_TTL_MS, newTwitchOAuthState, verifyTwitchOAuthState } = require('./lib/twitch-oauth-state');
const { COOKIE_NAME: CREATOR_TWITCH_LINK_COOKIE, LINK_TTL_MS: CREATOR_TWITCH_LINK_TTL_MS, issueCreatorTwitchLinkProof, verifyCreatorTwitchLinkProof, findExistingTwitchOwner } = require('./lib/creator-twitch-link');
const http = require('http');
const { Server } = require('socket.io');
let openid;
try {
  openid = require('openid');
} catch (_) {
  openid = {
    RelyingParty: function(){
      return {
        authenticate: function(_provider, _immediate, cb){ cb(new Error('OpenID dependency disabled')); },
        verifyAssertion: function(_req, cb){ cb(new Error('OpenID dependency disabled'), { authenticated:false }); }
      };
    }
  };
}

const IS_PROD = process.env.NODE_ENV === 'production';
const DEV_SESSION_SECRET = 'dev_secret_change_me';
const STRIPE_EVENTS = 'stripe_events';

const {safeOrigin,createCorsPolicy} = require('./lib/cors-policy');
const {allowedOrigins: ALLOWED_CORS_ORIGINS,corsOriginHandler} = createCorsPolicy({env:process.env,isProd:IS_PROD});

// --- Helpers (server) ---
function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  const opts = { ...options, signal: controller.signal };
  return fetch(url, opts).finally(() => clearTimeout(id));
}

function _decodeHtmlEntities(s) {
  if (!s) return s;
  return String(s)
    .replace(/\u0026/g, '&')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function parseYouTubePlaylistFromRSS(xml) {
  // Minimal feed parser (no extra deps).
  const entries = String(xml || '').split(/<entry>/g).slice(1);
  const items = [];
  for (const chunk of entries) {
    const vid = (chunk.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1];
    const title = (chunk.match(/<title>([^<]+)<\/title>/) || [])[1];
    if (!vid) continue;
    items.push({
      id: vid,
      title: _decodeHtmlEntities(title || 'Vid\u00E9o'),
      url: `https://www.youtube.com/watch?v=${vid}`,
      thumb: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
    });
  }
  return items;
}

function parseYouTubePlaylistFromHTML(html) {
  const m = String(html || '').match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!m) return null;
  let jsonText = m[1];
  try {
    jsonText = jsonText.trim();
    const data = JSON.parse(jsonText);
    const contents = data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    const items = [];
    for (const c of contents) {
      const shelf = c?.itemSectionRenderer?.contents?.[0]?.playlistVideoListRenderer?.contents;
      if (!Array.isArray(shelf)) continue;
      for (const it of shelf) {
        const v = it?.playlistVideoRenderer;
        const vid = v?.videoId;
        const title = v?.title?.runs?.[0]?.text || v?.title?.simpleText;
        const thumb = v?.thumbnail?.thumbnails?.slice(-1)?.[0]?.url;
        if (!vid) continue;
        items.push({
          id: vid,
          title: _decodeHtmlEntities(title || 'Vid\u00E9o'),
          url: `https://www.youtube.com/watch?v=${vid}`,
          thumb: thumb || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        });
      }
    }
    return items.length ? items : null;
  } catch {
    return null;
  }
}

const { GoogleGenAI } = require('@google/genai');
let admin;
try { admin = require('firebase-admin'); } catch(_) { admin = null; }

// =========================================================
// 0. FIREBASE SAFE INIT — robust Render / Firestore support
// =========================================================
// Oryon accounts must not live only in Render's ephemeral filesystem.
// This initializer accepts several common env names and formats:
// - FIREBASE_SERVICE_KEY / FIREBASE_SERVICE_ACCOUNT / FIREBASE_CONFIG_JSON / GOOGLE_SERVICE_ACCOUNT_JSON: raw JSON
// - FIREBASE_SERVICE_KEY_BASE64 / FIREBASE_SERVICE_ACCOUNT_BASE64: base64 JSON
// - GOOGLE_APPLICATION_CREDENTIALS: file path to service account JSON
function makeFirestoreStub(){
  const emptySnap = { empty:true, docs:[], forEach(){}, size:0 };
  const docSnap = { exists:false, data(){ return {}; } };
  const chain = {
    doc(){ return chain; }, collection(){ return chain; }, where(){ return chain; }, orderBy(){ return chain; }, limit(){ return chain; },
    async get(){ return emptySnap; }, async set(){ return undefined; }, async update(){ return undefined; }, async delete(){ return undefined; },
    async add(){ return { id: Date.now().toString(36) }; }
  };
  chain.getDoc = async () => docSnap;
  return { collection(){ return chain; }, settings(){}, __stub:true };
}

function readFirebaseServiceAccountFromEnv(){
  const rawNames = ['FIREBASE_SERVICE_KEY','FIREBASE_SERVICE_ACCOUNT','FIREBASE_CONFIG_JSON','GOOGLE_SERVICE_ACCOUNT_JSON'];
  for(const name of rawNames){
    let raw = process.env[name];
    if(!raw) continue;
    raw = String(raw).trim();
    if(raw.startsWith("'") && raw.endsWith("'")) raw = raw.slice(1,-1);
    if(raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1,-1);
    raw = raw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\r/g, '\n');
    try { return { account: JSON.parse(raw), source:name }; } catch(e){ console.warn(`[FIREBASE] ${name} JSON invalide:`, e.message); }
  }
  const b64Names = ['FIREBASE_SERVICE_KEY_BASE64','FIREBASE_SERVICE_ACCOUNT_BASE64','GOOGLE_SERVICE_ACCOUNT_BASE64'];
  for(const name of b64Names){
    const raw = process.env[name];
    if(!raw) continue;
    try { return { account: JSON.parse(Buffer.from(String(raw).trim(), 'base64').toString('utf8')), source:name }; } catch(e){ console.warn(`[FIREBASE] ${name} base64 invalide:`, e.message); }
  }
  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if(credPath){
    try { return { account: JSON.parse(fs.readFileSync(credPath, 'utf8')), source:'GOOGLE_APPLICATION_CREDENTIALS' }; } catch(e){ console.warn('[FIREBASE] GOOGLE_APPLICATION_CREDENTIALS illisible:', e.message); }
  }
  return null;
}

// MySQL cutover: Firestore cannot be enabled by stale Hostinger credentials.
const FIRESTORE_RUNTIME_ENABLED=false;
let serviceAccount = null;
let db = makeFirestoreStub();
let firestoreOk = false;
let firestoreSource = null;
if (FIRESTORE_RUNTIME_ENABLED && admin) {
  try {
    const found = readFirebaseServiceAccountFromEnv();
    if(found?.account){
      serviceAccount = found.account;
      firestoreSource = found.source;
      if(!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key){
        throw new Error('service account incomplet: project_id/client_email/private_key requis');
      }
      if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(serviceAccount), projectId: serviceAccount.project_id });
      db = admin.firestore();
      db.settings({ ignoreUndefinedProperties: true });
      firestoreOk = true;
      console.log(`✅ [FIREBASE] Firestore connecté (${firestoreSource}, project=${serviceAccount.project_id}).`);
    } else {
      console.warn('⚠️ [FIREBASE] aucune variable service account détectée: comptes Oryon non persistants hors disque Render.');
    }
  } catch (error) {
    firestoreOk = false;
    db = makeFirestoreStub();
    console.warn('⚠️ [FIREBASE] désactivé, fallback local:', error.message);
  }
} else {
  // No legacy Firebase startup log: Firestore is permanently disabled.
}

// =========================================================
// 0.B HUB CHAT PERSISTENCE + GIF PROXY (SAFE)
// =========================================================
const CHAT_COLLECTION = 'hub_messages';
const USER_COLLECTION = 'hub_users';
const MAX_INMEM_HISTORY = 200;

// firestoreOk is set by safe Firebase init above.

const inMemHistory = []; // fallback if firestore not available

function sanitizeText(s, max=500){
  return String(s || '').replace(/\s+/g,' ').trim().slice(0, max);
}
function sanitizeName(s, max=40){
  return String(s || 'Anon').replace(/[\r\n\t]/g,' ').trim().slice(0, max) || 'Anon';
}
function isValidHttpUrl(u){
  try{
    const url = new URL(u);
    return url.protocol === 'http:' || url.protocol === 'https:';
  }catch(_){ return false; }
}
function makeId(){
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2,10);
}

async function loadRecentMessages(limit=50){
  if (firestoreOk){
    try{
      const snap = await db.collection(CHAT_COLLECTION).orderBy('ts','desc').limit(limit).get();
      const out = [];
      snap.forEach(doc => out.push(doc.data()));
      return out.reverse();
    }catch(e){
      console.warn('\u26A0\uFE0F [CHAT] Firestore load failed, fallback memory:', e.message);
      firestoreOk = false;
      return inMemHistory.slice(-limit);
    }
  }
  return inMemHistory.slice(-limit);
}

async function saveMessage(msg){
  // msg: {id,user,text,gif,ts,reactions}
  if (firestoreOk){
    try{
      await db.collection(CHAT_COLLECTION).doc(msg.id).set(msg, { merge: true });
      return;
    }catch(e){
      console.warn('\u26A0\uFE0F [CHAT] Firestore save failed, fallback memory:', e.message);
      firestoreOk = false;
    }
  }
  inMemHistory.push(msg);
  if (inMemHistory.length > MAX_INMEM_HISTORY) inMemHistory.splice(0, inMemHistory.length - MAX_INMEM_HISTORY);
}

async function addXP(user, delta){
  if (!firestoreOk) return { xp: 0, grade: 'NEWCOMER' };
  try{
    const ref = db.collection(USER_COLLECTION).doc(user.toLowerCase());
    const snap = await ref.get();
    const cur = snap.exists ? snap.data() : { xp: 0 };
    const xp = Math.max(0, (cur.xp || 0) + delta);
    const grade =
      xp >= 2000 ? 'LEGEND' :
      xp >= 900  ? 'CATALYST' :
      xp >= 350  ? 'STRATEGIST' :
      xp >= 120  ? 'CURATOR' : 'NEWCOMER';
    await ref.set({ xp, grade, updatedAt: Date.now(), name: user }, { merge: true });
    return { xp, grade };
  }catch(e){
    console.warn('\u26A0\uFE0F [CHAT] XP update failed:', e.message);
    return { xp: 0, grade: 'NEWCOMER' };
  }
}

// =========================================================
// 1. CONFIGURATION
// =========================================================
const app = express();
app.set('trust proxy', 1);

// Helmet: iframe-safe (NE BLOQUE PAS Fourthwall/iframe)
// Helmet: iframe-safe + CSP option (enable with CSP_ENABLED=true)
const CSP_ENABLED = (process.env.CSP_ENABLED || 'false').toLowerCase() === 'true';

app.use(helmet({
  crossOriginEmbedderPolicy: false,
  frameguard: false,
  // Reduce noisy browser console warnings for embedded players
  permissionsPolicy: {
    directives: {
      accelerometer: ["self"],
      gyroscope: ["self"],
      magnetometer: ["self"],
      camera: ["self"],
      microphone: ["self"],
      fullscreen: ["self"],
      "picture-in-picture": ["self"],
      "compute-pressure": ["self"],
      "device-orientation": ["self"],
    }
  },
  // In dev we keep CSP off to avoid blocking CDNs; in prod enable via env.
  contentSecurityPolicy: CSP_ENABLED ? {
    useDefaults: true,
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'self'", "*"], // allow embedding your UI in iframes if needed
      imgSrc: ["'self'", "data:", "https:", "blob:"],
      mediaSrc: ["'self'", "https:", "blob:"],
      fontSrc: ["'self'", "https:", "data:"],
      styleSrc: ["'self'", "'unsafe-inline'", "https:"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https:"],
      connectSrc: ["'self'", "https:", "wss:", "ws:", "http://127.0.0.1:47621"],
      frameSrc: ["'self'", "https://player.twitch.tv", "https://www.twitch.tv", "https://embed.twitch.tv", "https://www.youtube.com", "https://www.youtube-nocookie.com", "https://www.youtube.com/embed", "https://www.youtube-nocookie.com/embed", "https://odysee.com", "https://www.odysee.com", "https://justplayer.fr", "https://www.justplayer.fr", "https://googleads.g.doubleclick.net", "https://tpc.googlesyndication.com"],
    }
  } : false
}));


// =========================================================
// 1.b REQUEST ID + LOGS STRUCTUR\u00C9S (SOCLE A)
// =========================================================
app.use((req, res, next) => {
  try{
    const rid = (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(12).toString('hex'));
    req.__rid = rid;
    res.setHeader('X-Request-Id', rid);
    const t0 = Date.now();
    res.on('finish', () => {
      const ms = Date.now() - t0;
      const ip = String(req.ip || req.socket?.remoteAddress || '').trim();
      console.log(JSON.stringify({
        t: new Date().toISOString(),
        rid,
        m: req.method,
        p: String(req.originalUrl||'').replace(/([?&](?:cid|stream_key|key|token|password)=)[^&#]*/gi,'$1[REDACTED]'),
        s: res.statusCode,
        ms,
        ip
      }));
    });
  }catch(_){}
  next();
});

// =========================================================
// 1.c SWAPP EXPERIENCE : couche d'effets injectée dans toutes les pages HTML
// (curseur, transitions entre pages, préchargement). Purement décoratif :
// en cas d'erreur la page est envoyée telle quelle.
// =========================================================
const SWAPP_FX_VERSION='20261222-native-cursor-v5';
const SWAPP_FX_TAGS='<link rel="stylesheet" href="/assets/swapp-experience.css?v='+SWAPP_FX_VERSION+'">'+
  '<script defer src="/assets/swapp-experience.js?v='+SWAPP_FX_VERSION+'"></script>';
const SWAPP_FX_SKIP=/^\/(?:api|admin|assets|socket\.io|actus\/studio|actus\/editeur|studio)(?:\/|$)/i;
function injectSwappExperience(body){
  if(typeof body!=='string'||body.length>5e6||body.includes('swapp-experience.'))return body;
  const i=body.search(/<\/head\s*>/i);
  if(i<0)return body;
  return body.slice(0,i)+SWAPP_FX_TAGS+body.slice(i);
}
app.use((req,res,next)=>{
  if(req.method!=='GET'||SWAPP_FX_SKIP.test(req.path)||req.query?.swapp_tv_embed==='1')return next();
  const send=res.send;
  res.send=function(body){
    try{
      const type=String(this.get('Content-Type')||'');
      if(typeof body==='string'&&(!type||/text\/html/i.test(type)))body=injectSwappExperience(body);
    }catch(_){}
    return send.call(this,body);
  };
  next();
});

// Rate limit par d\u00E9faut sur /api (\u00E9vite spam)
// Playback requests are high-frequency, read-only media deliveries. Counting
// them against the global API/IP quota causes hls.js levelLoadError (429)
// and penalizes viewers behind a shared IP/NAT. Keep OBS PUT/POST, auth and
// every other API endpoint rate limited.
function isSwappHlsPlaybackRequest(req){
  if(req.method!=='GET' && req.method!=='HEAD')return false;
  const route=String(req.originalUrl||req.url||'').split('?')[0];
  return /^\/api\/oryon\/local-relay\/[a-z0-9_-]{2,48}\/(?:index\.m3u8|dvr\.m3u8|seg_[0-9]{1,14}\.ts)$/i.test(route);
}
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip:isSwappHlsPlaybackRequest
});
app.use('/api', apiLimiter);
// Read-only proof of concept: only public SOCIAL posts, no SWAPP credentials passed.
const {createPreviewHandler}=require('./modules/swapp-social-preview');
app.get('/api/swapp/social-preview',createPreviewHandler(fetchWithTimeout));


// Limites plus strictes pour routes co\u00FBteuses (YouTube/Twitch search)
const heavyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false
});

// Limites dédiées aux endpoints d'auth et aux actions utilisateur sensibles.
const authLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false
});
const mutationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false
});


// Hostinger/cPanel lance souvent Node via Phusion Passenger.
// Avec Passenger, il faut laisser Passenger capter server.listen() au lieu de forcer un port fixe.
// Render/Railway/Fly fournissent process.env.PORT : dans ce cas on l'utilise normalement.
const IS_PASSENGER_HOSTING = Boolean(
  process.env.PASSENGER_APP_ENV ||
  process.env.PASSENGER_BASE_URI ||
  process.env.PASSENGER_SPAWN_WORK_DIR ||
  process.env.PASSENGER_NODE_ENV ||
  process.env.HOSTINGER_NODEJS
);
const PORT = process.env.PORT || 10000;
const LISTEN_PORT = process.env.PORT ? Number(process.env.PORT) : (IS_PASSENGER_HOSTING ? undefined : 10000);
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID || process.env.TWITCH_CLIENTID || process.env.TWITCH_CLIENT || process.env.CLIENT_ID || process.env.TWITCH_API_CLIENT_ID;
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET || process.env.TWITCH_SECRET || process.env.TWITCH_CLIENT_SECRET_KEY || process.env.CLIENT_SECRET || process.env.TWITCH_API_SECRET;
const PUBLIC_ORIGIN = safeOrigin(process.env.TWITCH_REDIRECT_URI) || safeOrigin(process.env.PUBLIC_BASE_URL) || safeOrigin(process.env.PUBLIC_APP_URL) || safeOrigin(process.env.APP_BASE_URL) || safeOrigin(process.env.RENDER_EXTERNAL_URL);
const REDIRECT_URI = process.env.TWITCH_REDIRECT_URI || (PUBLIC_ORIGIN ? PUBLIC_ORIGIN + '/twitch_auth_callback' : undefined);
// COST SAFETY: SWAPP must not bill a Google AI Studio/Gemini project.
// Keeping this hard-off prevents background/user traffic from triggering
// paid Gemini API calls even when an old Hostinger secret remains configured.
// Enable only after an explicit, separately reviewed budget decision.
const SWAPP_PAID_AI_ENABLED = false;
const GEMINI_API_KEY = SWAPP_PAID_AI_ENABLED ? process.env.GEMINI_API_KEY : null;
const GEMINI_MODEL = "gemini-2.5-flash";

const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;
const STEAM_API_KEY = process.env.STEAM_API_KEY;

let aiClient = null;
if (GEMINI_API_KEY) {
  try {
    aiClient = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
    console.log("\u2705 [IA] Gemini pr\u00EAt.");
  } catch (e) {
    console.error("\u274C [IA] init error:", e.message);
  }
}

// CORS
app.use(cors({
  origin: corsOriginHandler,
  credentials: true
}));
app.use((err,req,res,next)=>{
  if(err && err.code==='CORS_ORIGIN_DENIED')return res.status(403).json({success:false,error:'cors_origin_denied'});
  next(err);
});
app.use(bodyParser.json({
  limit: '12mb',
  verify: function(req, _res, buf){
    if(req.originalUrl === '/api/stripe/webhook' || req.originalUrl === '/api/swapp/subscriptions/stripe-webhook') req.rawBody = Buffer.from(buf);
  }
}));
app.use(bodyParser.urlencoded({ extended: true }));
app.use(cookieParser());

// Sessions (memorystore)
const configuredSessionSecret = String(process.env.SESSION_SECRET || '').trim();
const generatedSessionSecret = configuredSessionSecret ? '' : crypto.randomBytes(48).toString('hex');
if (!configuredSessionSecret) {
  console.warn('⚠️ SESSION_SECRET manquant: secret aléatoire temporaire utilisé. Ajoute SESSION_SECRET sur Render pour conserver les sessions après redémarrage.');
}
if (IS_PROD && configuredSessionSecret === DEV_SESSION_SECRET) {
  throw new Error('SESSION_SECRET de développement interdit en production.');
}
const oauthSigningSecret = configuredSessionSecret || generatedSessionSecret || DEV_SESSION_SECRET;
const sessionMiddleware = session({
  name: 'streamerhub.sid',
  store: new MemoryStore({ checkPeriod: 24 * 60 * 60 * 1000 }),
  secret: oauthSigningSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_PROD,
  }
});

app.use(sessionMiddleware);
// Every protected route checks the Quantic ID lease before using SWAPP identity.
app.use(require('./modules/swapp-quantic-account-auth').createLeaseGuard({
 clearRemember:clearOryonRememberCookie,
 // Protect old SWAPP sessions across Node instances immediately after key rotation.
 getBoundKey:id=>swappQuanticBindings?swappQuanticBindings.getKey(id):null,
 getSessionUser:async id=>({
  quantic_required:swappQuanticBindings?await swappQuanticBindings.isVaultOnly(id):false
 })
}));
 // Opt-in Quantic ID site presence. NEVER grants an existing SWAPP account,
 // streamer, moderator or editor session. No database or permanent identifier.
 app.use('/api/quantic-id',require('./modules/swapp-quantic-id-presence').createQuanticPresenceRouter(express));



// =========================================================
// SWAPP — session persistante compte local
// =========================================================
const {requiresVaultAuthentication}=require('./modules/swapp-quantic-account-auth');
const SWAPP_REMEMBER_COOKIE = 'swapp.remember';
async function swappAccountRequiresVault(user){
 if(!user?.id)return false;
 if(requiresVaultAuthentication(user))return true;
 // Query the immutable policy table, not a possibly stale Node snapshot.
 return swappQuanticBindings?await swappQuanticBindings.isVaultOnly(user.id):false;
}
const SWAPP_REMEMBER_MAX_AGE_MS = Math.max(24 * 60 * 60 * 1000, Number(process.env.SWAPP_REMEMBER_MAX_AGE_MS || 180 * 24 * 60 * 60 * 1000));
function swappRememberSecret(){
  return String(process.env.SWAPP_ACCOUNT_RECOVERY_SECRET || configuredSessionSecret || process.env.SWAPP_ADMIN_KEY || generatedSessionSecret || DEV_SESSION_SECRET || 'swapp-dev-secret');
}
function swappBase64Url(input){
  return Buffer.from(String(input)).toString('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}
function swappBase64UrlDecode(input){
  const s = String(input || '').replace(/-/g,'+').replace(/_/g,'/');
  return Buffer.from(s + '='.repeat((4 - s.length % 4) % 4), 'base64').toString('utf8');
}
function swappSignRememberPayload(payload){
  const body = swappBase64Url(JSON.stringify(payload || {}));
  const sig = crypto.createHmac('sha256', swappRememberSecret()).update(body).digest('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  return `${body}.${sig}`;
}
function swappReadRememberPayload(raw){
  try{
    const [body, sig] = String(raw || '').split('.');
    if(!body || !sig) return null;
    const expected = crypto.createHmac('sha256', swappRememberSecret()).update(body).digest('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if(a.length !== b.length || !crypto.timingSafeEqual(a,b)) return null;
    const payload = JSON.parse(swappBase64UrlDecode(body));
    if(!payload || Number(payload.exp || 0) < Date.now()) return null;
    return payload;
  }catch(_){ return null; }
}
function swappRememberUserSnapshot(user){
  const login = normalizeOryonLogin(user?.login || user?.username || '');
  if(!login) return null;
  return {
    login,
    display_name: String(user?.display_name || user?.name || login).trim().slice(0,40) || login,
    email: normalizeOryonEmail(user?.email || ''),
    bio: String(user?.bio || '').trim().slice(0,500),
    tags: Array.isArray(user?.tags) ? user.tags.map(x => String(x).trim()).filter(Boolean).slice(0,8) : [],
    language: String(user?.language || 'fr').trim().slice(0,12) || 'fr',
    content_rating: String(user?.content_rating || 'general').trim().slice(0,24) || 'general',
    channel_createdAt: Number(user?.channel_createdAt || user?.createdAt || Date.now()),
    public_path: swappChannelPathForLogin(login),
    public_url: swappChannelPathForLogin(login)
  };
}
function setOryonRememberCookie(res, user, token){
  try{
    if(!res || !user?.login || !token) return;
    const snapshot = swappRememberUserSnapshot(user);
    if(!snapshot) return;
    const now = Date.now();
    const payload = { v:1, login:snapshot.login, remember_token:String(token), user:snapshot, iat:now, exp:now + SWAPP_REMEMBER_MAX_AGE_MS };
    res.cookie(SWAPP_REMEMBER_COOKIE, swappSignRememberPayload(payload), {
      httpOnly:true,
      sameSite:'lax',
      secure:IS_PROD,
      path:'/',
      maxAge:SWAPP_REMEMBER_MAX_AGE_MS
    });
  }catch(e){ console.warn('[SWAPP] remember cookie non écrit:', e.message); }
}
function clearOryonRememberCookie(res){
  try{ res.clearCookie(SWAPP_REMEMBER_COOKIE, { path:'/', sameSite:'lax', secure:IS_PROD }); }catch(_){ }
}
async function restoreOryonSessionFromRememberCookie(req, res, {allowUserRecovery=true}={}){
  try{
    if(req.session?.oryonUser?.id) return req.session.oryonUser;
    const payload = swappReadRememberPayload(req.cookies?.[SWAPP_REMEMBER_COOKIE]);
    if(!payload?.login || !payload?.remember_token) return null;
    const login = normalizeOryonLogin(payload.login);
    if(!login) return null;
    try{ await loadOryonUsersPersistent(); }catch(_){ }
    const data = readOryonUsers();
    let user = (data.users || []).find(u => normalizeOryonLogin(u.login) === login);
    if(user){
      // A Quantic-only or strict account cannot be restored through an older cookie.
      if(await swappAccountRequiresVault(user))return null;
      if(!verifyOryonRememberToken(user, payload.remember_token)) return null;
      ensureOryonUserShape(user, { ensureStreamKey:true });
    }else{
      if(!allowUserRecovery||SWAPP_MYSQL_ACCOUNTS)return null; // Durable MySQL accounts must never be resurrected from a cookie.
      const backup = publicRecoverUserPayload(payload.user || {});
      if(!backup || normalizeOryonLogin(backup.login) !== login) return null;
      if(requiresVaultAuthentication(payload.user)||requiresVaultAuthentication(backup))return null;
      if(!oryonLoginAvailable(data, login)) return null;
      user = ensureOryonUserShape({
        id: crypto.randomBytes(12).toString('hex'),
        ...backup,
        email_verified:true,
        password_hash: hashOryonPassword(crypto.randomBytes(18).toString('hex')),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        recovered_from_cookie:true
      }, { ensureStreamKey:true });
      data.users.push(user);
    }
    const remember_token = issueOryonRememberToken(user, data);
    await writeOryonUsersAndWait(data);
    req.session.oryonUser = sessionOryonUser(user);
    req.session.twitchUser = user.twitch_link || null;
    setOryonRememberCookie(res, user, remember_token);
    return req.session.oryonUser;
  }catch(e){
    try{ recordSwappError('remember_restore', req, e); }catch(_){ }
    return null;
  }
}

// =========================================================
// SWAPP — garde-fous prod, sessions, admin et erreurs
// =========================================================
const SWAPP_ERROR_LOG_LIMIT = Math.max(20, Math.min(500, Number(process.env.SWAPP_ERROR_LOG_LIMIT || 120)));
const swappRecentErrors = [];
function swappTimingSafeCompare(a, b){
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if(!aa.length || !bb.length || aa.length !== bb.length) return false;
  try{ return crypto.timingSafeEqual(aa, bb); }catch(_){ return false; }
}
function swappSanitizeErrorMessage(err){
  const raw = err?.message || err?.error_description || err?.error || err || 'Erreur inconnue';
  const secret = String(TWITCH_CLIENT_SECRET || '');
  let msg = String(raw)
    .replace(/(access_token|refresh_token|client_secret)=([^&\s]+)/ig, '$1=[redacted]');
  if(secret) msg = msg.split(secret).join('[secret]');
  return msg.slice(0, 500);
}
function swappRequestMeta(req){
  return {
    method: req?.method || '',
    route: req?.originalUrl || req?.url || '',
    ip: req?.ip || req?.socket?.remoteAddress || '',
    user: req?.session?.oryonUser?.login || req?.session?.twitchUser?.login || null
  };
}
function recordSwappError(scope, req, err, extra = {}){
  const entry = {
    id: crypto.randomBytes(6).toString('hex'),
    ts: Date.now(),
    iso: new Date().toISOString(),
    scope: String(scope || 'server').slice(0, 80),
    message: swappSanitizeErrorMessage(err),
    ...swappRequestMeta(req),
    extra: Object.fromEntries(Object.entries(extra || {}).map(([k,v]) => [k, typeof v === 'string' ? v.slice(0, 300) : v]))
  };
  swappRecentErrors.unshift(entry);
  swappRecentErrors.splice(SWAPP_ERROR_LOG_LIMIT);
  try{
    const base = process.env.ORYON_DATA_DIR || __dirname;
    const file = path.join(base, '.swapp-errors.json');
    if(!fs.existsSync(base)) fs.mkdirSync(base, { recursive:true });
    fs.writeFileSync(file, JSON.stringify({ errors: swappRecentErrors }, null, 2));
  }catch(_e){}
  if(process.env.SWAPP_SILENT_ERRORS !== 'true') console.warn(`[SWAPP:${entry.scope}]`, entry.message);
  return entry;
}
function safeNextRedirect(next, fallback = '/decouvrir'){
  const s = String(next || '').trim().slice(0, 180);
  if(!s || !s.startsWith('/') || s.startsWith('//') || /^https?:/i.test(s)) return fallback;
  return s;
}
function validateTwitchOAuthConfig(req){
  const expected = typeof swappExpectedTwitchRedirect === 'function' ? swappExpectedTwitchRedirect(req) : null;
  const configured = REDIRECT_URI || null;
  const redirectMatches = !!(expected && configured && expected.replace(/\/$/,'') === configured.replace(/\/$/,''));
  const ok = !!(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET && configured) && (!IS_PROD || redirectMatches);
  return {
    ok, expected, configured, redirectMatches,
    publicError: !TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET
      ? 'Configuration Twitch manquante : TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET.'
      : (!configured ? 'Configuration Twitch manquante : TWITCH_REDIRECT_URI.' : (!redirectMatches && IS_PROD ? `TWITCH_REDIRECT_URI doit être exactement ${expected}` : null))
  };
}
function getSwappAdminKey(){
  return String(process.env.SWAPP_ADMIN_KEY || process.env.ADMIN_API_KEY || process.env.DIAGNOSTIC_ADMIN_KEY || '').trim();
}
function isSwappAdminRequest(req){
  try{ if(typeof isOryonAdmin === 'function' && isOryonAdmin(req)) return true; }catch(_e){}
  const configured = getSwappAdminKey();
  if(!configured) return false;
  const provided = String(req.headers['x-swapp-admin-key'] || req.headers['x-admin-key'] || req.query?.admin_key || '').trim();
  return swappTimingSafeCompare(provided, configured);
}
function requireSwappAdmin(req, res){
  if(isSwappAdminRequest(req)) return true;
  recordSwappError('admin_denied', req, 'Accès diagnostic admin refusé');
  res.status(403).json({ success:false, error:'Admin requis.' });
  return false;
}
function clearExpiredAuthSession(req){
  if(req.session?.twitchUser?.expiry && req.session.twitchUser.expiry <= Date.now()){
    req.session.twitchUser = null;
  }
}
app.use((req, _res, next) => {
  try{ clearExpiredAuthSession(req); }catch(e){ recordSwappError('session_cleanup', req, e); }
  next();
});

// =========================================================
// 1B. STEAM OPENID (no manual SteamID64)
// =========================================================
const STEAM_PROVIDER = 'https://steamcommunity.com/openid';
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || ''; // ex: https://justplayer.onrender.com
function getBaseUrl(req){
  // trust proxy enabled: req.protocol honors X-Forwarded-Proto on Render/Cloudflare
  const fromReq = `${req.protocol}://${req.get('host')}`;
  return PUBLIC_BASE_URL || fromReq;
}
function safeNext(next){
  const s = String(next || '').trim();
  // Only allow relative paths to avoid open redirects
  if (!s || !s.startsWith('/')) return '/';
  return s;
}
function steamRelyingParty(req){
  const baseUrl = getBaseUrl(req);
  const returnUrl = `${baseUrl}/auth/steam/return`;
  const realm = baseUrl;
  // stateless = true, strict = true. We rely on express-session for state anyway.
  return new openid.RelyingParty(returnUrl, realm, true, true, []);
}
async function steamFetchPlayerSummary(steamid){
  if(!STEAM_API_KEY) return null;
  try{
    const url = `https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=${encodeURIComponent(STEAM_API_KEY)}&steamids=${encodeURIComponent(steamid)}`;
    const r = await fetch(url);
    const d = await r.json();
    const p = d?.response?.players?.[0];
    if(!p) return null;
    return {
      steamid: p.steamid,
      personaname: p.personaname || null,
      avatar: p.avatar || null,
      avatarmedium: p.avatarmedium || null,
      avatarfull: p.avatarfull || null,
      profileurl: p.profileurl || null,
      communityvisibilitystate: p.communityvisibilitystate || null,
      lastlogoff: p.lastlogoff || null
    };
  }catch(_){ return null; }
}
async function verifyFirebaseIdTokenFromReq(req){
  const auth = String(req.headers.authorization || '').trim();
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (req.body?.idToken ? String(req.body.idToken).trim() : '');
  if(!FIRESTORE_RUNTIME_ENABLED || !token) return null;
  try{
    return await admin.auth().verifyIdToken(token);
  }catch(e){
    return null;
  }
}

// Start Steam auth (use popup or full redirect)
app.get('/auth/steam', async (req, res) => {
  try{
    const next = safeNext(req.query.next);
    req.session.steamNext = next;

    const rp = steamRelyingParty(req);
    rp.authenticate(STEAM_PROVIDER, false, (err, authUrl) => {
      if (err || !authUrl) {
        return res.status(500).send('Steam auth init failed');
      }
      return res.redirect(authUrl);
    });
  }catch(e){
    return res.status(500).send('Steam auth init failed');
  }
});

// Steam callback
app.get('/auth/steam/return', async (req, res) => {
  const next = safeNext(req.session?.steamNext);
  const rp = steamRelyingParty(req);
  rp.verifyAssertion(req, async (err, result) => {
    try{
      if (err || !result?.authenticated) {
        return res.redirect(`/steam/connected?ok=0&next=${encodeURIComponent(next)}`);
      }
      const claimed = String(result.claimedIdentifier || '');
      const m = claimed.match(/steamcommunity\.com\/openid\/id\/(\d+)/i);
      const steamid = m ? m[1] : '';
      if(!steamid){
        return res.redirect(`/steam/connected?ok=0&next=${encodeURIComponent(next)}`);
      }

      const profile = await steamFetchPlayerSummary(steamid);

      req.session.steam = {
        steamid,
        profile: profile || null,
        linkedAt: Date.now()
      };

      // If the user is also connected via Twitch on this session, persist Steam on their Billing doc.
      // This avoids relying on Firebase Auth on the frontend and makes Steam "permanent".
      try{
        const tu = req.session?.twitchUser;
        if(tu) await setBillingSteam(tu, req.session.steam);
      }catch(_){ }

      // Optional: if front sends Firebase idToken later, we can persist the link.
      return res.redirect(`/steam/connected?ok=1&next=${encodeURIComponent(next)}`);
    }catch(_){
      return res.redirect(`/steam/connected?ok=0&next=${encodeURIComponent(next)}`);
    }
  });
});

// Tiny page to close popup + notify opener
app.get('/steam/connected', (req, res) => {
  const ok = String(req.query.ok || '0') === '1';
  const next = safeNext(req.query.next);
  const steamid = req.session?.steam?.steamid || '';
  const payload = JSON.stringify({ type: 'steam:connected', ok, steamid });
  res.setHeader('content-type','text/html; charset=utf-8');
  return res.send(`<!doctype html>
<html><head><meta charset="utf-8"><title>Steam</title></head>
<body style="font-family:system-ui;background:#0b0c10;color:#e5e7eb;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
  <div style="max-width:520px;padding:20px;border:1px solid rgba(255,255,255,.12);border-radius:14px;background:rgba(255,255,255,.04)">
    <h2 style="margin:0 0 10px 0">${ok ? 'Steam connect\u00E9 \u2705' : 'Steam: \u00E9chec \u274C'}</h2>
    <p style="margin:0 0 12px 0;opacity:.85">${ok ? 'Tu peux revenir \u00E0 TwitFlix.' : 'R\u00E9essaie la connexion Steam.'}</p>
    <a href="${next}" style="color:#00e5ff">Retour</a>
  </div>
  <script>
    (function(){
      try{
        if(window.opener && !window.opener.closed){
          window.opener.postMessage(${payload}, '*');
          window.close();
        }
      }catch(e){}
      // fallback: redirect after 1.2s
      setTimeout(function(){ try{ location.href = ${JSON.stringify(next)}; }catch(e){} }, 1200);
    })();
  </script>
</body></html>`);
});

// Session info (used by TwitFlix)
app.get('/api/steam/me', async (req, res) => {
  const s = req.session?.steam;
  if(s?.steamid){
    return res.json({ success:true, connected:true, steamid: s.steamid, profile: s.profile || null, linkedAt: s.linkedAt || null, source: 'session' });
  }

  // Fallback: if user is connected via Twitch, read persisted Steam link from billing_users/{twitchUserId}
  try{
    const tu = req.session?.twitchUser;
    if(!tu) return res.json({ success:true, connected:false });
    const b = await getBillingDoc(tu);
    if(b?.steam?.steamid){
      return res.json({ success:true, connected:true, steamid: b.steam.steamid, profile: b.steam.profile || null, linkedAt: b.steam.linkedAt || null, source: 'billing' });
    }
  }catch(_){ }

  return res.json({ success:true, connected:false });
});

// Persist Steam link to Firestore for the currently logged-in Firebase user
app.post('/api/steam/link', async (req, res) => {
  if(!FIRESTORE_RUNTIME_ENABLED)return res.status(410).json({success:false,error:'firebase_steam_link_retired'});
  try{
    const s = req.session?.steam;
    if(!s?.steamid) return res.status(400).json({ success:false, error:'Steam non connect\u00E9 (session)' });

    const decoded = await verifyFirebaseIdTokenFromReq(req);
    if(!decoded?.uid) return res.status(401).json({ success:false, error:'Auth Firebase requise' });

    await db.collection('users').doc(decoded.uid).set({
      steam: {
        steamid: s.steamid,
        profile: s.profile || null,
        linkedAt: admin.firestore.Timestamp.fromMillis(s.linkedAt || Date.now()),
        updatedAt: admin.firestore.Timestamp.fromMillis(Date.now())
      }
    }, { merge: true });

    return res.json({ success:true });
  }catch(e){
    return res.status(500).json({ success:false, error:e.message });
  }
});

app.post('/api/steam/logout', (req, res) => {
  try{
    if(req.session) req.session.steam = null;
  }catch(_){}
  return res.json({ success:true });
});

// Remove the persisted Steam link for the current Twitch user
app.post('/api/steam/unlink', async (req, res) => {
  try{
    const tu = requireTwitchSession(req, res);
    if(!tu) return;
    await setBillingSteam(tu, null);
    if(req.session) req.session.steam = null;
    return res.json({ success:true });
  }catch(e){
    return res.status(500).json({ success:false, error:e.message });
  }
});



// Static assets: never expose the repository root in production.
// Only the browser files required by the UI are public.
const staticOptions = {
  dotfiles: 'deny',
  index: false,
  fallthrough: false,
  // Versioned assets are safe to reuse between route changes and reloads.
  // A short bound avoids serving stale assets if a revision key is omitted.
  maxAge: '30m',
  setHeaders(res, staticPath){
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Identity Vault login scripts must refresh immediately after a deploy.
    // Do not change caching for other JS/CSS or erase existing sessions.
    if(/(?:swapp-quantic-id-site\.(?:js|css)|swapp-quantic-login-keeper\.js)$/.test(staticPath)){
      res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Surrogate-Control','no-store');
      res.setHeader('Pragma','no-cache');
      res.setHeader('Expires','0');
      return;
    }
    // Every UI JS/CSS asset must revalidate on a navigation/reload after a
    // deploy. Express keeps Last-Modified / ETag so unchanged files can use
    // HTTP 304 instead of a full transfer (important for Hostinger bandwidth).
    if(/\.(?:js|css)$/.test(staticPath)){
      res.setHeader('Cache-Control','public,max-age=0,no-cache,must-revalidate');
    }
    // ACTUS is actively iterated: these small files must not leave readers
    // on the old hero while the main HTML has already been deployed.
    if(/(?:^|[\\/])(?:swapp-actus-app\.(?:js|css)|swapp-article-immersive(?:-compat)?\.(?:js|css)|swapp-reader-(?:studio|experience)\.(?:js|css)|swapp-neural-narration\.js)$/.test(staticPath)){
      res.setHeader('Cache-Control','no-store, no-cache, must-revalidate');
    }
  }
};
// SOCIAL write actions use a dedicated origin-pinned, no-cookie bridge.
// Native responsive GIF picker comes first; it needs no login or paid API.
require('./modules/swapp-social-gifs').registerSocialGifs(app);
const {createSocialRouter}=require('./modules/swapp-social-actions');
app.use('/api/swapp/social',authLimiter,createSocialRouter({express,fetchImpl:fetchWithTimeout,isProd:IS_PROD}));

// Complete SOCIAL transport. The browser never contacts QuanticMinds directly.
const {createSocialNativeProxy}=require('./modules/swapp-social-native-proxy');
// Read navigation, search and inbox refreshes are not login attempts.
// Previous shared 60/10-minute limiter blocked ordinary SOCIAL use.
const pulseReadLimiter=rateLimit({windowMs:60*1000,max:120,standardHeaders:true,legacyHeaders:false});
const {createAudioPrivacy}=require('./modules/swapp-social-audio-privacy');
const socialAudioPrivacy=createAudioPrivacy({
  getPool:()=>process.env.SWAPP_SOCIAL_FEATURES==='1'&&socialInteractionsState!=='unavailable'?socialInteractionsPool:null,
  lookupLocalUser:getOryonUserByLogin
});
// Native cutover is opt-in. A missing verified import never creates a blank network.
// Default remains the historical Render proxy until a complete migration is checked.
const SOCIAL_BACKEND_MODE=String(process.env.SWAPP_SOCIAL_BACKEND||'render').trim().toLowerCase();
const SOCIAL_MYSQL_SELECTED=SOCIAL_BACKEND_MODE==='mysql';
const SOCIAL_MIGRATION_FREEZE=process.env.SWAPP_SOCIAL_MIGRATION_FREEZE==='1';
const SOCIAL_MIGRATED_APPROVED=process.env.SWAPP_SOCIAL_MYSQL_MIGRATION_VERIFIED==='1';
const SOCIAL_FRESH_APPROVED=process.env.SWAPP_SOCIAL_FRESH_START_VERIFIED==='1';
// SWAPP identity may still live in Firestore. SOCIAL uses a separate MySQL
// store and authenticates members via SWAPP's existing first-party session.
const SOCIAL_MYSQL_APPROVED=SOCIAL_MIGRATED_APPROVED!==SOCIAL_FRESH_APPROVED;
const {createNativeSocialReadiness}=require('./modules/swapp-social-native-status');
const socialNativeReadiness=createNativeSocialReadiness();
const {bootstrapFreshSocial}=require('./modules/swapp-social-fresh-boot');
let socialFreshBootstrapState='disabled';
if(process.env.SWAPP_SOCIAL_FRESH_AUTO_INIT==='1'){
  // Initialization requires explicit flags; no implicit fresh network creation.
  socialFreshBootstrapState='starting';
  void bootstrapFreshSocial().then(result=>{
    socialFreshBootstrapState=result.state==='created_fresh'?'created':
      result.state==='already_fresh'?'already_present':'disabled';
    socialNativeReadiness.invalidate();
    console.info('[SWAPP SOCIAL] fresh bootstrap:',socialFreshBootstrapState);
  }).catch(error=>{
    const code=String(error?.code||error?.message||'');
    const allowedCodes=new Set([
      'fresh_social_bootstrap_approval_incomplete','social_mysql_url_missing',
      'social_mysql_url_invalid','existing_social_snapshot_unreadable',
      'existing_social_snapshot_invalid','existing_social_snapshot_not_fresh',
      'fresh_social_readback_missing','fresh_social_readback_mismatch',
      'ER_TABLEACCESS_DENIED_ERROR','ER_DBACCESS_DENIED_ERROR','ER_ACCESS_DENIED_ERROR',
      'ER_SPECIFIC_ACCESS_DENIED_ERROR','ER_BAD_DB_ERROR','ER_NO_SUCH_TABLE',
      'ER_DUP_ENTRY','ETIMEDOUT','ECONNREFUSED'
    ]);
    socialFreshBootstrapState=allowedCodes.has(code)?code:'initialization_failed';
    socialNativeReadiness.invalidate();
    console.error('[SWAPP SOCIAL] fresh bootstrap blocked:',socialFreshBootstrapState);
  });
}

const localSocialBridge=SOCIAL_MYSQL_SELECTED?
 require('./modules/swapp-social-local-bridge'):null;
const socialTransport=SOCIAL_MYSQL_SELECTED?
 localSocialBridge.createInProcessPulseFetch():fetchWithTimeout;
const socialUpstreamOrigin=SOCIAL_MYSQL_SELECTED?
 localSocialBridge.INTERNAL_ORIGIN:undefined;
app.get('/api/swapp/social-native/backend-status',async(_req,res)=>{
 res.set('Cache-Control','no-store');
 const mysqlReadiness=await socialNativeReadiness.probe();
 const ready=mysqlReadiness.snapshot_present&&mysqlReadiness.database_reachable&&
   (SOCIAL_FRESH_APPROVED&&mysqlReadiness.snapshot_type==='fresh'||
    SOCIAL_MIGRATED_APPROVED&&mysqlReadiness.snapshot_type==='imported');
 res.json({success:true,mode:SOCIAL_MYSQL_SELECTED?'mysql':'render',
  migration_approved:Boolean(SOCIAL_MIGRATED_APPROVED&&SOCIAL_MYSQL_APPROVED),
  fresh_start_approved:Boolean(SOCIAL_FRESH_APPROVED&&SOCIAL_MYSQL_APPROVED),
  // Separate persistent snapshot verification from one-shot bootstrap permission.
  fresh_bootstrap_authorized:process.env.SWAPP_SOCIAL_FRESH_START_APPROVED==='1',
  fresh_auto_init_requested:process.env.SWAPP_SOCIAL_FRESH_AUTO_INIT==='1',
  fresh_bootstrap_state:socialFreshBootstrapState,
  writes_frozen:SOCIAL_MIGRATION_FREEZE,
  active_backend:SOCIAL_MYSQL_SELECTED&&SOCIAL_MYSQL_APPROVED&&ready?'mysql':
    SOCIAL_MYSQL_SELECTED?'blocked_unverified':'render',
  mysql_configured:Boolean(process.env.SWAPP_SOCIAL_MYSQL_URL||process.env.SWAPP_MYSQL_URL),
  mysql_reachable:mysqlReadiness.database_reachable,
  snapshot_present:mysqlReadiness.snapshot_present,
  snapshot_type:mysqlReadiness.snapshot_type,
  operator_confirmed_migration:Boolean(SOCIAL_MIGRATED_APPROVED&&SOCIAL_MYSQL_APPROVED&&ready)
 });
});
app.use('/api/pulse',async(req,res,next)=>{
 if(SOCIAL_MIGRATION_FREEZE&&req.method!=='GET'){
  res.set('Cache-Control','no-store');
  return res.status(503).json({error:'social_migration_write_frozen'});
 }
 if(SOCIAL_MYSQL_SELECTED){
  const state=await socialNativeReadiness.probe();
  const eligible=SOCIAL_MYSQL_APPROVED&&state.database_reachable&&state.snapshot_present&&
    (SOCIAL_FRESH_APPROVED&&state.snapshot_type==='fresh'||
     SOCIAL_MIGRATED_APPROVED&&state.snapshot_type==='imported');
  if(!eligible){
   res.set('Cache-Control','no-store');
   const reason=!SOCIAL_MYSQL_APPROVED?'fresh_start_approval_missing':
     !state.database_reachable?'mysql_connection_unavailable':
     !state.snapshot_present?
       (socialFreshBootstrapState==='disabled'?'fresh_initialization_not_requested':
        socialFreshBootstrapState==='starting'?'fresh_initialization_in_progress':
        socialFreshBootstrapState==='created'?'mysql_snapshot_not_visible':
        socialFreshBootstrapState==='already_present'?'mysql_snapshot_not_visible':
        socialFreshBootstrapState):
     'snapshot_mode_mismatch';
   return res.status(503).json({error:'social_storage_not_ready',reason});
  }
 }
 return next();
},(req,res,next)=>req.method==='GET'?pulseReadLimiter(req,res,next):authLimiter(req,res,next),
 createSocialNativeProxy(socialTransport,{production:IS_PROD,
  upstreamOrigin:socialUpstreamOrigin,
  restoreLocalSession:restoreOryonSessionFromRememberCookie,
  ssoSecret:String(process.env.SWAPP_SOCIAL_SSO_SECRET||process.env.SWAPP_ACCOUNT_RECOVERY_SECRET||configuredSessionSecret||''),
  lookupLocalUser:getOryonUserByLogin,
  listLocalUsers:()=>readOryonUsers().users,
  recordAudioBlock:async(actor,target)=>{
    await socialAudioPrivacy.block(actor,target);
    // End any active audio call immediately when the block takes effect.
    io.of('/swapp-social-voice').endCallsBetween?.(actor.id,target.id);
  }
}));
// Experimental SOCIAL interactions stay disabled until durable storage is configured.
// Dedicated health metadata avoids confusing "Cannot GET" for a disabled feature.
// Do not expose DB addresses, passwords, or account/session information.
let socialInteractionsState='disabled';
let socialInteractionsReason=null;
let socialInteractionsPool=null;
let socialInteractionsInit=null;
let socialInteractionsHealth={checkedAt:0,payload:null,pending:null};
const safeSocialMysqlError=error=>{
 const code=String(error?.code||'');
 if(code==='ER_NO_SUCH_TABLE')return 'schema_missing';
 if(['ER_TABLEACCESS_DENIED_ERROR','ER_DBACCESS_DENIED_ERROR','ER_SPECIFIC_ACCESS_DENIED_ERROR','ER_ACCESS_DENIED_ERROR'].includes(code))return 'mysql_permissions_insufficient';
 if(code==='ER_ACCESS_DENIED_ERROR')return 'mysql_access_denied';
 if(code==='ER_BAD_DB_ERROR')return 'mysql_database_missing';
 if(code==='ENOTFOUND'||code==='EAI_AGAIN')return 'mysql_host_unreachable';
 if(code==='ECONNREFUSED'||code==='ETIMEDOUT'||code==='PROTOCOL_CONNECTION_LOST')return 'mysql_unreachable';
 return 'mysql_connection_failed';
};
// Public, non-sensitive release marker for diagnosing stale Hostinger deployments.
app.get('/api/swapp/social/release',(_req,res)=>{
 res.set('Cache-Control','no-store');
 return res.json({product:'SWAPP SOCIAL',release:'social-canonical-timeline-20261020',session:'swapp',features:{nativeFeed:true,mysqlInteractions:process.env.SWAPP_SOCIAL_FEATURES==='1',voiceSignaling:true,voiceNotes:process.env.SWAPP_SOCIAL_FEATURES==='1',privateCalls:process.env.SWAPP_SOCIAL_FEATURES==='1',visibleVoiceNavigation:true,accountGameLibrary:process.env.SWAPP_SOCIAL_FEATURES==='1',wishlistAndDiscoveryPoints:process.env.SWAPP_SOCIAL_FEATURES==='1',personalInviteChannels:process.env.SWAPP_SOCIAL_FEATURES==='1'}});
});
app.get('/api/swapp/interactions/status',async(_req,res)=>{
 res.set('Cache-Control','no-store');
 const enabled=process.env.SWAPP_SOCIAL_FEATURES==='1';
 if(socialInteractionsInit)await socialInteractionsInit;
 if(socialInteractionsState==='unavailable'&&socialInteractionsReason)return res.json({enabled,state:'unavailable',reason:socialInteractionsReason});
 if(!enabled||!socialInteractionsPool)
  return res.json({enabled,state:socialInteractionsState,...(socialInteractionsReason?{reason:socialInteractionsReason}:{})});
 // Cached public probe: never disclose credentials, hostname, SQL or raw errors.
 const now=Date.now();
 if(!socialInteractionsHealth.payload||now-socialInteractionsHealth.checkedAt>30000){
  if(!socialInteractionsHealth.pending){
   socialInteractionsHealth.pending=(async()=>{
    try{
     const checks=[
      'SELECT id FROM swapp_social_matches LIMIT 0',
      'SELECT id FROM swapp_social_polls LIMIT 0',
      'SELECT poll_id FROM swapp_social_votes LIMIT 0',
      'SELECT id FROM swapp_social_rooms LIMIT 0',
      'SELECT id FROM swapp_social_room_messages LIMIT 0',
      'SELECT user_id FROM swapp_social_passports LIMIT 0',
      'SELECT user_id FROM swapp_social_game_follows LIMIT 0',
      'SELECT user_id FROM swapp_social_game_wishlist LIMIT 0',
      'SELECT user_id FROM swapp_social_reward_accounts LIMIT 0',
      'SELECT user_id FROM swapp_social_reward_ledger LIMIT 0',
      'SELECT room_id FROM swapp_social_private_rooms LIMIT 0',
      'SELECT room_id FROM swapp_social_private_members LIMIT 0'
     ];
     await Promise.all(checks.map(sql=>socialInteractionsPool.execute(sql)));
     socialInteractionsHealth.payload={enabled:true,state:'database_read_ready'};
    }catch(error){
     socialInteractionsHealth.payload={enabled:true,state:'unavailable',reason:safeSocialMysqlError(error)};
    }finally{
     socialInteractionsHealth.checkedAt=Date.now();
     socialInteractionsHealth.pending=null;
    }
   })();
  }
  await socialInteractionsHealth.pending;
 }
 return res.json(socialInteractionsHealth.payload);
});
if(process.env.SWAPP_SOCIAL_FEATURES==='1'){
 // An optional feature must not stop the main SWAPP site from starting.
 try{
  const {createSocialMysqlInteractions}=require('./modules/swapp-social-mysql');
  const dbUrl=process.env.SWAPP_MYSQL_URL||process.env.DATABASE_URL;
  if(!dbUrl)throw new Error('missing_social_mysql_url');
  let parsed;
  try{parsed=new URL(dbUrl)}catch{throw new Error('invalid_social_mysql_url')}
  if(parsed.protocol!=='mysql:'||!parsed.hostname||!parsed.username||!parsed.pathname||parsed.pathname==='/')
   throw new Error('invalid_social_mysql_url');
  if(['host','hostname','your-host','localhost.example'].includes(parsed.hostname.toLowerCase()))
   throw new Error('placeholder_social_mysql_host');
  const mysql=require('mysql2/promise');
  const socialDbPool=mysql.createPool({uri:dbUrl,connectionLimit:5,waitForConnections:true,queueLimit:50,connectTimeout:5000,enableKeepAlive:true});
  socialInteractionsPool=socialDbPool;
  const {ensureSocialMysqlSchema}=require('./modules/swapp-social-mysql-schema');
  socialInteractionsState='initializing';
  socialInteractionsInit=ensureSocialMysqlSchema(socialDbPool).then(()=>{
   socialInteractionsState='configured_not_verified';
   socialInteractionsReason=null;
   socialInteractionsHealth.payload=null;
  }).catch(error=>{
   socialInteractionsState='unavailable';
   socialInteractionsReason=error?.code==='ENOENT'?'schema_migration_file_missing':
    error?.message==='social_schema_invalid'?'schema_migration_invalid':safeSocialMysqlError(error);
   console.error('[SWAPP SOCIAL] Schema initialization:',socialInteractionsReason);
  });
  // Polling the chat every 5 seconds must not exhaust the 60/10-minute login limiter.
  // Preserve the tighter auth limiter for all SOCIAL write operations.
  const socialReadLimiter=rateLimit({windowMs:60*1000,max:180,standardHeaders:true,legacyHeaders:false});
  const {createSocialNextRouter}=require('./modules/swapp-social-next');
  app.use('/api/swapp/interactions',async(_req,res,next)=>{
   await socialInteractionsInit;
   if(socialInteractionsState==='unavailable')
    return res.status(503).json({error:'social_storage_unavailable',reason:socialInteractionsReason});
   next();
  },(req,res,next)=>req.method==='GET'?socialReadLimiter(req,res,next):authLimiter(req,res,next),
   createSocialNextRouter({express,restoreSession:restoreOryonSessionFromRememberCookie,pool:socialDbPool,
    resolveIndexedGame:slug=>require('./modules/swapp-seo').verifiedIndexedGame(slug)}),
   createSocialMysqlInteractions({express,restoreSession:restoreOryonSessionFromRememberCookie,pool:socialDbPool,inviteSecret:oauthSigningSecret}));
 }catch(error){
  socialInteractionsState='unavailable';
  socialInteractionsPool=null;
  const reason=String(error?.message||'');
  socialInteractionsReason=reason==='missing_social_mysql_url'?'mysql_url_missing':
   reason==='placeholder_social_mysql_host'?'mysql_host_placeholder':
   reason==='invalid_social_mysql_url'?'mysql_url_invalid':
   error?.code==='MODULE_NOT_FOUND'?'mysql_driver_missing':'initialization_failed';
  // Never log raw configuration strings, database URLs or passwords.
  console.error('[SWAPP SOCIAL] Initialization:',socialInteractionsReason);
  app.use('/api/swapp/interactions',(_req,res)=>res.status(503).json({error:'social_storage_unavailable',reason:socialInteractionsReason}));
 }
}else{
 app.use('/api/swapp/interactions',(_req,res)=>res.status(503).json({error:'social_features_disabled'}));
}
// SWAPP TV discussion is one permanent public room in existing SOCIAL MySQL.
const SWAPP_TV_ROOM_ID='00000000-0000-4000-8000-0000000000a7';
let swappTvChatRoomReady=false;
async function swappTvChatDb(){
 await socialInteractionsInit;
 if(socialInteractionsState==='unavailable'||!socialInteractionsPool)throw Error('social_storage_unavailable');
 if(!swappTvChatRoomReady){
  await socialInteractionsPool.query('INSERT IGNORE INTO swapp_social_rooms (id,owner_id,name,game,created_at) VALUES (?,?,?,?,?)',
   [SWAPP_TV_ROOM_ID,'swapp-tv-system','SWAPP TV','SWAPP TV',Date.now()]);
  swappTvChatRoomReady=true;
 }
 return socialInteractionsPool;
}
const tvChatReadLimiter=rateLimit({windowMs:60000,max:90,standardHeaders:true,legacyHeaders:false});
const tvChatWriteLimiter=rateLimit({windowMs:60000,max:15,standardHeaders:true,legacyHeaders:false});
app.get('/api/swapp-tv/chat',tvChatReadLimiter,async(_req,res)=>{
 res.set('Cache-Control','no-store');
 try{
  const db=await swappTvChatDb();
  const [rows]=await db.query('SELECT id,handle,body,created_at FROM swapp_social_room_messages WHERE room_id=? ORDER BY created_at DESC LIMIT 80',[SWAPP_TV_ROOM_ID]);
  res.json({messages:rows.reverse().map(m=>({id:m.id,handle:m.handle,body:m.body,createdAt:Number(m.created_at)}))});
 }catch(_){res.status(503).json({error:'social_storage_unavailable'})}
});
app.post('/api/swapp-tv/chat',tvChatWriteLimiter,async(req,res)=>{
 res.set('Cache-Control','no-store');
 const allowed=['https://swapp.tv','https://www.swapp.tv'];
 if(process.env.NODE_ENV!=='production')allowed.push('http://localhost:3000','http://127.0.0.1:3000');
 if(!allowed.includes(String(req.headers.origin||'')))return res.status(403).json({error:'social_origin_required'});
 let restored;
 try{restored=await restoreOryonSessionFromRememberCookie(req,res)}
 catch{return res.status(503).json({error:'swapp_session_unavailable'})}
 const user=req.session?.oryonUser?.id?req.session.oryonUser:restored;
 if(!user?.id||!user?.login)return res.status(401).json({error:'swapp_account_required'});
 const body=String(req.body?.body||'').trim();
 if(!body||body.length>160||[...body].some(c=>c.charCodeAt(0)<32))
  return res.status(400).json({error:'invalid_message'});
 try{
  const db=await swappTvChatDb(),now=Date.now();
  const [recent]=await db.query('SELECT id FROM swapp_social_room_messages WHERE room_id=? AND user_id=? AND created_at>? LIMIT 1',
   [SWAPP_TV_ROOM_ID,String(user.id),now-1600]);
  if(recent.length)return res.status(429).json({error:'rate_limited'});
  const message={id:crypto.randomUUID(),handle:String(user.login).slice(0,40),body,createdAt:now};
  await db.query('INSERT INTO swapp_social_room_messages (id,room_id,user_id,handle,body,created_at) VALUES (?,?,?,?,?,?)',
   [message.id,SWAPP_TV_ROOM_ID,String(user.id).slice(0,80),message.handle,message.body,now]);
  res.status(201).json({message});
 }catch(_){res.status(503).json({error:'social_storage_unavailable'})}
});

// Opt-in Fair Discovery pilot: verified card signals, no visitor identifiers.
// Reuse the existing Hostinger MySQL pool, never create a second connection pool.
const fairMetrics=require('./modules/swapp-fair-metrics').createFairMetrics({
 getPool:()=>socialInteractionsState!=='unavailable'?socialInteractionsPool:null,
 isEnabled:()=>process.env.SWAPP_FAIR_METRICS_ENABLED==='1'&&process.env.SWAPP_SOCIAL_FEATURES==='1',
 // An explicit persistent signing key is required; never issue reusable tokens
 // with the temporary development session secret.
 secret:configuredSessionSecret
});
// First-party candidate opportunities are distinct from opt-in observed cards.
// Buffered public-creator aggregates; no visitor identity, no database work in the response path.
const fairOffers=require('./modules/swapp-fair-offers').createFairOffers({
 getPool:()=>socialInteractionsState!=='unavailable'?socialInteractionsPool:null,
 isEnabled:()=>fairMetrics.enabled(),verify:fairMetrics.verify
});
const fairMetricsLimiter=rateLimit({windowMs:60*1000,max:12,standardHeaders:false,legacyHeaders:false});
app.get('/api/discovery/fair-summary',async(_req,res)=>{
 res.set('Cache-Control','no-store');
 try{return res.json(await fairMetrics.summary())}
 catch{return res.status(503).json({enabled:fairMetrics.enabled(),sample:'unavailable'})}
});
app.post('/api/discovery/fair-event',fairMetricsLimiter,async(req,res)=>{
 res.set('Cache-Control','no-store');
 if(!fairMetrics.enabled())return res.status(503).json({ok:false,error:'metrics_disabled'});
 const origin=String(req.get('origin')||'');
 const approved=['https://swapp.tv','https://www.swapp.tv'];
 if(!IS_PROD)approved.push('http://localhost:3000','http://127.0.0.1:3000');
 if(!approved.includes(origin))return res.status(403).json({ok:false,error:'origin_denied'});
 try{
  const result=await fairMetrics.record(req.body?.proof,req.body?.event);
  return res.status(result.status).json({ok:result.ok});
 }catch{return res.status(503).json({ok:false,error:'metrics_unavailable'})}
});
// Short private voice notes use the same SWAPP/MySQL identities and storage.
// Audio content is never served by the static asset server.
const {createDirectAudioRouter}=require('./modules/swapp-social-direct-audio');
app.use('/api/swapp/direct-audio',(req,res,next)=>req.method==='GET'?pulseReadLimiter(req,res,next):authLimiter(req,res,next),
  createDirectAudioRouter({express,
    restoreSession:restoreOryonSessionFromRememberCookie,
    getPool:()=>process.env.SWAPP_SOCIAL_FEATURES==='1'&&socialInteractionsState!=='unavailable'?socialInteractionsPool:null,
    lookupLocalUser:getOryonUserByLogin,
    isAllowedPair:socialAudioPrivacy.allowed
  }));
// Social client changes must propagate rapidly; its ES imports do not carry cache query tags.
app.use('/assets/swapp-social-native', express.static(path.join(__dirname, 'assets/swapp-social-native'), {...staticOptions,maxAge:0,setHeaders(res,file){staticOptions.setHeaders(res,file);res.setHeader('Cache-Control','no-store')}}));
// First-party HLS player engine, pinned in package-lock.json. This path
// resolves only into the installed, audited npm package; it never redirects
// a viewer to jsDelivr, unpkg, or another third-party CDN.
const SWAPP_HLS_LOCAL_DIST=path.join(__dirname,'node_modules','hls.js','dist','hls.min.js');
app.get('/assets/hls.min.js',(_req,res)=>{
 res.set('X-Content-Type-Options','nosniff');
 res.set('Cache-Control','public,max-age=3600');
 if(!fs.existsSync(SWAPP_HLS_LOCAL_DIST)){
  res.set('Cache-Control','no-store');
  return res.status(503).type('text').send('SWAPP HLS engine is not installed');
 }
 return res.type('application/javascript').sendFile(SWAPP_HLS_LOCAL_DIST);
});
// Small first-party executable to add SWAPP as an OBS HLS stream service.
// Route must precede static assets (fallthrough=false); no third-party download.
try{require('./modules/swapp-obs-installer-download').registerObsInstallerDownload(app)}
catch(error){console.error('[SWAPP OBS INSTALLER] unavailable:',String(error?.message||'error'))}
app.use('/assets', express.static(path.join(__dirname, 'assets'), staticOptions));
function sendPublicFile(res, file, type){
  const full = path.join(__dirname, file);
  if(!fs.existsSync(full)) return res.status(404).send('Not found');
  if(type) res.type(type);
  return res.sendFile(full);
}

function swappUiFilePath(){
  const rawCandidates = [
    process.env.UI_FILE,
    'index.html',
    'NicheOptimizer.html',
    'NicheOptimizer_v56.html'
  ].filter(Boolean);
  const candidates = rawCandidates
    .map(String)
    .map(f => f.trim())
    .filter(f => /\.html?$/i.test(f));
  const found = candidates.find(f => fs.existsSync(path.join(__dirname, f)));
  return found ? path.join(__dirname, found) : null;
}
const refreshQuanticLoginAssetVersions=require('./modules/swapp-quantic-login-cache').makeQuanticLoginCacheVersioner();
function sendSwappUi(res,{editorialHighlights=[]}={}){
  const found = swappUiFilePath();
  if (!found) return res.status(500).send('UI introuvable sur le serveur.');
  // Route-specific metadata makes SWAPP shareable and indexable without
  // a JavaScript crawler, and keeps account/admin routes out of search.
  try {
    const html=refreshQuanticLoginAssetVersions(fs.readFileSync(found,'utf8'));
    const seo=require('./modules/swapp-seo').injectSpaMetadata(html,res.req?.path||'/');
    // Render the SAME navigation as the native catalogue/editorial shell
    // before any client JS executes. No empty-header flash or route jump.
    const integrated=require('./modules/swapp-catalogue-spa').renderIntoSpa(seo);
    let output=require('./modules/swapp-page-shell').hydrateSpaNavigation(integrated,res.req?.path||'/');
    if(res.req?.path==='/actus'&&editorialHighlights.length){
      output=require('./modules/swapp-seo').injectEditorialTeasers(output,editorialHighlights);
    }
    res.set('Cache-Control','no-store');
    return res.type('html').send(output);
  }catch(error){
    console.warn('[SWAPP SEO] HTML metadata fallback:',error?.message);
    // Preserve a stable first-paint menu even when SEO metadata fails.
    try{
      const html=require('./modules/swapp-page-shell').hydrateSpaNavigation(
        require('./modules/swapp-catalogue-spa').renderIntoSpa(refreshQuanticLoginAssetVersions(fs.readFileSync(found,'utf8'))),res.req?.path||'/');
      res.set('Cache-Control','no-store');
      return res.type('html').send(html);
    }catch(error){
      console.error('[SWAPP SPA] Shared catalogue renderer unavailable:',String(error?.message||error).slice(0,180));
      return res.status(503).type('text/plain').send('SWAPP est temporairement indisponible.');
    }
  }
}
async function sendSwappPublicChannelUi(req, res, login){
  const found = swappUiFilePath();
  if (!found) return res.status(500).send('UI introuvable sur le serveur.');
  try{
    const clean = normalizeOryonLogin(login);
    // Reuse the already loaded creator cache; do not query the database per crawler.
    try{await ORYON_USERS_READY}catch(_){}
    const creator=getOryonUserByLogin(clean);
    let html = refreshQuanticLoginAssetVersions(fs.readFileSync(found, 'utf8'));
    // SWAPP TV embeds first-party channels; the video surface must fill the
    // player rather than nesting an entire website in the theatre screen.
    // Only permit same-origin frames on the opt-in TV embed route.
    if(req.query?.swapp_tv_embed==='1'){
      res.setHeader('X-Frame-Options','SAMEORIGIN');
      const embedStyle=`<style>
html.swapp-tv-embed,html.swapp-tv-embed body{margin:0!important;overflow:hidden!important;background:#030508!important}
html.swapp-tv-embed #channel{display:block!important;position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;margin:0!important;padding:0!important;overflow:hidden!important;z-index:1000}
html.swapp-tv-embed #channel .oryonMainPlayer,html.swapp-tv-embed #channel .premiumPlayer{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;min-height:100vh!important;max-width:none!important;z-index:1001!important;background:#030508!important}
html.swapp-tv-embed #channel .oryonMainPlayer video,html.swapp-tv-embed #channel .premiumPlayer video{object-fit:contain!important;width:100%!important;height:100%!important}
html.swapp-tv-embed #channel .twitchChat,html.swapp-tv-embed #channel .channelChat{display:none!important}
</style><script>document.documentElement.classList.add('swapp-tv-embed');</script>`;
      html=html.replace('</head>',embedStyle+'</head>');
    }
    const poster=swappDirectRelay.posterForLogin(clean);
    const clip=swappDirectRelay.clipForLogin(clean);
    const isPublic=!!creator&&creator.channel_public!==false;
    const isLive=isPublic&&(isOryonLiveSignalFresh(creator)||!!poster||!!clip);
    html=require('./modules/swapp-seo').injectCreatorMetadata(html,
      isPublic?creator:null,clean,{
        live:isLive,
        posterUrl:isLive&&poster?'https://swapp.tv'+poster.url+'?v='+Math.floor(poster.updatedAt/25000):'',
        clipUrl:isLive&&clip?'https://swapp.tv'+clip.url+'?v='+Math.floor(clip.updatedAt/90000):''
      });
    const inject = `<script>window.__SWAPP_INITIAL_PUBLIC_CHANNEL__=${JSON.stringify(clean)};window.__SWAPP_PUBLIC_CHANNEL_URL_LOCK__='/${clean}';try{if(location.pathname!=='/${clean}')history.replaceState({swappPublicChannel:true},'',('/${clean}')+(location.search||'')+(location.hash||''));}catch(_){}</script>`;
    if(html.includes('<script src="/index_script.js"></script>')) html = html.replace('<script src="/index_script.js"></script>', inject + '\n<script src="/index_script.js"></script>');
    else html = html.replace('</body>', inject + '\n</body>');
    res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');
    res.type('html');
    return res.send(require('./modules/swapp-page-shell').hydrateSpaNavigation(html,req.path));
  }catch(e){
    console.error('[PUBLIC_CHANNEL_UI]', e && e.stack ? e.stack : e);
    return sendSwappUi(res);
  }
}
// Additional discovery areas keep the same navigation and SWAPP visual system.
const swappHubs=require('./modules/swapp-hubs');
const swappProgram=require('./modules/swapp-program');
const SWAPP_TV_QUEUE_ENABLED=process.env.SWAPP_TV_QUEUE_ENABLED==='1';
const swappTvQueue=require('./modules/swapp-tv-queue').createTvQueue({getPool:()=>spotlightPool()});
const SWAPP_TV_DIRECTOR_ENABLED=SWAPP_TV_QUEUE_ENABLED&&process.env.SWAPP_TV_DIRECTOR_ENABLED==='1';
const swappTvDirector=require('./modules/swapp-tv-director').createDirector({
 getPool:()=>spotlightPool(),
 verifyLive:async candidate=>{
  if(!TWITCH_CLIENT_ID||!TWITCH_CLIENT_SECRET)return false;
  const login=String(candidate.twitch_login||'');
  if(!/^[a-z0-9_]{3,25}$/.test(login))return false;
  const gameName=String(candidate.game_name||'');
  const gameId=await twitchCategoryIdByName(gameName);
  if(!gameId)return false;
  const stream=await twitchAPI('streams?user_login='+encodeURIComponent(login)+'&first=1');
  const live=stream?.data?.[0];
  return Boolean(live&&String(live.user_login||'').toLowerCase()===login&&String(live.game_id)===String(gameId));
 }
});
if(SWAPP_TV_DIRECTOR_ENABLED){
 let ticking=false;
 const tick=async()=>{
  if(ticking)return;
  ticking=true;
  try{await swappTvDirector.advance()}
  catch(e){console.warn('[SWAPP TV] Director unavailable:',String(e.message||e).slice(0,120))}
  finally{ticking=false}
 };
 // Only started by deliberate Hostinger feature flags; no paid scheduler or VPS.
 const heartbeat=setInterval(tick,15000);
 if(typeof heartbeat.unref==='function')heartbeat.unref();
}

app.get('/api/swapp-tv/queue/status',async(_req,res)=>{
 res.set('Cache-Control','no-store');
 const accounts_mysql=SWAPP_MYSQL_ACCOUNTS&&swappMysqlAccountsReady;
 if(!SWAPP_TV_QUEUE_ENABLED)return res.json({
  enabled:false,director_enabled:false,accounts_mysql,
  reason:'tv_queue_disabled',on_air:null,waiting:[]
 });
 // A prematurely enabled Hostinger flag must never suggest bookings can run.
 if(!accounts_mysql)return res.json({
  enabled:false,director_enabled:false,accounts_mysql:false,
  reason:'accounts_mysql_required',on_air:null,waiting:[]
 });
 try{
  res.json({enabled:true,director_enabled:SWAPP_TV_DIRECTOR_ENABLED,
   accounts_mysql:true,...await swappTvQueue.state()});
 }catch(_){
  res.status(503).json({enabled:false,director_enabled:false,accounts_mysql:true,
   reason:'tv_queue_storage_unavailable',on_air:null,waiting:[]});
 }
});
app.post('/api/swapp-tv/queue',mutationLimiter,async(req,res)=>{
 res.set('Cache-Control','no-store');
 if(!SWAPP_TV_QUEUE_ENABLED)return res.status(503).json({error:'tv_queue_not_enabled'});
 try{
  spotlightWriteAllowed(req);
  const user=await spotlightAuthorized(req,res,{tv:true});
  const game=String(req.body?.game||'').trim();
  require('./modules/swapp-spotlight').validateGame(game);
  await spotlightPublishedGame(game);
  const twitchGameId=await twitchCategoryIdByName(game);
  if(!twitchGameId)throw spotlightError('game_not_found_on_twitch',422);
  res.status(201).json({success:true,...await swappTvQueue.enter(user,game)});
 }catch(e){spotlightHandleError(e,res,req)}
});
app.delete('/api/swapp-tv/queue',mutationLimiter,async(req,res)=>{
 res.set('Cache-Control','no-store');
 if(!SWAPP_TV_QUEUE_ENABLED)return res.status(503).json({error:'tv_queue_not_enabled'});
 try{spotlightWriteAllowed(req);const user=await spotlightAuthorized(req,res,{tv:true});res.json({success:true,...await swappTvQueue.leave(user)})}
 catch(e){spotlightHandleError(e,res,req)}
});

app.get('/agenda',(req,res)=>{res.set('Cache-Control','no-store');return res.redirect(308,'/tv/programme'+(req.originalUrl?.includes('?')?req.originalUrl.slice(req.originalUrl.indexOf('?')):''));});
app.get('/tv/programme',(_req,res)=>{res.set('Cache-Control','no-store');return res.type('html').send(swappProgram.page('agenda'))});
// Independence is a first-party, authenticated export: no follower PII, no
// credential material, and no reliance on a third-party platform or API.
app.get('/independance',(_req,res)=>{
 res.set('Cache-Control','private, no-store');
 return res.type('html').send(require('./modules/swapp-independence').page());
});
app.get('/api/oryon/independence/export',async(req,res)=>{
 res.set('Cache-Control','private, no-store, max-age=0');
 res.set('Pragma','no-cache');
 res.set('X-Content-Type-Options','nosniff');
 res.set('Referrer-Policy','no-referrer');
 if(String(req.headers['sec-fetch-site']||'')==='cross-site')
  return res.status(403).json({success:false,error:'same_origin_required'});
 try{
  // The user can only download their own state; never select a target from
  // query params or request body, never include credentials or follower PII.
  if(!req.session?.oryonUser?.id)await restoreOryonSessionFromRememberCookie(req,res);
  const ownerId=req.session?.oryonUser?.id;
  if(!ownerId)return res.status(401).json({success:false,error:'swapp_account_required'});
  await ORYON_USERS_READY;
  const user=(readOryonUsers().users||[]).find(u=>u.id===ownerId);
  if(!user)return res.status(401).json({success:false,error:'swapp_account_required'});
  const independent=require('./modules/swapp-independence');
  const login=String(user.login).replace(/[^a-z0-9_-]/g,'').slice(0,40);
  const format=String(req.query?.format||'json').toLowerCase();
  if(format==='csv'){
   const csv=independent.followingCsv(user);
   res.set('Content-Disposition','attachment; filename="swapp-'+login+'-abonnements.csv"');
   return res.type('text/csv; charset=utf-8').send(csv);
  }
  if(format!=='json')return res.status(400).json({success:false,error:'export_format_unsupported'});
  const data=independent.buildArchive(user);
  res.set('Content-Disposition','attachment; filename="swapp-'+login+'-independance.json"');
  return res.type('json').send(JSON.stringify(data,null,2));
 }catch(error){
  console.warn('[SWAPP INDEPENDENCE] export unavailable:',String(error?.name||'error'));
  return res.status(503).json({success:false,error:'swapp_export_unavailable'});
 }
});
// SWAPP ON AIR — real audio only, from human-approved editorial releases.
// A missing MP3, unapproved take, or invalid manifest never produces a fake player.
const swappOnAir=require('./modules/swapp-on-air');

const swappPodcastStudio=require('./modules/swapp-on-air-studio').makeStudio();
function swappPodcastAdmin(req,res){
 if(!isOryonAdmin(req)){
  res.set('Cache-Control','no-store');
  res.status(403).json({success:false,error:'unauthorized'});
  return false;
 }
 return true;
}
function swappPodcastWrite(req,res){
 if(!swappPodcastAdmin(req,res))return false;
 const origin=String(req.get('origin')||'');
 const allowed=['https://swapp.tv','https://www.swapp.tv'];
 if(!IS_PROD)allowed.push('http://localhost:3000','http://127.0.0.1:3000');
 if(!allowed.includes(origin)||req.get('X-SWAPP-ON-AIR-ACTION')!=='publish'){
  res.status(403).json({success:false,error:'forbidden_origin'});
  return false;
 }
 return true;
}
function swappPodcastFailure(error,res){
 const code=String(error?.message||'publication_failed').slice(0,80);
 const known=/^(invalid_slug|audio_size_invalid|audio_invalid_id3|audio_invalid_frames|audio_not_mp3|audio_duration_invalid|audio_codec_or_duration_invalid|ffprobe_unavailable|invalid_editorial_metadata|approval_required|sources_required|invalid_source|invalid_article|invalid_upload|upload_missing|episode_exists|publication_busy|index_corrupt|storage_dir_absolute_required)$/;
 res.status(Number.isInteger(error?.status)?error.status:503)
  .json({success:false,error:known.test(code)?code:'storage_unavailable'});
}
// ON AIR MP3s are private files on the host, readable only after editorial
// approval. Express sendFile supports HTTP Range and native seeking.
app.get('/api/on-air/audio/:slug.mp3',(req,res)=>{
 res.set('X-Content-Type-Options','nosniff');
 const slug=String(req.params.slug||'');
 if(!swappOnAir.SLUG.test(slug)||slug.length<7||slug.length>85)
  return res.status(404).end();
 const entry=swappOnAir.publicEpisodes().find(e=>e.slug===slug&&
  e.audioUrl==='/api/on-air/audio/'+slug+'.mp3');
 if(!entry)return res.status(404).end();
 res.set('Cache-Control','public, max-age=600');
 return res.type('audio/mpeg').sendFile(swappPodcastStudio.mp3Path(slug),
  {acceptRanges:true,dotfiles:'deny'},error=>{
   if(error&&!res.headersSent)res.status(error.status||404).end();
  });
});
app.get('/api/on-air/studio/status',authLimiter,(req,res)=>{
 res.set('Cache-Control','private, no-store');
 if(!swappPodcastAdmin(req,res))return;
 try{
  const dir=swappPodcastStudio.ensure();
  fs.accessSync(dir,fs.constants.R_OK|fs.constants.W_OK);
  const configured=Boolean(String(process.env.SWAPP_ON_AIR_STORAGE_DIR||'').trim());
  return res.json({success:true,ready:true,persistent_directory_configured:configured,
   published:swappOnAir.publicEpisodes().length});
 }catch(_){
  return res.status(503).json({success:false,ready:false,error:'storage_unavailable'});
 }
});
app.get('/on-air/studio',(req,res)=>{
 res.set('Cache-Control','private, no-store');
 if(!isOryonAdmin(req))return res.status(403).type('text').send('Studio ON AIR réservé à l’administrateur SWAPP.');
 return res.type('html').send(require('./modules/swapp-on-air-studio-page').page());
});
// Stream raw MPEG directly to disk: no 24MB Base64 JSON and no RAM copy.
app.post('/api/on-air/studio/upload/:slug',mutationLimiter,async(req,res)=>{
 res.set('Cache-Control','no-store');
 if(!swappPodcastWrite(req,res))return;
 if(!req.is('audio/mpeg'))return res.status(415).json({success:false,error:'invalid_audio_type'});
 const raw=req.get('content-length'),length=raw?Number(raw):undefined;
 try{
  const result=await swappPodcastStudio.upload(String(req.params.slug||''),req,{length});
  return res.status(201).json(result);
 }catch(e){return swappPodcastFailure(e,res)}
});
app.post('/api/on-air/studio/publish',mutationLimiter,async(req,res)=>{
 res.set('Cache-Control','no-store');
 if(!swappPodcastWrite(req,res))return;
 try{
  const result=await swappPodcastStudio.publish(req.body);
  return res.status(201).json(result);
 }catch(e){return swappPodcastFailure(e,res)}
});

app.get('/api/on-air/episodes',(_req,res)=>{
 res.set('Cache-Control','no-store');
 return res.json({success:true,series:'SWAPP ON AIR',episodes:swappOnAir.publicEpisodes()});
});
app.get('/on-air',(req,res)=>{
 res.set('Cache-Control','no-store');
 return res.type('html').send(swappOnAir.home(undefined,{canManage:isOryonAdmin(req)}));
});
app.get('/on-air/feed.xml',(_req,res)=>{
 res.set('Cache-Control','public, max-age=300');
 res.set('X-Content-Type-Options','nosniff');
 return res.type('application/rss+xml').send(swappOnAir.feedXml());
});
app.get('/on-air/:slug',(req,res)=>{
 res.set('Cache-Control','no-store');
 if(!swappOnAir.SLUG.test(String(req.params.slug||''))||String(req.params.slug).length>85)
  return res.status(404).type('text').send('Épisode introuvable');
 const page=swappOnAir.episodePage(req.params.slug);
 return page?res.type('html').send(page):res.status(404).type('text').send('Épisode indisponible');
});
app.get('/tv',(_req,res)=>{res.set('Cache-Control','no-store');return res.type('html').send(swappProgram.page('tv'))});
app.get('/marathon',(_req,res)=>{
 res.set('Cache-Control','no-store');
 return res.type('html').send(require('./modules/swapp-collective').page('marathon'));
});
app.get('/ascension',(_req,res)=>{
 res.set('Cache-Control','private, no-store');
 return res.type('html').send(require('./modules/swapp-collective').page('ascension'));
});
app.get('/portail',(_req,res)=>{
 res.set('Cache-Control','no-store');
 res.set('X-Content-Type-Options','nosniff');
 return res.type('html').send(require('./modules/swapp-portail').page());
});
app.get('/communaute',(req,res)=>{res.set('Cache-Control','no-store');return res.redirect(308,'/social'+(req.originalUrl.includes('?')?req.originalUrl.slice(req.originalUrl.indexOf('?')):''));});
app.get('/social',(_req,res)=>{res.set('Cache-Control','no-store');res.type('html').send(swappHubs.community())});
app.get('/bandes-annonces',async(_req,res)=>{
 res.set('Cache-Control','no-store');
 let videos=[];
 if(newsUseMysql||firestoreOk){
  try{
   const snapshot=await newsStorage.collection('swapp_news_articles').where('status','==','published').limit(80).get();
   videos=snapshot.docs.map(doc=>doc.data())
    .filter(x=>['trailer','video'].includes(x.contentType))
    .sort((a,b)=>String(b.publishedAt||'').localeCompare(String(a.publishedAt||'')));
  }catch(error){console.warn('[SWAPP VIDEOS] Studio videos temporarily unavailable:',error?.message)}
 }
 return res.type('html').send(swappHubs.trailers(videos));
});
// One storefront, one existing identity. Admin writes reuse the news-editor
// session role + same-origin anti-CSRF guard; never grant rights by username alone.
const {createCatalogStore}=require('./modules/swapp-shop-catalog');
const {createShopRouter}=require('./modules/swapp-shop-router');
const {makeNewsEditorGuard:makeShopEditorGuard}=require('./modules/swapp-news/editor-auth');
const swappShopStore=createCatalogStore({firestore:firestoreOk?db:null});
const shopEditorOrigins=['https://swapp.tv','https://www.swapp.tv',
 safeOrigin(process.env.APP_BASE_URL),safeOrigin(process.env.PUBLIC_APP_URL)].filter(Boolean);
const shopEditorGuard=makeShopEditorGuard({
 isSessionAdmin:req=>isOryonAdmin(req)||isAdminTwitchUser(req.session?.twitchUser),
 adminKey:getSwappAdminKey(),isProduction:IS_PROD,allowedOrigins:shopEditorOrigins
});
app.use(['/boutique/admin','/api/editor/boutique'],async(req,res,next)=>{
 try{await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false})}
 catch(error){console.warn('[SWAPP SHOP] Session restore unavailable:',error?.message)}
 next();
});
app.use(createShopRouter({express,store:swappShopStore,requireEditor:shopEditorGuard,
 shop:swappHubs.shop,shopProduct:swappHubs.shopProduct,shopAdmin:swappHubs.shopAdmin}));
// Same pinned SWAPP administrator session as the Boutique: read-only Fair Discovery.
require('./modules/swapp-fair-admin').registerFairAdmin({
 app,guard:shopEditorGuard,restoreSession:restoreOryonSessionFromRememberCookie,
 fairMetrics,fairOffers,getPool:()=>socialInteractionsState!=='unavailable'?socialInteractionsPool:null
});

const SWAPP_CLEAN_VIEW_PATHS = new Set(['/actus','/decouvrir','/discover','/categories','/compte','/connexion','/settings','/chaine','/channel','/gestionnaire','/manager','/dashboard','/studio','/admin','/reset-password']);
const SWAPP_RESERVED_ROOT_PATHS = new Set(['index_script.js','favicon.ico','pricing','dream','twitch_auth_start','twitch_auth_callback','twitch_user_status','twitch_logout','firebase_status','followed_streams','get_default_stream','boost_queue','stream_info','cycle_stream','stream_boost','scan_target','critique_ia','start_raid','analyze_schedule','api','assets','explorer','actus','tech','technologies','gaming','ai','robotics','future','live-news','jeux','communaute','bandes-annonces','boutique','reset-password','contact','moderation','mentions-legales','confidentialite','cgu','cookies']);
function isSwappCleanChannelSlug(slug){
  const clean = String(slug || '').trim().toLowerCase();
  return /^[a-z0-9_][a-z0-9_-]{1,39}$/.test(clean) && !SWAPP_RESERVED_ROOT_PATHS.has(clean);
}
app.get('/index_script.js', (_req,res)=>{
  // Revalidate this large JS bundle on every navigation after a deployment.
  // A matching ETag / Last-Modified still yields 304 without re-downloading.
  res.setHeader('Cache-Control','public,max-age=0,no-cache,must-revalidate');
  res.type('application/javascript');
  return res.sendFile(path.join(__dirname,'index_script.js'),{cacheControl:false});
});
// Editorial briefs and official-source watch, embedded in the EXISTING /actus screen.
// Register before the CMS /api/actus/:slug catchall; no extra public page.
app.get('/api/actus/signaux',async(_req,res)=>{
 try{
  const {editorialSignals,watchCandidates,buildSignalResponse}=require('./modules/swapp-news/editorial-signals');
  const uri=process.env.SWAPP_NEWS_MYSQL_URL||process.env.SWAPP_MYSQL_URL||'';
  // Source watcher is optional: its failure must never take down reviewed editorial notes.
  const reviewed=editorialSignals();
  let watch={status:'unavailable',lastCollectionAt:null,items:[]};
  try{watch=await watchCandidates({uri,limit:18});}
  catch(watchError){console.warn('[SWAPP FLASH] Veille MySQL secondaire indisponible:',watchError?.code||watchError?.message);}
  res.set('Cache-Control','public, max-age=90');
  return res.json(buildSignalResponse(reviewed,watch));
 }catch(error){
  console.error('[SWAPP FLASH] Echec lecture:',error?.code||error?.message);
  return res.status(503).set('Cache-Control','no-store').json({error:'signal_feed_unavailable'});
 }
});
// SWAPP ACTUS / JUSTPLAYER — independent editorial storage.
// In Hostinger MySQL mode, the CMS no longer depends on the global Firebase
// availability flag (which can be affected by unrelated chat operations).
const newsMysqlUrl=process.env.SWAPP_NEWS_MYSQL_URL||process.env.SWAPP_MYSQL_URL||process.env.SWAPP_ACCOUNT_MYSQL_URL||'';
const newsBackendPreference=String(process.env.SWAPP_NEWS_BACKEND||'').toLowerCase();
// This app no longer offers the retired Firestore news backend.
const newsUseMysql=!!newsMysqlUrl;
if(newsBackendPreference==='firestore')console.warn('[SWAPP NEWS] Obsolete Firestore setting ignored: using MySQL only.');
const newsStorage=newsUseMysql
 ?require('./modules/swapp-news/mysql-store').createNewsMysqlStore({uri:newsMysqlUrl})
 :null;
if (String(process.env.SWAPP_NEWS_ENABLED || 'true').toLowerCase() === 'true') {
  if (newsUseMysql) {
    const {createNewsRouter} = require('./modules/swapp-news/router');
    const {makeNewsEditorGuard} = require('./modules/swapp-news/editor-auth');
    const allowedNewsOrigins = ['https://swapp.tv','https://www.swapp.tv',
      safeOrigin(process.env.APP_BASE_URL), safeOrigin(process.env.PUBLIC_APP_URL)].filter(Boolean);
    const isNewsEditor = req => isOryonAdmin(req) || isAdminTwitchUser(req.session?.twitchUser);
    const requireNewsEditor = makeNewsEditorGuard({
      isSessionAdmin: isNewsEditor,
      adminKey: getSwappAdminKey(),
      isProduction: IS_PROD,
      allowedOrigins: allowedNewsOrigins
    });
    // Recover the existing trusted SWAPP remember-me session before editor authorization.
    // This never grants admin privileges: isOryonAdmin still checks ORYON_ADMIN_LOGINS.
    app.use(['/actus/studio','/api/editor/actus'], async (req, res, next) => {
      try { await restoreOryonSessionFromRememberCookie(req, res, {allowUserRecovery:false}); }
      catch (err) { console.warn('[SWAPP EDITOR] session restore failed:', err?.message); }
      next();
    });
    // Restore an existing signed remember-me session for article ratings only.
    // Never create a new account through a rating request.
    app.use(/^\/api\/actus\/[a-z0-9][a-z0-9-]{2,109}[a-z0-9]\/score\/?$/, async (req,res,next) => {
      try { await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false}); }
      catch (err) { console.warn('[SWAPP SCORE] session restore failed:',err?.message); }
      next();
    });
    app.use(createNewsRouter({
      express, firestore: newsStorage, requireEditor: requireNewsEditor,
      canEdit: isNewsEditor,
      isReady: () => newsUseMysql && !!newsMysqlUrl,
      baseUrl: 'https://swapp.tv',
      sendApp: sendSwappUi
    }));
    console.log('[SWAPP NEWS] Rédaction activée via Hostinger MySQL.');
  } else {
    console.warn('[SWAPP NEWS] Stockage éditorial indisponible : module non activé.');
    // The ACTUS shell must remain reachable even while its API/storage is offline.
    app.get('/actus', (_req,res) => { res.set('Cache-Control','no-store'); return sendSwappUi(res); });
  }
}

// Dedicated evergreen guide routes: server-rendered, indexed, no Firestore dependency.
require('./modules/swapp-aion2-guides').registerAion2Routes(app);
// Original SWAPP editorial guide: useful, independent of MySQL and JavaScript.
require('./modules/swapp-community-guide').register(app);
// Public index and real ROB RUN guide; no MySQL or Twitch writes.
require('./modules/swapp-guides-rob-run').register(app);

// Search engines need genuine, crawlable URLs. This does not create a cron,
// analytics tracker, third-party API call or paid workflow. Published records
// are cached for six hours to limit Firestore read operations.
require('./modules/swapp-seo').registerSeoRoutes(app,{
 getPublished: async()=>{
  if(!newsUseMysql&&!firestoreOk)
   throw new Error('News storage unavailable');
  const result=await newsStorage.collection('swapp_news_articles')
   .where('status','==','published').limit(500).get();
  return result.docs.map(doc=>({...doc.data(),slug:doc.id}));
 },
 // The existing startup-loaded user cache is sufficient to discover public
 // creator pages: zero additional Firestore queries or third-party calls.
 getCreators:async()=>{
  try{await ORYON_USERS_READY}catch(_){}
  return readOryonUsers().users||[];
 }
});

// Serve the canonical AdSense seller declaration directly, even on hosts that
// deploy the Node entrypoint but omit standalone root-level text assets.
// The identical record must also exist in the repository's /ads.txt file.
const SWAPP_ADS_TXT='google.com, pub-6082969821681414, DIRECT, f08c47fec0942fa0\n';
app.get('/ads.txt', (_req,res)=>{
  res.set('Cache-Control','public, max-age=300');
  res.set('X-Content-Type-Options','nosniff');
  return res.status(200).type('text/plain; charset=utf-8').send(SWAPP_ADS_TXT);
});
// Deployment identity: stable digest of actual files served by this Node
// process. A GitHub commit is not proof that Hostinger deployed those files.
let SWAPP_DEPLOY_RELEASE={
  fingerprint:null,revision:null,complete:false,trackedFiles:0,missing:['release-manifest']
};
try{
  SWAPP_DEPLOY_RELEASE=require('./tools/swapp-release').releaseInfo(__dirname);
}catch(_){
  // A partial Hostinger upload must never take down the entire SWAPP server.
  // The endpoint reports 503 until the deployment is complete.
  console.warn('[SWAPP RELEASE] fingerprint module unavailable');
}
// SWAPP Discord: explicit OAuth identity, optional community webhooks and
// verified-live notifications. Install before /:channel catches /discord.
let swappDiscordHlsProvider=null;
const swappDiscordConnect=require('./modules/swapp-discord-connect').createDiscordConnect({
 app,
 restoreSession:restoreOryonSessionFromRememberCookie,
 findOwner:getOryonUserByLogin,
 getOwnerById:id=>(readOryonUsers().users||[]).find(u=>String(u.id)===String(id))||null,
 stateSecret:oauthSigningSecret,
 getVerifiedLive:(login,eventId)=>{
  try{return !!swappDiscordHlsProvider?.activeStreams().some(item=>
   item.media_verified===true&&item.login===login&&String(item.broadcast_id)===String(eventId));}
  catch(_){return false}
 },
 limiter:mutationLimiter
});

// Public community entry points: no webhook or OAuth credential is ever sent.
const {publicCommunityLinks}=require('./modules/swapp-public-community-links');
app.get('/api/swapp/community-links',(_req,res)=>{
  res.set('Cache-Control','public, max-age=300');
  res.json({success:true,...publicCommunityLinks()});
});
app.get('/api/release',(_req,res)=>{
  res.set('Cache-Control','no-store');
  res.set('X-Content-Type-Options','nosniff');
  return res.status(SWAPP_DEPLOY_RELEASE.complete?200:503).json({
    service:'swapp',...SWAPP_DEPLOY_RELEASE
  });
});
app.get('/favicon.ico', (_req,res)=>sendPublicFile(res, 'favicon.ico', 'image/x-icon'));

// SWAPP social card for homepage and SPA landing pages. It is self-hosted,
// database-free and always a real 1200x630 PNG; WebP auto-optimization must not
// transform the response used by X, Facebook or Discord.
let swappSocialCardPng;
app.get('/swapp-share-card.png',(_req,res)=>{
 try{
  if(!swappSocialCardPng)swappSocialCardPng=require('./modules/swapp-news/share-preview').brandedPng({title:'LIVES JEUX ACTUS COMMUNAUTES'});
  return res.set('Cache-Control','public, max-age=86400, no-transform')
   .set('X-Content-Type-Options','nosniff')
   .type('image/png')
   .send(swappSocialCardPng);
 }catch(error){
  console.error('[SWAPP SHARE] Social card unavailable:',String(error?.message||error).slice(0,100));
  return res.status(503).set('Cache-Control','no-store').end();
 }
});

// Page principale (UI)
app.get('/', (req, res) => {
  if(String(req.query?.classic||'')==='1'){
    res.set('Cache-Control','no-store');
    return res.redirect(308,'/');
  }
  // Home, catalogue, account and ACTUS now share the very same SPA shell and
  // navigation lifecycle. Never send a parallel homepage document.
  return sendSwappUi(res);
});

// Pricing page (credits + premium)

app.get('/c/:login', (req, res) => {
  const login = String(req.params.login || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g,'').slice(0,40);
  if(!login) return sendSwappUi(res);
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  return res.redirect(301, '/' + encodeURIComponent(login) + query);
});

// Dedicated password reset URLs. Keep both /reset-password and /reset-password/:token working.
app.get(['/reset-password', '/reset-password/:token'], (_req, res) => sendSwappUi(res));

// Opt-in, noindex SWAPP catalogue prototype. It is not included in the menu
// or sitemap and must register before the generic /:creator catch-all.
try{
 require('./modules/swapp-catalogue-lab').register(app);
}catch(error){
 // Hostinger might sync server.js before uploading new experimental modules.
 // Never let a missing optional test-page dependency interrupt SWAPP lives.
 console.warn('[SWAPP CATALOGUE LAB] Page expérimentale indisponible :',String(error?.message||error).slice(0,160));
}

// Restore an existing trusted SWAPP session before SERVEUR + access.
app.use(/^\/(?:serveurs(?:\/|$)|api\/swapp\/serveurs(?:\/|$))/,async(req,res,next)=>{
 try{await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false})}
 catch(e){console.warn('[SWAPP SERVEURS] Session restore:',String(e?.message||e).slice(0,90))}
 next();
});

// Native game-server directory: registration, moderated listings and MySQL-backed votes.
try{
 require('./modules/swapp-servers').register(app,{
  isAdmin:req=>isOryonAdmin(req)||isAdminTwitchUser(req.session?.twitchUser)
 });
}catch(error){
 console.warn('[SWAPP SERVEURS] Module indisponible :',String(error?.message||error).slice(0,160));
}

// Dedicated Explorer routes precede generic creator routes and share the
// original SWAPP shell, verified live feeds and existing genre classifier.
require('./modules/swapp-explorer').register(app);
require('./modules/swapp-mairy-live').register(app);

// The old Découvrir entry now leads to the integrated genres on Accueil.
// Keep /categories as a reversible bookmark alias; do not touch /decouvrir
// (Swapper lives inside SWAPP TV) or any discovery APIs.
app.get('/categories',(req,res)=>{
 const query=new URLSearchParams();
 const genre=String(req.query?.genre||'').trim().toLowerCase();
 const allowed=new Set(['mmorpg','fps','rpg','survie','strategie','battle-royale','moba','simulation','action','autres']);
 if(allowed.has(genre))query.set('genre',genre);
 const game=String(req.query?.q||req.query?.game||'').trim().slice(0,120);
 if(game)query.set('q',game);
 res.set('Cache-Control','no-store');
 return res.redirect(302,'/'+(query.size?'?'+query.toString():'')+'#scl-genres');
});
// Clean SPA URLs. /c/:login remains a compatibility alias, but public channel URLs are /pseudo.
// Institutional documents must precede the /:creator catch-all.
require('./modules/swapp-news/legal-pages').register(app);
// Legacy route names redirect to one canonical, indexable URL.
// Keep the same UI and preserve query parameters without creating duplicate pages.
app.get('/discover',(req,res)=>{
 const query=req.originalUrl.includes('?')?req.originalUrl.slice(req.originalUrl.indexOf('?')):'';
 return res.redirect(301,'/decouvrir'+query);
});
// Temporary withdrawal of Équipes. Preserve bookmarks with a reversible
// non-permanent redirect; never delete any teams, accounts or community data.
app.get(['/equipes','/teams'],(req,res)=>{
 const query=req.originalUrl.includes('?')?req.originalUrl.slice(req.originalUrl.indexOf('?')):'';
 return res.redirect(302,'/decouvrir'+query);
});
app.get(Array.from(SWAPP_CLEAN_VIEW_PATHS), (req, res) => { if(req.path==='/actus')res.set('Cache-Control','no-store'); return sendSwappUi(res); });
// Reserve /tech for editorial AI & robotics even when the News CMS is disabled.
// Must precede the root-level creator channel catch-all.
// The old /tech experimental paths are *aliases* into the existing /actus page.
// No secondary media pages or streamer channels. Keep these roots reserved.
app.get(['/tech','/technologies','/gaming','/ai','/robotics','/future','/live-news',
 '/tech/gaming','/tech/ai','/tech/robotique','/tech/futur','/tech/live'],(req,res)=>{
 const topicByPath={
  '/gaming':'GAMING','/tech/gaming':'GAMING',
  '/ai':'AI','/tech/ai':'AI',
  '/robotics':'ROBOTICS','/tech/robotique':'ROBOTICS',
  '/future':'FUTURE','/tech/futur':'FUTURE'
 };
 let topic=topicByPath[req.path]||'';
 if(!topic && (req.path==='/tech'||req.path==='/technologies')){
  const term=String(req.query.rubrique||'').toLowerCase();
  if(term==='ia'||term==='ai')topic='AI';
  else if(term==='robotique'||term==='robotics')topic='ROBOTICS';
  else if(term==='futur'||term==='future')topic='FUTURE';
 }
 res.set('Cache-Control','no-store');
 return res.redirect(302,'/actus'+(topic?'?tag='+encodeURIComponent(topic):''));
});
app.get('/dream', (req, res) => {
  const f = path.join(__dirname, 'dream.html');
  if (!fs.existsSync(f)) return res.status(404).send('Page introuvable.');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  return res.sendFile(f);
});

app.get(/^\/([a-zA-Z0-9_][a-zA-Z0-9_-]{1,39})$/, (req, res, next) => {
  const slug = String(req.params[0] || '').toLowerCase();
  if(!isSwappCleanChannelSlug(slug)) return next();
  return sendSwappPublicChannelUi(req, res, slug);
});

app.get('/pricing', (req, res) => {
  const f = path.join(__dirname, 'pricing.html');
  if (!fs.existsSync(f)) return res.status(404).send('Pricing introuvable.');
  return res.sendFile(f);
});

// =========================================================
// 2. CACHE & HELPERS
// =========================================================
const CACHE = {
  twitchTokens: {},
  boostedStream: null,
  lastScanData: null,
  globalStreamRotation: {
    streams: [],
    currentIndex: 0,
    lastFetchTime: 0,
    fetchCooldown: 3 * 60 * 1000
  }
};


// YouTube trailer cache (reduces quota + stabilizes TwitFlix trailer search)
const YT_TRAILER_CACHE = new Map();
const YT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;


function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

function yyyy_mm_dd_from_ms(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

// Try to read daily rollups from tracked_channels/{userId}/daily first (more complete for 20\u2013200),
// then fallback to channels/{userId}/daily_stats (top100 FR cron).
async function fetchDailyStatsAny(userId, days){
  const since = Date.now() - (days * 24 * 60 * 60 * 1000);
  const dayMin = yyyy_mm_dd_from_ms(since);
  const uid = safeDocId(userId);
  if (!uid) return { source:'none', docs: [] };

  // 1) tracked_channels
  try{
    const tq = await db.collection('tracked_channels').doc(uid)
      .collection('daily')
      .where('day','>=', dayMin)
      .orderBy('day','asc')
      .get();
    if (!tq.empty) return { source:'tracked', docs: tq.docs.map(d=>d.data()) };
  }catch(e){
    // ignore and fallback
  }

  // 2) channels
  const cq = await db.collection('channels').doc(uid)
    .collection('daily_stats')
    .where('day', '>=', dayMin)
    .orderBy('day', 'asc')
    .get();
  if (!cq.empty) return { source:'channels', docs: cq.docs.map(d=>d.data()) };

  return { source:null, docs: [] };
}

async function getTwitchToken(tokenType = 'app') {
  if (CACHE.twitchTokens[tokenType] && CACHE.twitchTokens[tokenType].expiry > Date.now()) {
    return CACHE.twitchTokens[tokenType].access_token;
  }

  try {
    const res = await fetch(
      `https://id.twitch.tv/oauth2/token?client_id=${TWITCH_CLIENT_ID}&client_secret=${TWITCH_CLIENT_SECRET}&grant_type=client_credentials`,
      { method: 'POST' }
    );
    const data = await res.json();
    if (data.access_token) {
      CACHE.twitchTokens[tokenType] = {
        access_token: data.access_token,
        expiry: Date.now() + (data.expires_in * 1000) - 300000
      };
      return data.access_token;
    }
  } catch (e) {
    return null;
  }
  return null;
}

async function twitchAPI(endpoint, token = null) {
  const accessToken = token || await getTwitchToken('app');
  if (!accessToken) throw new Error("No Token.");

  const res = await fetch(`https://api.twitch.tv/helix/${endpoint}`, {
    headers: {
      'Client-ID': TWITCH_CLIENT_ID,
      'Authorization': `Bearer ${accessToken}`
    }
  });

  if (res.status === 401) {
    CACHE.twitchTokens['app'] = null;
    throw new Error(`Token expir\u00E9.`);
  }

  if(!res.ok){
    const txt = await res.text().catch(() => '');
    throw new Error(`Twitch API ${res.status}: ${txt.slice(0,180)}`);
  }

  return res.json();
}
async function refreshTwitchUserSession(req){
  const u = req.session?.twitchUser;
  if(!u) return null;
  if(!u.expiry || u.expiry > Date.now() + 60000) return u;
  if(!u.refresh_token || !TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET) return null;
  try{
    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method:'POST',
      headers:{ 'Content-Type':'application/x-www-form-urlencoded' },
      body:new URLSearchParams({
        grant_type:'refresh_token',
        refresh_token:u.refresh_token,
        client_id:TWITCH_CLIENT_ID,
        client_secret:TWITCH_CLIENT_SECRET
      })
    });
    const tokenData = await tokenRes.json().catch(() => ({}));
    if(!tokenRes.ok || !tokenData?.access_token) throw new Error(tokenData?.message || tokenData?.error || `refresh ${tokenRes.status}`);
    u.access_token = tokenData.access_token;
    u.refresh_token = tokenData.refresh_token || u.refresh_token;
    u.expiry = Date.now() + (Number(tokenData.expires_in || 0) * 1000);
    req.session.twitchUser = u;
    try{
      const local = req.session?.oryonUser;
      if(local?.id){
        const ud = readOryonUsers();
        const ou = (ud.users||[]).find(x => x.id === local.id);
        if(ou?.twitch_link){
          ou.twitch_link.access_token = u.access_token;
          ou.twitch_link.refresh_token = u.refresh_token;
          ou.twitch_link.expiry = u.expiry;
          await writeOryonUsersAndWait(ud);
        }
      }
    }catch(e){ recordSwappError('twitch_refresh_persist', req, e); }
    return u;
  }catch(e){
    recordSwappError('twitch_refresh_failed', req, e);
    req.session.twitchUser = null;
    return null;
  }
}
// =========================================================
// DISCOVERY \u2014 VODs by title (FR streamers 20-200 viewers)
// =========================================================
const __oryonVodSearchCache = new Map(); // key -> {ts, items}
// Ultra-fast: Twiflix "play" cache (game_id -> eligible vod ids)
const __twiflixPlayCache = new Map(); // key -> {ts, vods:[{id, thumbnail_url, title, url, view_count, user_name, user_login}]}

function __oryonCacheGet(map, key, ttlMs){
  const v = map.get(key);
  if(!v) return null;
  if((Date.now()-v.ts) > ttlMs) { map.delete(key); return null; }
  return v.items;
}
function __oryonCacheSet(map, key, items){
  map.set(key, { ts: Date.now(), items });
}

function __twiflixCacheGet(key, ttlMs){
  const v = __twiflixPlayCache.get(key);
  if(!v) return null;
  if((Date.now()-v.ts) > ttlMs) { __twiflixPlayCache.delete(key); return null; }
  return v.vods;
}
function __twiflixCacheSet(key, vods){
  __twiflixPlayCache.set(key, { ts: Date.now(), vods });
}

// =========================================================
// DISCOVERY \u2014 Twiflix: play one random VOD for a game (ULTRA RAPIDE)
// GET /api/twiflix/play?game_id=...&lang=fr&maxViews=800
// Returns: { ok:true, vod_id, url, title, thumbnail_url }
// =========================================================
app.get('/api/twiflix/play', async (req, res) => {
  try{
    const game_id = String(req.query.game_id || '').trim();
    const lang = String(req.query.lang || 'fr').trim().toLowerCase();
    const maxViews = Math.max(10, parseInt(req.query.maxViews || '800', 10) || 800);
    const cacheKey = `${game_id}:${lang}:${maxViews}`;

    if(!game_id) return res.json({ ok:false, reason:'missing_game_id' });

    // 5 minutes cache of eligible VODs for this game
    let vods = __twiflixCacheGet(cacheKey, 5 * 60 * 1000);
    if(!vods){
      const token = await getTwitchToken('app');
      if(!token) return res.json({ ok:false, reason:'missing_app_token' });

      // One single Helix call for speed (first=50). Filter client-side.
      const data = await twitchAPI(`videos?game_id=${encodeURIComponent(game_id)}&first=50&type=archive`, token);
      const rows = data?.data || [];
      vods = rows
        .filter(v => {
          const vc = v.view_count || 0;
          // Best-effort language: prefer FR; allow unknown.
          const vlang = String(v.language || '').toLowerCase();
          if(lang && vlang && vlang !== lang) return false;
          if(vc > maxViews) return false;
          // Exclude very short clips / anomalies
          if(!v.duration || String(v.duration).length < 2) return false;
          return true;
        })
        .map(v => ({
          id: v.id,
          url: v.url,
          title: v.title,
          thumbnail_url: v.thumbnail_url,
          view_count: v.view_count,
          user_name: v.user_name,
          user_login: v.user_login,
        }));

      // If too strict (no FR), relax language filter once
      if(!vods.length && lang){
        vods = rows
          .filter(v => (v.view_count || 0) <= maxViews)
          .map(v => ({
            id: v.id,
            url: v.url,
            title: v.title,
            thumbnail_url: v.thumbnail_url,
            view_count: v.view_count,
            user_name: v.user_name,
            user_login: v.user_login,
          }));
      }

      __twiflixCacheSet(cacheKey, vods);
    }

    if(!vods || !vods.length) return res.json({ ok:false, reason:'no_vods' });
    const pick = vods[Math.floor(Math.random() * vods.length)];
    return res.json({ ok:true, vod_id: pick.id, url: pick.url, title: pick.title, thumbnail_url: pick.thumbnail_url });
  }catch(e){
    return res.json({ ok:false, reason:'error', message: String(e?.message || e) });
  }
});

async function twitchGetUserIdByLogin(login, token){
  const d = await twitchAPI(`users?login=${encodeURIComponent(login)}`, token);
  return d?.data?.[0]?.id || null;
}

// Random VODs (used by UI rows)
app.get('/api/twitch/vods/random', heavyLimiter, async (req, res) => {
  try{
    const min = Math.max(0, parseInt(req.query.min || '20', 10) || 20);
    const max = Math.max(min+1, parseInt(req.query.max || '200', 10) || 200);
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '18', 10) || 18), 30);
    const lang = String(req.query.lang || 'fr').trim().toLowerCase();
    const key = `rnd:${min}:${max}:${limit}:${lang}`;
    const cached = __oryonCacheGet(__oryonVodSearchCache, key, 60_000);
    if(cached) return res.json({ success:true, items:cached, cached:true });

    const token = await getTwitchToken('app');
    if(!token) return res.json({ success:true, items:[], reason:'missing_app_token' });

    // collect candidates
    let cursor = '';
    const candidates = [];
    for(let page=0; page<12 && candidates.length < 1200; page++){
      const qs = new URLSearchParams();
      qs.set('first','100');
      if(cursor) qs.set('after', cursor);
      if(lang) qs.set('language', lang);
      const data = await twitchAPI(`streams?${qs.toString()}`, token);
      const rows = data?.data || [];
      cursor = data?.pagination?.cursor || '';
      for(const s of rows){
        const vc = s.viewer_count || 0;
        if(vc>=min && vc<=max){
          candidates.push({ user_id:s.user_id, user_login:s.user_login, user_name:s.user_name, game_name:s.game_name, viewer_count:vc });
        }
      }
      if(!cursor) break;
    }
    if(!candidates.length) return res.json({ success:true, items:[], reason:'no_candidates_in_range' });

    // shuffle
    for(let i=candidates.length-1;i>0;i--){
      const j = Math.floor(Math.random()*(i+1));
      [candidates[i],candidates[j]]=[candidates[j],candidates[i]];
    }

    const items=[];
    const attempts = Math.min(800, candidates.length);
    for(let i=0;i<attempts && items.length<limit;i++){
      const s=candidates[i];
      try{
        let v = await twitchAPI(`videos?user_id=${encodeURIComponent(s.user_id)}&first=1&type=archive`, token);
        let row = (v?.data||[])[0];
        if(!row){
          v = await twitchAPI(`videos?user_id=${encodeURIComponent(s.user_id)}&first=1&type=highlight`, token);
          row = (v?.data||[])[0];
        }
        if(!row) continue;
        items.push({
          id: row.id, title: row.title, url: row.url, thumbnail_url: row.thumbnail_url,
          duration: row.duration, view_count: row.view_count, created_at: row.created_at, vod_type: row.type,
          user_name: s.user_name, user_login: s.user_login, game_name: s.game_name, live_viewers: s.viewer_count,
          platform:'twitch'
        });
      }catch(_){}
    }
    __oryonCacheSet(__oryonVodSearchCache, key, items);
    return res.json({ success:true, items, candidates:candidates.length });
  }catch(e){
    console.warn('\u26A0\uFE0F /api/twitch/vods/random', e.message);
    return res.json({ success:true, items:[], reason:'server_error', error:e.message });
  }
});

// Search VODs by title among FR live streamers in viewer range
app.get('/api/twitch/vods/search', heavyLimiter, async (req, res) => {
  try{
    const title = String(req.query.title || req.query.q || '').trim();
    const min = Math.max(0, parseInt(req.query.min || '20', 10) || 20);
    const max = Math.max(min+1, parseInt(req.query.max || '200', 10) || 200);
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '18', 10) || 18), 30);
    const lang = String(req.query.lang || 'fr').trim().toLowerCase();

    if(!title || title.length < 2){
      return res.json({ success:true, items:[], reason:'missing_title' });
    }

    const key = `q:${title.toLowerCase()}:${min}:${max}:${limit}:${lang}`;
    const cached = __oryonCacheGet(__oryonVodSearchCache, key, 45_000);
    if(cached) return res.json({ success:true, items:cached, cached:true });

    const token = await getTwitchToken('app');
    if(!token) return res.json({ success:true, items:[], reason:'missing_app_token' });

    // gather candidates
    let cursor = '';
    const candidates = [];
    for(let page=0; page<14 && candidates.length < 1400; page++){
      const qs = new URLSearchParams();
      qs.set('first','100');
      if(cursor) qs.set('after', cursor);
      if(lang) qs.set('language', lang);
      const data = await twitchAPI(`streams?${qs.toString()}`, token);
      const rows = data?.data || [];
      cursor = data?.pagination?.cursor || '';
      for(const s of rows){
        const vc = s.viewer_count || 0;
        if(vc>=min && vc<=max){
          candidates.push({ user_id:s.user_id, user_login:s.user_login, user_name:s.user_name, game_name:s.game_name, viewer_count:vc });
        }
      }
      if(!cursor) break;
    }
    if(!candidates.length) return res.json({ success:true, items:[], reason:'no_candidates_in_range' });

    // shuffle to keep "randomness"
    for(let i=candidates.length-1;i>0;i--){
      const j = Math.floor(Math.random()*(i+1));
      [candidates[i],candidates[j]]=[candidates[j],candidates[i]];
    }

    const low = title.toLowerCase();
    const items = [];
    const attempts = Math.min(900, candidates.length);

    for(let i=0; i<attempts && items.length < limit; i++){
      const s = candidates[i];
      try{
        // fetch up to 5 recent videos, search in their title
        const v = await twitchAPI(`videos?user_id=${encodeURIComponent(s.user_id)}&first=5&type=archive`, token);
        const vids = v?.data || [];
        for(const row of vids){
          if(items.length >= limit) break;
          const t = String(row.title||'').toLowerCase();
          if(!t.includes(low)) continue;
          items.push({
            id: row.id, title: row.title, url: row.url, thumbnail_url: row.thumbnail_url,
            duration: row.duration, view_count: row.view_count, created_at: row.created_at, vod_type: row.type,
            user_name: s.user_name, user_login: s.user_login, game_name: s.game_name, live_viewers: s.viewer_count,
            platform:'twitch'
          });
        }
      }catch(_){}
    }

    __oryonCacheSet(__oryonVodSearchCache, key, items);
    return res.json({ success:true, items, candidates:candidates.length });
  }catch(e){
    console.warn('\u26A0\uFE0F /api/twitch/vods/search', e.message);
    return res.json({ success:true, items:[], reason:'server_error', error:e.message });
  }
});


// =========================================================
// DISCOVERY \u2014 VODs by game (used by TwitFlix drawer: LIVE/VOD/PREVIEW)
// =========================================================
app.get('/api/twitch/vods/by-game', heavyLimiter, async (req, res) => {
  try{
    const gameIdIn = String(req.query.game_id || '').trim();
    const gameNameIn = String(req.query.game_name || req.query.q || '').trim();
    // Allow larger lists for UI carousels/modals
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '24', 10) || 24), 80);
    const days = Math.min(Math.max(1, parseInt(req.query.days || '60', 10) || 60), 180);
    const lang = String(req.query.lang || '').trim().toLowerCase();
    const small = String(req.query.small || '').trim() === '1' || String(req.query.small || '').trim().toLowerCase() === 'true';
    const maxViews = Math.min(Math.max(0, parseInt(req.query.maxViews || (small ? '200000' : '0'), 10) || 0), 5_000_000);

    const token = await getTwitchToken('app');
    if(!token) return res.json({ success:true, items:[], reason:'missing_app_token' });

    let gameId = gameIdIn;
    if(!gameId){
      if(!gameNameIn) return res.json({ success:true, items:[], reason:'missing_game' });
      const s = await twitchAPI(`search/categories?query=${encodeURIComponent(gameNameIn)}&first=1`, token);
      gameId = s?.data?.[0]?.id || '';
      if(!gameId) return res.json({ success:true, items:[], reason:'game_not_found' });
    }

    const key = `bygame:${gameId}:${limit}:${days}:${lang}:${small ? 1 : 0}:${maxViews}`;
    const cached = __oryonCacheGet(__oryonVodSearchCache, key, 90_000);
    if(cached) return res.json({ success:true, items:cached, cached:true });

    // Pull more to allow filtering (lang/small/maxViews)
    const first = 50;
    const qs = new URLSearchParams();
    qs.set('game_id', gameId);
    qs.set('first', String(first));
    qs.set('type', 'archive');
    if(lang) qs.set('language', lang);
    // Helix videos supports sort/time and period, but keep defaults (relevance) and filter ourselves.
    const v = await twitchAPI(`videos?${qs.toString()}`, token);
    const rows = (v?.data || []).slice(0, first);

    const cutoff = Date.now() - (days * 24 * 36e5);
    let items = rows
      .filter(r => {
        const t = Date.parse(r.created_at || '') || 0;
        return !t || t >= cutoff;
      })
      .map(r => ({
        id: r.id,
        title: r.title,
        url: r.url,
        thumbnail_url: r.thumbnail_url,
        duration: r.duration,
        view_count: r.view_count,
        created_at: r.created_at,
        vod_type: r.type,
        user_id: r.user_id,
        user_name: r.user_name,
        game_id: r.game_id,
        game_name: r.game_name,
        language: r.language,
        platform: 'twitch'
      }));

    // Filters
    if(maxViews > 0) items = items.filter(it => (Number(it.view_count || 0) || 0) <= maxViews);
    if(small){
      const seen = new Set();
      items = items.filter(it => {
        const uid = String(it.user_id || '');
        if(!uid) return false;
        if(seen.has(uid)) return false;
        seen.add(uid);
        return true;
      });
    }

    items = items.slice(0, limit);
    __oryonCacheSet(__oryonVodSearchCache, key, items);
    return res.json({ success:true, items });
  }catch(e){
    console.warn('\u26A0\uFE0F /api/twitch/vods/by-game', e.message);
    return res.json({ success:true, items:[], reason:'server_error', error:e.message });
  }
});

// =========================================================
// DISCOVERY \u2014 VOD by game seeded from small live streamers
// Goal: Netflix-like discovery for emerging creators (e.g. 20\u2013200 viewers)
// Strategy: get current small streams for a game -> fetch 1\u20132 recent archives per channel
// =========================================================
app.get('/api/twitch/vods/by-game-small', heavyLimiter, async (req, res) => {
  try{
    const gameIdIn = String(req.query.game_id || '').trim();
    const gameNameIn = String(req.query.game_name || req.query.q || '').trim();
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '24', 10) || 24), 40);
    const days = Math.min(Math.max(1, parseInt(req.query.days || '60', 10) || 60), 180);
    const lang = String(req.query.lang || '').trim().toLowerCase();
    const minViewers = Math.max(0, parseInt(req.query.minViewers || '20', 10) || 0);
    const maxViewers = Math.max(0, parseInt(req.query.maxViewers || '200', 10) || 0);
    const maxViews = Math.max(0, parseInt(req.query.maxViews || '200000', 10) || 0);
    const perChannel = Math.min(Math.max(1, parseInt(req.query.perChannel || '2', 10) || 2), 3);

    const token = await getTwitchToken('app');
    if(!token) return res.json({ success:true, items:[], reason:'missing_app_token' });

    let gameId = gameIdIn;
    if(!gameId){
      if(!gameNameIn) return res.json({ success:true, items:[], reason:'missing_game' });
      const s = await twitchAPI(`search/categories?query=${encodeURIComponent(gameNameIn)}&first=1`, token);
      gameId = s?.data?.[0]?.id || '';
      if(!gameId) return res.json({ success:true, items:[], reason:'game_not_found' });
    }

    const key = `vodsmall:v2:${gameId}:${limit}:${days}:${lang}:${minViewers}:${maxViewers}:${perChannel}:${maxViews}`;
    // Longer cache: this endpoint is expensive and "good enough" if it refreshes every few minutes.
    const cached = __oryonCacheGet(__oryonVodSearchCache, key, 5 * 60_000);
    if(cached) return res.json({ success:true, items:cached, cached:true });

    const cutoff = Date.now() - (days * 24 * 36e5);

    const normalizeThumb = (u) => {
      const s = String(u || '').trim();
      if (!s) return '';
      return s
        .replace(/%\{width\}/g, '640')
        .replace(/%\{height\}/g, '360');
    };

    const out = [];
    const seenVod = new Set();

    // ---------------------------------------------------------
    // FAST PATH (3 calls max): query VODs directly by game_id.
    // Much faster and more reliable than "seed channels then fetch per-user videos".
    // ---------------------------------------------------------
    const fetchByGame = async (useLang) => {
      let after = '';
      for (let page = 0; page < 3; page++) {
        if (out.length >= limit) break;
        const qs = new URLSearchParams();
        qs.set('game_id', gameId);
        qs.set('first', '100');
        qs.set('type', 'archive');
        if (useLang) qs.set('language', useLang);
        if (after) qs.set('after', after);

        const vres = await twitchAPI(`videos?${qs.toString()}`, token);
        const rows = (vres?.data || []);
        for (const r of rows) {
          if (out.length >= limit) break;
          const id = String(r?.id || '');
          if (!id || seenVod.has(id)) continue;

          const t = Date.parse(r.created_at || '') || 0;
          if (t && t < cutoff) continue;

          const vc = Number(r.view_count || 0);
          if (maxViews && vc > maxViews) continue;

          out.push({
            id: r.id,
            title: r.title,
            url: r.url,
            thumbnail_url: normalizeThumb(r.thumbnail_url),
            duration: r.duration,
            view_count: vc,
            created_at: r.created_at,
            vod_type: r.type,
            user_id: r.user_id,
            user_name: r.user_name,
            game_id: r.game_id,
            game_name: r.game_name,
            language: r.language,
            platform: 'twitch'
          });
          seenVod.add(id);
        }

        after = vres?.pagination?.cursor || '';
        if (!after) break;
      }
    };

    // Prefer FR, fallback any language
    await fetchByGame(lang || '');
    if (lang && out.length < Math.min(10, limit)) {
      await fetchByGame('');
    }

    // ---------------------------------------------------------
    // SLOW PATH (limited): If too few items, try "small streamers band" and fetch a couple VODs per channel.
    // Concurrency-limited to keep latency down.
    // ---------------------------------------------------------
    if (out.length < Math.min(10, limit)) {
      const streams = [];
      const fetchStreams = async (useLang) => {
        let after = '';
        for(let page=0; page<2; page++){
          const qs = new URLSearchParams();
          qs.set('game_id', gameId);
          qs.set('first', '100');
          if(useLang) qs.set('language', useLang);
          if(after) qs.set('after', after);

          const sres = await twitchAPI(`streams?${qs.toString()}`, token);
          const rows = (sres?.data || []).filter(s => {
            const v = Number(s?.viewer_count || 0);
            if (minViewers && v < minViewers) return false;
            if (maxViewers && v > maxViewers) return false;
            return true;
          });

          streams.push(...rows);
          after = sres?.pagination?.cursor || '';
          if(!after) break;
          if(streams.length >= 120) break;
        }
      };

      await fetchStreams(lang || '');
      if(lang && streams.length < 15){
        streams.length = 0;
        await fetchStreams('');
      }

      // Deduplicate channels
      const channelIds = [];
      const seenCh = new Set();
      for(const s of streams){
        const uid = String(s.user_id || '');
        if(!uid || seenCh.has(uid)) continue;
        seenCh.add(uid);
        channelIds.push(uid);
        if(channelIds.length >= 20) break; // hard cap
      }

      const fetchVideosForChannel = async (uid) => {
        const vqs = new URLSearchParams();
        vqs.set('user_id', uid);
        vqs.set('first', String(perChannel));
        vqs.set('type', 'archive');
        if(lang) vqs.set('language', lang);

        const v = await twitchAPI(`videos?${vqs.toString()}`, token);
        let rows = (v?.data || []).slice(0, perChannel);
        rows = rows.filter(r => String(r?.game_id || '') === String(gameId));

        const items = [];
        for (const r of rows){
          const id = String(r?.id || '');
          if(!id || seenVod.has(id)) continue;

          const t = Date.parse(r.created_at || '') || 0;
          if(t && t < cutoff) continue;

          const vc = Number(r.view_count || 0);
          if (maxViews && vc > maxViews) continue;

          items.push({
            id: r.id,
            title: r.title,
            url: r.url,
            thumbnail_url: normalizeThumb(r.thumbnail_url),
            duration: r.duration,
            view_count: vc,
            created_at: r.created_at,
            vod_type: r.type,
            user_id: r.user_id,
            user_name: r.user_name,
            game_id: r.game_id,
            game_name: r.game_name,
            language: r.language,
            platform: 'twitch'
          });
          seenVod.add(id);
        }
        return items;
      };

      // Concurrency = 4
      const concurrency = 4;
      for (let i = 0; i < channelIds.length && out.length < limit; i += concurrency) {
        const batch = channelIds.slice(i, i + concurrency);
        const results = await Promise.all(batch.map(uid => fetchVideosForChannel(uid).catch(()=>[])));
        for (const arr of results) {
          for (const it of arr) {
            if (out.length >= limit) break;
            out.push(it);
          }
          if (out.length >= limit) break;
        }
      }
    }

    __oryonCacheSet(__oryonVodSearchCache, key, out);
    return res.json({ success:true, items: out, optimized:true, band:{ minViewers, maxViewers } });
  }catch(e){
    console.warn('\u26A0\uFE0F /api/twitch/vods/by-game-small', e.message);
    return res.json({ success:true, items:[], reason:'server_error', error:e.message });
  }
});

// =========================================================
// DISCOVERY \u2014 Streams by game (used by TwitFlix drawer)
// =========================================================
// =========================================================
const __oryonStreamsByGameCache = new Map();
app.get('/api/twitch/streams/by-game', heavyLimiter, async (req, res) => {
  try{
    const gameIdIn = String(req.query.game_id || '').trim();
    const gameNameIn = String(req.query.game_name || req.query.q || '').trim();
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '24', 10) || 24), 40);
    const lang = String(req.query.lang || '').trim().toLowerCase();
    // Discovery filters (viewer bands)
    const minViewers = Math.max(0, parseInt(req.query.minViewers || '0', 10) || 0);
    const maxViewers = Math.max(0, parseInt(req.query.maxViewers || '0', 10) || 0);

    const token = await getTwitchToken('app');
    if(!token) return res.json({ success:true, items:[], reason:'missing_app_token' });

    let gameId = gameIdIn;
    if(!gameId){
      if(!gameNameIn) return res.json({ success:true, items:[], reason:'missing_game' });
      const s = await twitchAPI(`search/categories?query=${encodeURIComponent(gameNameIn)}&first=1`, token);
      gameId = s?.data?.[0]?.id || '';
      if(!gameId) return res.json({ success:true, items:[], reason:'game_not_found' });
    }

    const key = `sbg:${gameId}:${limit}:${lang}:${minViewers}:${maxViewers}`;
    const cached = __oryonCacheGet(__oryonStreamsByGameCache, key, 45_000);
    if(cached) return res.json({ success:true, items:cached, cached:true });

    const qs = new URLSearchParams();
    qs.set('game_id', gameId);
    qs.set('first', '100');
    if(lang) qs.set('language', lang);
    const d = await twitchAPI(`streams?${qs.toString()}`, token);
    const rows = (d?.data || []).slice(0, 100);

    // Apply viewer band filter (best-effort)
    const filtered = rows.filter(s => {
      const v = Number(s?.viewer_count || 0);
      if (minViewers && v < minViewers) return false;
      if (maxViewers && v > maxViewers) return false;
      return true;
    });

    const items = filtered.slice(0, limit).map(s => ({
      user_id: s.user_id,
      user_login: s.user_login,
      user_name: s.user_name,
      game_id: s.game_id,
      game_name: s.game_name,
      viewer_count: s.viewer_count,
      title: s.title,
      thumbnail_url: s.thumbnail_url,
      language: s.language,
      started_at: s.started_at,
      platform: 'twitch'
    }));

    __oryonCacheSet(__oryonStreamsByGameCache, key, items);
    return res.json({ success:true, items });
  }catch(e){
    console.warn('\u26A0\uFE0F /api/twitch/streams/by-game', e.message);
    return res.json({ success:true, items:[], reason:'server_error', error:e.message });
  }
});

// =========================================================
// DISCOVERY \u2014 Clips by game (used as "trailers" - MP4 autoplay)
// =========================================================
app.get('/api/twitch/clips/by-game', async (req,res)=>{
  try{
    const game_id = String(req.query.game_id||'').trim();
    const limit = Math.min(parseInt(req.query.limit||'6',10)||6, 20);
    if(!game_id) return res.status(400).json({ ok:false, error:'missing game_id' });

    const data = await twitchAPI(`clips?game_id=${encodeURIComponent(game_id)}&first=${limit}`);
    const items = (data?.data||[]).map(c=>({
      id: c.id,
      title: c.title,
      url: c.url,
      embed_url: c.embed_url,
      thumbnail_url: c.thumbnail_url,
      creator_name: c.creator_name,
      view_count: c.view_count,
      created_at: c.created_at,
      // MP4 derived from thumbnail_url
      mp4: c.thumbnail_url ? c.thumbnail_url.replace(/-preview-\d+x\d+\.jpg.*/,'\.mp4') : null
    })).filter(x=>x.mp4);

    res.json({ ok:true, items });
  }catch(e){
    res.status(500).json({ ok:false, error:e.message });
  }
});




// =========================================================
// DISCOVERY \u2014 Top VOD (global) \u2014 Netflix-like
// Heuristic: top streams + top games -> recent archives, ranked
// =========================================================
const __oryonTopVodCache = { ts: 0, items: [], meta: null };

// Channel enrichment cache (broadcaster_language, display_name, etc.)
// Note: Twitch Helix does not expose follower count with an app token.
// We can still enrich videos with broadcaster_language via /helix/channels.
const __oryonChannelCache = new Map(); // broadcaster_id -> { ts:number, data:object|null }

async function __getChannelInfo(broadcasterId, token){
  const id = String(broadcasterId || '').trim();
  if (!id) return null;
  const now = Date.now();
  const cached = __oryonChannelCache.get(id);
  const TTL = 60 * 60 * 1000; // 1h
  if (cached && cached.ts && (now - cached.ts) < TTL) return cached.data;

  try{
    const d = await twitchAPI(`channels?broadcaster_id=${encodeURIComponent(id)}`, token);
    const ch = (d?.data && d.data[0]) ? d.data[0] : null;
    __oryonChannelCache.set(id, { ts: now, data: ch });
    return ch;
  }catch(_){
    __oryonChannelCache.set(id, { ts: now, data: null });
    return null;
  }
}

function __normalizeTwitchThumb(url, w=540, h=720){
  if(!url) return '';
  return String(url)
    .replace('%{width}', String(w)).replace('%{height}', String(h))
    .replace('{width}', String(w)).replace('{height}', String(h));
}

function __parseTwitchDurationToMinutes(dur){
  // Twitch formats like "3h12m5s" or "45m" etc.
  const s = String(dur||'').toLowerCase();
  let h=0,m=0,sec=0;
  const mh = s.match(/(\d+)h/); if(mh) h=parseInt(mh[1],10)||0;
  const mm = s.match(/(\d+)m/); if(mm) m=parseInt(mm[1],10)||0;
  const ms = s.match(/(\d+)s/); if(ms) sec=parseInt(ms[1],10)||0;
  return h*60 + m + Math.round(sec/60);
}

function __scoreVod(row){
  // row: helix video
  const views = Math.max(0, Number(row.view_count||0));
  const ageH = Math.max(0, (Date.now() - Date.parse(row.created_at||row.published_at||row.created_at||0)) / 36e5);
  const mins = __parseTwitchDurationToMinutes(row.duration);
  // log views + recency bonus (freshness within 72h) + mild duration sanity
  const logViews = Math.log10(views + 1);
  const recency = ageH <= 72 ? (72 - ageH)/72 : 0; // 0..1
  const dur = mins<=0 ? 0 : (mins<15 ? -0.35 : (mins>720 ? -0.15 : 0.10));
  return (logViews * 10) + (recency * 6) + dur;
}

async function __twitchFetchWithConcurrency(tasks, limit=3){
  const out = [];
  let i=0;
  async function worker(){
    while(i < tasks.length){
      const cur = i++;
      try{ out[cur] = await tasks[cur](); }catch(e){ out[cur] = null; }
    }
  }
  const workers = Array.from({length: Math.max(1, limit)}, ()=>worker());
  await Promise.all(workers);
  return out;
}

// Global "Top VOD" (cached)
app.get('/api/twitch/vods/top', heavyLimiter, async (req, res) => {
  try{
    const limit = Math.min(Math.max(1, parseInt(req.query.limit || '60', 10) || 60), 120);
    const ttlMs = Math.min(Math.max(60_000, parseInt(req.query.ttlMs || '900000', 10) || 900_000), 3_600_000); // 1m..60m

    // Filters (best-effort)
    const lang = String(req.query.lang || '').trim().toLowerCase(); // e.g. 'fr'
    // "small" tries to favor smaller creators. Twitch follower counts are not available with an app token,
    // so we approximate using view_count thresholds + diversity (1 VOD per channel).
    const small = String(req.query.small || '').trim() === '1' || String(req.query.small || '').trim().toLowerCase() === 'true';
    const maxViews = Math.min(Math.max(0, parseInt(req.query.maxViews || (small ? '200000' : '0'), 10) || 0), 5_000_000);

    if(__oryonTopVodCache.ts && (Date.now() - __oryonTopVodCache.ts) < ttlMs && Array.isArray(__oryonTopVodCache.items) && __oryonTopVodCache.items.length){
      const filtered = await __filterTopVodItems(__oryonTopVodCache.items, { lang, small, maxViews });
      return res.json({ success:true, cached:true, meta:__oryonTopVodCache.meta, items: filtered.slice(0,limit) });
    }

    const token = await getTwitchToken('app');
    if(!token) return res.json({ success:true, items:[], reason:'missing_app_token' });

    // A) seed streams
    // Twitch has no "global top VOD" endpoint. We build a pool from live streams + top games,
    // then rank VOD archives by views + recency.
    //
    // Important UX detail: if a language is requested (e.g. lang=fr), seeding from FR streams
    // yields dramatically more FR VODs than filtering an EN-heavy global pool after the fact.
    const seedLang = String(req.query.seedLang || lang || '').trim().toLowerCase();

    // 1) language-seeded streams (if requested)
    let streams = [];
    if(seedLang){
      const s1 = await twitchAPI(`streams?first=100&language=${encodeURIComponent(seedLang)}`, token);
      streams = (s1?.data || []).slice(0, 100);
    }

    // 2) global streams as fallback (to fill the pool if needed)
    if(streams.length < 60){
      const s2 = await twitchAPI('streams?first=80', token);
      const more = (s2?.data || []).slice(0, 80);
      const seen = new Set(streams.map(x=>x.user_id).filter(Boolean));
      for(const it of more){
        if(!it?.user_id) continue;
        if(seen.has(it.user_id)) continue;
        streams.push(it);
        seen.add(it.user_id);
        if(streams.length >= 100) break;
      }
    }

    const streamUserIds = [...new Set(streams.map(s=>s.user_id).filter(Boolean))].slice(0, 55);

    // B) top games (optionally language-biased by first taking games currently streamed in seedLang)
    const gamesData = await twitchAPI('games/top?first=25', token);
    const games = (gamesData?.data || []).slice(0,25);
    const gameIds = games.map(g=>g.id).filter(Boolean).slice(0,18);

    const pool = [];

    // fetch videos by user
    const userTasks = streamUserIds.map(uid => async () => {
      // Pull a bit more per channel so filters (FR/small) still leave enough.
      const v = await twitchAPI(`videos?user_id=${encodeURIComponent(uid)}&first=6&type=archive`, token);
      return (v?.data || []).slice(0,6);
    });
    const userResults = await __twitchFetchWithConcurrency(userTasks, 4);
    for(const arr of userResults){ if(Array.isArray(arr)) pool.push(...arr); }

    // fetch videos by game
    const gameTasks = gameIds.map(gid => async () => {
      const v = await twitchAPI(`videos?game_id=${encodeURIComponent(gid)}&first=8&type=archive`, token);
      return (v?.data || []).slice(0,8);
    });
    const gameResults = await __twitchFetchWithConcurrency(gameTasks, 4);
    for(const arr of gameResults){ if(Array.isArray(arr)) pool.push(...arr); }

    // de-dup by video id
    const byId = new Map();
    for(const row of pool){
      if(!row || !row.id) continue;
      if(byId.has(row.id)) continue;
      // basic filtering: public, not too old
      const created = Date.parse(row.created_at || '') || 0;
      const ageDays = created ? ((Date.now()-created)/(24*36e5)) : 0;
      // keep a larger window so FR filters still have enough items
      if(ageDays > 60) continue;
      if(String(row.type||'').toLowerCase() !== 'archive') continue;
      byId.set(row.id, row);
    }

    let items = [...byId.values()]
      .map(v => ({
        type:'vod', provider:'twitch',
        id: v.id,
        title: v.title,
        url: v.url,
        thumbnail_url: __normalizeTwitchThumb(v.thumbnail_url),
        duration: v.duration,
        view_count: v.view_count,
        created_at: v.created_at,
        user_id: v.user_id,
        user_name: v.user_name,
        game_id: v.game_id,
        game_name: v.game_name,
        language: v.language,
        score: __scoreVod(v)
      }))
      .sort((a,b)=> (b.score||0) - (a.score||0))
      .slice(0, Math.max(limit, 60));

    // Best-effort enrichment: broadcaster language from /helix/channels
    const tokenForEnrich = token;
    const uniqUsers = [...new Set(items.map(x=>x.user_id).filter(Boolean))].slice(0, 80);
    const enrichTasks = uniqUsers.map(uid => async ()=>({ uid, ch: await __getChannelInfo(uid, tokenForEnrich) }));
    const enrichRes = await __twitchFetchWithConcurrency(enrichTasks, 4);
    const byUser = new Map();
    for(const r of enrichRes){
      if(r && r.uid) byUser.set(r.uid, r.ch || null);
    }
    items = items.map(it => {
      const ch = byUser.get(it.user_id) || null;
      const bl = ch && ch.broadcaster_language ? String(ch.broadcaster_language).toLowerCase() : '';
      return {
        ...it,
        broadcaster_language: bl,
        broadcaster_name: ch?.broadcaster_name || it.user_name
      };
    });

    // Apply requested filters after caching base list
    const filteredNow = await __filterTopVodItems(items, { lang, small, maxViews });

    const meta = { streams: streams.length, users: streamUserIds.length, games: gameIds.length, pool: pool.length, unique: byId.size, ttlMs };
    __oryonTopVodCache.ts = Date.now();
    __oryonTopVodCache.items = items;
    __oryonTopVodCache.meta = meta;

    return res.json({ success:true, cached:false, meta, items: filteredNow.slice(0,limit) });
  }catch(e){
    console.warn('\u26A0\uFE0F /api/twitch/vods/top', e.message);
    return res.json({ success:true, items:[], reason:'server_error', error:e.message });
  }
});

async function __filterTopVodItems(items, opts){
  const arr = Array.isArray(items) ? items : [];
  const lang = String(opts?.lang || '').trim().toLowerCase();
  const small = !!opts?.small;
  const maxViews = Number(opts?.maxViews || 0) || 0;

  // Language filter: prefer video.language, fallback to broadcaster_language.
  const langFiltered = !lang ? arr : arr.filter(it => {
    const l = String(it.language || it.broadcaster_language || '').toLowerCase();
    return l === lang || l.startsWith(lang);
  });

  // Best-effort "small creators" filter.
  // Twitch follower count is not exposed with an app token, so we use view_count threshold + diversity.
  let out = langFiltered;
  if (maxViews > 0){
    out = out.filter(it => (Number(it.view_count || 0) || 0) <= maxViews);
  }
  if (small){
    const seen = new Set();
    const dedup = [];
    for (const it of out){
      const uid = String(it.user_id || '');
      if (!uid) continue;
      if (seen.has(uid)) continue; // 1 VOD per channel
      seen.add(uid);
      dedup.push(it);
    }
    out = dedup;
  }
  return out;
}


async function runGeminiAnalysis(prompt) {
  if (!aiClient) {
    return { success: false, html_response: "<p style='color:red;'>\u274C IA non initialis\u00E9e.</p>" };
  }

  try {
    const response = await aiClient.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        systemInstruction: "Tu es un expert Data Twitch. R\u00E9ponds UNIQUEMENT en HTML simple (<p>, <h4>, <ul>, <li>, <strong>). Pas de markdown, pas de backticks."
      }
    });

    const text = response.candidates?.[0]?.content?.parts?.[0]?.text || "";
    return { success: true, html_response: text };
  } catch (e) {
    console.error("\u274C Erreur IA:", e);
    return { success: false, html_response: `<p style='color:red;'>\u274C Erreur IA: ${e.message}</p>` };
  }
}

// ---------------------------------------------------------
// AI: short French game descriptions for StreamFlix modal
// ---------------------------------------------------------
const GAME_DESC_CACHE = new Map(); // key -> { t, text }
const GAME_DESC_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

function __getGameDescCache(key){
  const it = GAME_DESC_CACHE.get(key);
  if (!it) return '';
  if ((Date.now() - (it.t||0)) > GAME_DESC_TTL_MS){
    GAME_DESC_CACHE.delete(key);
    return '';
  }
  return String(it.text || '').trim();
}

function __setGameDescCache(key, text){
  const t = String(text || '').trim();
  if (!t) return;
  GAME_DESC_CACHE.set(key, { t: Date.now(), text: t });
}

async function runGeminiPlainText(prompt){
  if (!aiClient) return '';
  try{
    const response = await aiClient.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        systemInstruction: "R\u00E9ponds en FRAN\u00C7AIS, en TEXTE BRUT uniquement (sans HTML, sans markdown). 2-3 phrases maximum."
      }
    });
    return String(response.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
  }catch(e){
    console.error("\u274C Erreur IA (plain):", e.message);
    return '';
  }
}


// =========================================================
// Gemini Operator: Health + Chat
// =========================================================
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    services: {
      gemini: !!aiClient,
      firebase: !!firestoreOk,
      stripe: !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET),
      twitch: !!(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET),
      youtube: !!YOUTUBE_API_KEY,
      steam: !!process.env.STEAM_API_KEY
    },
    corsOrigins: ALLOWED_CORS_ORIGINS,
    timestamp: Date.now()
  });
});

// Simple chat endpoint expected by the front (TwitFlix / IA).
// Body: { "message": "..." }
app.post('/api/chat', heavyLimiter, async (req, res) => {
  try {
    if (!aiClient) return res.status(503).json({ error: 'paid_ai_disabled', message: 'Gemini est désactivé sur SWAPP pour éviter toute facturation.' });
    const message = String((req.body && req.body.message) || '').trim();
    if (!message) return res.status(400).json({ error: 'Message is required.' });

    const response = await aiClient.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: 'user', parts: [{ text: message }] }],
      config: {
        systemInstruction: 'Reponds en FRANCAIS. Reponse courte, claire, sans HTML.'
      }
    });

    const text = String(response.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    return res.json({ reply: text });
  } catch (e) {
    console.error('[IA] /api/chat error:', e && e.message ? e.message : e);
    return res.status(500).json({ error: 'Gemini request failed.' });
  }
});

app.get('/api/ai/game_desc', async (req, res) => {
  try{
    const name = String(req.query.name || req.query.game || '').trim();
    if (!name) return res.status(400).json({ success:false, description:'' });
    const key = name.toLowerCase();
    const cached = __getGameDescCache(key);
    if (cached) return res.json({ success:true, description: cached, cached:true });

    // Compact prompt: usable as a short pitch in the hero/modal
    const prompt = `\u00C9cris une description courte et premium du jeu vid\u00E9o "${name}".\n` +
      `Contraintes:\n- 2 \u00E0 3 phrases maximum\n- ton neutre/premium, orient\u00E9 "\u00E0 regarder"\n- pas de spoilers\n- pas de liens\n- pas de listes\n- en fran\u00E7ais.`;
    const text = await runGeminiPlainText(prompt);
    const out = text || '';
    if (out) __setGameDescCache(key, out);
    return res.json({ success: !!out, description: out, cached:false });
  }catch(e){
    return res.status(500).json({ success:false, description:'', error:e.message });
  }
});

// =========================================================
// 2B. ANALYTICS SCORE
// =========================================================
function computeGrowthScore({ avgViewers = 0, growthPct = 0, volatility = 0, hoursPerWeek = 0 }) {
  const logPart = Math.log10(avgViewers + 1) * 22;             // ~0..66
  const growthPart = clamp(growthPct, -50, 200) * 0.22;        // ~-11..44
  const volPenalty = clamp(volatility, 0, 200) * 0.18;         // ~0..36
  const hoursPart = clamp(hoursPerWeek, 0, 80) * 0.25;         // ~0..20
  const raw = 15 + logPart + growthPart + hoursPart - volPenalty;
  return Math.round(clamp(raw, 0, 100));
}

// =========================================================
// 2C. CRON SNAPSHOTS -> Firestore
// =========================================================
const ENABLE_CRON = false; // Retired Firestore-only job, never opt in again.
const SNAPSHOT_EVERY_MIN = parseInt(process.env.SNAPSHOT_EVERY_MIN || '5', 10);

// Tracked channels (targeted collection for 20-200 viewers):
// - stored by Twitch user_id (stable)
// - snapshots collected even if the channel is not in top100 FR
const ENABLE_TRACKED_CRON = false; // Retired Firestore-only job, never opt in again.
const TRACKED_EVERY_MIN = parseInt(process.env.TRACKED_EVERY_MIN || String(SNAPSHOT_EVERY_MIN || 5), 10);
const TRACKED_MAX = parseInt(process.env.TRACKED_MAX || '500', 10);

function chunk(arr, size){
  const out = [];
  for(let i=0;i<arr.length;i+=size) out.push(arr.slice(i,i+size));
  return out;
}

async function resolveTwitchUserByLogin(login){
  const l = String(login||'').trim().toLowerCase();
  if(!l) return null;
  const data = await twitchAPI(`users?login=${encodeURIComponent(l)}`);
  const u = data?.data?.[0];
  if(!u?.id) return null;
  return {
    id: String(u.id),
    login: String(u.login || l),
    display_name: String(u.display_name || u.login || l),
    profile_image_url: u.profile_image_url || null
  };
}

// API: add/enable a tracked channel by login (server resolves to user_id)
app.post('/api/tracked_channels/add', async (req, res) => {
  if(!FIRESTORE_RUNTIME_ENABLED)return res.status(410).json({success:false,error:'legacy_firestore_tracking_retired'});
  try{
    const login = String(req.body?.login || req.query?.login || '').trim();
    if(!login) return res.status(400).json({ success:false, message:'login requis' });
    const enabled = String(req.body?.enabled ?? req.query?.enabled ?? 'true').toLowerCase() !== 'false';
    const u = await resolveTwitchUserByLogin(login);
    if(!u) return res.status(404).json({ success:false, message:'Utilisateur Twitch introuvable' });

    const ref = db.collection('tracked_channels').doc(u.id);
    await ref.set({
      twitch_user_id: u.id,
      login: u.login,
      display_name: u.display_name,
      profile_image_url: u.profile_image_url,
      enabled,
      updated_at: admin.firestore.Timestamp.fromMillis(Date.now()),
      created_at: admin.firestore.FieldValue.serverTimestamp()
    }, { merge:true });

    return res.json({ success:true, channel:{ id:u.id, login:u.login, display_name:u.display_name, enabled } });
  }catch(e){
    return res.status(500).json({ success:false, message:e.message });
  }
});

app.post('/api/tracked_channels/disable', async (req, res) => {
  if(!FIRESTORE_RUNTIME_ENABLED)return res.status(410).json({success:false,error:'legacy_firestore_tracking_retired'});
  try{
    const id = String(req.body?.user_id || req.query?.user_id || '').trim();
    if(!id) return res.status(400).json({ success:false, message:'user_id requis' });
    await db.collection('tracked_channels').doc(id).set({
      enabled:false,
      updated_at: admin.firestore.Timestamp.fromMillis(Date.now())
    }, { merge:true });
    return res.json({ success:true });
  }catch(e){
    return res.status(500).json({ success:false, message:e.message });
  }
});

app.get('/api/tracked_channels/list', async (req, res) => {
  if(!FIRESTORE_RUNTIME_ENABLED)return res.status(410).json({success:false,error:'legacy_firestore_tracking_retired'});
  try{
    const limit = Math.min(parseInt(String(req.query.limit || '50'),10) || 50, 200);
    const q = await db.collection('tracked_channels').orderBy('updated_at','desc').limit(limit).get();
    const items = [];
    q.forEach(d => items.push({ id:d.id, ...(d.data()||{}) }));
    return res.json({ success:true, items });
  }catch(e){
    return res.status(500).json({ success:false, message:e.message });
  }
});

let __channelMetaFirestoreDisabled = false;
let __legacyFirestoreAnalyticsDenied = false;
let __oryonGenericFirestoreDenied = false;
const isFirestorePermissionDenied = e => /PERMISSION_DENIED|permission denied on resource/i.test(String(e?.message||e));
async function upsertChannelMetaFromStream(stream, nowMs) {
  if (!FIRESTORE_RUNTIME_ENABLED || __channelMetaFirestoreDisabled || __legacyFirestoreAnalyticsDenied) return;
  if (!(firestoreOk && db && typeof db.collection === 'function')) return;
  const uid = safeDocId(stream.user_id ?? stream.userId);
  if (!uid) return;
  const ref = db.collection('channels').doc(uid);
  try {
    const snap = await ref.get();
    const payload = {
      login: stream.user_login || null,
      display_name: stream.user_name || null,
      language: stream.language || null,
      current_game_id: stream.game_id || null,
      current_game_name: stream.game_name || null,
      last_seen_live: admin.firestore.Timestamp.fromMillis(nowMs)
    };
    if (!snap.exists) payload.first_seen = admin.firestore.Timestamp.fromMillis(nowMs);
    await ref.set(payload, { merge: true });
  } catch (e) {
    const msg = String(e && e.message || e);
    if (isFirestorePermissionDenied(e)) {
      __channelMetaFirestoreDisabled = true;
      __legacyFirestoreAnalyticsDenied = true;
      console.warn('[SWAPP] Legacy Firestore analytics disabled after PERMISSION_DENIED; public routes remain active.');
      return;
    }
    if (msg.includes('google-gax') && msg.includes('fallback')) {
      __channelMetaFirestoreDisabled = true;
      console.error('❌ [FIRESTORE] upsertChannelMetaFromStream désactivé: dépendances Google incompatibles. Corriger package.json puis réinstaller node_modules. Détail:', msg);
      return;
    }
    console.error("❌ [FIRESTORE] upsertChannelMetaFromStream:", msg);
  }
}

async function upsertGameMeta(gameId, gameName) {
  if (!FIRESTORE_RUNTIME_ENABLED || !gameId) return;
  try {
    await db.collection('games').doc(String(gameId)).set({
      name: gameName || null,
      last_seen: admin.firestore.Timestamp.fromMillis(Date.now())
    }, { merge: true });
  } catch (e) {}
}

// Firestore document IDs cannot be empty and must not introduce "//" in a path.
function safeDocId(v) {
  const id = String(v ?? '').trim();
  if (!id || id === 'undefined' || id === 'null') return null;
  return id;
}

async function updateDailyRollupsForStream(stream, nowMs) {
  if (!FIRESTORE_RUNTIME_ENABLED || __legacyFirestoreAnalyticsDenied) return;
  const viewers = Number(stream.viewer_count || 0);
  const dayKey = yyyy_mm_dd_from_ms(nowMs);
  if (!dayKey) {
    console.warn('\u26A0\uFE0F [CRON] dayKey vide, rollup ignor\u00E9');
    return;
  }

  const uid = safeDocId(stream.user_id ?? stream.userId ?? stream.channel_id ?? stream.channelId);
  if (!uid) {
    console.warn('\u26A0\uFE0F [CRON] stream sans user_id, rollup ignor\u00E9');
    return;
  }

  let chDailyRef;
  try {
    chDailyRef = db.collection('channels').doc(uid)
      .collection('daily_stats').doc(dayKey);
  } catch (e) {
    console.error('\u274C [DAILY] Ref Firestore invalide (channel/day):', e.message);
    return;
  }

  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(chDailyRef);
      const prev = snap.exists ? snap.data() : {};
      const prevPeak = Number(prev.peak_viewers || 0);
      const prevSamples = Number(prev.samples || 0);
      const prevSum = Number(prev.total_viewers_sum || 0);

      const nextSamples = prevSamples + 1;
      const nextSum = prevSum + viewers;
      const nextPeak = viewers > prevPeak ? viewers : prevPeak;

      tx.set(chDailyRef, {
        day: dayKey,
        samples: nextSamples,
        total_viewers_sum: nextSum,
        avg_viewers: Math.round(nextSum / nextSamples),
        peak_viewers: nextPeak,
        minutes_live_est: nextSamples * SNAPSHOT_EVERY_MIN,
        top_game_id: stream.game_id || null,
        top_game_name: stream.game_name || null,
        updated_at: admin.firestore.Timestamp.fromMillis(nowMs)
      }, { merge: true });
    });
  } catch (e) {
    if (isFirestorePermissionDenied(e)) { __legacyFirestoreAnalyticsDenied = true; return; }
    console.error("\u274C [DAILY] channel rollup:", e.message);
  }
}

async function collectAnalyticsSnapshot() {
  if (!FIRESTORE_RUNTIME_ENABLED || __legacyFirestoreAnalyticsDenied) return;
  const now = Date.now();
  try {
    const data = await twitchAPI('streams?first=100&language=fr');
    const streams = data?.data || [];
    console.log(`[CRON] streams r\u00E9cup\u00E9r\u00E9s: ${streams.length}`);

    let totalViewers = 0;
    const rollupPromises = [];

    let batch = db.batch();
    let ops = 0;
    const commitIfNeeded = async () => {
      if (ops >= 450) {
        await batch.commit();
        batch = db.batch();
        ops = 0;
      }
    };

    for (const s of streams) {
      const uid = safeDocId(s.user_id ?? s.userId);
      if (!uid) {
        console.warn('\u26A0\uFE0F [CRON] stream ignor\u00E9 (user_id manquant)');
        continue;
      }
      totalViewers += (s.viewer_count || 0);

      await upsertChannelMetaFromStream(s, now);
      await upsertGameMeta(s.game_id, s.game_name);
      rollupPromises.push(updateDailyRollupsForStream(s, now));

      const chRef = db.collection('channels').doc(uid)
        .collection('hourly_stats').doc(String(now));
      batch.set(chRef, {
        timestamp: now,
        viewers: s.viewer_count || 0,
        game_id: s.game_id || null,
        game_name: s.game_name || null,
        title: s.title || null,
        language: s.language || null
      }, { merge: false });
      ops++; await commitIfNeeded();

      if (s.game_id) {
        const gRef = db.collection('games').doc(String(s.game_id))
          .collection('hourly_stats').doc(`${uid}_${now}`);
        batch.set(gRef, {
          timestamp: now,
          channel_id: uid,
          viewers: s.viewer_count || 0
        }, { merge: false });
        ops++; await commitIfNeeded();
      }
    }

    const globalRef = db.collection('stats_history').doc(String(now));
    batch.set(globalRef, {
      timestamp: admin.firestore.Timestamp.fromMillis(now),
      timestamp_ms: now,
      total_viewers: totalViewers,
      channels_live: streams.length,
      top_game: streams[0]?.game_name || null
    }, { merge: false });
    ops++; await commitIfNeeded();

    await batch.commit();
    await Promise.allSettled(rollupPromises);

    console.log(`\uD83D\uDCCA [CRON] Snapshot saved: viewers=${totalViewers}, live=${streams.length}`);
  } catch (e) {
    if (isFirestorePermissionDenied(e)) { __legacyFirestoreAnalyticsDenied = true; console.warn('[SWAPP] Legacy Firestore snapshot disabled after PERMISSION_DENIED.'); return; }
    console.error("\u274C [CRON] Snapshot error:", e.message);
  }
}

// ---------------------------------------------------------
// Tracked channels snapshots (by Twitch user_id)
// ---------------------------------------------------------
async function updateTrackedDailyRollups(userId, snapObj, nowMs){
  if(!FIRESTORE_RUNTIME_ENABLED)return;
  const viewers = Number(snapObj.viewer_count || 0);
  const dayKey = yyyy_mm_dd_from_ms(nowMs);
  if (!dayKey) return;
  const tid = safeDocId(userId);
  if (!tid) return;
  let ref;
  try {
    ref = db.collection('tracked_channels').doc(tid)
      .collection('daily').doc(dayKey);
  } catch (e) {
    console.error('\u274C [TRACKED] Ref Firestore invalide (tracked/day):', e.message);
    return;
  }
  try{
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      const prev = s.exists ? s.data() : {};
      const prevSamples = Number(prev.samples || 0);
      const prevSum = Number(prev.total_viewers_sum || 0);
      const prevPeak = Number(prev.peak_viewers || 0);
      const prevLive = Number(prev.live_samples || 0);

      const isLive = !!snapObj.is_live;
      const nextSamples = prevSamples + 1;
      const nextSum = prevSum + viewers;
      const nextPeak = viewers > prevPeak ? viewers : prevPeak;
      const nextLive = prevLive + (isLive ? 1 : 0);

      tx.set(ref, {
        day: dayKey,
        samples: nextSamples,
        live_samples: nextLive,
        total_viewers_sum: nextSum,
        avg_viewers: Math.round(nextSum / nextSamples),
        peak_viewers: nextPeak,
        minutes_checked_est: nextSamples * TRACKED_EVERY_MIN,
        minutes_live_est: nextLive * TRACKED_EVERY_MIN,
        last_game_id: snapObj.game_id || null,
        last_game_name: snapObj.game_name || null,
        updated_at: admin.firestore.Timestamp.fromMillis(nowMs)
      }, { merge:true });
    });
  }catch(e){
    console.error('\u274C [TRACKED][DAILY] rollup:', e.message);
  }
}

async function collectTrackedSnapshot(){
  if(!FIRESTORE_RUNTIME_ENABLED)return;
  const now = Date.now();
  try{
    const q = await db.collection('tracked_channels')
      .where('enabled','==', true)
      .limit(TRACKED_MAX)
      .get();
    const tracked = [];
    q.forEach(d => {
      const data = d.data() || {};
      const id = String(d.id);
      if(id) tracked.push({ id, ...data });
    });
    if(!tracked.length) return;

    // Query Twitch in chunks of 100 user_ids
    const ids = tracked.map(t => String(t.twitch_user_id || t.id)).filter(Boolean);
    const chunks = chunk(ids, 100);
    const liveMap = new Map(); // user_id -> stream

    for(const part of chunks){
      const qs = part.map(id => `user_id=${encodeURIComponent(id)}`).join('&');
      const data = await twitchAPI(`streams?first=100&${qs}`);
      const streams = data?.data || [];
      for(const s of streams){
        liveMap.set(String(s.user_id), s);
      }
    }

    let batch = db.batch();
    let ops = 0;
    const commitIfNeeded = async () => {
      if (ops >= 450) {
        await batch.commit();
        batch = db.batch();
        ops = 0;
      }
    };

    const rollups = [];

    for(const t of tracked){
      const uid = safeDocId(t.twitch_user_id || t.id);
      if (!uid) {
        console.warn('\u26A0\uFE0F [TRACKED] entr\u00E9e sans twitch_user_id, ignor\u00E9e');
        continue;
      }
      const s = liveMap.get(uid);
      const isLive = !!s;
      const snapObj = {
        timestamp: now,
        is_live: isLive,
        viewer_count: isLive ? (s.viewer_count || 0) : 0,
        game_id: isLive ? (s.game_id || null) : null,
        game_name: isLive ? (s.game_name || null) : null,
        title: isLive ? (s.title || null) : null,
        started_at: isLive ? (s.started_at || null) : null,
        language: isLive ? (s.language || null) : null
      };

      // update metadata
      let metaRef;
      try {
        metaRef = db.collection('tracked_channels').doc(uid);
      } catch (e) {
        console.error('\u274C [TRACKED] Ref Firestore invalide (tracked/meta):', e.message);
        continue;
      }
      batch.set(metaRef, {
        twitch_user_id: uid,
        login: isLive ? (s.user_login || t.login || null) : (t.login || null),
        display_name: isLive ? (s.user_name || t.display_name || null) : (t.display_name || null),
        last_checked: admin.firestore.Timestamp.fromMillis(now),
        last_seen_live: isLive ? admin.firestore.Timestamp.fromMillis(now) : (t.last_seen_live || null),
        current_game_id: snapObj.game_id,
        current_game_name: snapObj.game_name,
        current_viewers: snapObj.viewer_count,
        updated_at: admin.firestore.Timestamp.fromMillis(now)
      }, { merge:true });
      ops++; await commitIfNeeded();

      let snapRef;
      try {
        snapRef = db.collection('tracked_channels').doc(uid)
          .collection('snapshots').doc(String(now));
      } catch (e) {
        console.error('\u274C [TRACKED] Ref Firestore invalide (tracked/snap):', e.message);
        continue;
      }
      batch.set(snapRef, snapObj, { merge:false });
      ops++; await commitIfNeeded();

      rollups.push(updateTrackedDailyRollups(uid, snapObj, now));
    }

    await batch.commit();
    await Promise.allSettled(rollups);
    console.log(`\uD83D\uDCCC [TRACKED] Snapshot saved: tracked=${tracked.length}, live=${liveMap.size}`);
  }catch(e){
    console.error('\u274C [TRACKED] Snapshot error:', e.message);
  }
}

if (ENABLE_CRON) {
  console.log(` - CRON ENABLED = true`);
  setInterval(collectAnalyticsSnapshot, SNAPSHOT_EVERY_MIN * 60 * 1000);
  collectAnalyticsSnapshot().catch(() => {});
}

if (ENABLE_TRACKED_CRON) {
  console.log(` - TRACKED CRON ENABLED = true`);
  setInterval(collectTrackedSnapshot, TRACKED_EVERY_MIN * 60 * 1000);
  collectTrackedSnapshot().catch(() => {});
}

// =========================================================
// 3. AUTH (MULTI-USER SAFE)
// =========================================================
app.get('/twitch_auth_start', authLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const creatorLink = req.query.mode === 'link';
  if(creatorLink){
    await restoreOryonSessionFromRememberCookie(req, res, {allowUserRecovery:false});
    if(!req.session?.oryonUser?.id) return res.status(401).send('Connecte-toi d’abord à ton compte SWAPP, puis ouvre le tableau de bord.');
    await ORYON_USERS_READY.catch(()=>{});
    if((!SWAPP_MYSQL_ACCOUNTS || !swappMysqlAccountsReady)) return res.status(503).send('Comptes SWAPP temporairement indisponibles.');
  }
  const cfg = validateTwitchOAuthConfig(req);
  if(!cfg.ok){
    recordSwappError('twitch_oauth_config', req, cfg.publicError || 'Configuration Twitch invalide', { expected:cfg.expected, configured:cfg.configured ? 'configured' : 'missing' });
    return res.status(500).send(cfg.publicError || 'Configuration Twitch invalide.');
  }

  // The authorization request and its callback must use the same first-party host.
  // iOS Safari isolates cookies between swapp.tv, www.swapp.tv and standalone web apps.
  const callbackUrl = new URL(REDIRECT_URI);
  if((req.get('host') || '').toLowerCase() !== callbackUrl.host.toLowerCase()){
    const canonicalStart = new URL('/twitch_auth_start', callbackUrl.origin);
    if(req.query.returnTo) canonicalStart.searchParams.set('returnTo', safeNextRedirect(req.query.returnTo, '/decouvrir'));
    if(creatorLink) canonicalStart.searchParams.set('mode', 'link');
    return res.redirect(302, canonicalStart.href);
  }

  const { state, cookieValue } = newTwitchOAuthState(oauthSigningSecret);
  req.session.twitch_oauth_state = state;
  req.session.twitch_return_to = creatorLink ? '/dashboard?twitch=linked' : safeNextRedirect(req.query.returnTo, '/decouvrir');
  req.session.twitch_link_user_id = creatorLink ? String(req.session.oryonUser.id) : null;
  if(creatorLink){
    res.cookie(CREATOR_TWITCH_LINK_COOKIE, issueCreatorTwitchLinkProof({
      state, userId:req.session.oryonUser.id, secret:oauthSigningSecret
    }), {httpOnly:true,sameSite:'lax',secure:IS_PROD,path:'/',maxAge:CREATOR_TWITCH_LINK_TTL_MS});
  }else{
    res.clearCookie(CREATOR_TWITCH_LINK_COOKIE,{sameSite:'lax',secure:IS_PROD,path:'/'});
  }
  // A short-lived first-party proof protects callbacks when the in-memory
  // Express session is lost during the external OAuth round-trip.
  res.cookie(TWITCH_OAUTH_COOKIE_NAME, cookieValue, {
    httpOnly: true, sameSite: 'lax', secure: IS_PROD, path: '/', maxAge: TWITCH_OAUTH_TTL_MS
  });

  const url = new URL('https://id.twitch.tv/oauth2/authorize');
  url.searchParams.set('client_id', TWITCH_CLIENT_ID);
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'user:read:follows');
  url.searchParams.set('state', state);

  // Finish writing the session before Safari leaves SWAPP.
  req.session.save((err) => {
    if(err){
      recordSwappError('twitch_oauth_session_save', req, err);
      return res.status(503).send('Session Twitch indisponible. Réessaie la connexion.');
    }
    res.redirect(url.href);
  });
});

app.get('/twitch_auth_callback', authLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { code, state } = req.query;
  const stateCookie = req.cookies?.[TWITCH_OAUTH_COOKIE_NAME];
  const creatorLinkCookie = req.cookies?.[CREATOR_TWITCH_LINK_COOKIE];
  const creatorLinkSessionId = req.session?.twitch_link_user_id || null;
  const creatorLinkIntent = Boolean(creatorLinkCookie || creatorLinkSessionId);
  // Consume both one-use proofs, including on a failed or cancelled callback.
  res.clearCookie(TWITCH_OAUTH_COOKIE_NAME, { sameSite:'lax', secure:IS_PROD, path:'/' });
  res.clearCookie(CREATOR_TWITCH_LINK_COOKIE, { sameSite:'lax', secure:IS_PROD, path:'/' });
  if(req.query?.error){
    recordSwappError('twitch_oauth_denied', req, req.query.error_description || req.query.error);
    return res.status(401).send('Connexion Twitch refusée ou annulée.');
  }
  if(!code){
    recordSwappError('twitch_oauth_missing_code', req, 'Code OAuth Twitch manquant');
    return res.status(400).send('Code Twitch manquant. Relance la connexion.');
  }

  const proof = verifyTwitchOAuthState({
    state,
    sessionState: req.session?.twitch_oauth_state,
    cookieValue: stateCookie,
    secret: oauthSigningSecret
  });
  if(!proof){
    recordSwappError('twitch_oauth_state', req, 'State OAuth Twitch invalide', {
      sessionStatePresent: Boolean(req.session?.twitch_oauth_state),
      stateCookiePresent: Boolean(stateCookie),
      host: req.get('host') || ''
    });
    return res.status(403).send('Connexion Twitch expirée ou interrompue. Retourne sur SWAPP et relance la connexion.');
  }
  // Twitch login alone never creates a SWAPP account link.
  let creatorLinkOwnerId = null;
  if(creatorLinkIntent){
    const boundOwner = verifyCreatorTwitchLinkProof({
      state, cookieValue:creatorLinkCookie, secret:oauthSigningSecret
    });
    if(boundOwner && creatorLinkSessionId && boundOwner !== String(creatorLinkSessionId))
      return res.status(403).send('Association Twitch interrompue : identité SWAPP différente.');
    creatorLinkOwnerId = boundOwner || (proof === 'session' ? creatorLinkSessionId : null);
    await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false});
    if(!creatorLinkOwnerId || !req.session?.oryonUser?.id ||
       String(req.session.oryonUser.id) !== String(creatorLinkOwnerId))
      return res.status(403).send('Reconnecte-toi à SWAPP avant de lier Twitch.');
  }
  req.session.twitch_oauth_state = null;
  req.session.twitch_link_user_id = null;

  try {
    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: TWITCH_CLIENT_ID,
        client_secret: TWITCH_CLIENT_SECRET,
        code: String(code || ''),
        grant_type: 'authorization_code',
        redirect_uri: REDIRECT_URI
      })
    });

    const tokenData = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenData?.access_token) {
      recordSwappError('twitch_token_exchange', req, tokenData?.message || tokenData?.error_description || tokenData?.error || `Twitch token ${tokenRes.status}`, { status: tokenRes.status });
      return res.status(401).send('Erreur Token Twitch. Vérifie TWITCH_REDIRECT_URI et relance la connexion.');
    }

    const userRes = await twitchAPI('users', tokenData.access_token);
    const user = userRes?.data?.[0];
    if (!user) {
      recordSwappError('twitch_user_fetch', req, 'Twitch n’a pas renvoyé de profil utilisateur');
      return res.status(401).send('Erreur utilisateur Twitch. Relance la connexion.');
    }

    // \u2705 Stockage par utilisateur: SESSION (multi-user)
    const twitchSession = {
      display_name: user.display_name,
      login: user.login,
      id: user.id,
      profile_image_url: user.profile_image_url,
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || null,
      expiry: Date.now() + (Number(tokenData.expires_in || 0) * 1000)
    };

    if(creatorLinkOwnerId){
      await ORYON_USERS_READY.catch(()=>{});
      if((!SWAPP_MYSQL_ACCOUNTS || !swappMysqlAccountsReady))
        return res.status(503).send('Stockage des comptes SWAPP indisponible. Association non enregistrée.');
      const users = readOryonUsers();
      const owner = (users.users||[]).find(x => String(x.id) === String(creatorLinkOwnerId));
      if(!owner) return res.status(401).send('Compte SWAPP introuvable. Association non effectuée.');
      if(findExistingTwitchOwner(users.users,user.id,creatorLinkOwnerId))
        return res.status(409).send('Cette chaîne Twitch est déjà liée à un autre compte SWAPP.');
      owner.twitch_link = {...twitchSession,linkedAt:Date.now()};
      const saved = await writeOryonUsersAndWait(users);
      if(saved?.error) return res.status(503).send('Association non sauvegardée. Réessaie.');
    }
    // Legacy Twitch OAuth still permits Twitch-only sessions, not account linking.
    req.session.twitchUser = twitchSession;

    // If Steam was connected before Twitch, persist it now so it becomes permanent.
    try{
      if(req.session?.steam?.steamid){
        await setBillingSteam(req.session.twitchUser, req.session.steam);
      }
    }catch(_){ }

    // Retour normal sur le site, sans popup fragile.
    const returnTo = safeNextRedirect(req.session.twitch_return_to, '/decouvrir');
    req.session.twitch_return_to = null;
    req.session.save(() => {
      res.redirect(returnTo);
    });

  } catch (e) {
    recordSwappError('twitch_oauth_callback', req, e);
    res.status(500).send('Erreur Serveur Twitch. Consulte le diagnostic admin.');
  }
});

app.post('/twitch_logout', (req, res) => {
  try{
    const local = req.session?.oryonUser;
    if(local?.id){
      const ud = readOryonUsers();
      const ou = (ud.users||[]).find(x => x.id === local.id);
      if(ou){ ou.twitch_link = null; writeOryonUsers(ud); }
    }
  }catch(e){ console.warn('[ORYON] unlink twitch failed:', e.message); }
  req.session.twitchUser = null;
  req.session.save(() => res.json({ success: true }));
});

app.get('/twitch_user_status', async (req, res) => {
  const u = await refreshTwitchUserSession(req);

  if (u && (!u.expiry || u.expiry > Date.now())) {
    return res.json({
      is_connected: true,
      display_name: u.display_name,
      login: u.login || '',
      id: u.id || '',
      profile_image_url: u.profile_image_url,
      is_admin: isAdminTwitchUser(u),
      role: isAdminTwitchUser(u) ? 'admin' : 'user'
    });
  }

  // Session expir\u00E9e -> purge
  if (req.session) req.session.twitchUser = null;

  res.json({ is_connected: false });
});


// Creator linkage is owned by SWAPP account, not by Twitch login alone.
app.get('/api/creator/twitch/status', async (req,res)=>{
  res.set('Cache-Control','no-store');
  await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false});
  const id=req.session?.oryonUser?.id;
  if(!id)return res.status(401).json({success:false,error:'swapp_account_required'});
  await ORYON_USERS_READY.catch(()=>{});
  if(!SWAPP_MYSQL_ACCOUNTS||!swappMysqlAccountsReady)
    return res.status(503).json({success:false,error:'mysql_accounts_unavailable'});
  const owner=(readOryonUsers().users||[]).find(u=>String(u.id)===String(id));
  if(!owner)return res.status(401).json({success:false,error:'swapp_account_missing'});
  const tw=owner.twitch_link;
  return res.json({success:true,linked:Boolean(tw?.id),
    twitch:tw?.id?{id:String(tw.id),login:String(tw.login||''),
      display_name:String(tw.display_name||tw.login||''),
      profile_image_url:String(tw.profile_image_url||''),
      authorization_valid:Boolean(tw.access_token&&(!tw.expiry||tw.expiry>Date.now()))}:null});
});

app.post('/api/creator/twitch/unlink',mutationLimiter,async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(req.get('x-swapp-creator-action')!=='unlink')
    return res.status(403).json({success:false,error:'invalid_action'});
  const origin=req.get('origin');
  if(origin){let host='';try{host=new URL(origin).host.toLowerCase();}catch(_){}
    if(!host||host!==String(req.get('host')||'').toLowerCase())
      return res.status(403).json({success:false,error:'origin_denied'});
  }
  await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false});
  const id=req.session?.oryonUser?.id;
  if(!id)return res.status(401).json({success:false,error:'swapp_account_required'});
  await ORYON_USERS_READY.catch(()=>{});
  if(!SWAPP_MYSQL_ACCOUNTS||!swappMysqlAccountsReady)
    return res.status(503).json({success:false,error:'mysql_accounts_unavailable'});
  try{
    const data=readOryonUsers();
    const owner=(data.users||[]).find(u=>String(u.id)===String(id));
    if(!owner)return res.status(401).json({success:false,error:'swapp_account_missing'});
    const twId=owner.twitch_link?.id||null;
    owner.twitch_link=null;
    const saved=await writeOryonUsersAndWait(data);
    if(saved?.error)return res.status(503).json({success:false,error:'persistence_unavailable'});
    if(twId&&String(req.session?.twitchUser?.id||'')===String(twId))req.session.twitchUser=null;
    req.session.save(err=>err?res.status(503).json({success:false,error:'session_save_failed'}):res.json({success:true,linked:false}));
  }catch(e){recordSwappError('creator_twitch_unlink',req,e);
    res.status(503).json({success:false,error:'persistence_unavailable'});}
});

// =========================================================
// ORYON — comptes locaux, lives natifs publics, Twitch suivis
// =========================================================
const ORYON_DATA_DIR = process.env.ORYON_DATA_DIR || __dirname;
const ORYON_USERS_FILE = path.join(ORYON_DATA_DIR, '.oryon-users.json');
let __oryonUsersCache = null;
let __oryonUsersPersistence = 'json-local';
// Account storage can be moved to Hostinger MySQL without changing the rest of SWAPP.
const SWAPP_MYSQL_ACCOUNTS=String(process.env.SWAPP_ACCOUNT_STORE||'').trim().toLowerCase()==='mysql';
const swappMysqlAccountsModule=SWAPP_MYSQL_ACCOUNTS?require('./modules/swapp-oryon-mysql-accounts'):null;
const swappMysqlAccounts=SWAPP_MYSQL_ACCOUNTS
 ?swappMysqlAccountsModule.createMysqlAccountsStore({
   uri:process.env.SWAPP_ACCOUNT_MYSQL_URL||process.env.SWAPP_MYSQL_URL||process.env.DATABASE_URL
  }):null;
let swappMysqlAccountsReady=false;
const swappMysqlAccountsRecovery=SWAPP_MYSQL_ACCOUNTS
 ?swappMysqlAccountsModule.createMysqlAccountsRecovery({
   isReady:()=>swappMysqlAccountsReady,
   load:()=>loadOryonUsersPersistent(),
   retryDelayMs:5000
  }):null;
// Swapp streamer/channel hardening. No visual change: this only normalizes persistent
// channel data so every account has a stable public channel and reliable live status.
const SWAPP_CHANNEL_SCHEMA_VERSION = 3;
const {normalizeChannelTheme}=require('./modules/swapp-channel-theme');
const {normalizeChannelSocialLinks}=require('./modules/swapp-channel-social-links');
// Publicly report monetisation unavailability, never claim unverified paid credits.
require('./modules/swapp-eclats').installEclatsStatus({app});
// Paid creator subscriptions are visible, but checkout stays unavailable without settled billing.
require('./modules/swapp-channel-subscription-status').installChannelSubscriptionStatus({app});
function swappChannelPathForLogin(login){
  const clean = normalizeOryonLogin(login);
  return clean ? '/' + encodeURIComponent(clean) : '';
}
function normalizeArrayUnique(values, normalizer = x => String(x || '').trim(), limit = 80){
  const out = [];
  const seen = new Set();
  for(const raw of Array.isArray(values) ? values : []){
    const val = normalizer(raw);
    if(!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
    if(out.length >= limit) break;
  }
  return out;
}
function ensureOryonUserShape(user, options = {}){
  if(!user || typeof user !== 'object') return user;
  const now = Date.now();
  const login = normalizeOryonLogin(user.login || user.username || user.name || '');
  if(login) user.login = login;
  if(!user.id) user.id = crypto.randomBytes(12).toString('hex');
  if(!user.createdAt) user.createdAt = now;
  if(!user.display_name) user.display_name = user.login || 'Streamer';
  user.display_name = String(user.display_name || user.login || 'Streamer').trim().slice(0,40) || user.login;
  user.channel_id = String(user.channel_id || user.id);
  user.channel_schema_version = SWAPP_CHANNEL_SCHEMA_VERSION;
  user.channel_public = user.channel_public !== false;
  user.channel_createdAt = Number(user.channel_createdAt || user.createdAt || now);
  user.channel_updatedAt = Number(user.channel_updatedAt || user.updatedAt || user.createdAt || now);
  user.public_path = swappChannelPathForLogin(user.login);
  user.public_url = user.public_path;
  user.language = String(user.language || 'fr').trim().slice(0,16) || 'fr';
  user.content_rating = String(user.content_rating || 'general').trim().slice(0,30) || 'general';
  user.tags = safeTags(user.tags || []);
  user.following = normalizeArrayUnique(user.following, normalizeOryonLogin, 500);
  user.liked_channels = normalizeArrayUnique(user.liked_channels, normalizeOryonLogin, 500);
  user.swapp_likes = normalizeArrayUnique(user.swapp_likes, x => String(x || '').trim().slice(0,180), 1000);
  user.followers_count = Math.max(0, Number(user.followers_count || 0));
  user.likes_count = Math.max(0, Number(user.likes_count || 0));
  user.channel_badges = Array.isArray(user.channel_badges) ? user.channel_badges.slice(0,8) : [];
  user.channel_panels = Array.isArray(user.channel_panels) ? user.channel_panels.slice(0,8) : [];
  user.channel_vignettes = Array.isArray(user.channel_vignettes) ? user.channel_vignettes.slice(0,8) : [];
  user.channel_links = Array.isArray(user.channel_links) ? user.channel_links.slice(0,8) : [];
  user.channel_theme=normalizeChannelTheme(user.channel_theme,user.login);
  user.channel_social_links=normalizeChannelSocialLinks(user.channel_social_links);
  if(options.ensureStreamKey && !user.stream_key) user.stream_key = makeOryonStreamKey();
  const localFresh = user.local_agent_live && Number(user.local_agent_last_seen || 0) && (now - Number(user.local_agent_last_seen || 0) <= oryonLiveSignalTimeoutMs());
  const nativeLive = String(user.live_status || '').toLowerCase() === 'live' && Number(user.live_started_at || 0) && !Number(user.last_live_ended_at || 0);
  if(localFresh || nativeLive) user.live_status = 'live';
  else if(user.live_status === 'live' && !localFresh && !nativeLive) user.live_status = 'offline';
  if(!user.live_status) user.live_status = user.local_agent_live ? 'live' : 'offline';
  if(user.live_status !== 'live') user.local_agent_live = !!localFresh;
  return user;
}
function normalizeOryonUsersPayload(data, options = { ensureStreamKey:true }){
  const rawUsers = Array.isArray(data?.users) ? data.users : [];
  const users = [];
  const seenIds = new Set();
  const seenLogins = new Set();
  const loginConflicts = [];
  for(const raw of rawUsers){
    const u = ensureOryonUserShape(raw, options);
    if(!u?.login) continue;
    const idKey = String(u.id || '');
    if(idKey && seenIds.has(idKey)) continue;
    if(seenLogins.has(u.login)){
      loginConflicts.push(u.login);
      u.channel_conflict = true;
      // Keep the first owner of the public URL. Duplicate accounts must be resolved manually,
      // not silently renamed, because /pseudo is a public identity.
      continue;
    }
    seenIds.add(idKey);
    seenLogins.add(u.login);
    users.push(u);
  }
  return { users, login_conflicts: loginConflicts };
}
function oryonLoginAvailable(data, login, exceptUserId = ''){
  const target = normalizeOryonLogin(login);
  if(!target) return false;
  return !(Array.isArray(data?.users) ? data.users : []).some(u => normalizeOryonLogin(u.login) === target && String(u.id || '') !== String(exceptUserId || ''));
}
function markOryonLiveFields(user, active, meta = {}){
  if(!user) return user;
  const now = Date.now();
  ensureOryonUserShape(user, { ensureStreamKey: true });
  user.local_agent_last_seen = now;
  user.channel_last_seen = now;
  if(active){
    if(user.live_status !== 'live' || !user.live_started_at) user.live_started_at = now;
    user.live_status = 'live';
    user.local_agent_live = meta.localAgent === false ? !!user.local_agent_live : true;
    user.last_live_ended_at = null;
    user.current_live_title = String(meta.title || user.current_live_title || `Live de ${user.display_name || user.login}`).trim().slice(0,120);
    user.current_live_category = String(meta.category || user.current_live_category || '').trim().slice(0,80);
    user.current_live_tags = safeTags(meta.tags || user.current_live_tags || []);
    user.external_live_platform = String(meta.platform || user.external_live_platform || 'oryon-live').slice(0,40);
    user.has_launched_live = true;
  }else{
    user.live_status = 'offline';
    user.local_agent_live = false;
    user.last_live_ended_at = now;
    user.current_live_viewers = 0;
  }
  user.updatedAt = now;
  user.channel_updatedAt = now;
  return user;
}
async function persistOryonLiveStateByLogin(login, active, meta = {}){
  const data = readOryonUsers();
  const target = normalizeOryonLogin(login);
  const user = (data.users || []).find(u => normalizeOryonLogin(u.login) === target);
  if(!user) return { success:false, error:'channel_not_found' };
  markOryonLiveFields(user, active, meta);
  const persistence = await writeOryonUsersAndWait(data);
  return { success:true, user, persistence };
}
async function sweepStaleOryonLiveSignals(){
  const data = readOryonUsers();
  const users = Array.isArray(data.users) ? data.users : [];
  let changed = 0;
  const now = Date.now();
  for(const u of users){
    ensureOryonUserShape(u);
    const last = Number(u.local_agent_last_seen || 0);
    const staleLocal = !!u.local_agent_live && (!last || now - last > oryonLiveSignalTimeoutMs());
    const staleGeneric = String(u.live_status || '') === 'live' && !u.local_agent_live && !nativeLiveRooms?.has?.(u.login) && Number(u.live_started_at || 0) && now - Number(u.live_started_at || 0) > Math.max(oryonLiveSignalTimeoutMs() * 2, 90000);
    if(staleLocal || staleGeneric){
      u.local_agent_live = false;
      u.live_status = 'offline';
      u.last_live_ended_at = u.last_live_ended_at || (last ? last + oryonLiveSignalTimeoutMs() : now);
      u.updatedAt = now;
      u.channel_updatedAt = now;
      changed++;
    }
  }
  if(changed) await writeOryonUsersAndWait(data);
  return { success:true, changed };
}


function readOryonUsers(){
  // Synchronous accessor used by auth/profile/live routes. The async loader
  // populates __oryonUsersCache on startup; this fallback prevents route crashes
  // during cold starts and keeps the JSON backup readable when Firestore is absent.
  if(__oryonUsersCache && Array.isArray(__oryonUsersCache.users)) return __oryonUsersCache;
  // Never read old JSON or Firestore account backups in MySQL account mode.
  if(SWAPP_MYSQL_ACCOUNTS)return {users:[]};
  try{
    if(fs.existsSync(ORYON_USERS_FILE)){
      const raw = fs.readFileSync(ORYON_USERS_FILE, 'utf8');
      const data = JSON.parse(raw || '{}');
      __oryonUsersCache = normalizeOryonUsersPayload({ users: Array.isArray(data.users) ? data.users : [] });
      __oryonUsersPersistence = process.env.ORYON_DATA_DIR ? 'render-disk-json' : 'ephemeral-json-local';
      return __oryonUsersCache;
    }
  }catch(e){
    console.warn('[ORYON] read users fallback failed:', e.message);
  }
  __oryonUsersCache = { users: [] };
  return __oryonUsersCache;
}
async function loadOryonUsersPersistent(){
  if(SWAPP_MYSQL_ACCOUNTS){
    try{
      const users=await swappMysqlAccounts.load();
      __oryonUsersCache=normalizeOryonUsersPayload({users});
      __oryonUsersPersistence='mysql:swapp_oryon_accounts';
      swappMysqlAccountsReady=true;
      return;
    }catch(error){
      swappMysqlAccountsReady=false;
      __oryonUsersCache=null;
      __oryonUsersPersistence='mysql:unavailable';
      console.error('[ORYON] MySQL account load unavailable:',error.code||error.message);
      throw error;
    }
  }
  // 1) Firestore source of truth: individual docs first, then compact state doc.
  if(firestoreOk && db && typeof db.collection === 'function'){
    try{
      const snapUsers = await db.collection('oryon_users').get();
      if(!snapUsers.empty){
        __oryonUsersCache = normalizeOryonUsersPayload({ users: snapUsers.docs.map(d => ({ id:d.id, ...d.data() })).filter(Boolean) });
        __oryonUsersPersistence = `firestore:oryon_users:${firestoreSource||'service-account'}`;
        console.log(`[ORYON] ${__oryonUsersCache.users.length} comptes chargés depuis Firestore collection oryon_users.`);
        return;
      }
    }catch(e){ console.warn('[ORYON] Firestore collection users unavailable:', e.message); }
    try{
      const snap = await db.collection('oryon_state').doc('users').get();
      if(snap.exists && Array.isArray(snap.data()?.users)){
        __oryonUsersCache = normalizeOryonUsersPayload({ users: snap.data().users });
        __oryonUsersPersistence = `firestore:oryon_state:${firestoreSource||'service-account'}`;
        console.log(`[ORYON] ${__oryonUsersCache.users.length} comptes chargés depuis Firestore state.`);
        return;
      }
    }catch(e){ console.warn('[ORYON] Firestore state users unavailable:', e.message); }
  }

  // 2) Render disk / local JSON fallback. This is not enough for redeploy unless ORYON_DATA_DIR is a mounted disk.
  try{
    if(!fs.existsSync(ORYON_DATA_DIR)) fs.mkdirSync(ORYON_DATA_DIR,{recursive:true});
    if(fs.existsSync(ORYON_USERS_FILE)){
      const raw = fs.readFileSync(ORYON_USERS_FILE, 'utf8');
      const data = JSON.parse(raw || '{}');
      __oryonUsersCache = normalizeOryonUsersPayload({ users: Array.isArray(data.users) ? data.users : [] });
      __oryonUsersPersistence = process.env.ORYON_DATA_DIR ? 'render-disk-json' : 'ephemeral-json-local';
      console.warn(`[ORYON] ${__oryonUsersCache.users.length} comptes chargés depuis ${__oryonUsersPersistence}.`);
      return;
    }
  }catch(e){ console.warn('[ORYON] JSON users unavailable:', e.message); }
  __oryonUsersCache = { users: [] };
}


async function firestoreOryonHasExistingUsers(){
  if(!(firestoreOk && db && typeof db.collection === 'function')) return false;
  try{
    const one = await db.collection('oryon_users').limit(1).get();
    if(one && !one.empty) return true;
  }catch(e){ console.warn('[ORYON] Firestore guard collection check failed:', e.message); }
  try{
    const snap = await db.collection('oryon_state').doc('users').get();
    const users = snap.exists ? snap.data()?.users : null;
    if(Array.isArray(users) && users.length > 0) return true;
  }catch(e){ console.warn('[ORYON] Firestore guard state check failed:', e.message); }
  return false;
}

function oryonProductionRequiresDurableStorage(){
  if(SWAPP_MYSQL_ACCOUNTS)return !swappMysqlAccountsReady;
  return String(process.env.NODE_ENV || '').toLowerCase() === 'production'
    && String(process.env.ALLOW_EPHEMERAL_ACCOUNTS || '').toLowerCase() !== 'true'
    && !(firestoreOk && db && typeof db.collection === 'function');
}

async function persistOryonUsers(data){
  if(SWAPP_MYSQL_ACCOUNTS){
    if(!swappMysqlAccountsReady)throw Error('mysql_accounts_unavailable');
    const normalized=normalizeOryonUsersPayload(data,{ensureStreamKey:true});
    let result;
    try{result=await swappMysqlAccounts.save(normalized.users)}
    catch(error){
      swappMysqlAccountsReady=false;
      __oryonUsersPersistence='mysql:unavailable';
      throw error;
    }
    __oryonUsersCache={users:normalized.users};
    __oryonUsersPersistence='mysql:swapp_oryon_accounts';
    return result;
  }
  const normalized = normalizeOryonUsersPayload(data, { ensureStreamKey:true });
  const payload = { users: normalized.users };
  if(normalized.login_conflicts?.length) console.warn('[ORYON] conflits de pseudos ignores:', normalized.login_conflicts.join(','));

  // Hostinger/GitHub deploy protection:
  // if a fresh deployment starts with an empty local JSON, it must NEVER overwrite
  // existing Firestore accounts with an empty user list.
  if(payload.users.length === 0 && await firestoreOryonHasExistingUsers()){
    console.warn('[ORYON] Protection anti-effacement: sauvegarde vide ignorée car Firestore contient déjà des comptes.');
    await loadOryonUsersPersistent();
    __oryonUsersPersistence = `firestore:empty-write-blocked:${firestoreSource||'service-account'}`;
    return { firestore:true, blocked_empty_write:true, persistence:__oryonUsersPersistence };
  }

  __oryonUsersCache = payload;

  // Local copy is kept as backup/debug, but Firestore is the desired source of truth.
  try{
    if(!fs.existsSync(ORYON_DATA_DIR)) fs.mkdirSync(ORYON_DATA_DIR,{recursive:true});
    fs.writeFileSync(ORYON_USERS_FILE, JSON.stringify(payload, null, 2));
  }catch(e){ console.warn('[ORYON] write json users failed:', e.message); }

  if(!(firestoreOk && db && typeof db.collection === 'function')){
    __oryonUsersPersistence = process.env.ORYON_DATA_DIR ? 'render-disk-json' : 'ephemeral-json-local';
    return { firestore:false, persistence:__oryonUsersPersistence };
  }

  try{
    const now = Date.now();
    const batch = db.batch();
    const stateRef = db.collection('oryon_state').doc('users');
    batch.set(stateRef, { users: payload.users, updatedAt: now, persistence:'firestore', source: firestoreSource || null }, { merge:true });
    for(const u of payload.users){
      if(!u?.id) continue;
      const clean = { ...u, updatedAt: u.updatedAt || now };
      batch.set(db.collection('oryon_users').doc(String(u.id)), clean, { merge:true });
      if(u.login) batch.set(db.collection('oryon_user_logins').doc(String(u.login).toLowerCase()), { userId:u.id, login:u.login, updatedAt:now }, { merge:true });
      if(u.email) batch.set(db.collection('oryon_user_emails').doc(String(u.email).toLowerCase()), { userId:u.id, email:u.email, updatedAt:now }, { merge:true });
    }
    await batch.commit();
    __oryonUsersPersistence = `firestore:write-ok:${firestoreSource||'service-account'}`;
    return { firestore:true, persistence:__oryonUsersPersistence };
  }catch(e){
    console.warn('[ORYON] Firestore users persist failed:', e.message);
    __oryonUsersPersistence = process.env.ORYON_DATA_DIR ? 'render-disk-json-after-firestore-fail' : 'ephemeral-json-after-firestore-fail';
    return { firestore:false, error:e.message, persistence:__oryonUsersPersistence };
  }
}

function writeOryonUsers(data){
  if(SWAPP_MYSQL_ACCOUNTS){
    // Existing non-awaited activity updates are still serialized by the MySQL store.
    persistOryonUsers(data).catch(e=>console.error('[ORYON] MySQL background write failed:',e.code||e.message));
    return;
  }
  __oryonUsersCache = { users: Array.isArray(data?.users) ? data.users : [] };
  persistOryonUsers(__oryonUsersCache).catch(e=>console.warn('[ORYON] async persist failed:', e.message));
}
async function writeOryonUsersAndWait(data){
  return await persistOryonUsers(data);
}
// A database outage must not crash Node with an unhandled startup rejection.
const ORYON_USERS_READY = loadOryonUsersPersistent().catch(error=>{
  console.error('[ORYON] Account storage startup unavailable:',error.code||error.message);
});

// Generic durable state for teams/planning/progression/events/admin logs.
// These were previously kept in files under __dirname, which disappears on Render redeploy.
const ORYON_GENERIC_STATE_FILES = ['.oryon-teams.json','.oryon-planning.json','.oryon-progress.json','.oryon-events.json','.oryon-admin-log.json','.oryon-reports.json'];
let __oryonGenericStateCache = Object.create(null);
function oryonStateKeyFromFile(file){ return String(path.basename(file || '')).replace(/[^a-zA-Z0-9_-]/g, '_'); }
function oryonFallbackPathForKey(key){ return path.join(ORYON_DATA_DIR, String(key || 'state.json').replace(/[^a-zA-Z0-9_.-]/g, '_')); }
async function loadOryonGenericStatePersistent(){
  for(const name of ORYON_GENERIC_STATE_FILES){
    const key = oryonStateKeyFromFile(name);
    let loaded = false;
    if(!__oryonGenericFirestoreDenied && firestoreOk && db && typeof db.collection === 'function'){
      try{
        const snap = await db.collection('oryon_state_files').doc(key).get();
        if(snap.exists && snap.data()?.payload && typeof snap.data().payload === 'object'){
          __oryonGenericStateCache[key] = snap.data().payload;
          loaded = true;
        }
      }catch(e){ if(isFirestorePermissionDenied(e)){ __oryonGenericFirestoreDenied=true; console.warn('[ORYON] Legacy Firestore state inaccessible; using available local fallback.'); } else console.warn('[ORYON] generic Firestore load failed:', key, e.message); }
    }
    if(!loaded){
      try{
        const fp = oryonFallbackPathForKey(name);
        if(fs.existsSync(fp)) __oryonGenericStateCache[key] = JSON.parse(fs.readFileSync(fp,'utf8') || '{}');
      }catch(e){ console.warn('[ORYON] generic JSON load failed:', key, e.message); }
    }
  }
}
async function persistOryonGenericState(file, data){
  const key = oryonStateKeyFromFile(file);
  __oryonGenericStateCache[key] = data;
  try{
    if(!fs.existsSync(ORYON_DATA_DIR)) fs.mkdirSync(ORYON_DATA_DIR,{recursive:true});
    fs.writeFileSync(oryonFallbackPathForKey(key), JSON.stringify(data || {}, null, 2));
  }catch(e){ console.warn('[ORYON] generic JSON write failed:', key, e.message); }
  if(!__oryonGenericFirestoreDenied && firestoreOk && db && typeof db.collection === 'function'){
    try{
      await db.collection('oryon_state_files').doc(key).set({payload:data || {}, updatedAt:Date.now(), source:'oryon-generic-state'}, {merge:true});
    }catch(e){ if(isFirestorePermissionDenied(e)){ __oryonGenericFirestoreDenied=true; console.warn('[ORYON] Legacy Firestore writes disabled; local fallback remains active.'); } else console.warn('[ORYON] generic Firestore write failed:', key, e.message); }
  }
}
const ORYON_STATE_READY = loadOryonGenericStatePersistent();
app.use('/api/oryon', async (req, res, next) => {
  try { await ORYON_USERS_READY; } catch (_) {}
  if(SWAPP_MYSQL_ACCOUNTS&&!swappMysqlAccountsReady)await swappMysqlAccountsRecovery.ensure();
  if(SWAPP_MYSQL_ACCOUNTS&&!swappMysqlAccountsReady&&req.path!=='/persistence-status')
    return res.status(503).json({success:false,error:'mysql_accounts_unavailable'});
  try { await ORYON_STATE_READY; } catch (_) {}
  next();
});

// Prove that the public instance runs the real MySQL-only code. No secrets.
app.get('/api/swapp/storage-runtime',(_req,res)=>
 res.set('Cache-Control','no-store').json({
  success:true,firestoreRuntime:FIRESTORE_RUNTIME_ENABLED,
  firebaseAppInitialized:!!admin?.apps?.length,
  legacySnapshotCron:ENABLE_CRON,legacyTrackedCron:ENABLE_TRACKED_CRON,
  accountsBackend:SWAPP_MYSQL_ACCOUNTS?'mysql':'unconfigured',
  accountsReady:SWAPP_MYSQL_ACCOUNTS&&swappMysqlAccountsReady,
  newsBackend:newsUseMysql?'mysql':'unavailable'
 }));
// Passive monitoring of this Node process. Never performs HTTP, SQL or repair.
let swappAutonomyWatchdog = null;
try {
  const {createRuntimeWatchdog} = require('./modules/swapp-autonomy/runtime-watchdog');
  swappAutonomyWatchdog = createRuntimeWatchdog({
    readState: () => ({
      releaseComplete: SWAPP_DEPLOY_RELEASE.complete === true,
      accountsMysqlReady: SWAPP_MYSQL_ACCOUNTS === true && swappMysqlAccountsReady === true,
      newsMysqlConfigured: newsUseMysql === true,
      firestoreDisabled: FIRESTORE_RUNTIME_ENABLED === false && !admin?.apps?.length,
      legacyCronsDisabled: ENABLE_CRON === false && ENABLE_TRACKED_CRON === false
    }),
    log: state => console.warn('[SWAPP AUTONOMY WATCHDOG]', state)
  });
  if (process.env.NODE_ENV === 'production') swappAutonomyWatchdog.start();
} catch (_) {console.warn('[SWAPP AUTONOMY WATCHDOG] module_unavailable');}
app.get('/api/swapp/autonomy/status', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  if (!swappAutonomyWatchdog)
    return res.status(503).json({success: false, error: 'watchdog_unavailable'});
  if (process.env.NODE_ENV !== 'production') swappAutonomyWatchdog.check();
  return res.json({success: true, ...swappAutonomyWatchdog.status()});
});

app.get('/api/oryon/persistence-status', async (_req, res) => {
  try{ await ORYON_USERS_READY; }catch(_){}
  if(SWAPP_MYSQL_ACCOUNTS&&!swappMysqlAccountsReady)await swappMysqlAccountsRecovery.ensure();
  res.set('Cache-Control','no-store');
  if(SWAPP_MYSQL_ACCOUNTS)return res.json({
    success:true,store:'mysql',mysql:swappMysqlAccountsReady,
    persistence:__oryonUsersPersistence,
    users:swappMysqlAccountsReady?(__oryonUsersCache?.users||[]).length:null,
    requires_env:swappMysqlAccountsReady?[]:['SWAPP_MYSQL_URL'],
    github_deploy_safe:swappMysqlAccountsReady,
    warning:swappMysqlAccountsReady?null:'Stockage MySQL des comptes indisponible ; aucune bascule JSON autorisée.'
  });
  res.json({
    success:true,
    firestore: !!firestoreOk,
    firestore_source: firestoreSource || null,
    persistence: __oryonUsersPersistence,
    users: (__oryonUsersCache?.users||[]).length,
    requires_env:['SWAPP_ACCOUNT_STORE=mysql','SWAPP_MYSQL_URL'],
    github_deploy_safe:false,
    warning:'Comptes non durables: configurer Hostinger MySQL. Firestore retiré.',
  });
});
function normalizeOryonLogin(v){
  return String(v || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
}
function hashOryonPassword(password, salt = crypto.randomBytes(16).toString('hex')){
  const hash = crypto.pbkdf2Sync(String(password || ''), salt, 120000, 32, 'sha256').toString('hex');
  return `${salt}:${hash}`;
}
function verifyOryonPassword(password, stored){
  const [salt, hash] = String(stored || '').split(':');
  if(!salt || !hash) return false;
  const test = hashOryonPassword(password, salt).split(':')[1];
  try{ return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex')); }catch(_){ return false; }
}
function makeOryonRememberToken(){ return crypto.randomBytes(32).toString('hex'); }
function hashOryonRememberToken(token){ return crypto.createHash('sha256').update(String(token || '')).digest('hex'); }
function issueOryonRememberToken(user, data){
  const token = makeOryonRememberToken();
  user.remember_token_hash = hashOryonRememberToken(token);
  user.remember_token_issued_at = Date.now();
  // MySQL login and registration routes already await writeOryonUsersAndWait.
  // Do not enqueue a second asynchronous copy of the same remember-token write.
  if(data&&!SWAPP_MYSQL_ACCOUNTS) writeOryonUsers(data);
  return token;
}
function verifyOryonRememberToken(user, token){
  if(!user?.remember_token_hash || !token) return false;
  const a = Buffer.from(String(user.remember_token_hash), 'hex');
  const b = Buffer.from(hashOryonRememberToken(token), 'hex');
  if(a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a,b); } catch(_) { return false; }
}
function oryonLiveSignalTimeoutMs(){ return Math.max(30000, Number(process.env.ORYON_LIVE_SIGNAL_TIMEOUT_MS || 120000)); }
function isOryonLiveSignalFresh(u){
  // Le signal de live ne doit pas dépendre du lecteur.
  // Sinon la page publique, le tchat et l'accueil peuvent croire que le live est off
  // alors que l'agent local est bien en train de battre le heartbeat.
  if(!u || !u.local_agent_live) return false;
  const last = Number(u.local_agent_last_seen || 0);
  if(!last) return false;
  return (Date.now() - last) <= oryonLiveSignalTimeoutMs();
}
function publicOryonUser(u){
  if(!u) return null;
  const localLiveFresh = isOryonLiveSignalFresh(u);
  return { id:u.id, login:u.login, display_name:u.display_name || u.login, email:(/\.invalid$/i.test(String(u.email||''))?null:(u.email||null)), email_verified: !!u.email_verified, createdAt:u.createdAt || null, channel_id:u.channel_id || u.id, channel_public:u.channel_public !== false, public_path:u.public_path || swappChannelPathForLogin(u.login), public_url:u.public_url || swappChannelPathForLogin(u.login), channel_createdAt:u.channel_createdAt || u.createdAt || null, channel_updatedAt:u.channel_updatedAt || u.updatedAt || null, bio:u.bio||'', avatar_url:u.avatar_url||'', banner_url:u.banner_url||'', offline_image_url:u.offline_image_url||'', channel_theme:normalizeChannelTheme(u.channel_theme,u.login), channel_social_links:normalizeChannelSocialLinks(u.channel_social_links), tags:Array.isArray(u.tags)?u.tags:[], language:u.language||'fr', content_rating:u.content_rating||'general', followers_count:Number(u.followers_count||0), likes_count:Number(u.likes_count||0), channel_badges:Array.isArray(u.channel_badges)?u.channel_badges.slice(0,8):[], channel_panels:Array.isArray(u.channel_panels)?u.channel_panels.slice(0,8):[], channel_vignettes:Array.isArray(u.channel_vignettes)?u.channel_vignettes.slice(0,8):[], channel_links:Array.isArray(u.channel_links)?u.channel_links.slice(0,8):[], peertube_embed_url:u.peertube_embed_url||'', peertube_watch_url:u.peertube_watch_url||'', external_live_platform:u.external_live_platform||'', live_status:localLiveFresh?'live':(u.live_status||'offline'), is_live:localLiveFresh || String(u.live_status||'')==='live', live_started_at:u.live_started_at||null, last_live_ended_at:u.last_live_ended_at||null, channel_last_seen:u.channel_last_seen||u.local_agent_last_seen||null, current_live_title:u.current_live_title||'', current_live_category:u.current_live_category||'', current_live_tags:Array.isArray(u.current_live_tags)?u.current_live_tags:[], oryon_local_player_url:localLiveFresh?(u.oryon_local_player_url||''):'', oryon_local_status_url:localLiveFresh?(u.oryon_local_status_url||''):'', local_agent_live:localLiveFresh, local_agent_last_seen:u.local_agent_last_seen||null, live_signal_timeout_ms:oryonLiveSignalTimeoutMs() };
}
function publicOryonChannelUser(u){
  const pub = publicOryonUser(u);
  if(!pub) return null;
  delete pub.email;
  delete pub.email_verified;
  return pub;
}
// Base64 image strings must never be cut: a truncated <img src> is invalid.
// Serve the already-public account avatar as an image instead of copying it
// into every session, navigation request and remembered session payload.
function swappSessionAvatarUrl(user){
  const raw=String(user?.avatar_url||'').trim();
  if(!raw)return '';
  if(/^data:/i.test(raw)){
    if(!/^data:image\/(?:jpeg|png|webp);base64,/i.test(raw))return '';
    const login=normalizeOryonLogin(user?.login);
    return login?'/api/oryon/avatar/'+encodeURIComponent(login):'';
  }
  return raw.slice(0,200000);
}
function sessionOryonUser(u){
  if(!u) return null;
  return { id:u.id, login:u.login, display_name:u.display_name || u.login, email:(/\.invalid$/i.test(String(u.email||''))?null:(u.email||null)), is_admin: !!u.is_admin, avatar_url: swappSessionAvatarUrl(u), channel_badges:Array.isArray(u.channel_badges)?u.channel_badges.slice(0,8):[] };
}
function normalizeOryonEmail(v){ return String(v || '').trim().toLowerCase().slice(0, 160); }
function isValidEmail(v){ return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '')); }


// Swapp — récupération de mot de passe par email.
// Fonctionne avec RESEND_API_KEY ou SENDGRID_API_KEY. Aucun secret n'est exposé au front.
const SWAPP_PASSWORD_RESET_TTL_MS = Math.max(10 * 60 * 1000, Number(process.env.SWAPP_PASSWORD_RESET_TTL_MS || 60 * 60 * 1000));
function swappEmailFrom(){
  return String(process.env.SWAPP_EMAIL_FROM || process.env.EMAIL_FROM || process.env.MAIL_FROM || '').trim();
}
function swappBoolEnv(name, fallback=false){
  const raw = process.env[name];
  if(raw == null || raw === '') return !!fallback;
  return ['1','true','yes','on'].includes(String(raw).trim().toLowerCase());
}
function swappSmtpConfigured(){
  return !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS && swappEmailFrom());
}
function swappPasswordResetEmailConfigured(){
  return !!(((process.env.RESEND_API_KEY || process.env.SENDGRID_API_KEY) || swappSmtpConfigured()) && swappEmailFrom());
}
function makeOryonPasswordResetToken(){ return crypto.randomBytes(32).toString('hex'); }
function hashOryonPasswordResetToken(token){ return crypto.createHash('sha256').update(String(token || '')).digest('hex'); }
function findOryonUserForPasswordRecovery(data, identity){
  const raw = String(identity || '').trim();
  const email = normalizeOryonEmail(raw);
  const login = normalizeOryonLogin(raw);
  const users = Array.isArray(data?.users) ? data.users : [];
  return users.find(u => (email && normalizeOryonEmail(u.email) === email) || (login && normalizeOryonLogin(u.login) === login)) || null;
}
function buildSwappPasswordResetUrl(req, user, token){
  const base = (swappPublicBase(req) || safeOrigin(process.env.PUBLIC_BASE_URL) || safeOrigin(process.env.PUBLIC_APP_URL) || '').replace(/\/$/, '');
  // Dedicated reset route: avoids the SPA account router stripping query params before the form renders.
  const qs = new URLSearchParams({ login: user?.login || '', reset_login: user?.login || '' });
  return `${base || ''}/reset-password/${encodeURIComponent(token)}?${qs.toString()}`;
}
async function sendSwappPasswordResetEmail(req, user, token){
  const to = normalizeOryonEmail(user?.email);
  if(!to) return { sent:false, provider:null, reason:'no_email' };
  const from = swappEmailFrom();
  if(!from) return { sent:false, provider:null, reason:'missing_from' };
  const resetUrl = buildSwappPasswordResetUrl(req, user, token);
  const subject = 'Réinitialisation de ton mot de passe Swapp';
  const text = `Bonjour ${user.display_name || user.login || ''},\n\nTu as demandé la réinitialisation de ton mot de passe Swapp.\n\nOuvre ce lien pour choisir un nouveau mot de passe :\n${resetUrl}\n\nCe lien expire dans ${Math.round(SWAPP_PASSWORD_RESET_TTL_MS / 60000)} minutes. Si tu n'es pas à l'origine de cette demande, ignore cet email.\n`;
  const html = `<p>Bonjour ${String(user.display_name || user.login || '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]))},</p><p>Tu as demandé la réinitialisation de ton mot de passe Swapp.</p><p><a href="${resetUrl}">Choisir un nouveau mot de passe</a></p><p>Ce lien expire dans ${Math.round(SWAPP_PASSWORD_RESET_TTL_MS / 60000)} minutes.</p><p>Si tu n'es pas à l'origine de cette demande, ignore cet email.</p>`;
  if(process.env.RESEND_API_KEY){
    const rr = await fetch('https://api.resend.com/emails', {
      method:'POST',
      headers:{ 'Authorization':`Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type':'application/json' },
      body:JSON.stringify({ from, to:[to], subject, text, html })
    });
    if(rr.ok) return { sent:true, provider:'resend' };
    const body = await rr.text().catch(()=>'');
    throw new Error(`Resend email failed: ${rr.status} ${body.slice(0,240)}`);
  }
  if(process.env.SENDGRID_API_KEY){
    const rr = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method:'POST',
      headers:{ 'Authorization':`Bearer ${process.env.SENDGRID_API_KEY}`, 'Content-Type':'application/json' },
      body:JSON.stringify({
        personalizations:[{ to:[{ email:to }] }],
        from:{ email:from },
        subject,
        content:[{ type:'text/plain', value:text }, { type:'text/html', value:html }]
      })
    });
    if(rr.ok || rr.status === 202) return { sent:true, provider:'sendgrid' };
    const body = await rr.text().catch(()=>'');
    throw new Error(`SendGrid email failed: ${rr.status} ${body.slice(0,240)}`);
  }
  if(swappSmtpConfigured()){
    let nodemailer;
    try{ nodemailer = require('nodemailer'); }
    catch(e){ throw new Error('SMTP email failed: dépendance nodemailer absente. Lance npm install après déploiement.'); }
    const port = Number(process.env.SMTP_PORT || 465);
    const secure = swappBoolEnv('SMTP_SECURE', port === 465);
    const transporter = nodemailer.createTransport({
      host:String(process.env.SMTP_HOST || '').trim(),
      port,
      secure,
      auth:{
        user:String(process.env.SMTP_USER || '').trim(),
        pass:String(process.env.SMTP_PASS || '')
      },
      tls: swappBoolEnv('SMTP_TLS_REJECT_UNAUTHORIZED', true) ? undefined : { rejectUnauthorized:false }
    });
    await transporter.sendMail({ from, to, subject, text, html });
    return { sent:true, provider:'smtp' };
  }
  if(!IS_PROD || String(process.env.SWAPP_PASSWORD_RESET_LOG_LINKS || '').toLowerCase() === 'true'){
    console.warn(`[SWAPP] Password reset link for ${user.login}: ${resetUrl}`);
    return { sent:false, provider:'debug-log', reason:'email_provider_missing', reset_url:resetUrl };
  }
  return { sent:false, provider:null, reason:'email_provider_missing' };
}


// Vérification email désactivée pour accélérer les tests produit.
// Les comptes sont utilisables immédiatement. La validation email pourra être réactivée plus tard.
function getOryonSocketUser(socket){
  if(socket.request?.session?.quanticAuth?.expiresAt<=Date.now())return null;
  const local = socket.request?.session?.oryonUser;
  if(local?.id) return { id: local.id, login: local.login, display_name: local.display_name || local.login, type:'oryon' };
  return null;
}
function getAnySocketDisplay(socket){
  if(socket.request?.session?.quanticAuth?.expiresAt<=Date.now())return null;
  const local = socket.request?.session?.oryonUser;
  if(local?.id) return { id: local.id, login: local.login, display_name: local.display_name || local.login, type:'oryon' };
  const tw = socket.request?.session?.twitchUser;
  if(tw && (!tw.expiry || tw.expiry > Date.now())) return { id: tw.id, login: tw.login, display_name: tw.display_name || tw.login, type:'twitch' };
  return null;
}

function getOryonUserByLogin(login){
  const key = String(login || '').trim().toLowerCase();
  if(!key) return null;
  try { return (readOryonUsers().users || []).find(u => String(u.login || '').toLowerCase() === key) || null; } catch(_) { return null; }
}
function isOryonLocalLiveRoom(room){
  const u = getOryonUserByLogin(room);
  return isOryonLiveSignalFresh(u);
}

function getSessionIdentity(req){
  const tu = req.session?.twitchUser;
  const lu = req.session?.oryonUser;
  const local = publicOryonUser(lu);
  if(local){
    // Sessions issued before this fix may still contain a truncated Base64
    // avatar. Re-resolve from the durable existing account, without logging
    // out the user or creating a replacement account.
    const persisted=(readOryonUsers().users||[]).find(u=>String(u.id)===String(lu?.id));
    local.avatar_url=persisted?swappSessionAvatarUrl(persisted):swappSessionAvatarUrl(lu);
    local.is_admin = isOryonAdmin(req);
  }
  const twitch = tu && (!tu.expiry || tu.expiry > Date.now()) ? {
    id: tu.id, login: tu.login, display_name: tu.display_name, profile_image_url: tu.profile_image_url, is_admin: false
  } : null;
  return { local, twitch };
}



// WebRTC infra config. On Render, values are read from environment variables already configured there.
// No secret is embedded in the code; TURN credentials are only exposed to the browser for ICE negotiation.
function parseCsvEnv(name, fallback = []){
  const raw = String(process.env[name] || '').trim();
  if(!raw) return fallback;
  return raw.split(',').map(x => x.trim()).filter(Boolean);
}
function getWebRtcIceServers(){
  const stunUrls = parseCsvEnv('STUN_URLS', ['stun:stun.l.google.com:19302']);
  const iceServers = [];
  if(stunUrls.length) iceServers.push({ urls: stunUrls });

  const turnUrls = parseCsvEnv('TURN_URLS');
  const turnUsername = process.env.TURN_USERNAME || process.env.TURN_USER || '';
  const turnCredential = process.env.TURN_CREDENTIAL || process.env.TURN_PASSWORD || process.env.TURN_PASS || '';
  if(turnUrls.length){
    const turnServer = { urls: turnUrls };
    if(turnUsername) turnServer.username = turnUsername;
    if(turnCredential) turnServer.credential = turnCredential;
    iceServers.push(turnServer);
  }
  return iceServers;
}
function getWebRtcConfigPayload(){
  return {
    success: true,
    mode: process.env.WEBRTC_MODE || 'p2p',
    iceTransportPolicy: process.env.ICE_TRANSPORT_POLICY || 'all',
    maxNativeViewers: Number(process.env.MAX_NATIVE_VIEWERS || 300),
    iceServers: getWebRtcIceServers(),
    turnConfigured: getWebRtcIceServers().some(x => (Array.isArray(x.urls)?x.urls:[x.urls]).some(u => /^turns?:/i.test(u))),
    sfu: {
      enabled: String(process.env.SFU_ENABLED || '').toLowerCase() === 'true',
      url: process.env.SFU_URL || null
    },
    p2pHybrid: {
      enabled: String(process.env.P2P_HYBRID_ENABLED || '').toLowerCase() === 'true',
      superPeerTarget: Number(process.env.P2P_SUPER_PEER_TARGET || 8)
    }
  };
}

app.get('/api/webrtc/config', (req, res) => {
  res.json(getWebRtcConfigPayload());
});

// Persist Quantic ID account links in the existing Hostinger MySQL database.
const swappQuanticAccount=require('./modules/swapp-quantic-account-auth');
const swappQuanticBindings=SWAPP_MYSQL_ACCOUNTS
 ?swappQuanticAccount.createBindingStore({mysqlUri:process.env.SWAPP_ACCOUNT_MYSQL_URL||process.env.SWAPP_MYSQL_URL||process.env.DATABASE_URL})
 :null;
app.use('/api/quantic-id/account',swappQuanticAccount.createAccountRouter(express,{
 secret:configuredSessionSecret,store:swappQuanticBindings,
 enabled:SWAPP_MYSQL_ACCOUNTS&&Boolean(configuredSessionSecret),
 verifyPassword:verifyOryonPassword,
 findUser:id=>(readOryonUsers().users||[]).find(u=>String(u.id)===String(id))||null,
 refreshUsers:loadOryonUsersPersistent,
 toSession:sessionOryonUser,
 clearRemember:clearOryonRememberCookie,
 onRecoveryRotate:async id=>{
  // Disconnect live sockets for this account on the current Node instance.
  // Other instances reject the old binding through their periodic DB checks.
  for(const namespace of io._nsps?.values()||[]){
   for(const socket of namespace.sockets?.values()||[]){
    if(String(socket.request?.session?.oryonUser?.id||'')===String(id))socket.disconnect(true);
   }
  }
 },
 enforceVaultOnly:async id=>{
  await loadOryonUsersPersistent();
  if(oryonProductionRequiresDurableStorage())throw Error('quantic_store_unavailable');
  const data=readOryonUsers();
  const owner=(data.users||[]).find(user=>String(user.id)===String(id));
  if(!owner)throw Error('quantic_account_missing');
  owner.quantic_required=true;
  // Invalidate all classic remember tokens. The replacement token is never sent.
  issueOryonRememberToken(owner,data);
  await writeOryonUsersAndWait(data);
 },
 // Only a verified Quantic proof can reach this factory. Never infer ownership
 // from a label, email or existing SWAPP username.
 newUserFactory:()=>{
  const id=crypto.randomBytes(12).toString('hex');
  const login='vault_'+crypto.randomBytes(10).toString('hex');
  const now=Date.now();
  const user=ensureOryonUserShape({
   id,login,display_name:'Membre Quantic',email:'quantic-'+id+'@accounts.swapp.invalid',
   email_verified:false,email_verify_token:null,
   // An inaccessible random password prevents password login to a Vault-only account.
   password_hash:hashOryonPassword(crypto.randomBytes(32).toString('base64url')),
   quantic_only:true,auth_provider:'quantic-id',channel_public:false,
   createdAt:now,updatedAt:now,channel_createdAt:now
  },{ensureStreamKey:true});
  return user;
 },
 production:IS_PROD
}));
app.get('/api/oryon/session', async (req, res) => {
  try{
    await restoreOryonSessionFromRememberCookie(req, res);
    const local = req.session?.oryonUser;
    if(local?.id && !req.session.twitchUser){
      const ud = readOryonUsers();
      const ou = (ud.users||[]).find(x => x.id === local.id);
      const tw = ou?.twitch_link;
      if(tw?.id && (!tw.expiry || tw.expiry > Date.now())) req.session.twitchUser = tw;
    }
    return res.json({ success:true, ...getSessionIdentity(req) });
  }catch(e){ return res.status(500).json({success:false,error:e.message}); }
});

app.post('/api/oryon/register', async (req, res) => {
  try{
    const login = normalizeOryonLogin(req.body?.login);
    const display = String(req.body?.display_name || login).trim().slice(0, 40) || login;
    const email = normalizeOryonEmail(req.body?.email);
    const password = String(req.body?.password || '');
    if(login.length < 3) return res.status(400).json({ success:false, error:'Pseudo trop court.' });
    if(!isValidEmail(email)) return res.status(400).json({ success:false, error:'Email invalide.' });
    if(password.length < 6) return res.status(400).json({ success:false, error:'Mot de passe trop court.' });
    if(oryonProductionRequiresDurableStorage()) return res.status(503).json({ success:false, error:'Stockage durable des comptes indisponible : vérifier MySQL ou la configuration du stockage sélectionné.' });
    try{ await ORYON_USERS_READY; }catch(_){}
    const data = readOryonUsers();
    if(data.users.some(u => u.login === login)) return res.status(409).json({ success:false, error:'Ce pseudo existe déjà.' });
    if(data.users.some(u => normalizeOryonEmail(u.email) === email)) return res.status(409).json({ success:false, error:'Cet email est déjà utilisé.' });
    const user = ensureOryonUserShape({ id: crypto.randomBytes(12).toString('hex'), login, display_name: display, email, email_verified: true, email_verify_token: null, password_hash: hashOryonPassword(password), createdAt: Date.now(), channel_createdAt: Date.now() }, { ensureStreamKey:true });
    data.users.push(user);
    const remember_token = issueOryonRememberToken(user, data);
    const persistResult = await writeOryonUsersAndWait(data);
    await new Promise((ok,no)=>req.session.regenerate(err=>err?no(err):ok()));
    req.session.oryonUser = sessionOryonUser(user);
    req.session.swappPasswordAuthenticatedAt = Date.now();
    req.session.twitchUser = user.twitch_link || null;
    setOryonRememberCookie(res, user, remember_token);
    req.session.save(() => res.json({ success:true, user: publicOryonUser(user), remember_token, emailVerificationRequired:false, persistence:persistResult||null }));
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

app.get('/api/oryon/verify-email', (req, res) => {
  try{
    const token = String(req.query.token || '').trim();
    if(!token) return res.status(400).send('Token manquant.');
    const data = readOryonUsers();
    const user = data.users.find(u => u.email_verify_token === token);
    if(!user) return res.status(404).send('Lien invalide ou expiré.');
    user.email_verified = true; user.email_verify_token = null; writeOryonUsers(data);
    if(req.session?.oryonUser?.id === user.id) req.session.oryonUser = sessionOryonUser(user);
    res.send('<h1>Compte Oryon confirmé</h1><p>Tu peux retourner sur Oryon.</p><p><a href="/">Retour au site</a></p>');
  }catch(e){ res.status(500).send('Erreur: ' + e.message); }
});

app.post('/api/oryon/login', authLimiter, async (req, res) => {
  try{
    try{ await loadOryonUsersPersistent(); }catch(_){}
    const login = normalizeOryonLogin(req.body?.login);
    const password = String(req.body?.password || '');
    if(oryonProductionRequiresDurableStorage()) return res.status(503).json({ success:false, error:'Stockage durable des comptes indisponible : vérifier MySQL ou la configuration du stockage sélectionné.' });
    const data = readOryonUsers();
    const user = data.users.find(u => u.login === login);
    if(!user || await swappAccountRequiresVault(user) || !verifyOryonPassword(password, user.password_hash)) return res.status(401).json({ success:false, error:'Identifiants invalides.' });
    ensureOryonUserShape(user, { ensureStreamKey:true });
    const remember_token = issueOryonRememberToken(user, data);
    const persistResult = await writeOryonUsersAndWait(data);
    // Rotate session ID after successful password login (fixation protection).
    await new Promise((ok,no)=>req.session.regenerate(err=>err?no(err):ok()));
    req.session.oryonUser = sessionOryonUser(user);
    req.session.swappPasswordAuthenticatedAt = Date.now();
    req.session.twitchUser = user.twitch_link || null;
    setOryonRememberCookie(res, user, remember_token);
    req.session.save(() => res.json({ success:true, user: publicOryonUser(user), remember_token, persistence:persistResult||null }));
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});


app.post('/api/oryon/password/forgot', authLimiter, async (req, res) => {
  try{
    try{ await loadOryonUsersPersistent(); }catch(_){}
    if(oryonProductionRequiresDurableStorage()) return res.status(503).json({ success:false, error:'Stockage durable des comptes indisponible : vérifier MySQL ou la configuration du stockage sélectionné.' });
    if(!swappPasswordResetEmailConfigured() && IS_PROD && String(process.env.SWAPP_PASSWORD_RESET_LOG_LINKS || '').toLowerCase() !== 'true'){
      return res.status(503).json({ success:false, error:'Email de récupération non configuré. Ajoute RESEND_API_KEY ou SENDGRID_API_KEY, ou SMTP_HOST/SMTP_USER/SMTP_PASS + SWAPP_EMAIL_FROM.' });
    }
    const identity = String(req.body?.identity || req.body?.email || req.body?.login || '').trim();
    if(identity.length < 3) return res.status(400).json({ success:false, error:'Indique ton email ou ton pseudo.' });
    const data = readOryonUsers();
    const user = findOryonUserForPasswordRecovery(data, identity);
    if(user?.email&&!await swappAccountRequiresVault(user)){
      const token = makeOryonPasswordResetToken();
      user.password_reset_token_hash = hashOryonPasswordResetToken(token);
      user.password_reset_expires_at = Date.now() + SWAPP_PASSWORD_RESET_TTL_MS;
      user.password_reset_requested_at = Date.now();
      user.password_reset_request_ip_hash = crypto.createHash('sha256').update(String(req.ip || '')).digest('hex');
      await writeOryonUsersAndWait(data);
      try{
        const delivery = await sendSwappPasswordResetEmail(req, user, token);
        const payload = { success:true, message:'Si un compte existe avec ces informations, un lien de récupération vient d’être envoyé.', email_configured:swappPasswordResetEmailConfigured() };
        if((!IS_PROD || String(process.env.SWAPP_PASSWORD_RESET_LOG_LINKS || '').toLowerCase() === 'true') && delivery?.reset_url) payload.reset_url = delivery.reset_url;
        return res.json(payload);
      }catch(e){
        recordSwappError('password_reset_email', req, e);
        return res.status(502).json({ success:false, error:'Impossible d’envoyer l’email de récupération pour le moment.' });
      }
    }
    // Réponse neutre pour ne pas révéler si un email/pseudo existe.
    return res.json({ success:true, message:'Si un compte existe avec ces informations, un lien de récupération vient d’être envoyé.', email_configured:swappPasswordResetEmailConfigured() });
  }catch(e){
    recordSwappError('password_reset_request', req, e);
    return res.status(500).json({ success:false, error:e.message });
  }
});

app.post('/api/oryon/password/reset', authLimiter, async (req, res) => {
  try{
    try{ await loadOryonUsersPersistent(); }catch(_){}
    if(oryonProductionRequiresDurableStorage()) return res.status(503).json({ success:false, error:'Stockage durable des comptes indisponible : vérifier MySQL ou la configuration du stockage sélectionné.' });
    const token = String(req.body?.token || '').trim();
    const password = String(req.body?.password || '');
    if(token.length < 32) return res.status(400).json({ success:false, error:'Lien de récupération invalide.' });
    if(password.length < 6) return res.status(400).json({ success:false, error:'Mot de passe trop court.' });
    const data = readOryonUsers();
    const tokenHash = hashOryonPasswordResetToken(token);
    const now = Date.now();
    const user = (data.users || []).find(u => String(u.password_reset_token_hash || '') === tokenHash && Number(u.password_reset_expires_at || 0) > now);
    if(!user || await swappAccountRequiresVault(user)) return res.status(400).json({ success:false, error:'Lien invalide ou expiré. Demande un nouveau lien.' });
    user.password_hash = hashOryonPassword(password);
    user.password_changed_at = now;
    user.password_reset_token_hash = null;
    user.password_reset_expires_at = null;
    user.password_reset_requested_at = null;
    user.password_reset_request_ip_hash = null;
    ensureOryonUserShape(user, { ensureStreamKey:true });
    const remember_token = issueOryonRememberToken(user, data);
    const persistResult = await writeOryonUsersAndWait(data);
    req.session.oryonUser = sessionOryonUser(user);
    req.session.twitchUser = user.twitch_link || null;
    setOryonRememberCookie(res, user, remember_token);
    req.session.save(() => res.json({ success:true, user:publicOryonUser(user), remember_token, persistence:persistResult || null }));
  }catch(e){
    recordSwappError('password_reset_apply', req, e);
    return res.status(500).json({ success:false, error:e.message });
  }
});

app.post('/api/oryon/restore-session', async (req, res) => {
  try{
    try{ await loadOryonUsersPersistent(); }catch(_){}
    const login = normalizeOryonLogin(req.body?.login);
    const token = String(req.body?.remember_token || req.body?.token || '').trim();
    if(!login || !token) return res.status(400).json({success:false,error:'Jeton de session manquant.'});
    if(oryonProductionRequiresDurableStorage()) return res.status(503).json({ success:false, error:'Stockage durable des comptes indisponible : vérifier MySQL ou la configuration du stockage sélectionné.' });
    const data = readOryonUsers();
    const user = data.users.find(u => u.login === login);
    if(!user || await swappAccountRequiresVault(user) || !verifyOryonRememberToken(user, token)) return res.status(401).json({success:false,error:'Session expirée. Reconnecte-toi une fois.'});
    ensureOryonUserShape(user, { ensureStreamKey:true });
    await writeOryonUsersAndWait(data);
    req.session.oryonUser = sessionOryonUser(user);
    req.session.twitchUser = user.twitch_link || null;
    setOryonRememberCookie(res, user, token);
    req.session.save(() => res.json({success:true,user:publicOryonUser(user),remember_token:token}));
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});

app.post('/api/oryon/logout', (req, res) => {
  req.session.quanticAuth = null;
  req.session.quanticPending = null;
  req.session.swappPasswordAuthenticatedAt = null;
  req.session.oryonUser = null;
  req.session.twitchUser = null;
  req.session.twitch_oauth_state = null;
  req.session.twitch_link_user_id = null;
  clearOryonRememberCookie(res);
  req.session.save(() => res.json({ success:true }));
});



app.get('/api/oryon/profile/:login', async (req, res) => {
  try{
    await ORYON_USERS_READY.catch(()=>{});
    await sweepStaleOryonLiveSignals().catch(()=>null);
    const login = normalizeOryonLogin(req.params.login);
    const data = readOryonUsers();
    const user = (data.users || []).find(u => u.login === login);
    if(!user) return res.status(404).json({ success:false, error:'Chaîne introuvable.', public:true });
    ensureOryonUserShape(user, { ensureStreamKey:true });
    const room = (typeof nativeLiveRooms !== 'undefined' && nativeLiveRooms?.get) ? nativeLiveRooms.get(login) : null;
    const localLiveFresh = isOryonLiveSignalFresh(user);
    const pub = publicOryonChannelUser(user);
    pub.tags = Array.isArray(user.tags) ? user.tags : [];
    pub.channel_exists = true;
    pub.public_url = swappChannelPathForLogin(login);
    pub.public_abs_url = (swappPublicBase(req)||'').replace(/\/$/,'') + pub.public_url;
    pub.is_live = !!room || Number(nativeBrowserShared.state(login)?.lastSeq||0)>=1 ||
      !!swappDirectRelay.activeStreams().find(stream=>stream.login===login) || localLiveFresh;
    pub.live_status = pub.is_live ? 'live' : 'offline';
    pub.oryon_local_player_url = localLiveFresh ? String(user.oryon_local_player_url || '') : '';
    pub.oryon_local_status_url = localLiveFresh ? String(user.oryon_local_status_url || '') : '';
    pub.current_live_title = room?.title || user.current_live_title || '';
    pub.current_live_category = room?.category || user.current_live_category || '';
    res.setHeader('Cache-Control','no-store');
    res.json({ success:true, public:true, requires_auth:false, user: pub });
  }catch(e){ res.status(500).json({ success:false, error:e.message, public:true }); }
});

// The avatar is already public on the channel. Serving it as binary avoids
// truncating long Base64 URLs in compact SWAPP login sessions and header UI.
app.get('/api/oryon/avatar/:login',async(req,res)=>{
  res.set('X-Content-Type-Options','nosniff');
  res.set('Cache-Control','no-store');
  try{
    await ORYON_USERS_READY.catch(()=>{});
    const login=normalizeOryonLogin(req.params.login);
    const user=(readOryonUsers().users||[]).find(u=>u.login===login);
    if(!user)return res.status(404).end();
    const raw=String(user.avatar_url||'');
    const match=/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(raw);
    if(!match||match[2].length>4000000)return res.status(404).end();
    const bytes=Buffer.from(match[2],'base64');
    const mime=match[1].toLowerCase();
    if(!bytes.length||bytes.length>3000000)return res.status(404).end();
    const jpeg=mime==='jpeg'&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
    const png=mime==='png'&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    const webp=mime==='webp'&&bytes.subarray(0,4).toString('ascii')==='RIFF'&&bytes.subarray(8,12).toString('ascii')==='WEBP';
    if(!jpeg&&!png&&!webp)return res.status(404).end();
    res.type('image/'+mime);
    return res.send(bytes);
  }catch(error){
    console.warn('[SWAPP AVATAR]',String(error?.message||error).slice(0,160));
    return res.status(503).end();
  }
});

// Public images exist only when their owner has published the matching panel.
// Never serve arbitrary private blobs or browser-only data URL drafts.
app.get('/api/oryon/panel-image/:login/:hash',async(req,res)=>{
 res.set('X-Content-Type-Options','nosniff');
 try{
  await ORYON_USERS_READY.catch(()=>{});
  if(!SWAPP_MYSQL_ACCOUNTS||!swappMysqlAccountsReady)return res.status(503).end();
  const login=normalizeOryonLogin(req.params.login);
  const hash=String(req.params.hash||'').toLowerCase();
  if(!/^[0-9a-f]{64}$/.test(hash))return res.status(404).end();
  const user=(readOryonUsers().users||[]).find(u=>u.login===login);
  if(!user)return res.status(404).end();
  const ownSession=String(req.session?.oryonUser?.id||'')===String(user.id);
  if(user.channel_public===false&&!ownSession)return res.status(404).end();
  const {panelMediaUrl}=require('./modules/swapp-channel-panel-media');
  const url=panelMediaUrl(login,hash);
  const panels=user.channel_vignettes?.length?user.channel_vignettes:user.channel_panels;
  const attachedToAccount=[user.avatar_url,user.banner_url,user.offline_image_url].includes(url);
  const attachedToPanel=Array.isArray(panels)&&panels.some(p=>p.image_url===url);
  if(!attachedToAccount&&!attachedToPanel&&user.channel_theme?.background_url!==url)return res.status(404).end();
  const media=await swappMysqlAccounts.getPanelImage(user.id,hash);
  if(!media?.bytes)return res.status(404).end();
  res.set('Cache-Control',user.channel_public===false?'private,no-store':'public,max-age=300');
  res.set('Content-Type',media.mime);
  return res.end(media.bytes);
 }catch(error){
  console.warn('[SWAPP PANEL IMAGE]',String(error?.message||error).slice(0,180));
  return res.status(503).end();
 }
});

app.post('/api/oryon/profile', mutationLimiter, async (req, res) => {
  try{
    // Channel edits use the same SWAPP remember-cookie session as the account UI.
    // Never recover/create an account during a write: the saved account must exist.
    await restoreOryonSessionFromRememberCookie(req, res, {allowUserRecovery:false});
    const cur = req.session?.oryonUser;
    if(!cur?.id) return res.status(401).json({ success:false, error:'Session SWAPP expirée. Reconnecte-toi à ton compte SWAPP.' });
    const data = readOryonUsers();
    const user = data.users.find(u => u.id === cur.id);
    if(!user) return res.status(404).json({ success:false, error:'Utilisateur introuvable.' });
    // A panel-only edit must not erase the channel's biography, artwork or live setup.
    const supplied=key=>Object.prototype.hasOwnProperty.call(req.body||{},key);
    if(supplied('display_name')) user.display_name=String(req.body.display_name||user.login).trim().slice(0,40)||user.login;
    if(supplied('bio')) user.bio=String(req.body.bio||'').trim().slice(0,500);
    // Persist image bytes in the existing MySQL blob store, not 512 KB account JSON.
    const {panelMediaUrl}=require('./modules/swapp-channel-panel-media');
    for(const field of ['avatar_url','banner_url','offline_image_url']){
      if(!supplied(field))continue;
      const raw=String(req.body[field]||'').trim();
      if(!raw){user[field]='';continue;}
      if(raw.toLowerCase().startsWith('data:')){
        if(!swappMysqlAccountsReady||!swappMysqlAccounts)
          return res.status(503).json({success:false,error:'Stockage MySQL des images indisponible.'});
        const {MAX_PROFILE_ART_BYTES}=require('./modules/swapp-channel-panel-media');
        const media=await swappMysqlAccounts.savePanelImage(user.id,raw,{maxBytes:MAX_PROFILE_ART_BYTES});
        user[field]=panelMediaUrl(user.login,media.hash);
      }else if(raw.toLowerCase().startsWith('https://')){
        let remote;
        try{remote=new URL(raw)}catch(_){return res.status(400).json({success:false,error:'Adresse d’image invalide.'});}
        if(remote.username||remote.password||raw.length>2048)
          return res.status(400).json({success:false,error:'Adresse d’image invalide.'});
        user[field]=remote.href;
      }else{
        const prefix='/api/oryon/panel-image/'+encodeURIComponent(user.login)+'/';
        if(raw.startsWith(prefix)&&/^[a-f0-9]{64}$/.test(raw.slice(prefix.length))){
          user[field]=raw;
        }else if(field==='avatar_url'&&raw==='/api/oryon/avatar/'+encodeURIComponent(user.login)){
          // Do not replace an existing avatar data URL with its public self-proxy.
        }else return res.status(400).json({success:false,error:'Image non autorisée pour ce profil.'});
      }
    }
    if(supplied('channel_social_links')){
      if(!req.body.channel_social_links||typeof req.body.channel_social_links!=='object'||Array.isArray(req.body.channel_social_links))
       return res.status(400).json({success:false,error:'Liens sociaux invalides.'});
      user.channel_social_links=normalizeChannelSocialLinks(req.body.channel_social_links);
    }
    if(supplied('channel_theme')){
      const themeBody=req.body.channel_theme;
      if(!themeBody||typeof themeBody!=='object'||Array.isArray(themeBody))
       return res.status(400).json({success:false,error:'Apparence de chaîne invalide.'});
      const wanted=normalizeChannelTheme(themeBody,user.login);
      if(Object.prototype.hasOwnProperty.call(themeBody,'background_image_data') && themeBody.background_image_data){
       if(!swappMysqlAccountsReady||!swappMysqlAccounts)
        return res.status(503).json({success:false,error:'Stockage des fonds indisponible.'});
       // Same validated, deduplicated MySQL image store as channel mosaic.
       const media=await swappMysqlAccounts.savePanelImage(user.id,String(themeBody.background_image_data));
       const {panelMediaUrl}=require('./modules/swapp-channel-panel-media');
       wanted.background_url=panelMediaUrl(user.login,media.hash);
      }
      // Prevent retaining or borrowing an image from another creator.
      user.channel_theme=wanted;
    }

    if(supplied('language')) user.language=String(req.body.language||'fr').trim().slice(0,16);
    if(supplied('content_rating')) user.content_rating=String(req.body.content_rating||'general').trim().slice(0,30);
    if(supplied('tags')) user.tags=safeTags(req.body.tags||[]);
    if(supplied('raid_ready')) user.raid_ready=String(req.body.raid_ready||'').toLowerCase()==='true'||req.body.raid_ready===true;
    if(supplied('peertube_embed_url')) user.peertube_embed_url=String(req.body.peertube_embed_url||'').trim().slice(0,1000);
    if(supplied('peertube_watch_url')) user.peertube_watch_url=String(req.body.peertube_watch_url||'').trim().slice(0,1000);
    if(Object.prototype.hasOwnProperty.call(req.body,'oryon_local_player_url')) user.oryon_local_player_url = String(req.body?.oryon_local_player_url || '').trim().slice(0,1000);
    if(Object.prototype.hasOwnProperty.call(req.body,'oryon_local_status_url')) user.oryon_local_status_url = String(req.body?.oryon_local_status_url || '').trim().slice(0,1000);
    if(Array.isArray(req.body?.channel_badges)){
      user.channel_badges = req.body.channel_badges.map(b => ({
        icon: String(b?.icon || '').trim().slice(0,4),
        label: String(b?.label || '').trim().slice(0,28),
        note: String(b?.note || '').trim().slice(0,70)
      })).filter(b => b.icon && b.label).slice(0,8);
    }
    const incomingPanels = Array.isArray(req.body?.channel_vignettes) ? req.body.channel_vignettes : (Array.isArray(req.body?.channel_panels) ? req.body.channel_panels : null);
    if(incomingPanels){
      const {normalizePanels}=require('./modules/swapp-channel-panels');
      const {panelMediaUrl}=require('./modules/swapp-channel-panel-media');
      const cleanPanels=[];
      for(const panel of normalizePanels(incomingPanels)){
       let image_url=panel.image_url;
       if(image_url.startsWith('data:')){
        if(!swappMysqlAccountsReady||!swappMysqlAccounts)
         return res.status(503).json({success:false,error:'Stockage MySQL des images indisponible.'});
        const media=await swappMysqlAccounts.savePanelImage(user.id,image_url);
        image_url=panelMediaUrl(user.login,media.hash);
       }else if(!/^https?:\/\//i.test(image_url)&&!/^\/(?!\/)/.test(image_url)){
        return res.status(400).json({success:false,error:'Adresse de vignette invalide.'});
       }
       cleanPanels.push({...panel,image_url,link_url:sanitizePanelUrl(panel.link_url)});
      }
      user.channel_vignettes = cleanPanels;
      user.channel_panels = cleanPanels;
    }
    if(Array.isArray(req.body?.channel_links)){
      user.channel_links = req.body.channel_links.map((l, idx) => ({
        label: String(l?.label || l?.title || '').trim().slice(0,40),
        url: sanitizePanelUrl(l?.url || l?.href || l?.link || ''),
        kind: String(l?.kind || l?.icon_hint || '').trim().slice(0,24),
        order: Number.isFinite(Number(l?.order)) ? Number(l.order) : idx
      })).filter(l => l.url).slice(0,8);
    }
    user.external_live_platform = user.oryon_local_player_url ? 'oryon-local' : (user.peertube_embed_url || user.peertube_watch_url ? 'peertube' : (user.external_live_platform||''));
    ensureOryonUserShape(user, { ensureStreamKey:true });
    user.updatedAt = Date.now();
    user.channel_updatedAt = user.updatedAt;
    const persistResult = await writeOryonUsersAndWait(data);
    req.session.oryonUser = sessionOryonUser(user);
    req.session.save(() => res.json({ success:true, user: publicOryonUser(user), persistence:persistResult||null }));
  }catch(e){
  const issue=String(e?.message||'profile_write_failed');
  const badImage=/^swapp_panel_image_(?:format_invalid|signature_invalid|too_large)$/.test(issue);
  const badTheme=issue==='swapp_channel_background_url_invalid';
  const badSocial=issue==='swapp_social_link_invalid';
  res.status(badImage||badTheme||badSocial?400:500).json({
   success:false,error:badImage?'Image invalide ou trop volumineuse (1,1 Mo pour les vignettes, 3 Mo pour les bannières et profils).':badTheme?'Image de fond non autorisée.':badSocial?'Lien social invalide : utilise une URL HTTPS valide vers ton profil ou groupe.':issue
  });
 }
});

function makeOryonStreamKey(){ return crypto.randomBytes(24).toString('hex'); }
function getOryonRtmpUrl(){ return process.env.ORYON_PUBLIC_RTMP_URL || process.env.OBS_RTMP_URL || process.env.RTMP_INGEST_URL || process.env.ORYON_RTMP_URL || 'Moteur vidéo Oryon non configuré'; }
function getOryonVideoEngine(){
  const publicRtmp = getOryonRtmpUrl();
  const apiUrl = process.env.ORYON_VIDEO_ENGINE_API_URL || process.env.PEERTUBE_BASE_URL || '';
  const embedTemplate = process.env.ORYON_PLAYER_EMBED_TEMPLATE || '';
  const mode = process.env.ORYON_VIDEO_MODE || (apiUrl ? 'oryon-engine' : 'browser-webrtc');
  const configured = !!(apiUrl && publicRtmp && !publicRtmp.includes('non configuré'));
  return {
    mode,
    label: mode === 'oryon-engine' ? 'Oryon Live Engine' : 'Live navigateur expérimental',
    configured,
    public_rtmp_url: publicRtmp,
    api_url: apiUrl,
    embed_template_configured: !!embedTemplate,
    obs_ready: configured || !!(publicRtmp && !publicRtmp.includes('non configuré')),
    backend: configured ? 'video-engine' : 'local-webrtc',
    public_note: configured ? 'OBS peut envoyer vers le serveur live Oryon.' : 'Aucun ingest vidéo Oryon configuré : seul le live navigateur expérimental est disponible.'
  };
}

app.get('/api/oryon/video-engine/status', async (req, res) => {
  try{
    const engine = getOryonVideoEngine();
    let reachable = false;
    let version = null;
    if(engine.api_url){
      try{
        const r = await fetch(engine.api_url.replace(/\/$/,'') + '/api/v1/config', { timeout: 3500 });
        reachable = r.ok;
        const j = await r.json().catch(()=>null);
        version = j?.serverVersion || j?.instance?.serverVersion || null;
      }catch(_e){ reachable = false; }
    }
    res.json({ success:true, engine, reachable, version });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

app.get('/api/oryon/stream-key', async (req, res) => {
  try{
    const cur = req.session?.oryonUser;
    if(!cur?.id) return res.status(401).json({ success:false, error:'Compte Oryon requis.' });
    const data = readOryonUsers();
    const user = data.users.find(u => u.id === cur.id);
    if(!user) return res.status(404).json({ success:false, error:'Utilisateur introuvable.' });
    ensureOryonUserShape(user, { ensureStreamKey:true });
    if(!user.stream_key){ user.stream_key = makeOryonStreamKey(); user.updatedAt = Date.now(); await writeOryonUsersAndWait(data); }
    return res.json({ success:true, rtmp_url:getOryonRtmpUrl(), stream_key:user.stream_key, obs_ready: getOryonVideoEngine().obs_ready, video_engine:getOryonVideoEngine(), recommended:{ resolution:'1920x1080', fps:60, bitrate:'6000-8000 kbps', keyframe:'2s' } });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

function makeOryonLocalAgentToken(){ return crypto.randomBytes(32).toString('hex'); }
function bearerToken(req){
  const h = String(req.headers.authorization || '').trim();
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
}
function findOryonUserByAgentToken(data, token){
  const t = String(token || '').trim();
  if(!t) return null;
  return (data.users || []).find(u => String(u.local_agent_token || '') === t);
}
app.post('/api/oryon/local-agent/connect', authLimiter, async (req, res) => {
  try{
    const login = normalizeOryonLogin(req.body?.login);
    const password = String(req.body?.password || '');
    if(!login || !password) return res.status(400).json({ success:false, error:'Pseudo et mot de passe requis.' });
    const data = readOryonUsers();
    const user = (data.users || []).find(u => u.login === login);
    if(!user || !verifyOryonPassword(password, user.password_hash)) return res.status(401).json({ success:false, error:'Identifiants Oryon invalides.' });
    ensureOryonUserShape(user, { ensureStreamKey:true });
    if(!user.stream_key) user.stream_key = makeOryonStreamKey();
    user.local_agent_token = makeOryonLocalAgentToken();
    user.local_agent_connected_at = Date.now();
    user.local_agent_name = String(req.body?.app || 'Oryon Local').slice(0,80);
    user.updatedAt = Date.now();
    await writeOryonUsersAndWait(data);
    return res.json({ success:true, token:user.local_agent_token, stream_key:user.stream_key, user:publicOryonUser(user), message:'Oryon Local connecté au compte.' });
  }catch(e){ return res.status(500).json({ success:false, error:e.message }); }
});

// Connexion Oryon Local sans mot de passe : l'app ouvre le navigateur, le site utilise la session Oryon existante,
// puis renvoie un jeton local à http://127\.0\.0\.1:8081.
app.get('/api/oryon/local-agent/browser-connect', async (req, res) => {
  try {
    const cur = req.session?.oryonUser;
    const callback = String(req.query.callback || '').trim();
    if (!/^http:\/\/(127\.0\.0\.1|localhost):8081\/api\/account\/browser-callback/i.test(callback)) {
      return res.status(400).send('Callback Oryon Local invalide. Lance la connexion depuis l’application Oryon Local.');
    }
    if (!cur?.id) {
      return res.status(401).send('<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Swapp Local</title><style>body{font-family:system-ui;background:#080b12;color:white;display:grid;place-items:center;min-height:100vh;margin:0}.box{max-width:560px;border:1px solid #2a3446;background:#101622;border-radius:22px;padding:24px}a{color:white;background:#8b5cf6;padding:12px 14px;border-radius:12px;text-decoration:none;font-weight:800;display:inline-block}</style></head><body><div class="box"><h1>Connexion Swapp requise</h1><p>Connecte-toi d’abord à ton compte Swapp dans ce navigateur, puis relance la connexion depuis Swapp Local.</p><a href="/#settings">Ouvrir Swapp</a></div></body></html>');
    }
    const data = readOryonUsers();
    const user = (data.users || []).find(u => u.id === cur.id);
    if (!user) return res.status(404).send('Compte Oryon introuvable.');
    ensureOryonUserShape(user, { ensureStreamKey:true });
    if (!user.stream_key) user.stream_key = makeOryonStreamKey();
    user.local_agent_token = makeOryonLocalAgentToken();
    user.local_agent_connected_at = Date.now();
    user.local_agent_name = 'Oryon Local navigateur';
    user.updatedAt = Date.now();
    await writeOryonUsersAndWait(data);
    const cb = new URL(callback);
    cb.searchParams.set('ok', '1');
    cb.searchParams.set('token', user.local_agent_token);
    cb.searchParams.set('stream_key', user.stream_key);
    cb.searchParams.set('login', user.login);
    cb.searchParams.set('display_name', user.display_name || user.login);
    cb.searchParams.set('site_url', getBaseUrl(req));
    return res.redirect(cb.toString());
  } catch(e) {
    return res.status(500).send('Erreur connexion Oryon Local: ' + e.message);
  }
});

app.get('/api/oryon/local-agent/config', async (req, res) => {
  try {
    const cur = req.session?.oryonUser;
    if(!cur?.id) return res.status(401).json({ success:false, error:'Compte Oryon requis.' });

    const data = readOryonUsers();
    const user = data.users.find(u => u.id === cur.id);
    if(!user) return res.status(404).json({ success:false, error:'Utilisateur introuvable.' });

    ensureOryonUserShape(user, { ensureStreamKey:true });
    if(!user.stream_key){
      user.stream_key = makeOryonStreamKey();
      user.updatedAt = Date.now();
      await writeOryonUsersAndWait(data);
    }

    const key = user.stream_key;
    const localPort = Number(process.env.ORYON_LOCAL_AGENT_PORT || 8081);
    const rtmpPort = Number(process.env.ORYON_LOCAL_RTMP_PORT || 1935);
    res.json({
      success: true,
      mode: 'local-agent',
      local_rtmp_url: `rtmp://localhost:${rtmpPort}/live`,
      local_player_url: `http://localhost:${localPort}/player/${encodeURIComponent(user.login)}`,
      local_player_key_url: `http://localhost:${localPort}/player/${encodeURIComponent(key)}`,
      local_status_url: `http://localhost:${localPort}/health`,
      stream_key: key,
      channel_login: user.login,
      download_url: '/downloads/oryon-local-app.zip',
      app_name: 'Oryon Live',
      note: 'Oryon Live publie ton flux OBS sur ta chaîne Oryon.'
    });
  } catch(e) {
    res.status(500).json({ success:false, error:e.message });
  }
});



function swappRejectBadLocalAgentUrl(raw){
  try{
    const u = new URL(String(raw || ''));
    const h = String(u.hostname || '').toLowerCase();
    if(h === 'localhost' || h === '127.0.0.1') return 'URL locale refusée : Swapp doit recevoir une URL publique.';
    if(h.endsWith('loca.lt') || h.includes('localtunnel')) return 'localtunnel / loca.lt refusé : ce service affiche une page de sécurité et casse le player intégré.';
    return '';
  }catch(_){ return 'URL publique invalide.'; }
}

// Opt-in live browser notifications. Disabled without explicit Hostinger
// MySQL + VAPID configuration; uses free standard Push endpoints, no paid API.
const {makeLivePush}=require('./modules/swapp-live-push');
const swappLivePush=makeLivePush({isFollowing:(viewerId,creator)=>{
 const user=(readOryonUsers().users||[]).find(x=>String(x.id)===String(viewerId));
 return Boolean(Array.isArray(user?.following)&&user.following.includes(creator));
}});
swappLivePush.register(app);

// Creator support is opt-in, payments remain disabled without verified
// Stripe Connect + a signed webhook, explicit legal approval and MySQL.
const {createCreatorSubscriptions}=require('./modules/swapp-creator-subscriptions');
const swappCreatorSubscriptions=createCreatorSubscriptions({
  users:()=>readOryonUsers().users||[]
});
swappCreatorSubscriptions.register(app,mutationLimiter);

// Upload-only OBS transport: SWAPP Local sends bounded HLS to the existing
// HTTPS site. Viewers never connect to the streamer PC or a temporary tunnel.
const {attachSwappDirectRelay}=require('./modules/swapp-direct-hls-relay');
const swappObsHlsPersistAt=new Map();
const swappDirectRelay=attachSwappDirectRelay(app,{
 lookupOwner:async token=>findOryonUserByAgentToken(readOryonUsers(),token),
 lookupDashboardOwner:async req=>{
  const session=req.session?.oryonUser;
  if(!session?.id||!session.login)return null;
  const stored=getOryonUserByLogin(String(session.login).toLowerCase());
  return stored&&String(stored.id)===String(session.id)?stored:null;
 },
 lookupObsOwner:async streamKey=>{
  // Compare hashed values to avoid leaking the OBS stream key to application logs.
  if(!/^[0-9a-f]{48}$/i.test(String(streamKey||'')))return null;
  const supplied=crypto.createHash('sha256').update(streamKey).digest();
  for(const user of readOryonUsers().users||[]){
   if(!/^[0-9a-f]{48}$/i.test(String(user.stream_key||'')))continue;
   const expected=crypto.createHash('sha256').update(user.stream_key).digest();
   if(crypto.timingSafeEqual(supplied,expected))return user;
  }
  return null;
 },
 onVerifiedObsIngest:async login=>{
  const now=Date.now();
  // Avoid rewriting the whole account collection for every HLS fragment.
  // 45s is comfortably below the default 120s OBS liveness timeout.
  if(now-(swappObsHlsPersistAt.get(login)||0)<45000)return;
  swappObsHlsPersistAt.set(login,now);
  try{
   const data=readOryonUsers(),user=(data.users||[]).find(u=>u.login===login);
   if(!user)return;
   // A completed, playable playlist is required before a public live appears.
   markOryonLiveFields(user,true,{
    localAgent:true,platform:'swapp-obs-hls',
    title:user.current_live_title||'Live de '+(user.display_name||login),
    category:user.current_live_category||'',tags:user.current_live_tags||[]
   });
   user.oryon_local_player_url='/api/oryon/local-relay/'+encodeURIComponent(login)+'/player';
   user.oryon_local_provider='obs-hls';
   await writeOryonUsersAndWait(data);
  }catch(error){
   // On DB outage, back off instead of attempting a costly write on every
   // 2-second OBS segment and starving media GET requests.
   swappObsHlsPersistAt.set(login,Date.now()-15000);
   console.warn('[SWAPP OBS] verified stream metadata persistence unavailable',String(error?.code||error?.name||'error'));
  }
 },
 onPublishedLive:(login,eventId)=>{
  // This hook runs only after a playable HLS manifest and actual TS segments.
  void swappDiscordConnect.notifyLive(login,eventId).catch(()=>{});
  return swappLivePush.notifyLive(login,eventId,
   (readOryonUsers().users||[]).find(x=>x.login===login)?.current_live_title||'');
 }
});
swappDiscordHlsProvider=swappDirectRelay;

// Media-verified SWAPP TV inventory. Account heartbeats and offline posters
// cannot enter this feed: a playlist and fresh HLS segments must both exist.
app.get('/api/swapp-tv/native-lineup',(_req,res)=>{
 res.set('Cache-Control','no-store');
 res.set('X-Content-Type-Options','nosniff');
 try{
  const published=swappDirectRelay.activeStreams();
  const users=readOryonUsers().users||[];
  const byLogin=new Map(users.filter(u=>u?.login&&u.channel_public!==false)
   .map(u=>[String(u.login).toLowerCase(),u]));
  const streams=[];
  for(const item of published){
   const creator=byLogin.get(item.login);
   if(!creator)continue;
   streams.push({
    login:item.login,
    platform:'swapp',
    media:'hls',
    media_verified:true,
    player_url:item.player_url,
    broadcast_id:item.broadcast_id,
    title:String(creator.current_live_title||'Direct SWAPP').slice(0,140),
    display_name:String(creator.display_name||item.login).slice(0,70),
    game:String(creator.current_live_category||creator.current_category||creator.category||'Jeu vidéo').slice(0,100),
    audio_track:item.audio_track
   });
  }
  return res.json({success:true,verified:true,source:'swapp-direct-hls',items:streams});
 }catch(err){
  console.warn('[SWAPP TV] Native inventory failed:',String(err?.name||'error'));
  return res.status(503).json({success:false,error:'native_lineup_unavailable',items:[]});
 }
});
// ASCENSION: no extra paid backend. Aggregates signed handoff landings in
// existing SWAPP MySQL; no viewer identifier stored. Disabled when unavailable.
const swappPassageMetrics=require('./modules/swapp-passage-metrics').createPassageMetrics({
 getPool:()=>socialInteractionsPool||spotlightPool(),
 secret:configuredSessionSecret
});
// SWAPP PASSAGE: check the ACTUAL source status before recommending another
// still-live creator playing the same verified game. No viewer profile stored.
const swappLiveHandoff=require('./modules/swapp-live-handoff').createHandoff({
 twitchAPI,
 twitchEnabled:()=>Boolean(TWITCH_CLIENT_ID&&TWITCH_CLIENT_SECRET),
 users:()=>readOryonUsers().users||[],
 nativeStreams:()=>swappDirectRelay.activeStreams(),
 nativeLive:login=>Boolean(nativeLiveRooms?.get(login)||
  isOryonLiveSignalFresh(getOryonUserByLogin(login)))
});
app.get('/api/swapp/live-handoff',heavyLimiter,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 res.set('X-Content-Type-Options','nosniff');
 // Fast operational rollback for live incidents, without deleting code or
 // restarting OBS, and without enabling any external paid service.
 if(process.env.SWAPP_LIVE_HANDOFF_DISABLED==='1')
  return res.status(503).json({success:false,error:'live_handoff_paused'});
 const platform=String(req.query.platform||''),login=String(req.query.login||'');
 const game=String(req.query.game||'').slice(0,90);
 const exclude=String(req.query.exclude||'').slice(0,190).split(',').slice(0,4);
 try{
  const result=await swappLiveHandoff.check({platform,login,game,exclude});
  // A real live source first receives a temporary, unidentifying proof.
  // A later offline stream cannot mint receipts without that proof.
  if(result.success&&result.current?.live){
   result.live_proof=swappPassageMetrics.issueLiveProof(result.current);
  }
  if(req.query.phase==='commit'&&result.success&&result.next&&!result.current.live&&
   swappPassageMetrics.verifyLiveProof(req.query.source_proof,result.current)){
   result.transfer_token=swappPassageMetrics.issue(result.current,result.next);
  }
  return res.status(result.status||200).json(result);
 }catch(error){
  console.warn('[SWAPP PASSAGE] Verification unavailable',String(error?.name||'error'));
  return res.status(503).json({success:false,error:'live_verification_unavailable'});
 }
});

// The destination page records a signed one-time opening; it does not send
// IPs, viewer accounts, watch time, or third-party analytics.
app.post('/api/swapp/passage/arrive',fairMetricsLimiter,async(req,res)=>{
 res.set('Cache-Control','no-store');
 if(process.env.SWAPP_LIVE_HANDOFF_DISABLED==='1')
  return res.status(503).json({success:false,reason:'paused'});
 const origin=String(req.get('origin')||'');
 const allowed=['https://swapp.tv','https://www.swapp.tv'];
 if(!IS_PROD)allowed.push('http://localhost:3000','http://127.0.0.1:3000');
 if(!allowed.includes(origin))return res.status(403).json({success:false,reason:'origin'});
 try{
  const result=await swappPassageMetrics.arrive(req.body?.token);
  return res.status(result.success?200:400).json(result);
 }catch(_){return res.status(503).json({success:false,reason:'metrics_unavailable'})}
});
app.get('/api/swapp/passage/ascension',authLimiter,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const session=req.session?.oryonUser,account=session?.login&&getOryonUserByLogin(session.login);
 if(!session?.id||!account||String(account.id)!==String(session.id))
  return res.status(401).json({success:false,reason:'swapp_login_required'});
 if(!swappPassageMetrics.enabled())
  return res.status(503).json({success:false,reason:'metrics_unavailable'});
 try{
  const result=await swappPassageMetrics.summary({swappLogin:String(account.login)});
  return res.json(result);
 }catch(_){return res.status(503).json({success:false,reason:'metrics_unavailable'})}
});

app.post('/api/oryon/local-agent/register-public-url', mutationLimiter, async (req, res) => {
  try {
    const token = bearerToken(req);
    const streamKey = String(req.body?.stream_key || '').trim();
    const playerUrl = String(req.body?.player_url || '').trim().slice(0, 1000);
    const statusUrl = String(req.body?.status_url || '').trim().slice(0, 1000);
    const publicBaseUrl = String(req.body?.public_base_url || '').trim().slice(0, 1000);
    if(!playerUrl || !/^https?:\/\//i.test(playerUrl)) return res.status(400).json({ success:false, error:'URL publique invalide.' });
    const urlRefusal = swappRejectBadLocalAgentUrl(playerUrl) || (statusUrl ? swappRejectBadLocalAgentUrl(statusUrl) : '') || (publicBaseUrl ? swappRejectBadLocalAgentUrl(publicBaseUrl) : '');
    if(urlRefusal) return res.status(400).json({ success:false, error:urlRefusal });

    if(!token && !streamKey) return res.status(401).json({ success:false, error:'Jeton local ou stream key requis.' });
    const data = readOryonUsers();
    let user = findOryonUserByAgentToken(data, token);
    if(!user && streamKey) user = (data.users || []).find(u => String(u.stream_key || '') === streamKey);
    if(!user) return res.status(404).json({ success:false, error:'Compte Oryon introuvable. Connecte Oryon Local à ton compte depuis l’application.' });

    if(streamKey && String(user.stream_key || '') && String(user.stream_key) !== streamKey && token) {
      return res.status(403).json({ success:false, error:'Cette clé de stream ne correspond pas au compte connecté.' });
    }
    if(!user.stream_key) user.stream_key = streamKey || makeOryonStreamKey();
    let normalizedPlayerUrl = playerUrl;
    try{
      const pu = new URL(playerUrl);
      if(/\/player\/(channel|stream|live)(\/)?$/i.test(pu.pathname)){
        pu.pathname = pu.pathname.replace(/\/player\/(channel|stream|live)(\/)?$/i, '/player/' + encodeURIComponent(user.login));
        normalizedPlayerUrl = pu.toString();
      }
    }catch(_){}
    user.oryon_local_player_url = normalizedPlayerUrl;
    user.oryon_local_status_url = statusUrl;
    user.oryon_local_public_base_url = publicBaseUrl;
    user.oryon_local_provider = String(req.body?.provider || 'tunnel').slice(0, 80);
    // A creator's mid-stream dashboard edit takes priority over stale OBS-agent heartbeats.
      const dashboardEdited=Number(user.live_metadata_dashboard_updated_at||0)>Number(user.live_started_at||0)
        && Number(user.live_started_at||0)>0 && user.live_status==='live';
      markOryonLiveFields(user, true, { localAgent:true, platform:'oryon-live',
        title:dashboardEdited?user.current_live_title:(req.body?.title||req.body?.live_title),
        category:dashboardEdited?user.current_live_category:req.body?.category,
        tags:req.body?.tags });
    await writeOryonUsersAndWait(data);
    res.json({ success:true, login:user.login, public_url:swappChannelPathForLogin(user.login), public_abs_url:(swappPublicBase(req)||'').replace(/\/$/,'') + swappChannelPathForLogin(user.login), live:true, user:publicOryonUser(user), message:'Live Swapp Local publié sur la page publique.' });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

app.post('/api/oryon/local-agent/heartbeat', mutationLimiter, async (req, res) => {
  try {
    const token = bearerToken(req);
    const streamKey = String(req.body?.stream_key || '').trim();
    const liveActive = !!req.body?.live_active;
    const playerUrl = String(req.body?.player_url || '').trim().slice(0, 1000);
    const statusUrl = String(req.body?.status_url || '').trim().slice(0, 1000);
    if(!token && !streamKey) return res.status(401).json({ success:false, error:'Jeton local ou stream key requis.' });
    const data = readOryonUsers();
    let user = findOryonUserByAgentToken(data, token);
    if(!user && streamKey) user = (data.users || []).find(u => String(u.stream_key || '') === streamKey);
    if(!user) return res.status(404).json({ success:false, error:'Compte Oryon introuvable.' });
    if(streamKey && String(user.stream_key || '') && String(user.stream_key) !== streamKey && token) {
      return res.status(403).json({ success:false, error:'Clé de stream incorrecte.' });
    }
    if(liveActive){
      const heartbeatUrlRefusal = playerUrl ? swappRejectBadLocalAgentUrl(playerUrl) : '';
      const heartbeatStatusRefusal = statusUrl ? swappRejectBadLocalAgentUrl(statusUrl) : '';
      if(heartbeatUrlRefusal || heartbeatStatusRefusal) return res.status(400).json({ success:false, error:heartbeatUrlRefusal || heartbeatStatusRefusal });
      if(playerUrl && /^https?:\/\//i.test(playerUrl)){
        let normalizedPlayerUrl = playerUrl;
        try{ const pu=new URL(playerUrl); if(/\/player\/(channel|stream|live)(\/)?$/i.test(pu.pathname)){ pu.pathname=pu.pathname.replace(/\/player\/(channel|stream|live)(\/)?$/i, '/player/' + encodeURIComponent(user.login)); normalizedPlayerUrl=pu.toString(); } }catch(_){}
        user.oryon_local_player_url = normalizedPlayerUrl;
      }
      if(statusUrl && /^https?:\/\//i.test(statusUrl)) user.oryon_local_status_url = statusUrl;
      // A creator's mid-stream dashboard edit takes priority over stale OBS-agent heartbeats.
      const dashboardEdited=Number(user.live_metadata_dashboard_updated_at||0)>Number(user.live_started_at||0)
        && Number(user.live_started_at||0)>0 && user.live_status==='live';
      markOryonLiveFields(user, true, { localAgent:true, platform:'oryon-live',
        title:dashboardEdited?user.current_live_title:(req.body?.title||req.body?.live_title),
        category:dashboardEdited?user.current_live_category:req.body?.category,
        tags:req.body?.tags });
    } else {
      markOryonLiveFields(user, false, { localAgent:true });
    }
    await writeOryonUsersAndWait(data);
    res.json({ success:true, live:user.local_agent_live, login:user.login, public_url:swappChannelPathForLogin(user.login), public_abs_url:(swappPublicBase(req)||'').replace(/\/$/,'') + swappChannelPathForLogin(user.login), user:publicOryonUser(user) });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

app.post('/api/oryon/local-agent/stop', mutationLimiter, async (req, res) => {
  try {
    const token = bearerToken(req);
    const streamKey = String(req.body?.stream_key || '').trim();
    if(!token && !streamKey) return res.status(401).json({ success:false, error:'Jeton local ou stream key requis.' });
    const data = readOryonUsers();
    let user = findOryonUserByAgentToken(data, token);
    if(!user && streamKey) user = (data.users || []).find(u => String(u.stream_key || '') === streamKey);
    if(!user) return res.status(404).json({ success:false, error:'Compte Oryon introuvable.' });
    if(streamKey && String(user.stream_key || '') && String(user.stream_key) !== streamKey) {
      return res.status(403).json({ success:false, error:'Clé de stream incorrecte.' });
    }
    markOryonLiveFields(user, false, { localAgent:true });
    await writeOryonUsersAndWait(data);
    res.json({ success:true, user:publicOryonUser(user) });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

app.post('/api/oryon/stream-key/regenerate', mutationLimiter, async (req, res) => {
  try{
    const cur = req.session?.oryonUser;
    if(!cur?.id) return res.status(401).json({ success:false, error:'Compte Oryon requis.' });
    const data = readOryonUsers();
    const user = data.users.find(u => u.id === cur.id);
    if(!user) return res.status(404).json({ success:false, error:'Utilisateur introuvable.' });
    ensureOryonUserShape(user, { ensureStreamKey:true }); user.stream_key = makeOryonStreamKey(); user.updatedAt = Date.now(); user.channel_updatedAt = user.updatedAt; await writeOryonUsersAndWait(data);
    return res.json({ success:true, rtmp_url:getOryonRtmpUrl(), stream_key:user.stream_key });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

// Read-only catalogue: pricing proposals only; no checkout or premium rights.
app.get('/api/swapp/commercial/catalogue',(req,res)=>{
 res.setHeader('Cache-Control','public, max-age=300');
 return res.json(require('./lib/swapp-commercial-catalogue').publicCatalogue());
});

// SERVEUR+ ad inventory is read-only until signed checkout + moderation exist.
// No paid campaigns are created by this endpoint, and organic rank is untouched.
let swappServerAdsStore;
app.get('/api/swapp/server-ads/slot/:slot',async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 const slot=String(req.params.slot||'');
 if(!['server_category','server_discovery','site_editorial'].includes(slot))
  return res.status(400).json({error:'invalid_ad_slot'});
 if(!process.env.SWAPP_MYSQL_URL&&!process.env.SWAPP_ACCOUNT_MYSQL_URL)
  return res.json({sponsored:null,available:false});
 try{
  if(!swappServerAdsStore)swappServerAdsStore=require('./modules/swapp-server-ads-store').createServerAdsStore();
  const sponsored=await swappServerAdsStore.pick(slot,{seed:Math.floor(Date.now()/60000)});
  return res.json({sponsored,available:true});
 }catch(error){
  console.warn('[SERVEUR+ ADS]',String(error.code||'inventory_unavailable'));
  return res.status(503).json({error:'inventory_unavailable'});
 }
});

// Public login lookup, private viewer-follow state. No list of another
// user's follows is ever exposed to an unauthenticated viewer.
require('./modules/swapp-creator-external-video-routes').installCreatorVideos(app,{restoreSession:restoreOryonSessionFromRememberCookie,readUsers:readOryonUsers,mutationLimiter});
require('./modules/swapp-creator-story-routes').installCreatorStories(app,{restoreSession:restoreOryonSessionFromRememberCookie,readUsers:readOryonUsers,mutationLimiter});

app.get('/api/oryon/follow/:login', async(req,res)=>{
  try{
    await ORYON_USERS_READY.catch(()=>{});
    await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false});
    const target=normalizeOryonLogin(req.params.login);
    if(!target)return res.status(400).json({success:false,error:'Créateur invalide.'});
    const data=readOryonUsers();
    const creator=(data.users||[]).find(u=>u.login===target);
    if(!creator)return res.status(404).json({success:false,error:'Chaîne introuvable.'});
    const viewerId=req.session?.oryonUser?.id;
    const viewer=viewerId?(data.users||[]).find(u=>u.id===viewerId):null;
    const isFollowing=Boolean(viewer&&Array.isArray(viewer.following)&&viewer.following.includes(target));
    res.setHeader('Cache-Control','private, no-store');
    res.json({success:true,authenticated:!!viewer,following:isFollowing,
      followers_count:Math.max(0,Number(creator.followers_count||0))});
  }catch(e){res.status(503).json({success:false,error:'Suivi temporairement indisponible.'})}
});

app.delete('/api/oryon/follow/:login',mutationLimiter,async(req,res)=>{
  try{
    await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false});
    const cur=req.session?.oryonUser;
    if(!cur?.id)return res.status(401).json({success:false,error:'Compte SWAPP requis.'});
    const target=normalizeOryonLogin(req.params.login);
    if(!target)return res.status(400).json({success:false,error:'Créateur invalide.'});
    const data=readOryonUsers();
    const viewer=(data.users||[]).find(u=>u.id===cur.id);
    const creator=(data.users||[]).find(u=>u.login===target);
    if(!viewer||!creator)return res.status(404).json({success:false,error:'Utilisateur introuvable.'});
    viewer.following=Array.isArray(viewer.following)?viewer.following:[];
    if(viewer.following.includes(target)){
      viewer.following=viewer.following.filter(login=>login!==target);
      creator.followers_count=Math.max(0,Number(creator.followers_count||0)-1);
      await writeOryonUsersAndWait(data);
    }
    return res.json({success:true,following:false,
      followers_count:Math.max(0,Number(creator.followers_count||0))});
  }catch(e){res.status(503).json({success:false,error:'Suivi temporairement indisponible.'})}
});

app.post('/api/oryon/follow/:login', mutationLimiter, async (req, res) => {
  try{
    await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false});
    const cur = req.session?.oryonUser;
    if(!cur?.id) return res.status(401).json({ success:false, error:'Compte Oryon requis.' });
    const target = normalizeOryonLogin(req.params.login);
    if(!target) return res.status(400).json({ success:false, error:'Créateur invalide.' });
    const data = readOryonUsers();
    const user = data.users.find(u => u.id === cur.id);
    const creator = data.users.find(u => u.login === target);
    if(!user || !creator) return res.status(404).json({ success:false, error:'Utilisateur introuvable.' });
    user.following = Array.isArray(user.following) ? user.following : [];
    if(user.login===target)return res.status(400).json({success:false,error:'Tu ne peux pas suivre ta propre chaîne.'});
    const already = user.following.includes(target);
    if(!already&&user.following.length>=500)
      return res.status(422).json({success:false,error:'Limite de 500 chaînes suivies atteinte.'});
    if(!already){
      user.following.push(target);
      creator.followers_count = Math.max(Number(creator.followers_count || 0), 0) + 1;
    }
    const persistResult = await writeOryonUsersAndWait(data);
    res.json({ success:true, following:user.following, is_following:true,
      followers_count:Math.max(0,Number(creator.followers_count||0)),persistence:persistResult||null });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

app.post('/api/oryon/like/:login', mutationLimiter, async (req, res) => {
  try{
    const cur = req.session?.oryonUser;
    if(!cur?.id) return res.status(401).json({ success:false, error:'Compte Oryon requis.' });
    const target = normalizeOryonLogin(req.params.login);
    if(!target) return res.status(400).json({ success:false, error:'Chaîne invalide.' });
    const data = readOryonUsers();
    const user = data.users.find(u => u.id === cur.id);
    const creator = data.users.find(u => u.login === target);
    if(!user || !creator) return res.status(404).json({ success:false, error:'Utilisateur introuvable.' });
    user.liked_channels = Array.isArray(user.liked_channels) ? user.liked_channels : [];
    const already = user.liked_channels.includes(target);
    if(!already){
      user.liked_channels.push(target);
      creator.likes_count = Math.max(Number(creator.likes_count || 0), 0) + 1;
    }
    const persistResult = await writeOryonUsersAndWait(data);
    res.json({ success:true, liked:true, likes_count:Number(creator.likes_count||0), liked_channels:user.liked_channels, persistence:persistResult||null });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

function sanitizeOryonEmoteCode(v){
  return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0,20);
}
function normalizeOryonEmoteGate(v){
  const x = String(v || '').toLowerCase();
  return ['free','follow','like','subscriber'].includes(x) ? x : 'follow';
}
function oryonEmoteAccess(channelLogin, viewerLogin){
  const data = readOryonUsers();
  const channel = data.users.find(u => u.login === normalizeOryonLogin(channelLogin));
  const viewer = data.users.find(u => u.login === normalizeOryonLogin(viewerLogin));
  const isOwner = !!(channel && viewer && channel.id === viewer.id);
  const follows = !!(viewer && Array.isArray(viewer.following) && viewer.following.includes(channel?.login));
  const likes = !!(viewer && Array.isArray(viewer.liked_channels) && viewer.liked_channels.includes(channel?.login));
  return { data, channel, viewer, isOwner, follows, likes };
}
function decorateOryonEmotesForViewer(channelLogin, viewerLogin, hasSupporter=false){
  const ctx = oryonEmoteAccess(channelLogin, viewerLogin);
  const emotes = Array.isArray(ctx.channel?.emotes) ? ctx.channel.emotes : [];
  return { channel: ctx.channel, emotes: emotes.map(e => {
    const gate = normalizeOryonEmoteGate(e?.gate);
    const allowed = ctx.isOwner || gate === 'free' || (gate === 'follow' && ctx.follows) || (gate === 'like' && ctx.likes) || (gate === 'subscriber' && hasSupporter);
    return { code:sanitizeOryonEmoteCode(e?.code), image_url:String(e?.image_url||'').slice(0,2000000), gate, allowed };
  }).filter(e => e.code && e.image_url).slice(0,36) };
}

app.get('/api/oryon/emotes/:login', async (req, res) => {
  try{
    const login = normalizeOryonLogin(req.params.login);
    const viewer = req.session?.oryonUser?.login || '';
    const verified=await swappCreatorSubscriptions.entitlement(req.session?.oryonUser?.id,login);
    const payload = decorateOryonEmotesForViewer(login, viewer,verified.active);
    if(!payload.channel) return res.status(404).json({ success:false, error:'Chaîne introuvable.' });
    res.json({ success:true, emotes:payload.emotes });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

app.post('/api/oryon/emotes', (req, res) => {
  try{
    const cur = req.session?.oryonUser;
    if(!cur?.id) return res.status(401).json({ success:false, error:'Compte Oryon requis.' });
    const code = sanitizeOryonEmoteCode(req.body?.code);
    const image_url = String(req.body?.image_url || '').trim().slice(0,2000000);
    const gate = normalizeOryonEmoteGate(req.body?.gate);
    if(!code || code.length < 2) return res.status(400).json({ success:false, error:'Code emote invalide.' });
    if(!image_url || !(image_url.startsWith('data:image/') || isValidHttpUrl(image_url))) return res.status(400).json({ success:false, error:'Image emote invalide.' });
    const data = readOryonUsers();
    const user = data.users.find(u => u.id === cur.id);
    if(!user) return res.status(404).json({ success:false, error:'Utilisateur introuvable.' });
    user.emotes = Array.isArray(user.emotes) ? user.emotes : [];
    const entry = { code, image_url, gate, updatedAt:Date.now() };
    const idx = user.emotes.findIndex(e => sanitizeOryonEmoteCode(e?.code) === code);
    if(idx >= 0) user.emotes[idx] = entry; else user.emotes.unshift(entry);
    user.emotes = user.emotes.slice(0,36);
    writeOryonUsers(data);
    res.json({ success:true, emotes:user.emotes });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

app.post('/api/oryon/report', (req, res) => {
  try{
    const reportsFile = path.join(__dirname, '.oryon-reports.json');
    let data = { reports: [] };
    try{ if(fs.existsSync(reportsFile)) data = JSON.parse(fs.readFileSync(reportsFile,'utf8')||'{"reports":[]}'); }catch(_){ data={reports:[]}; }
    data.reports = Array.isArray(data.reports) ? data.reports : [];
    data.reports.push({ id: crypto.randomBytes(8).toString('hex'), user:req.session?.oryonUser?.login || req.session?.twitchUser?.login || 'anonymous', room:String(req.body?.room||''), target:String(req.body?.target||''), reason:String(req.body?.reason||'').slice(0,500), ts:Date.now() });
    fs.writeFileSync(reportsFile, JSON.stringify(data,null,2));
    res.json({ success:true });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

app.get('/api/oryon/creator/summary', (req, res) => {
  try{
    const cur = req.session?.oryonUser;
    if(!cur?.id) return res.status(401).json({ success:false, error:'Compte Oryon requis.' });
    const data = readOryonUsers();
    const user = data.users.find(u => u.id === cur.id) || cur;
    const room = nativeLiveRooms.get(user.login);
    const followers = Number(user.followers_count || 0);
    const livePayload = room ? nativeStatsPayload(user.login, room) : null;
    const creator_score = Math.min(100, 35 + Math.min(25, followers * 2) + (livePayload ? livePayload.oryon_score/2 : 0));
    const recommendations = [];
    if(!room) recommendations.push('Lance un live court et régulier : Oryon favorise la présence, pas seulement les pics.');
    if(room && livePayload.chat_messages < 5) recommendations.push('Pose une question simple dans le chat pour augmenter l’interaction utile.');
    recommendations.push('Choisis une catégorie précise : les niches sont mieux recommandées que les catégories saturées.');
    recommendations.push('Prépare une redirection vers un petit créateur similaire en fin de live.');
    res.json({ success:true, followers, live: livePayload, creator_score: Math.round(creator_score), recommendations, user: publicOryonUser(user) });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

app.get('/api/twitch/random-small-live', async (req, res) => {
  try{
    const game = String(req.query.game || '').trim();
    const max = Math.max(1, Math.min(200, parseInt(req.query.max || '200', 10)));
    const lang = String(req.query.language || 'fr').trim().slice(0,8) || 'fr';
    if(!game) return res.status(400).json({ success:false, error:'Catégorie manquante.' });
    const gRes = await twitchAPI(`search/categories?query=${encodeURIComponent(game)}&first=1`);
    const gameId = gRes.data?.[0]?.id;
    if(!gameId) return res.json({ success:false, error:'Catégorie introuvable.' });
    const sRes = await twitchAPI(`streams?game_id=${gameId}&first=100&language=${encodeURIComponent(lang)}`);
    const pool = (sRes.data || []).filter(s => (s.viewer_count || 0) >= 0 && (s.viewer_count || 0) <= max);
    if(!pool.length) return res.json({ success:false, error:'Aucun live entre 0 et '+max+' viewers trouvé.' });
    const target = pool[Math.floor(Math.random() * pool.length)];
    res.json({ success:true, target:{ name:target.user_name, login:target.user_login, viewers:target.viewer_count, title:target.title, game:target.game_name, thumbnail_url:String(target.thumbnail_url||'').replace('{width}','640').replace('{height}','360') } });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

app.get('/api/native/lives', (req, res) => {
  const rooms = (typeof nativeLiveRooms !== 'undefined' && nativeLiveRooms?.entries) ? nativeLiveRooms : new Map();
  const nativeItems = Array.from(rooms.entries()).map(([room, r]) => ({
    room,
    title: r.title || `Live de ${room}`,
    host_name: r.hostName || room,
    host_login: r.hostLogin || null,
    host_user_id: r.hostUserId || null,
    viewers: r.viewers ? r.viewers.size : 0,
    limit: Number(process.env.MAX_NATIVE_VIEWERS || 300),
    createdAt: r.createdAt || null,
    category: r.category || '',
    tags: Array.isArray(r.tags) ? r.tags : [],
    peak_viewers: r.peakViewers || (r.viewers ? r.viewers.size : 0),
    chat_messages: r.chatMessages || 0,
    oryon_score: computeNativeOryonScore(r),
    native: true
  }));
  const users = readOryonUsers().users || [];
  const localAgentItems = users.filter(u => isOryonLiveSignalFresh(u)).map(u => ({
    room: u.login,
    title: u.current_live_title || `Live de ${u.display_name || u.login}`,
    host_name: u.display_name || u.login,
    host_login: u.login,
    host_user_id: u.id,
    viewers: 0,
    limit: Number(process.env.MAX_NATIVE_VIEWERS || 300),
    createdAt: u.local_agent_last_seen || u.updatedAt || Date.now(),
    category: u.current_live_category || 'Oryon Live',
    tags: Array.isArray(u.tags) ? u.tags : [],
    peak_viewers: 0,
    chat_messages: 0,
    oryon_score: 88,
    native: true,
    local_agent: true,
    player_url: u.oryon_local_player_url || '',
    embed_url: u.oryon_local_player_url || '',
    status_url: u.oryon_local_status_url || '',
    public_url: swappChannelPathForLogin(u.login),
    thumbnail_url: u.offline_image_url || u.banner_url || u.avatar_url || ''
  }));
  const seen = new Set();
  const items = [...nativeItems, ...localAgentItems].filter(x => { const k=x.host_login||x.room; if(seen.has(k)) return false; seen.add(k); return true; }).sort((a,b) => (b.createdAt||0) - (a.createdAt||0));
  res.json({ success:true, items });
});

// Public Twitch channel photos for live widgets, cached to protect API limits.
const swappLiveAvatarCache=new Map();
async function swappAddLiveAvatars(items,accessToken){
 const twitch=(items||[]).filter(x=>x?.platform==='twitch'&&/^[a-z0-9_]{2,25}$/.test(String(x.login||''))).slice(0,24);
 const now=Date.now();
 const missing=[...new Set(twitch.map(x=>String(x.login).toLowerCase()))]
  .filter(login=>!swappLiveAvatarCache.has(login)||swappLiveAvatarCache.get(login).expires<now);
 if(missing.length){
  try{
   const response=await twitchAPI('users?'+missing.map(login=>'login='+encodeURIComponent(login)).join('&'),accessToken);
   const users=new Map((response.data||[]).map(u=>[String(u.login||'').toLowerCase(),String(u.profile_image_url||'')]));
   for(const login of missing){
    const url=users.get(login)||'';
    swappLiveAvatarCache.set(login,{url:/^https:\/\//i.test(url)?url:'',expires:now+600000});
   }
   if(swappLiveAvatarCache.size>400)swappLiveAvatarCache.clear();
  }catch(e){console.warn('[SWAPP] Twitch public avatars unavailable:',e.message)}
 }
 for(const item of twitch){
  const url=swappLiveAvatarCache.get(String(item.login).toLowerCase())?.url;
  if(url)item.profile_image_url=url;
 }
}

app.get('/api/twitch/followed/live', heavyLimiter, async (req, res) => {
  try{
    // Restore an authenticated SWAPP account before looking for its saved
    // Twitch link. A cold F5 must not be mistaken for a disconnected user.
    await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false});
    if(!req.session?.twitchUser && req.session?.oryonUser?.id){
      const users=readOryonUsers().users||[];
      const owner=users.find(u=>u.id===req.session.oryonUser.id);
      const linked=owner?.twitch_link;
      if(linked?.id && (linked.access_token||linked.refresh_token))
        req.session.twitchUser={...linked};
    }
    const tu=await refreshTwitchUserSession(req);
    if(!tu) return res.status(401).json({ success:false, error:'Twitch non connecté.', items:[] });
    const data = await twitchAPI(`streams/followed?user_id=${encodeURIComponent(tu.id)}&first=100`, tu.access_token);
    const items = (data.data || []).map(s => ({
      id:s.id, user_id:s.user_id, login:s.user_login, display_name:s.user_name,
      title:s.title, game_name:s.game_name, viewer_count:s.viewer_count || 0, started_at:s.started_at,
      thumbnail_url:String(s.thumbnail_url || '').replace('{width}','640').replace('{height}','360'), platform:'twitch'
    }));
    await swappAddLiveAvatars(items,tu.access_token);
    res.json({ success:true, items });
  }catch(e){
    console.warn('⚠️ /api/twitch/followed/live', e.message);
    res.status(500).json({ success:false, error:e.message, items:[] });
  }
});



// =========================================================
// ORYON UX PREMIUM ROUTES — free MVP: discovery, dashboard, moderation, notifications
// =========================================================
const oryonModFile = path.join(__dirname, '.oryon-moderation.json');
const oryonNotifFile = path.join(__dirname, '.oryon-notifications.json');
const oryonSupportFile = path.join(__dirname, '.oryon-first-supports.json');
function readJsonSafe(file, fallback){ try{ if(fs.existsSync(file)) return JSON.parse(fs.readFileSync(file,'utf8')||JSON.stringify(fallback)); }catch(_){} return fallback; }
function writeJsonSafe(file, data){ try{ fs.writeFileSync(file, JSON.stringify(data,null,2)); }catch(e){ console.warn('writeJsonSafe', e.message); } }
function getModState(room){ const data=readJsonSafe(oryonModFile,{rooms:{}}); data.rooms=data.rooms||{}; if(!data.rooms[room]) data.rooms[room]={banned:[],muted:[],blocked_words:[]}; return {data,state:data.rooms[room]}; }
function oryonLiveCardFromRoom(room, r){ const u=(readOryonUsers().users||[]).find(x=>x.login===(r.hostLogin||room)); return {room,title:r.title||`Live de ${room}`,host_name:r.hostName||room,host_login:r.hostLogin||room,viewers:r.viewers?r.viewers.size:0,peak_viewers:r.peakViewers||0,chat_messages:r.chatMessages||0,category:r.category||'',tags:Array.isArray(r.tags)?r.tags:[],createdAt:r.createdAt||Date.now(),oryon_score:computeNativeOryonScore(r),platform:'oryon',thumbnail_url:u?.offline_image_url||u?.banner_url||'',avatar_url:u?.avatar_url||''}; }
function syntheticHistory(seed=1){ const now=Date.now(); const out=[]; for(let i=13;i>=0;i--){ const base=(seed*7+i*5)%23; out.push({label:new Date(now-i*86400000).toLocaleDateString('fr-FR',{day:'2-digit',month:'2-digit'}),viewers:Math.max(0,base+Math.floor(Math.sin(i)*5)),chat:Math.max(0,base*2+(i%4)*7),follows:Math.max(0,Math.floor(base/3)+(i%3))}); } return out; }

function peertubeInstances(){
  const raw = String(process.env.PEERTUBE_PUBLIC_INSTANCES || process.env.ORYON_PEERTUBE_INSTANCES || 'https://peertube.tv,https://tube.tchncs.de,https://video.blender.org').trim();
  return raw.split(',').map(x=>x.trim().replace(/\/+$/,'')).filter(Boolean).slice(0,8);
}
function peertubeItem(base, v){
  const embed = v.embedPath ? base + v.embedPath : (v.uuid ? base + '/videos/embed/' + v.uuid : '');
  const watch = v.url || (v.uuid ? base + '/w/' + v.uuid : base);
  const thumb = v.thumbnailPath ? base + v.thumbnailPath : (v.previewPath ? base + v.previewPath : '');
  return {platform:'peertube', id:v.uuid||v.id||watch, login:(v.channel&&(v.channel.name||v.channel.displayName))||(v.account&&(v.account.name||v.account.displayName))||'peertube', display_name:(v.channel&&(v.channel.displayName||v.channel.name))||(v.account&&(v.account.displayName||v.account.name))||'PeerTube', title:v.name||'Live PeerTube', game_name:(v.category&&(v.category.label||v.category.name))||(Array.isArray(v.tags)&&v.tags[0])||'PeerTube', viewer_count:Number(v.viewers||v.views||0), thumbnail_url:thumb, embed_url:embed, watch_url:watch, instance:base};
}
async function searchPeerTubePublic({q='',max=200,lang='fr'}={}){
  const out=[]; const params=new URLSearchParams({count:'20',sort:'-publishedAt',isLive:'true'}); if(q)params.set('search',q); if(lang)params.set('languageOneOf',lang);
  for(const base of peertubeInstances()){ try{ const r=await fetch(base+'/api/v1/videos?'+params.toString(),{headers:{Accept:'application/json'}}); if(!r.ok)continue; const j=await r.json(); for(const v of (j.data||[])){ const item=peertubeItem(base,v); if(Number(item.viewer_count||0)<=max) out.push(item); } }catch(e){ console.warn('peertube public search failed', base, e.message); } }
  return out.sort((a,b)=>(a.viewer_count||0)-(b.viewer_count||0)).slice(0,24);
}
app.get('/api/peertube/public/search', heavyLimiter, async (req,res)=>{ try{ const q=String(req.query.q||'').trim(); const max=Math.max(1,Math.min(1000,parseInt(req.query.max||'200',10)||200)); const lang=String(req.query.lang||'fr').slice(0,8)||'fr'; const items=await searchPeerTubePublic({q,max,lang}); res.json({success:true,items,instances:peertubeInstances()}); }catch(e){ res.status(500).json({success:false,error:e.message,items:[]}); } });



// =========================================================
// DISCOVERY V2 — mood engine + Oryon native lives + persistent learning
// =========================================================
const ORYON_VIEWER_LEARNING_FILE = path.join(ORYON_DATA_DIR, '.oryon-viewer-learning.json');
let __oryonViewerLearningCache = null;

function readViewerLearningLocal(){
  if(__oryonViewerLearningCache && typeof __oryonViewerLearningCache === 'object') return __oryonViewerLearningCache;
  try{
    if(fs.existsSync(ORYON_VIEWER_LEARNING_FILE)){
      __oryonViewerLearningCache = JSON.parse(fs.readFileSync(ORYON_VIEWER_LEARNING_FILE, 'utf8') || '{}');
      return __oryonViewerLearningCache;
    }
  }catch(e){ console.warn('[DISCOVERY] viewer learning local read failed:', e.message); }
  __oryonViewerLearningCache = {};
  return __oryonViewerLearningCache;
}
function writeViewerLearningLocal(data){
  __oryonViewerLearningCache = data && typeof data === 'object' ? data : {};
  try{
    if(!fs.existsSync(ORYON_DATA_DIR)) fs.mkdirSync(ORYON_DATA_DIR,{recursive:true});
    fs.writeFileSync(ORYON_VIEWER_LEARNING_FILE, JSON.stringify(__oryonViewerLearningCache, null, 2));
  }catch(e){ console.warn('[DISCOVERY] viewer learning local write failed:', e.message); }
}
function discoverDocId(v){
  return String(v || 'guest')
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 140) || 'guest';
}
function viewerIdentityFromReq(req){
  const local = req.session?.oryonUser;
  if(local?.id || local?.login) return { id:'oryon:' + (local.id || local.login), type:'oryon', login: local.login || null };
  const tw = req.session?.twitchUser;
  if(tw?.id || tw?.login) return { id:'twitch:' + (tw.id || tw.login), type:'twitch', login: tw.login || tw.display_name || null };
  const anon = String(req.headers['x-oryon-viewer-id'] || req.cookies?.oryon_viewer_id || '').trim().slice(0,80);
  if(anon) return { id:'anon:' + anon, type:'anon', login:null };
  return { id:'guest', type:'guest', login:null };
}
function emptyViewerProfile(identity){
  return {
    viewerId: identity?.id || 'guest',
    type: identity?.type || 'guest',
    login: identity?.login || null,
    updatedAt: 0,
    actions: {},
    moods: {},
    categories: {},
    streamers: {},
    liked: {},
    rejected: {},
    lurked: {},
    opened: {},
    chatted: {},
    seen: {},
    history_enabled: false,
    eventCount: 0
  };
}
let __oryonViewerProfileFirestoreDenied = false;
async function readViewerProfile(identity){
  const id = discoverDocId(identity?.id || 'guest');
  if(!__oryonViewerProfileFirestoreDenied && firestoreOk && db && typeof db.collection === 'function'){
    try{
      const snap = await db.collection('oryon_viewer_profiles').doc(id).get();
      if(snap.exists) return { ...emptyViewerProfile(identity), ...snap.data(), viewerId: identity.id, type: identity.type, login: identity.login || snap.data()?.login || null };
    }catch(e){
      if(isFirestorePermissionDenied(e)){
        __oryonViewerProfileFirestoreDenied = true;
        console.warn('[DISCOVERY] Viewer profile Firestore denied; using local fallback for this process.');
      } else console.warn('[DISCOVERY] Firestore viewer profile read failed:', e.message);
    }
  }
  const data = readViewerLearningLocal();
  return { ...emptyViewerProfile(identity), ...(data[id] || {}), viewerId: identity.id, type: identity.type, login: identity.login || data[id]?.login || null };
}
async function writeViewerProfile(identity, profile){
  const id = discoverDocId(identity?.id || profile?.viewerId || 'guest');
  const payload = { ...emptyViewerProfile(identity), ...(profile || {}), viewerId: identity?.id || profile?.viewerId || 'guest', type: identity?.type || profile?.type || 'guest', login: identity?.login || profile?.login || null, updatedAt: Date.now() };
  const data = readViewerLearningLocal();
  data[id] = payload;
  writeViewerLearningLocal(data);
  if(!__oryonViewerProfileFirestoreDenied && firestoreOk && db && typeof db.collection === 'function'){
    try{
      await db.collection('oryon_viewer_profiles').doc(id).set(payload, { merge:true });
    }catch(e){
      if(isFirestorePermissionDenied(e)){
        __oryonViewerProfileFirestoreDenied = true;
        console.warn('[DISCOVERY] Viewer profile Firestore writes denied; using local fallback for this process.');
      } else console.warn('[DISCOVERY] Firestore viewer profile write failed:', e.message);
    }
  }
  return payload;
}
function incMap(map, key, weight=1){
  if(!key) return;
  const k = String(key).toLowerCase().slice(0,120);
  map[k] = Number(map[k] || 0) + weight;
}
function setRecent(map, key, value=true){
  if(!key) return;
  map[String(key).toLowerCase().slice(0,180)] = value === true ? Date.now() : value;
}
function cleanRecentMap(map, keep=800, ttlMs=1000*60*60*24*14){
  const now=Date.now();
  const entries=Object.entries(map||{}).filter(([,v])=>typeof v!=='number' || (now - v) <= ttlMs).sort((a,b)=>Number(b[1]||0)-Number(a[1]||0)).slice(0,keep);
  return Object.fromEntries(entries);
}
function normalizeChoiceStream(raw){
  raw = raw || {};
  const platform = String(raw.platform || raw.source || (raw.host_login || raw.room ? 'oryon' : 'twitch')).toLowerCase();
  const login = String(raw.login || raw.user_login || raw.host_login || raw.room || raw.display_name || raw.user_name || '').toLowerCase();
  const displayName = String(raw.name || raw.display_name || raw.user_name || raw.host_name || login || '').trim().slice(0,120);
  const category = String(raw.game || raw.game_name || raw.category || '').trim().slice(0,160);
  const title = String(raw.title || '').trim().slice(0,300);
  const id = String(raw.id || raw.stream_id || `${platform}:${login}`).toLowerCase().slice(0,180);
  const thumb = String(raw.thumbnail_url || raw.img || raw.image_url || '').replace('{width}','640').replace('{height}','360').slice(0,1200);
  return { platform, login, name:displayName, category, game_name:category, title, id, viewers:Number(raw.viewers ?? raw.viewer_count ?? 0)||0, viewer_count:Number(raw.viewers ?? raw.viewer_count ?? 0)||0, thumbnail_url:thumb };
}

function getLocalOryonUserForReq(req){
  const cur = req.session?.oryonUser;
  if(!cur?.id && !cur?.login) return null;
  const data = readOryonUsers();
  const user = (data.users || []).find(u => (cur.id && u.id === cur.id) || (cur.login && u.login === cur.login));
  return user ? { data, user } : null;
}
function viewerHistoryEnabledForReq(req){
  const ctx = getLocalOryonUserForReq(req);
  return !!ctx?.user?.recommendation_history_enabled;
}
async function saveExplicitLikeToOryonAccount(req, stream){
  const ctx = getLocalOryonUserForReq(req);
  if(!ctx?.user || !stream?.login) return null;
  const { data, user } = ctx;
  const now = Date.now();
  user.swapp_likes = Array.isArray(user.swapp_likes) ? user.swapp_likes : [];
  const key = `${stream.platform}:${stream.login}`.toLowerCase();
  user.swapp_likes = user.swapp_likes.filter(x => `${String(x.platform||'').toLowerCase()}:${String(x.login||'').toLowerCase()}` !== key);
  user.swapp_likes.unshift({
    key,
    platform: stream.platform,
    login: stream.login,
    name: stream.name || stream.login,
    title: stream.title || '',
    category: stream.category || stream.game_name || '',
    game_name: stream.category || stream.game_name || '',
    thumbnail_url: stream.thumbnail_url || '',
    viewers: Number(stream.viewers || stream.viewer_count || 0) || 0,
    likedAt: now
  });
  user.swapp_likes = user.swapp_likes.slice(0, 500);
  user.recommendation_likes_count = user.swapp_likes.length;
  if(stream.platform === 'oryon'){
    const target = normalizeOryonLogin(stream.login);
    const creator = (data.users || []).find(u => u.login === target);
    if(creator && creator.id !== user.id){
      user.liked_channels = Array.isArray(user.liked_channels) ? user.liked_channels : [];
      if(!user.liked_channels.includes(target)){
        user.liked_channels.push(target);
        creator.likes_count = Math.max(Number(creator.likes_count || 0), 0) + 1;
      }
    }
  }
  await writeOryonUsersAndWait(data);
  return user.swapp_likes;
}
function accountLikeKeys(user){
  const keys = new Set();
  for(const x of Array.isArray(user?.swapp_likes) ? user.swapp_likes : []){
    const platform = String(x.platform || '').toLowerCase();
    const login = String(x.login || '').toLowerCase();
    if(platform && login) keys.add(`${platform}:${login}`);
  }
  for(const login of Array.isArray(user?.liked_channels) ? user.liked_channels : []){
    const v = normalizeOryonLogin(login);
    if(v) keys.add(`oryon:${v}`);
  }
  return keys;
}

function publicSwappLikeItem(x){
  x = x || {};
  return {
    key: String(x.key || `${String(x.platform||'').toLowerCase()}:${String(x.login||'').toLowerCase()}`).slice(0,180),
    platform: String(x.platform || '').toLowerCase().slice(0,30),
    login: String(x.login || '').toLowerCase().slice(0,80),
    name: String(x.name || x.display_name || x.login || '').slice(0,120),
    title: String(x.title || '').slice(0,240),
    category: String(x.category || x.game_name || '').slice(0,160),
    game_name: String(x.game_name || x.category || '').slice(0,160),
    thumbnail_url: String(x.thumbnail_url || '').slice(0,1200),
    viewers: Number(x.viewers || x.viewer_count || 0) || 0,
    likedAt: Number(x.likedAt || x.createdAt || 0) || 0
  };
}
function getSwappLikesForUser(user, limit=200){
  return (Array.isArray(user?.swapp_likes) ? user.swapp_likes : [])
    .map(publicSwappLikeItem)
    .filter(x => x.platform && x.login)
    .sort((a,b) => Number(b.likedAt||0) - Number(a.likedAt||0))
    .slice(0, Math.max(1, Math.min(500, Number(limit)||200)));
}
async function removeExplicitLikeFromOryonAccount(req, rawStream){
  const ctx = getLocalOryonUserForReq(req);
  const stream = normalizeChoiceStream(rawStream || {});
  if(!ctx?.user || !stream?.login) return { removed:false, likes:[], persistence:null };
  const { data, user } = ctx;
  const key = `${stream.platform}:${stream.login}`.toLowerCase();
  const before = Array.isArray(user.swapp_likes) ? user.swapp_likes.length : 0;
  user.swapp_likes = (Array.isArray(user.swapp_likes) ? user.swapp_likes : [])
    .filter(x => `${String(x.platform||'').toLowerCase()}:${String(x.login||'').toLowerCase()}` !== key);
  user.recommendation_likes_count = user.swapp_likes.length;
  if(stream.platform === 'oryon'){
    const target = normalizeOryonLogin(stream.login);
    user.liked_channels = (Array.isArray(user.liked_channels) ? user.liked_channels : []).filter(x => normalizeOryonLogin(x) !== target);
    const creator = (data.users || []).find(u => u.login === target);
    if(creator && creator.id !== user.id && before !== user.swapp_likes.length){
      creator.likes_count = Math.max(0, Number(creator.likes_count || 0) - 1);
    }
  }
  const persistence = await writeOryonUsersAndWait(data);
  try{
    const identity = viewerIdentityFromReq(req);
    const profile = await readViewerProfile(identity);
    if(profile?.liked) delete profile.liked[key];
    await writeViewerProfile(identity, profile);
  }catch(e){ console.warn('[SWAPP] unlike viewer profile cleanup failed:', e.message); }
  return { removed: before !== user.swapp_likes.length, likes:getSwappLikesForUser(user), persistence:persistence||null };
}
async function twitchStreamsForLogins(logins){
  const clean = Array.from(new Set((logins || []).map(x => String(x || '').toLowerCase().replace(/[^a-z0-9_]/g,'')).filter(Boolean))).slice(0,100);
  if(!clean.length || !TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET) return [];
  const out = [];
  for(let i=0;i<clean.length;i+=80){
    const chunk = clean.slice(i,i+80);
    const query = 'streams?first=100&' + chunk.map(x => 'user_login=' + encodeURIComponent(x)).join('&');
    try{
      const r = await twitchAPI(query);
      out.push(...(r?.data || []).map(s => ({...s, platform:'twitch'})));
    }catch(e){ console.warn('[DISCOVERY] twitchStreamsForLogins failed:', e.message); }
  }
  return out;
}
async function saveViewerChoice(req, body){
  const identity = viewerIdentityFromReq(req);
  const profile = await readViewerProfile(identity);
  const action = String(body?.action || 'view').toLowerCase().replace(/[^a-z0-9_-]/g,'').slice(0,32) || 'view';
  const mood = String(body?.mood || body?.context?.mood || '').toLowerCase().slice(0,60);
  const stream = normalizeChoiceStream(body?.stream || body?.live || body || {});
  const isExplicitLike = action === 'like';
  const historyEnabled = viewerHistoryEnabledForReq(req);

  // A like is an explicit user signal and is saved to the Swapp account.
  // Passive history signals only train recommendations after the user enables history.
  if(!isExplicitLike && identity.type === 'oryon' && !historyEnabled){
    return { profile:{ ...profile, history_enabled:false }, event:null, skipped:true, reason:'history_disabled' };
  }
  if(isExplicitLike){
    await saveExplicitLikeToOryonAccount(req, stream);
  }

  const weight =
    action === 'like' ? 4 :
    action === 'lurk' ? 3 :
    action === 'chat' ? 5 :
    action === 'watch' || action === 'view' ? 2 :
    action === 'reject' || action === 'nope' ? -3 :
    action === 'next' ? -1 : 1;

  profile.actions = profile.actions || {};
  profile.moods = profile.moods || {};
  profile.categories = profile.categories || {};
  profile.streamers = profile.streamers || {};
  profile.liked = profile.liked || {};
  profile.rejected = profile.rejected || {};
  profile.lurked = profile.lurked || {};
  profile.opened = profile.opened || {};
  profile.chatted = profile.chatted || {};
  profile.seen = profile.seen || {};
  profile.history_enabled = historyEnabled;

  incMap(profile.actions, action, 1);
  if(mood) incMap(profile.moods, mood, Math.max(1, Math.abs(weight)));
  if(stream.category) incMap(profile.categories, stream.category, weight);
  if(stream.login) incMap(profile.streamers, `${stream.platform}:${stream.login}`, weight);
  setRecent(profile.seen, `${stream.platform}:${stream.login}:${stream.id || ''}`, Date.now());
  if(action === 'like') setRecent(profile.liked, `${stream.platform}:${stream.login}`, Date.now());
  if(action === 'lurk') setRecent(profile.lurked, `${stream.platform}:${stream.login}`, Date.now());
  if(action === 'chat') setRecent(profile.chatted, `${stream.platform}:${stream.login}`, Date.now());
  if(action === 'watch' || action === 'view') setRecent(profile.opened, `${stream.platform}:${stream.login}`, Date.now());
  if(action === 'reject' || action === 'nope') setRecent(profile.rejected, `${stream.platform}:${stream.login}`, Date.now());

  profile.seen = cleanRecentMap(profile.seen, 1000, 1000*60*60*24*7);
  profile.rejected = cleanRecentMap(profile.rejected, 600, 1000*60*60*24*21);
  profile.liked = cleanRecentMap(profile.liked, 600, 1000*60*60*24*90);
  profile.lurked = cleanRecentMap(profile.lurked, 600, 1000*60*60*24*90);
  profile.chatted = cleanRecentMap(profile.chatted, 600, 1000*60*60*24*90);
  profile.opened = cleanRecentMap(profile.opened, 600, 1000*60*60*24*30);
  profile.eventCount = Number(profile.eventCount||0) + 1;

  const event = {
    id: makeId(),
    viewerId: identity.id,
    viewerType: identity.type,
    action, mood, stream,
    createdAt: Date.now()
  };
  if(firestoreOk && db && typeof db.collection === 'function'){
    try{ await db.collection('oryon_viewer_events').doc(event.id).set(event, { merge:true }); }catch(e){ console.warn('[DISCOVERY] Firestore viewer event write failed:', e.message); }
  }
  const saved = await writeViewerProfile(identity, profile);
  return { profile:saved, event };
}

app.post('/api/oryon/viewer/choice', mutationLimiter, async (req,res)=>{
  try{
    const out = await saveViewerChoice(req, req.body || {});
    res.json({ success:true, persistence: firestoreOk ? 'firestore' : 'local-json', profile: out.profile, event: out.event });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});
app.get('/api/oryon/viewer/choice', async (req,res)=>{
  try{
    const identity = viewerIdentityFromReq(req);
    const profile = await readViewerProfile(identity);
    res.json({ success:true, persistence: firestoreOk ? 'firestore' : 'local-json', identity, profile });
  }catch(e){ res.status(500).json({ success:false, error:e.message }); }
});

app.get('/api/oryon/viewer/history', async (req,res)=>{
  try{
    const ctx = getLocalOryonUserForReq(req);
    if(!ctx?.user) return res.status(401).json({success:false,error:'Compte Swapp requis.',requires_account:true,enabled:false});
    const identity = viewerIdentityFromReq(req);
    const profile = await readViewerProfile(identity);
    const recentLikes = (Array.isArray(ctx.user.swapp_likes) ? ctx.user.swapp_likes : []).slice(0, 60).map(x => ({
      platform: String(x.platform || '').toLowerCase(),
      login: String(x.login || '').toLowerCase(),
      name: String(x.name || x.display_name || x.login || '').slice(0, 120),
      title: String(x.title || '').slice(0, 240),
      category: String(x.category || x.game_name || '').slice(0, 160),
      game_name: String(x.game_name || x.category || '').slice(0, 160),
      thumbnail_url: String(x.thumbnail_url || '').slice(0, 1200),
      viewers: Number(x.viewers || x.viewer_count || 0) || 0,
      likedAt: Number(x.likedAt || x.createdAt || 0) || 0
    })).filter(x => x.platform && x.login);
    res.json({
      success:true,
      enabled: !!ctx.user.recommendation_history_enabled,
      likes_count: recentLikes.length,
      liked_channels_count: Array.isArray(ctx.user.liked_channels) ? ctx.user.liked_channels.length : 0,
      recent_likes: recentLikes,
      profile
    });
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});
app.post('/api/oryon/viewer/history', mutationLimiter, async (req,res)=>{
  try{
    const ctx = getLocalOryonUserForReq(req);
    if(!ctx?.user) return res.status(401).json({success:false,error:'Compte Swapp requis.',requires_account:true});
    const enabled = !!req.body?.enabled;
    ctx.user.recommendation_history_enabled = enabled;
    ctx.user.recommendation_history_updated_at = Date.now();
    await writeOryonUsersAndWait(ctx.data);
    const identity = viewerIdentityFromReq(req);
    const profile = await readViewerProfile(identity);
    profile.history_enabled = enabled;
    await writeViewerProfile(identity, profile);
    res.json({success:true,enabled});
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});


// Universal Swapp likes API: one stable endpoint for Twitch + Swapp/native lives.
// Visual layer can call this without knowing whether the live comes from Twitch or Swapp.
app.get('/api/swapp/likes', async (req,res)=>{
  try{
    const ctx = getLocalOryonUserForReq(req);
    if(!ctx?.user) return res.status(401).json({success:false,error:'Compte Swapp requis.',requires_account:true,items:[]});
    const limit = Math.max(1, Math.min(500, parseInt(req.query.limit || '200', 10) || 200));
    res.setHeader('Cache-Control','no-store');
    res.json({
      success:true,
      items:getSwappLikesForUser(ctx.user, limit),
      count:getSwappLikesForUser(ctx.user, limit).length,
      history_enabled:!!ctx.user.recommendation_history_enabled
    });
  }catch(e){ res.status(500).json({success:false,error:e.message,items:[]}); }
});
app.post('/api/swapp/like', mutationLimiter, async (req,res)=>{
  try{
    const ctx = getLocalOryonUserForReq(req);
    if(!ctx?.user) return res.status(401).json({success:false,error:'Compte Swapp requis.',requires_account:true});
    const raw = req.body?.stream || req.body?.live || req.body || {};
    const stream = normalizeChoiceStream(raw);
    if(!stream.login) return res.status(400).json({success:false,error:'Live ou chaîne invalide.'});
    const action = String(req.body?.action || '').toLowerCase();
    const shouldUnlike = action === 'unlike' || action === 'remove' || req.body?.liked === false;
    if(shouldUnlike){
      const out = await removeExplicitLikeFromOryonAccount(req, stream);
      return res.json({success:true,liked:false,removed:out.removed,items:out.likes,count:out.likes.length,persistence:out.persistence});
    }
    await saveViewerChoice(req, { action:'like', mood:req.body?.mood || '', stream });
    const fresh = getLocalOryonUserForReq(req);
    const items = getSwappLikesForUser(fresh?.user || ctx.user);
    res.json({success:true,liked:true,items,count:items.length,persistence:firestoreOk ? 'firestore' : 'local-json'});
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});
app.delete('/api/swapp/like', mutationLimiter, async (req,res)=>{
  try{
    const ctx = getLocalOryonUserForReq(req);
    if(!ctx?.user) return res.status(401).json({success:false,error:'Compte Swapp requis.',requires_account:true});
    const stream = normalizeChoiceStream(req.body?.stream || req.body?.live || req.body || {});
    if(!stream.login) return res.status(400).json({success:false,error:'Live ou chaîne invalide.'});
    const out = await removeExplicitLikeFromOryonAccount(req, stream);
    res.json({success:true,liked:false,removed:out.removed,items:out.likes,count:out.likes.length,persistence:out.persistence});
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});
app.get('/api/oryon/viewer/feed', heavyLimiter, async (req,res)=>{
  try{
    const ctx = getLocalOryonUserForReq(req);
    if(!ctx?.user) return res.status(401).json({success:false,error:'Compte Swapp requis.',requires_account:true,items:[]});
    const max = Math.max(1, Math.min(10000, parseInt(req.query.max || '500', 10) || 500));
    const lang = String(req.query.lang || 'fr').slice(0,8) || 'fr';
    const mood = String(req.query.mood || 'petite-commu').toLowerCase();
    const profile = discoveryProfile(mood);
    const identity = viewerIdentityFromReq(req);
    const viewerProfile = await readViewerProfile(identity);
    viewerProfile.history_enabled = !!ctx.user.recommendation_history_enabled;

    const likeKeys = new Set([...accountLikeKeys(ctx.user), ...Object.keys(viewerProfile.liked || {})]);
    const twitchLiked = [...likeKeys].filter(k => k.startsWith('twitch:')).map(k => k.split(':')[1]).filter(Boolean);
    const oryonLiked = [...likeKeys].filter(k => k.startsWith('oryon:')).map(k => k.split(':')[1]).filter(Boolean);
    const items = [];
    const push = x => { if(x) items.push(discoveryNormCandidate(x)); };

    // 1) Liked channels currently live.
    (await twitchStreamsForLogins(twitchLiked)).forEach(push);
    const native = discoverNativeItemsFor('', max, 'both', profile);
    native.filter(x => oryonLiked.includes(String(x.login || x.host_login || x.room || '').toLowerCase())).forEach(push);

    // 2) Categories learned from explicit likes and enabled history.
    const categoryScores = Object.entries(viewerProfile.categories || {})
      .filter(([,v]) => Number(v) > 0)
      .sort((a,b) => Number(b[1])-Number(a[1]))
      .slice(0, 5)
      .map(([k]) => k);
    for(const cat of categoryScores){
      const found = await twitchStreamsForGameName(cat, {lang, max, first:50});
      found.forEach(push);
      if(items.length >= 80) break;
    }

    // 3) Fallback discovery when the account is new.
    if(items.length < 12){
      discoverNativeItemsFor('', max, 'both', profile).forEach(push);
      const broad = await twitchBroadStreams({lang, max, first:100});
      broad.forEach(push);
    }

    const seen = new Set();
    const scored = items
      .map(x => scoreDiscoveryCandidate(x, {profile, mood, query:'', viewerProfile, lang}))
      .filter(x => Number(x.viewer_count || 0) <= max)
      .filter(x => { const k=`${x.platform}:${x.login}`.toLowerCase(); if(!x.login || seen.has(k)) return false; seen.add(k); return true; })
      .sort((a,b) => (Number(b.score || 0)-Number(a.score || 0)) || (Number(a.viewer_count||0)-Number(b.viewer_count||0)))
      .slice(0, 60);

    res.json({
      success:true,
      items:scored,
      personalized: likeKeys.size > 0 || categoryScores.length > 0,
      history_enabled: !!ctx.user.recommendation_history_enabled,
      likes_count: likeKeys.size,
      categories: categoryScores
    });
  }catch(e){
    console.warn('/api/oryon/viewer/feed failed:', e.message);
    res.status(500).json({success:false,error:e.message,items:[]});
  }
});


// Stable Swapp feed API: backend-only personalized feed, built from explicit likes,
// follows, Swapp live channels and Twitch live discovery. This does not change any UI.
function swappFeedMergeScoreMap(target, key, weight){
  if(!target || !key) return;
  const k = String(key).trim().toLowerCase().slice(0,160);
  if(!k) return;
  target[k] = Number(target[k] || 0) + Number(weight || 0);
}
function swappFeedSignalsForUser(user, viewerProfile, historyEnabled){
  const explicitLikes = getSwappLikesForUser(user, 500);
  const likedKeys = new Set([...accountLikeKeys(user)]);
  const categoryScores = {};
  const streamerScores = {};
  const twitchLiked = [];
  const oryonLiked = [];

  for(const like of explicitLikes){
    const platform = String(like.platform || '').toLowerCase();
    const login = String(like.login || '').toLowerCase();
    if(platform && login){
      likedKeys.add(`${platform}:${login}`);
      swappFeedMergeScoreMap(streamerScores, `${platform}:${login}`, 12);
      if(platform === 'twitch') twitchLiked.push(login);
      if(platform === 'oryon') oryonLiked.push(login);
    }
    const cat = like.category || like.game_name;
    if(cat) swappFeedMergeScoreMap(categoryScores, cat, 8);
  }

  for(const login of Array.isArray(user?.following) ? user.following : []){
    const v = normalizeOryonLogin(login);
    if(v){
      likedKeys.add(`oryon:${v}`);
      oryonLiked.push(v);
      swappFeedMergeScoreMap(streamerScores, `oryon:${v}`, 6);
    }
  }

  // Passive history is optional. Explicit likes above always count.
  if(historyEnabled && viewerProfile){
    for(const [cat, val] of Object.entries(viewerProfile.categories || {})){
      if(Number(val) > 0) swappFeedMergeScoreMap(categoryScores, cat, Math.min(12, Number(val)));
    }
    for(const [streamer, val] of Object.entries(viewerProfile.streamers || {})){
      if(Number(val) > 0) swappFeedMergeScoreMap(streamerScores, streamer, Math.min(10, Number(val)));
    }
    for(const key of Object.keys(viewerProfile.liked || {})){
      likedKeys.add(String(key).toLowerCase());
    }
  }

  return {
    explicitLikes,
    likedKeys,
    twitchLiked:Array.from(new Set(twitchLiked)).slice(0,100),
    oryonLiked:Array.from(new Set(oryonLiked)).slice(0,100),
    categoryScores,
    streamerScores,
    topCategories:Object.entries(categoryScores)
      .filter(([,v]) => Number(v) > 0)
      .sort((a,b) => Number(b[1])-Number(a[1]))
      .slice(0, 7)
      .map(([k]) => k),
  };
}
function swappFeedReasonsForItem(item, signals, historyEnabled){
  const reasons = [];
  const key = `${item.platform}:${item.login}`.toLowerCase();
  const cat = String(item.game_name || item.category || '').toLowerCase();
  if(signals.likedKeys.has(key)) reasons.push('liked_streamer');
  if(signals.streamerScores[key]) reasons.push('streamer_affinity');
  if(cat && signals.categoryScores[cat]) reasons.push('liked_category');
  if(item.platform === 'oryon') reasons.push('swapp_live');
  if(historyEnabled && reasons.length < 3) reasons.push('history_match');
  if(!reasons.length) reasons.push('discovery_fallback');
  return Array.from(new Set(reasons)).slice(0,4);
}
async function buildSwappFeedForReq(req){
  const ctx = getLocalOryonUserForReq(req);
  if(!ctx?.user) return { status:401, body:{success:false,error:'Compte Swapp requis.',requires_account:true,items:[]} };

  const max = Math.max(1, Math.min(10000, parseInt(req.query.max || '500', 10) || 500));
  const limit = Math.max(1, Math.min(120, parseInt(req.query.limit || req.query.first || '60', 10) || 60));
  const lang = String(req.query.lang || ctx.user.language || 'fr').slice(0,8) || 'fr';
  const mood = String(req.query.mood || 'petite-commu').toLowerCase();
  const profile = discoveryProfile(mood);
  const identity = viewerIdentityFromReq(req);
  const viewerProfile = await readViewerProfile(identity);
  const historyEnabled = !!ctx.user.recommendation_history_enabled;
  viewerProfile.history_enabled = historyEnabled;
  const signals = swappFeedSignalsForUser(ctx.user, viewerProfile, historyEnabled);
  const ownLogin = normalizeOryonLogin(ctx.user.login || '');

  const rawItems = [];
  const push = x => { if(x) rawItems.push(discoveryNormCandidate(x)); };

  // 1) Strongest signal: liked/followed streamers currently live.
  (await twitchStreamsForLogins(signals.twitchLiked)).forEach(push);
  const nativeAll = discoverNativeItemsFor('', max, 'both', profile);
  nativeAll
    .filter(x => signals.oryonLiked.includes(String(x.login || x.host_login || x.room || '').toLowerCase()))
    .forEach(push);

  // 2) Categories learned from explicit likes, then optional history.
  for(const cat of signals.topCategories){
    const found = await twitchStreamsForGameName(cat, { lang, max, first:60 });
    found.forEach(push);
    nativeAll
      .filter(x => String(x.game_name || x.category || '').toLowerCase() === String(cat).toLowerCase())
      .forEach(push);
    if(rawItems.length >= Math.max(90, limit * 2)) break;
  }

  // 3) Swapp-native live discovery should stay present even for new accounts.
  if(rawItems.length < limit){
    nativeAll.forEach(push);
  }

  // 4) Twitch fallback keeps the feed alive when Swapp-native live supply is low.
  if(rawItems.length < limit){
    (await twitchBroadStreams({ lang, max, first:100 })).forEach(push);
  }

  const bestByKey = new Map();
  for(const raw of rawItems){
    let x = scoreDiscoveryCandidate(raw, { profile, mood, query:'', viewerProfile, lang });
    if(!x.login) continue;
    if(x.platform === 'oryon' && ownLogin && x.login === ownLogin) continue;
    if(Number(x.viewer_count || 0) > max) continue;
    const key = `${x.platform}:${x.login}`.toLowerCase();
    const cat = String(x.game_name || x.category || '').toLowerCase();
    let bonus = 0;
    if(signals.likedKeys.has(key)) bonus += 60;
    if(signals.streamerScores[key]) bonus += Math.min(40, Number(signals.streamerScores[key]) * 2);
    if(cat && signals.categoryScores[cat]) bonus += Math.min(35, Number(signals.categoryScores[cat]) * 1.8);
    if(x.platform === 'oryon') bonus += 18;
    x.score = Math.round(Number(x.score || 0) + bonus);
    x.liked = signals.likedKeys.has(key);
    x.reasons = swappFeedReasonsForItem(x, signals, historyEnabled);
    x.recommendation_reason = x.reasons[0];
    const prev = bestByKey.get(key);
    if(!prev || Number(x.score || 0) > Number(prev.score || 0)) bestByKey.set(key, x);
  }

  const items = Array.from(bestByKey.values())
    .sort((a,b) => (Number(b.score || 0)-Number(a.score || 0)) || (Number(a.viewer_count || 0)-Number(b.viewer_count || 0)))
    .slice(0, limit);

  return {
    status:200,
    body:{
      success:true,
      items,
      count:items.length,
      personalized: signals.likedKeys.size > 0 || signals.topCategories.length > 0,
      history_enabled: historyEnabled,
      likes_count: signals.explicitLikes.length,
      liked_streamers_count: signals.likedKeys.size,
      categories: signals.topCategories,
      source:'swapp-feed-v1',
      generated_at: new Date().toISOString()
    }
  };
}
app.get('/api/swapp/feed', heavyLimiter, async (req, res) => {
  try{
    res.setHeader('Cache-Control','no-store');
    const out = await buildSwappFeedForReq(req);
    res.status(out.status).json(out.body);
  }catch(e){
    recordSwappError('swapp_feed', req, e);
    res.status(500).json({success:false,error:e.message,items:[]});
  }
});

const DISCOVERY_MOOD_PROFILES = {
  'petite-commu': {
    label:'Petite commu',
    ideal:[5,80], hardMax:150,
    categories:['Just Chatting','Minecraft','VALORANT','Fortnite','League of Legends','Grand Theft Auto V','Dofus','World of Warcraft','Elden Ring','Art'],
    keywords:['petite commu','commu','nouveau','venez','découverte','chill','discussion','fr','salut'],
    negative:['subathon','drops','sponsor','giveaway','ranked grind']
  },
  chill: {
    label:'Chill',
    ideal:[5,120], hardMax:200,
    categories:['Just Chatting','Minecraft','Stardew Valley','Animal Crossing: New Horizons','Dofus','Art','Music','No Man\'s Sky','Euro Truck Simulator 2'],
    keywords:['chill','détente','detente','calme','tranquille','sans pression','cozy','relax','papote'],
    negative:['rage','tryhard','ranked','speedrun','tournoi']
  },
  discussion: {
    label:'Discussion',
    ideal:[8,150], hardMax:250,
    categories:['Just Chatting','Talk Shows & Podcasts','Special Events','Pools, Hot Tubs, and Beaches','Travel & Outdoors'],
    keywords:['discussion','papote','talk','débat','debat','questions','chat','irl','on discute','blabla'],
    negative:['ranked','scrim','drops']
  },
  nuit: {
    label:'Nuit calme',
    ideal:[3,90], hardMax:160,
    categories:['ASMR','Music','Art','Just Chatting','Stardew Valley','Animal Crossing: New Horizons','Minecraft','Dofus','World of Warcraft','No Man\'s Sky','The Sims 4'],
    keywords:['nuit','late','calme','chill','cozy','asmr','dodo','soft','tranquille','relax','lofi','musique','dessin'],
    negative:['rage','hurle','ranked','tryhard','tournoi','drops']
  },
  rp: {
    label:'RP / jeu de rôle',
    ideal:[5,150], hardMax:300,
    categories:['Grand Theft Auto V','Red Dead Redemption 2','VRChat','Garry\'s Mod','Minecraft','Arma 3','DayZ','Project Zomboid','NoPixel','Just Chatting'],
    keywords:['rp','roleplay','role play','rôleplay','role-play','fivem','wl','whitelist','personnage','narration','histoire','serveur rp','gta rp','redm','drama','vocal'],
    negative:['ranked','speedrun','compétitif','competitive']
  },
  'decouverte-jeu': {
    label:'Découverte jeu',
    ideal:[8,150], hardMax:300,
    categories:['Minecraft','VALORANT','League of Legends','Dofus','World of Warcraft','Elden Ring','Baldur\'s Gate 3','Palworld','Dune: Awakening','The Elder Scrolls Online','Warframe'],
    keywords:['découverte','decouverte','première fois','first time','blind','test','nouveau jeu','on découvre','exploration'],
    negative:[]
  }
};

function discoveryProfile(mood){
  return DISCOVERY_MOOD_PROFILES[String(mood||'').toLowerCase()] || DISCOVERY_MOOD_PROFILES['petite-commu'];
}
function discoveryTextOf(x){
  return String([
    x.title, x.game_name, x.game, x.category, x.display_name, x.user_name, x.host_name, x.login, x.user_login, x.host_login,
    Array.isArray(x.tags) ? x.tags.join(' ') : ''
  ].filter(Boolean).join(' ')).toLowerCase();
}
function discoveryNormCandidate(x){
  const platform = String(x.platform || x.source || (x.host_login || x.room ? 'oryon' : 'twitch')).toLowerCase();
  const login = String(x.login || x.user_login || x.host_login || x.room || '').toLowerCase();
  const display = x.display_name || x.user_name || x.host_name || login || 'Live';
  const game = x.game_name || x.game || x.category || 'Live';
  let thumb = x.thumbnail_url || x.image_url || x.img || '';
  if(thumb && thumb.includes('{width}')) thumb = thumb.replace('{width}','1280').replace('{height}','720');
  return {
    platform, source:platform,
    id: x.id || x.stream_id || `${platform}:${login}`,
    login, user_login: login, host_login: platform === 'oryon' ? login : undefined,
    display_name: display, user_name: display, host_name: display,
    title: x.title || `Live de ${display}`,
    game_name: game, category: game,
    // Preserve the verified Twitch language through dedupe and scoring.
    // Previous normalization dropped it, making the French-language bonus inert.
    language:String(x.language||x.broadcaster_language||'').trim().toLowerCase().slice(0,8),
    viewer_count: Number(x.viewer_count ?? x.viewers ?? 0) || 0,
    viewers: Number(x.viewer_count ?? x.viewers ?? 0) || 0,
    thumbnail_url: thumb,
    avatar_url: x.avatar_url || '',
    started_at: x.started_at || x.createdAt || null,
    tags: Array.isArray(x.tags) ? x.tags : [],
    chat_messages: Number(x.chat_messages || 0),
    embed_url: x.embed_url || x.oryon_local_player_url || '',
    watch_url: x.watch_url || x.peertube_watch_url || (platform === 'oryon' && login ? swappChannelPathForLogin(login) : ''),
    local_agent: !!x.local_agent,
    score: Number(x.score || x.oryon_score || 0) || 0
  };
}
function scoreDiscoveryCandidate(raw, {profile, mood, query, viewerProfile, lang}){
  const x = discoveryNormCandidate(raw);
  const text = discoveryTextOf(x);
  const viewers = Number(x.viewer_count || 0);
  const idealMin = Number(profile.ideal?.[0] ?? 5);
  const idealMax = Number(profile.ideal?.[1] ?? 150);
  let score = 0;

  if(x.platform === 'oryon') score += 34;
  if(viewers >= idealMin && viewers <= idealMax) score += 34;
  else if(viewers < idealMin) score += Math.max(8, 22 - ((idealMin - viewers) * 1.4));
  else score += Math.max(0, 26 - ((viewers - idealMax) * 0.22));
  if(viewers <= Number(profile.hardMax || 300)) score += 8;
  if(String(raw.language || '').toLowerCase() === String(lang || '').toLowerCase()) score += 8;

  const cat = String(x.game_name || '').toLowerCase();
  const categories = (profile.categories || []).map(v=>String(v).toLowerCase());
  if(categories.some(c => cat === c || cat.includes(c) || c.includes(cat))) score += 26;

  for(const kw of (profile.keywords || [])){
    const k = String(kw).toLowerCase();
    if(k && text.includes(k)) score += k.length <= 3 ? 10 : 14;
  }
  for(const neg of (profile.negative || [])){
    const n = String(neg).toLowerCase();
    if(n && text.includes(n)) score -= 18;
  }
  const q = String(query || '').toLowerCase().trim();
  if(q){
    if(cat.includes(q) || q.includes(cat)) score += 35;
    if(text.includes(q)) score += 24;
  }

  const skNoId = `${x.platform}:${x.login}`.toLowerCase();
  const seenPrefix = `${x.platform}:${x.login}:`.toLowerCase();
  const now = Date.now();
  const seen = viewerProfile?.seen || {};
  if(Object.keys(seen).some(k => k.startsWith(seenPrefix) && now - Number(seen[k] || 0) < 1000*60*60*10)) score -= 80;
  if(viewerProfile?.rejected?.[skNoId]) score -= 110;
  if(viewerProfile?.liked?.[skNoId]) score += 16;
  if(viewerProfile?.lurked?.[skNoId]) score += 12;
  if(viewerProfile?.chatted?.[skNoId]) score += 22;
  const catPref = Number(viewerProfile?.categories?.[String(x.game_name||'').toLowerCase()] || 0);
  score += Math.max(-22, Math.min(32, catPref * 2.3));
  const moodPref = Number(viewerProfile?.moods?.[String(mood||'').toLowerCase()] || 0);
  score += Math.min(20, moodPref * 0.8);

  const salt = crypto.createHash('md5').update(`${Math.floor(Date.now()/(15*60*1000))}:${skNoId}:${x.id}`).digest()[0];
  score += (salt % 17) / 3;

  x.score = Math.round(score);
  return x;
}
function uniqueDiscovery(items){
  const seen = new Set();
  const out = [];
  for(const raw of items || []){
    const x = discoveryNormCandidate(raw);
    const key = `${x.platform}:${x.login}`.toLowerCase();
    if(!x.login || seen.has(key)) continue;
    seen.add(key);
    out.push(x);
  }
  return out;
}
async function twitchCategoryIdByName(name){
  if(!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET || !name) return null;
  try{
    const r = await twitchAPI(`search/categories?query=${encodeURIComponent(name)}&first=3`);
    const data = r?.data || [];
    const exact = data.find(g => String(g.name||'').toLowerCase() === String(name).toLowerCase());
    return (exact || data[0])?.id || null;
  }catch(e){ return null; }
}
// Public Twitch pools only. The personal preference score is never cached.
const __swappGameDiscoveryCache=new Map();
async function twitchStreamsForGameName(name, {lang='fr', max=200, first=60}={}){
  const key=JSON.stringify([String(name||'').trim().toLowerCase(),lang,Number(max),Number(first)]);
  const cached=__oryonCacheGet(__swappGameDiscoveryCache,key,45_000);
  if(cached)return cached;
  const gid = await twitchCategoryIdByName(name);
  if(!gid) return [];
  const out = [];
  const urls = [
    `streams?game_id=${encodeURIComponent(gid)}&first=${Math.min(100, first)}&language=${encodeURIComponent(lang)}`,
    `streams?game_id=${encodeURIComponent(gid)}&first=${Math.min(100, first)}`
  ];
  for(const url of urls){
    try{
      const r = await twitchAPI(url);
      for(const s of (r?.data || [])){
        if(Number(s.viewer_count || 0) <= max) out.push({ ...s, platform:'twitch' });
      }
      if(out.length >= Math.min(18, first)) break;
    }catch(e){}
  }
  __oryonCacheSet(__swappGameDiscoveryCache,key,out);
  // Do not keep unbounded search strings in Hostinger Node memory.
  if(__swappGameDiscoveryCache.size>64)
    __swappGameDiscoveryCache.delete(__swappGameDiscoveryCache.keys().next().value);
  return out;
}
async function twitchBroadStreams({lang='fr', max=200, first=100}={}){
  if(!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET) return [];
  try{
    const r = await twitchAPI(`streams?first=${Math.min(100, first)}&language=${encodeURIComponent(lang)}`);
    return (r?.data || []).filter(s => Number(s.viewer_count || 0) <= max).map(s => ({...s, platform:'twitch'}));
  }catch(e){ return []; }
}
function discoverNativeItemsFor(q='', max=200, source='both', profile=null){
  if(source==='twitch' || source==='peertube') return [];
  const query = String(q||'').toLowerCase();
  const prof = profile || discoveryProfile('');
  const moodWords = [...(prof.keywords || []), ...(prof.categories || [])].map(x=>String(x).toLowerCase());
  const nativeRooms = (typeof nativeLiveRooms !== 'undefined' && nativeLiveRooms?.entries) ? Array.from(nativeLiveRooms.entries()).map(([room,r])=>oryonLiveCardFromRoom(room,r)) : [];
  const users = readOryonUsers().users || [];
  const localAgentItems = users.filter(u => isOryonLiveSignalFresh(u)).map(u => ({
    room:u.login,
    login:u.login,
    title:u.current_live_title || `Live Oryon de ${u.display_name || u.login}`,
    host_name:u.display_name || u.login,
    display_name:u.display_name || u.login,
    host_login:u.login,
    host_user_id:u.id,
    viewers:Number(u.current_viewers || 0),
    viewer_count:Number(u.current_viewers || 0),
    peak_viewers:Number(u.peak_viewers || 0),
    chat_messages:Number(u.chat_messages || 0),
    category:u.current_category || u.category || 'Oryon Live',
    game_name:u.current_category || u.category || 'Oryon Live',
    tags:Array.isArray(u.tags)?u.tags:[],
    createdAt:u.local_agent_last_seen || u.updatedAt || Date.now(),
    oryon_score:96,
    platform:'oryon',
    local_agent:true,
    thumbnail_url:u.offline_image_url || u.banner_url || u.avatar_url || '',
    avatar_url:u.avatar_url || '',
    embed_url:u.oryon_local_player_url || '',
    watch_url: swappChannelPathForLogin(u.login)
  }));
  const seen = new Set();
  return [...nativeRooms, ...localAgentItems]
    .filter(x => {
      const login = x.host_login || x.login || x.room;
      if(!login || seen.has(login)) return false;
      seen.add(login);
      const viewers = Number(x.viewers || x.viewer_count || 0);
      if(viewers > max) return false;
      if(!query) return true;
      const text = discoveryTextOf(x);
      return text.includes(query) || moodWords.some(w => w && text.includes(w));
    })
    .map(discoveryNormCandidate);
}

app.get('/api/oryon/discover/find-live', heavyLimiter, async (req,res)=>{
  try{
    const q = String(req.query.q || '').trim();
    const max = Math.max(1, Math.min(10000, parseInt(req.query.max || '150', 10) || 150));
    const lang = String(req.query.lang || 'fr').slice(0,8) || 'fr';
    const mood = String(req.query.mood || 'petite-commu').toLowerCase();
    const source = String(req.query.source || 'both').toLowerCase();
    const profile = discoveryProfile(mood);
    const identity = viewerIdentityFromReq(req);
    const viewerProfile = await readViewerProfile(identity);
    const items = [];
    const queryTerms = [];
    if(q) queryTerms.push(q);
    for(const c of (profile.categories || [])) if(!queryTerms.includes(c)) queryTerms.push(c);
    if(mood === 'rp'){
      for(const c of ['GTA RP','FiveM','NoPixel','RedM','Roleplay FR']) queryTerms.push(c);
    }
    if(mood === 'nuit'){
      for(const c of ['ASMR FR','chill fr','cozy','lofi']) queryTerms.push(c);
    }

    function add(raw){
      if(!raw) return;
      const n = discoveryNormCandidate(raw);
      if(!n.login) return;
      items.push(n);
    }

    for(const x of discoverNativeItemsFor(q, max, source, profile)) add(x);
    if(!q){
      for(const x of discoverNativeItemsFor('', max, source, profile)) add(x);
    }

    if(source !== 'oryon' && source !== 'peertube'){
      const terms = Array.from(new Set(queryTerms.filter(Boolean))).slice(0, mood === 'rp' ? 14 : 11);
      for(const term of terms){
        const found = await twitchStreamsForGameName(term, { lang, max: Math.max(max, Number(profile.hardMax || max)), first: 80 });
        found.forEach(add);
        if(items.length >= 180) break;
      }
      if(items.length < 35){
        const broad = await twitchBroadStreams({ lang, max: Math.max(max, Number(profile.hardMax || max)), first:100 });
        broad.forEach(add);
      }
      const discoverOnly = String(req.query.discover || '').toLowerCase() === '1' || String(req.query.discover || '').toLowerCase() === 'true';
      const tu=req.session?.twitchUser;
      if(!discoverOnly && items.length < 8 && tu && (!tu.expiry || tu.expiry>Date.now())){
        try{
          const tr=await twitchAPI(`streams/followed?user_id=${encodeURIComponent(tu.id)}&first=100`, tu.access_token);
          (tr.data||[]).filter(s=>Number(s.viewer_count||0)<=max).forEach(s=>add({...s, platform:'twitch', followed_fallback:true}));
        }catch(e){ console.warn('/api/oryon/discover/find-live followed emergency fallback', e.message); }
      }
    }

    if((source === 'both' || source === 'peertube') && items.length < 8){
      try{
        const pt = await searchPeerTubePublic({ q:q || (profile.keywords || [])[0] || '', max, lang });
        pt.forEach(add);
      }catch(e){}
    }

    const unique = uniqueDiscovery(items);
    const scored = unique.map(x => scoreDiscoveryCandidate(x, {profile, mood, query:q, viewerProfile, lang}))
      .filter(x => Number(x.viewer_count || 0) <= Math.max(max, Number(profile.hardMax || max)))
      .sort((a,b) => (Number(b.score || 0) - Number(a.score || 0)) || (Math.abs((a.viewer_count||0)-45)-Math.abs((b.viewer_count||0)-45)));

    // Keep the existing mood and personal relevance scores; diversify only
    // the initial broad-discovery screen and skip explicitly labelled reruns.
    // Searching for a named game/creator always preserves strict score order.
    const top = require('./modules/swapp-discovery-diversity').diversifyDiscovery(scored,{
      limit:60,query:q,firstScreen:12,perGame:2
    });
    // Verified server candidates only, no extra Twitch calls or viewer fingerprint.
    const reportable=fairMetrics.enabled()?top.map(item=>({...item,fairProof:fairMetrics.issue(item,{placement:'discover'})})):top;
    if(fairMetrics.enabled())res.set('Cache-Control','private, no-store');
    if(fairOffers.enabled())res.once('finish',()=>{
      if(res.statusCode===200)fairOffers.capture(reportable,{placement:'discover'});
    });
    res.json({
      success:true,
      items: reportable,
      fairMetrics:{enabled:fairMetrics.enabled(),placement:'discover',sample:'automatic-anonymous'},
      query:q,
      max,
      lang,
      mood,
      mood_label: profile.label,
      source,
      source_detail: top.length ? 'scored_pool' : 'empty',
      pool_size: unique.length,
      discovery:{policy:'fair-discovery-v1',mix:'relevance-small-audiences-game-diversity',paidBoost:false},
      learning: { active: identity.type !== 'guest', viewerType: identity.type, firestore: !!firestoreOk }
    });
  }catch(e){
    console.warn('/api/oryon/discover/find-live v2 failed:', e.message);
    res.status(500).json({success:false,error:e.message,items:[]});
  }
});

function getFirstSupportPayload(login, viewerLogin=''){
  const data = readJsonSafe(oryonSupportFile, {channels:{}});
  data.channels = data.channels || {};
  const channel = data.channels[login] || {first_supporters:[]};
  const first = Array.isArray(channel.first_supporters) ? channel.first_supporters.slice(0,12) : [];
  return {success:true, login, first_supporters:first, count:first.length, already:!!(viewerLogin && first.some(s=>s.login===viewerLogin)), is_self:!!(viewerLogin && viewerLogin===login), full:first.length>=12};
}
app.get('/api/oryon/supporters/:login', (req,res)=>{
  const login=normalizeOryonLogin(req.params.login);
  if(!login) return res.status(400).json({success:false,error:'Pseudo invalide.',first_supporters:[]});
  res.json(getFirstSupportPayload(login, normalizeOryonLogin(req.session?.oryonUser?.login||'')));
});
app.post('/api/oryon/support/first/:login', (req,res)=>{
  const cur=requireOryon(req,res); if(!cur) return;
  const login=normalizeOryonLogin(req.params.login);
  if(!login) return res.status(400).json({success:false,error:'Pseudo invalide.'});
  if(login===normalizeOryonLogin(cur.login)) return res.status(400).json({success:false,error:'Tu ne peux pas devenir premier soutien de ta propre chaîne.'});
  const users=readOryonUsers().users||[];
  const target=users.find(u=>u.login===login);
  if(!target) return res.status(404).json({success:false,error:'Chaîne Oryon introuvable.'});
  const data=readJsonSafe(oryonSupportFile,{channels:{}}); data.channels=data.channels||{};
  const channel=data.channels[login] || {first_supporters:[]}; channel.first_supporters=Array.isArray(channel.first_supporters)?channel.first_supporters:[];
  if(channel.first_supporters.some(s=>s.login===cur.login)){
    data.channels[login]=channel; writeJsonSafe(oryonSupportFile,data);
    return res.json({...getFirstSupportPayload(login,cur.login), message:'Tu es déjà premier soutien de cette chaîne.'});
  }
  if(channel.first_supporters.length>=12) return res.status(409).json({success:false,error:'Les badges premiers soutiens sont déjà complets.',...getFirstSupportPayload(login,cur.login)});
  channel.first_supporters.push({login:cur.login,display_name:cur.display_name||cur.login,avatar_url:cur.avatar_url||'',since:Date.now()});
  channel.updatedAt=Date.now(); data.channels[login]=channel; writeJsonSafe(oryonSupportFile,data);
  pushOryonEvent('first_support',cur.login,{channel:login});
  res.json({...getFirstSupportPayload(login,cur.login), message:'Premier soutien enregistré.'});
});

app.get('/api/oryon/dashboard/full', (req,res)=>{
  try{
    const cur=req.session?.oryonUser;
    if(!cur?.id)return res.status(401).json({success:false,error:'Compte SWAPP requis.'});
    const data=readOryonUsers();
    const user=data.users.find(u=>u.id===cur.id)||cur;
    const room=nativeLiveRooms.get(user.login);
    const live=room?nativeStatsPayload(user.login,room):null;
    const followers=Math.max(0,Number(user.followers_count||0));
    const following=Array.isArray(user.following)?user.following.length:0;
    // No synthetic stream history, fake last live or invented "best hour".
    // Until actual per-channel metrics are persisted, show an honest empty state.
    const insights=[];
    if(!user.bio)insights.push('Ajoute une présentation à ta chaîne pour expliquer ton univers.');
    if(!user.banner_url)insights.push('Ajoute une bannière à ta chaîne SWAPP.');
    if(!live)insights.push('Prépare le titre et la catégorie de ton prochain direct.');
    if(live&&Number(live.chat_messages||0)===0)insights.push('Ton direct est actif. Accueille tes premiers messages dans le chat.');
    const tasks=[
      {done:!!user.avatar_url,label:'Ajouter un logo de chaîne'},
      {done:!!user.banner_url,label:'Ajouter une bannière'},
      {done:!!user.bio,label:'Écrire une bio claire'},
      {done:!!live,label:'Être actuellement en direct'}
    ];
    res.set('Cache-Control','private, no-store');
    res.json({success:true,stats:{followers,following,creator_score:null,live},
     history:[],bestSlots:[],insights,streams:[],tasks,
     dataQuality:{streamHistory:'not_recorded',audienceChart:'not_recorded',bestSlots:'not_recorded'}});
  }catch(e){res.status(500).json({success:false,error:'Tableau de bord indisponible.'})}
});
app.get('/api/oryon/moderation/:room',(req,res)=>{ const cur=req.session?.oryonUser; if(!cur?.id) return res.status(401).json({success:false,error:'Compte Oryon requis.'}); const room=normalizeOryonLogin(req.params.room); if(cur.login!==room) return res.status(403).json({success:false,error:'Accès refusé.'}); const {state}=getModState(room); res.json({success:true,state}); });
app.post('/api/oryon/moderation/:room',(req,res)=>{ const cur=req.session?.oryonUser; if(!cur?.id) return res.status(401).json({success:false,error:'Compte Oryon requis.'}); const room=normalizeOryonLogin(req.params.room); if(cur.login!==room) return res.status(403).json({success:false,error:'Accès refusé.'}); const {data,state}=getModState(room); const action=String(req.body?.action||''); const target=normalizeOryonLogin(req.body?.target||''); if(action==='ban'&&target&&!state.banned.includes(target)) state.banned.push(target); if(action==='unban'&&target) state.banned=state.banned.filter(x=>x!==target); if(action==='mute'&&target&&!state.muted.includes(target)) state.muted.push(target); if(action==='unmute'&&target) state.muted=state.muted.filter(x=>x!==target); if(action==='words') state.blocked_words=String(req.body?.blocked_words||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean).slice(0,100); writeJsonSafe(oryonModFile,data); res.json({success:true,state}); });
app.get('/api/oryon/notifications',(req,res)=>{ const cur=req.session?.oryonUser; if(!cur?.id) return res.status(401).json({success:false,error:'Compte Oryon requis.',items:[]}); const data=readJsonSafe(oryonNotifFile,{items:[]}); const items=(data.items||[]).filter(n=>n.login===cur.login).slice(0,40); res.json({success:true,items}); });
app.post('/api/oryon/notifications/read',(req,res)=>{ const cur=req.session?.oryonUser; if(!cur?.id) return res.status(401).json({success:false,error:'Compte Oryon requis.'}); const data=readJsonSafe(oryonNotifFile,{items:[]}); (data.items||[]).forEach(n=>{if(n.login===cur.login)n.read=true}); writeJsonSafe(oryonNotifFile,data); res.json({success:true}); });


// =========================================================
// ORYON FOUNDATION — admin, teams, onboarding, planning, leveling, anti-farm
// JSON local for MVP; ready to migrate to Supabase/PostgreSQL with DATABASE_URL.
// =========================================================
const ORYON_TEAMS_FILE = path.join(ORYON_DATA_DIR, '.oryon-teams.json');
const ORYON_PLANNING_FILE = path.join(ORYON_DATA_DIR, '.oryon-planning.json');
const ORYON_PROGRESS_FILE = path.join(ORYON_DATA_DIR, '.oryon-progress.json');
const ORYON_EVENTS_FILE = path.join(ORYON_DATA_DIR, '.oryon-events.json');
const ORYON_ADMIN_FILE = path.join(ORYON_DATA_DIR, '.oryon-admin-log.json');
function oryonRead(file, fallback){
  const key = oryonStateKeyFromFile(file);
  if(__oryonGenericStateCache && Object.prototype.hasOwnProperty.call(__oryonGenericStateCache, key)) return __oryonGenericStateCache[key];
  const data = readJsonSafe(file, fallback);
  __oryonGenericStateCache[key] = data;
  return data;
}
function oryonWrite(file, data){
  const key = oryonStateKeyFromFile(file);
  __oryonGenericStateCache[key] = data;
  persistOryonGenericState(file, data).catch(e=>console.warn('[ORYON] generic async persist failed:', key, e.message));
  return true;
}
function requireOryon(req,res){ const cur=req.session?.oryonUser; if(!cur?.id){ res.status(401).json({success:false,error:'Compte Oryon requis.'}); return null; } return cur; }
function requireOryonOwner(req,res, login){
  const cur = requireOryon(req,res);
  if(!cur) return null;
  if(normalizeOryonLogin(cur.login) !== normalizeOryonLogin(login)){
    res.status(403).json({success:false,error:'Propriétaire de la chaîne requis.'});
    return null;
  }
  return cur;
}
function adminLogins(){ const raw = String(process.env.ORYON_ADMIN_LOGINS || process.env.ADMIN_LOGINS || ''); return raw.split(',').map(normalizeOryonLogin).filter(Boolean); }
function isOryonAdmin(req){
 // Quantic-only sign-in cannot grant administrator privileges without password step-up.
 if(req.session?.quanticAuth)return false;
 const cur=req.session?.oryonUser;
 if(!cur?.id||!cur?.login||!adminLogins().includes(normalizeOryonLogin(cur.login)))return false;
 // Optional hard binding: once ORYON_ADMIN_USER_IDS is set, a matching login
 // alone cannot grant administrator privileges to a different account.
 const pinnedRaw=String(process.env.ORYON_ADMIN_USER_IDS||'').trim();
 if(!pinnedRaw)return !IS_PROD; // In production, a username alone must NEVER grant administrator rights
 const pinned=pinnedRaw.split(',').map(s=>s.trim())
  .filter(s=>/^[a-f0-9]{24,64}$/i.test(s));
 // A typo or an invalid value MUST fail closed, never silently disable the pin.
 return pinned.includes(String(cur.id));
}
function slugifyOryon(v){ return String(v||'').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,48) || crypto.randomBytes(4).toString('hex'); }
function safeTags(v){ if(Array.isArray(v)) return v.map(x=>String(x).trim().toLowerCase()).filter(Boolean).slice(0,12); return String(v||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean).slice(0,12); }
function pushOryonEvent(type, actor, payload={}){ const data=oryonRead(ORYON_EVENTS_FILE,{events:[]}); data.events=Array.isArray(data.events)?data.events:[]; data.events.unshift({id:crypto.randomBytes(8).toString('hex'),type,actor:actor||'system',payload,ts:Date.now()}); data.events=data.events.slice(0,1000); oryonWrite(ORYON_EVENTS_FILE,data); }
function progressFor(login){ const data=oryonRead(ORYON_PROGRESS_FILE,{users:{}}); data.users=data.users||{}; if(!data.users[login]) data.users[login]={points:0,claimed:[],history:[],level:1}; return {data, progress:data.users[login]}; }
function creatorLevel(points){ const thresholds=[0,60,150,300,550,900,1400,2100,3000,4200]; let lvl=1; thresholds.forEach((t,i)=>{ if(points>=t) lvl=i+1; }); return Math.min(10,lvl); }
function getCreatorObjectives(user){
  const room = nativeLiveRooms.get(user.login);
  const teams = oryonRead(ORYON_TEAMS_FILE,{teams:[]}).teams||[];
  const mine = teams.find(t => (t.members||[]).some(m=>m.login===user.login));
  const live = room ? nativeStatsPayload(user.login, room) : null;
  return [
    {id:'profile_avatar',label:'Ajouter un logo de chaîne',points:30,done:!!user.avatar_url},
    {id:'profile_banner',label:'Ajouter une bannière',points:30,done:!!user.banner_url},
    {id:'profile_bio',label:'Écrire une bio claire',points:25,done:String(user.bio||'').trim().length>=20},
    {id:'tags',label:'Choisir au moins 3 tags',points:25,done:(Array.isArray(user.tags)?user.tags:[]).length>=3},
    {id:'first_live',label:'Lancer un premier live natif',points:60,done:!!room || !!user.has_launched_live},
    {id:'chat_10',label:'Atteindre 10 messages de tchat sur un live',points:80,done:Number(live?.chat_messages||user.best_chat_messages||0)>=10},
    {id:'first_follow',label:'Obtenir ton premier follow Oryon',points:60,done:Number(user.followers_count||0)>=1},
    {id:'team_join',label:'Créer ou rejoindre une équipe gratuite',points:50,done:!!mine},
    {id:'planning',label:'Planifier ton prochain live',points:40,done:(oryonRead(ORYON_PLANNING_FILE,{items:[]}).items||[]).some(x=>x.login===user.login && Number(x.when)>Date.now())},
    {id:'raid_inverse',label:'Préparer un raid inversé vers un petit créateur',points:70,done:!!user.raid_ready}
  ];
}
function publicTeam(t){ return {id:t.id, slug:t.slug, name:t.name, description:t.description||'', logo_url:t.logo_url||'', banner_url:t.banner_url||'', tags:t.tags||[], members:t.members||[], createdAt:t.createdAt||null, points:Number(t.points||0)}; }

app.get('/api/oryon/foundation/status', (req,res)=>{
  res.json({success:true, persistence:{mode:process.env.DATABASE_URL?'postgres-ready':__oryonUsersPersistence, databaseUrlConfigured:!!process.env.DATABASE_URL, note:process.env.DATABASE_URL?'DATABASE_URL présent. Migration Postgres/Supabase prête à brancher.':(__oryonUsersPersistence==='json-local'?'JSON local : sera perdu si Render redéploie sans disque. Configure ORYON_DATA_DIR, Firebase ou Supabase/PostgreSQL.':'Persistance durable active via '+__oryonUsersPersistence)}, limits:{maxNativeViewers:Number(process.env.MAX_NATIVE_VIEWERS||300)}, admin:{configured:adminLogins().length>0 || !!process.env.ADMIN_TWITCH_LOGINS}});
});

app.get('/api/oryon/tags', (req,res)=>{
  res.json({success:true, tags:['fr','chill','rp','discussion','indé','débutant accepté','communauté calme','sans spoilers','compétitif','créatif','coop','horreur','rpg','fps','retro','famille','late night','découverte']});
});

app.get('/api/oryon/onboarding', (req,res)=>{
  const cur=requireOryon(req,res); if(!cur) return;
  const data=readOryonUsers(); const user=data.users.find(u=>u.id===cur.id)||cur;
  res.json({success:true,onboarding:user.onboarding||null, completed:!!user.onboarding_completed, user:publicOryonUser(user)});
});
app.post('/api/oryon/onboarding', async (req,res)=>{
  const cur=requireOryon(req,res); if(!cur) return;
  const data=readOryonUsers(); const user=data.users.find(u=>u.id===cur.id); if(!user) return res.status(404).json({success:false,error:'Utilisateur introuvable.'});
  user.onboarding={intent:String(req.body?.intent||'both').slice(0,20), moods:safeTags(req.body?.moods), categories:safeTags(req.body?.categories), maxViewers:Math.max(20,Math.min(300,Number(req.body?.maxViewers||200)))};
  user.onboarding_completed=true; user.tags=Array.from(new Set([...(user.tags||[]),...user.onboarding.moods,...user.onboarding.categories])).slice(0,12); user.updatedAt=Date.now();
  const persistResult = await writeOryonUsersAndWait(data); req.session.oryonUser=sessionOryonUser(user); req.session.save(()=>res.json({success:true,user:publicOryonUser(user),onboarding:user.onboarding,persistence:persistResult||null}));
});

app.get('/api/oryon/teams', (req,res)=>{ const data=oryonRead(ORYON_TEAMS_FILE,{teams:[]}); res.json({success:true,items:(data.teams||[]).map(publicTeam)}); });
app.post('/api/oryon/teams', (req,res)=>{ const cur=requireOryon(req,res); if(!cur) return; const data=oryonRead(ORYON_TEAMS_FILE,{teams:[]}); data.teams=data.teams||[]; const name=String(req.body?.name||'').trim().slice(0,60); if(name.length<3) return res.status(400).json({success:false,error:'Nom d’équipe trop court.'}); const slug=slugifyOryon(name); if(data.teams.some(t=>t.slug===slug)) return res.status(409).json({success:false,error:'Cette équipe existe déjà.'}); const team={id:crypto.randomBytes(10).toString('hex'),slug,name,description:String(req.body?.description||'').trim().slice(0,600),logo_url:String(req.body?.logo_url||'').slice(0,2000000),banner_url:String(req.body?.banner_url||'').slice(0,5000000),tags:safeTags(req.body?.tags),members:[{login:cur.login,display_name:cur.display_name||cur.login,role:'fondateur',joinedAt:Date.now()}],points:0,createdAt:Date.now()}; data.teams.unshift(team); oryonWrite(ORYON_TEAMS_FILE,data); pushOryonEvent('team_created',cur.login,{slug}); res.json({success:true,team:publicTeam(team)}); });
app.get('/api/oryon/teams/:slug', (req,res)=>{ const slug=slugifyOryon(req.params.slug); const data=oryonRead(ORYON_TEAMS_FILE,{teams:[]}); const team=(data.teams||[]).find(t=>t.slug===slug); if(!team) return res.status(404).json({success:false,error:'Équipe introuvable.'}); const lives=Array.from(nativeLiveRooms.entries()).map(([room,r])=>oryonLiveCardFromRoom(room,r)).filter(l=>(team.members||[]).some(m=>m.login===l.host_login)); res.json({success:true,team:publicTeam(team),live_members:lives}); });
app.post('/api/oryon/teams/:slug/join', (req,res)=>{ const cur=requireOryon(req,res); if(!cur) return; const slug=slugifyOryon(req.params.slug); const data=oryonRead(ORYON_TEAMS_FILE,{teams:[]}); const team=(data.teams||[]).find(t=>t.slug===slug); if(!team) return res.status(404).json({success:false,error:'Équipe introuvable.'}); team.members=team.members||[]; if(!team.members.some(m=>m.login===cur.login)) team.members.push({login:cur.login,display_name:cur.display_name||cur.login,role:'membre',joinedAt:Date.now()}); oryonWrite(ORYON_TEAMS_FILE,data); pushOryonEvent('team_joined',cur.login,{slug}); res.json({success:true,team:publicTeam(team)}); });
app.post('/api/oryon/teams/:slug/leave', (req,res)=>{ const cur=requireOryon(req,res); if(!cur) return; const slug=slugifyOryon(req.params.slug); const data=oryonRead(ORYON_TEAMS_FILE,{teams:[]}); const team=(data.teams||[]).find(t=>t.slug===slug); if(!team) return res.status(404).json({success:false,error:'Équipe introuvable.'}); team.members=(team.members||[]).filter(m=>m.login!==cur.login); oryonWrite(ORYON_TEAMS_FILE,data); pushOryonEvent('team_left',cur.login,{slug}); res.json({success:true,team:publicTeam(team)}); });

app.get('/api/oryon/planning', (req,res)=>{ const login=normalizeOryonLogin(req.query.login||''); const data=oryonRead(ORYON_PLANNING_FILE,{items:[]}); let items=data.items||[]; if(login) items=items.filter(x=>x.login===login); res.json({success:true,items:items.sort((a,b)=>Number(a.when)-Number(b.when)).slice(0,80)}); });
app.post('/api/oryon/planning', (req,res)=>{ const cur=requireOryon(req,res); if(!cur) return; const when=Date.parse(String(req.body?.when||'')); if(!Number.isFinite(when)) return res.status(400).json({success:false,error:'Date invalide.'}); const data=oryonRead(ORYON_PLANNING_FILE,{items:[]}); data.items=data.items||[]; const item={id:crypto.randomBytes(8).toString('hex'),login:cur.login,display_name:cur.display_name||cur.login,title:String(req.body?.title||'Live prévu').trim().slice(0,100),category:String(req.body?.category||'').trim().slice(0,60),tags:safeTags(req.body?.tags),when,createdAt:Date.now()}; data.items.unshift(item); oryonWrite(ORYON_PLANNING_FILE,data); res.json({success:true,item}); });
app.delete('/api/oryon/planning/:id', (req,res)=>{ const cur=requireOryon(req,res); if(!cur) return; const data=oryonRead(ORYON_PLANNING_FILE,{items:[]}); const before=(data.items||[]).length; data.items=(data.items||[]).filter(x=>!(x.id===req.params.id && x.login===cur.login)); oryonWrite(ORYON_PLANNING_FILE,data); res.json({success:true,deleted:before-data.items.length}); });

app.get('/api/oryon/creator/progression', (req,res)=>{ const cur=requireOryon(req,res); if(!cur) return; const data=readOryonUsers(); const user=data.users.find(u=>u.id===cur.id)||cur; const {progress}=progressFor(user.login); const objectives=getCreatorObjectives(user); const unclaimed=objectives.filter(o=>o.done && !progress.claimed.includes(o.id)); const points=Number(progress.points||0); res.json({success:true,points,level:creatorLevel(points),nextLevelAt:[0,60,150,300,550,900,1400,2100,3000,4200][creatorLevel(points)]||null,objectives,unclaimed,history:progress.history||[]}); });
app.post('/api/oryon/creator/progression/claim', (req,res)=>{ const cur=requireOryon(req,res); if(!cur) return; const dataUsers=readOryonUsers(); const user=dataUsers.users.find(u=>u.id===cur.id)||cur; const {data,progress}=progressFor(user.login); const objectives=getCreatorObjectives(user); const claimable=objectives.filter(o=>o.done && !progress.claimed.includes(o.id)); let gained=0; claimable.forEach(o=>{progress.claimed.push(o.id); gained+=Number(o.points||0); progress.history.unshift({id:o.id,label:o.label,points:o.points,ts:Date.now()});}); progress.points=Number(progress.points||0)+gained; progress.level=creatorLevel(progress.points); progress.history=progress.history.slice(0,100); oryonWrite(ORYON_PROGRESS_FILE,data); pushOryonEvent('points_claimed',user.login,{gained}); res.json({success:true,gained,points:progress.points,level:progress.level,claimed:claimable}); });

app.get('/api/oryon/admin/summary', (req,res)=>{ if(!isOryonAdmin(req)) return res.status(403).json({success:false,error:'Admin requis. Ajoute ton pseudo dans ORYON_ADMIN_LOGINS sur Render.'}); const users=readOryonUsers().users||[]; const reports=oryonRead(path.join(__dirname,'.oryon-reports.json'),{reports:[]}).reports||[]; const teams=oryonRead(ORYON_TEAMS_FILE,{teams:[]}).teams||[]; const events=oryonRead(ORYON_EVENTS_FILE,{events:[]}).events||[]; res.json({success:true,stats:{users:users.length,activeLives:nativeLiveRooms.size,reports:reports.length,teams:teams.length,events:events.length},reports:reports.slice(-80).reverse(),events:events.slice(0,80),users:users.slice(-100).map(publicOryonUser),lives:Array.from(nativeLiveRooms.entries()).map(([room,r])=>oryonLiveCardFromRoom(room,r))}); });
app.post('/api/oryon/admin/global-ban', (req,res)=>{ if(!isOryonAdmin(req)) return res.status(403).json({success:false,error:'Admin requis.'}); const login=normalizeOryonLogin(req.body?.login); if(!login) return res.status(400).json({success:false,error:'Pseudo invalide.'}); const log=oryonRead(ORYON_ADMIN_FILE,{globalBans:[]}); log.globalBans=Array.from(new Set([...(log.globalBans||[]),login])); oryonWrite(ORYON_ADMIN_FILE,log); pushOryonEvent('global_ban','admin',{login}); res.json({success:true,globalBans:log.globalBans}); });

app.get('/firebase_status', (req, res) => {
  try {
    res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma','no-cache');
    res.setHeader('Expires','0');
    res.setHeader('Surrogate-Control','no-store');

    const adminView = isSwappAdminRequest(req);
    if (db && admin.apps.length > 0) {
      return res.json(adminView ? { connected: true, message: 'Firebase connected', hasServiceAccount: !!serviceAccount } : { connected:true });
    }
    return res.json(adminView ? { connected: false, message: 'Firebase not initialized' } : { connected:false });
  } catch (error) {
    return res.json({ connected: false, error: error.message });
  }
});

// =========================================================
// Public Domain proxy (Archive.org) \u2014 avoids browser CORS
// =========================================================
const __pdCache = new Map();
function __pdCacheGet(key, ttlMs){
  const v = __pdCache.get(key);
  if(!v) return null;
  if(Date.now() - v.t > ttlMs){ __pdCache.delete(key); return null; }
  return v.v;
}
function __pdCacheSet(key, val){ __pdCache.set(key, { t:Date.now(), v:val }); }

// List MP4 files for a known Archive.org identifier
app.get('/api/public-domain/list', async (req,res)=>{
  try{
    const identifier = String(req.query.identifier||'').trim();
    if(!identifier) return res.status(400).json({ ok:false, error:'missing identifier' });

    const key = `list:${identifier}`;
    const cached = __pdCacheGet(key, 24*60*60*1000);
    if(cached) return res.json({ ok:true, identifier, items: cached, cached:true });

    const metaRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
    const meta = await metaRes.json().catch(()=>null);
    const files = Array.isArray(meta?.files) ? meta.files : [];
    const mp4s = files
      .filter(f=>f && f.name && String(f.name).toLowerCase().endsWith('.mp4'))
      .map(f=>{
        const name = String(f.name);
        const title = name.replace(/\.mp4$/i,'').replace(/[_+]/g,' ').replace(/\s+/g,' ').trim();
        return {
          title,
          mp4: `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeURIComponent(name)}`
        };
      });

    __pdCacheSet(key, mp4s);
    res.setHeader('Cache-Control','public, max-age=86400');
    return res.json({ ok:true, identifier, items: mp4s });
  }catch(e){
    return res.status(500).json({ ok:false, error:e.message });
  }
});

// Search Archive.org for public-domain cartoons and return MP4s (best-effort)
app.get('/api/public-domain/search', async (req,res)=>{
  try{
    const q = String(req.query.q||'').trim();
    const limit = Math.min(Math.max(1, parseInt(req.query.limit||'24',10)||24), 48);
    if(!q) return res.status(400).json({ ok:false, error:'missing q' });

    const key = `search:${q}:${limit}`;
    const cached = __pdCacheGet(key, 6*60*60*1000);
    if(cached) return res.json({ ok:true, q, items: cached, cached:true });

    // Prefer items tagged publicdomain / public domain / PD
    const query = `(${q}) AND (mediatype:movies) AND (format:mp4) AND (publicdomain OR "public domain" OR "public domain mark")`;
    const asUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}&fl[]=identifier&sort[]=downloads+desc&rows=5&page=1&output=json`;
    const asRes = await fetch(asUrl);
    const asJson = await asRes.json().catch(()=>null);
    const ids = (asJson?.response?.docs||[]).map(d=>d.identifier).filter(Boolean);

    const out = [];
    for(const identifier of ids){
      if(out.length >= limit) break;
      const metaRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
      const meta = await metaRes.json().catch(()=>null);
      const files = Array.isArray(meta?.files) ? meta.files : [];
      const mp4s = files
        .filter(f=>f && f.name && String(f.name).toLowerCase().endsWith('.mp4'))
        .slice(0, 20)
        .map(f=>{
          const name = String(f.name);
          const title = name.replace(/\.mp4$/i,'').replace(/[_+]/g,' ').replace(/\s+/g,' ').trim();
          return {
            title,
            mp4: `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeURIComponent(name)}`,
            identifier
          };
        });
      for(const it of mp4s){
        out.push(it);
        if(out.length >= limit) break;
      }
    }

    __pdCacheSet(key, out);
    res.setHeader('Cache-Control','public, max-age=21600');
    return res.json({ ok:true, q, items: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:e.message });
  }
});


// =========================================================
// 4. STREAM INFO & DISCOVERY
// =========================================================
app.post('/stream_info', async (req, res) => {
  const channel = String(req.body?.channel || '').trim().toLowerCase();
  if (!channel) return res.status(400).json({ success:false, error:'channel manquant' });

  try {
    const u = await twitchAPI(`users?login=${encodeURIComponent(channel)}`);
    if (!u.data || !u.data.length) return res.json({ success:false, error:'introuvable' });

    const user = u.data[0];
    const s = await twitchAPI(`streams?user_id=${encodeURIComponent(user.id)}`);
    const stream = s.data && s.data.length ? s.data[0] : null;

    const out = stream ? {
      id: stream.id,
      user_id: stream.user_id,
      user_login: stream.user_login,
      user_name: stream.user_name,
      game_id: stream.game_id || null,
      game_name: stream.game_name || null,
      title: stream.title || null,
      viewer_count: stream.viewer_count || 0,
      started_at: stream.started_at || null
    } : null;

    return res.json({ success:true, user, stream: out });
  } catch (e) {
    return res.status(500).json({ success:false, error:e.message });
  }
});


// SWAPP catalogue: request public Twitch biographies only when a viewer opens
// a creator preview. Never expose the complete Helix user object or API token.
const SWAPP_STREAMER_BIO_TTL_MS=15*60*1000;
const swappTwitchBioCache=new Map();
app.get('/api/twitch/channels/:login/bio', heavyLimiter, async (req,res)=>{
 const login=String(req.params?.login||'').trim().toLowerCase();
 if(!/^[a-z0-9_]{2,25}$/.test(login))
  return res.status(400).json({success:false,bio:null,error:'Identifiant Twitch invalide'});
 const cached=swappTwitchBioCache.get(login);
 if(cached&&Date.now()-cached.when<SWAPP_STREAMER_BIO_TTL_MS)
  return res.json(cached.payload);
 if(!TWITCH_CLIENT_ID||!TWITCH_CLIENT_SECRET)
  return res.status(503).json({success:false,bio:null,available:false});
 try{
  const response=await twitchAPI('users?login='+encodeURIComponent(login));
  const user=Array.isArray(response?.data)
   ?response.data.find(u=>String(u.login||'').toLowerCase()===login):null;
  if(!user?.id)return res.status(404).json({success:false,bio:null});
  const description=typeof user.description==='string'
   ?user.description.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,500):'';
  const payload={success:true,source:'twitch',login,
   display_name:String(user.display_name||user.login||login).slice(0,50),
   bio:description||null};
  if(swappTwitchBioCache.size>=160)
   swappTwitchBioCache.delete(swappTwitchBioCache.keys().next().value);
  swappTwitchBioCache.set(login,{when:Date.now(),payload});
  res.set('Cache-Control','public, max-age=300');
  return res.json(payload);
 }catch(_error){
  return res.status(503).json({success:false,bio:null,available:false});
 }
});

// Recherche de chaînes Twitch pour la nouvelle page Oryon.
// Sert à intégrer des streamers Twitch sans héberger leur flux vidéo.
app.get('/api/twitch/channels/search', heavyLimiter, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const liveOnly = String(req.query.live || '').toLowerCase() === 'true';
    if (!q) return res.json({ success: true, items: [] });

    const d = await twitchAPI(`search/channels?query=${encodeURIComponent(q)}&first=20${liveOnly ? '&live_only=true' : ''}`);
    const items = (d.data || []).map(c => ({
      id: c.id,
      login: c.broadcaster_login,
      display_name: c.display_name || c.broadcaster_name || c.broadcaster_login,
      profile_image_url: c.thumbnail_url || '',
      title: c.title || '',
      game_name: c.game_name || '',
      is_live: !!c.is_live,
      started_at: c.started_at || null
    }));

    return res.json({ success: true, items });
  } catch (e) {
    console.warn('⚠️ /api/twitch/channels/search', e.message);
    return res.status(500).json({ success: false, error: e.message, items: [] });
  }
});


// Oryon homepage: petits lives Twitch secondaires, plafonnés côté affichage.
// Oryon homepage/discover: live stream pool with robust fallbacks.
// Priority:
// 1) Twitch app token public streams, if TWITCH_CLIENT_ID/SECRET are configured.
// 2) Twitch user-token followed streams, if the viewer connected Twitch.
// 3) Oryon native lives.
// The endpoint always returns JSON and never breaks the page with a hard 500.
const swappSmallPool=require('./modules/swapp-small-pool').createSmallPool({
  fetchPage:async(lang,cursor)=>twitchAPI(`streams?first=100&language=${encodeURIComponent(lang)}${cursor?`&after=${encodeURIComponent(cursor)}`:''}`,await getTwitchToken())
});
app.get('/api/twitch/streams/small', heavyLimiter, async (req, res) => {
  const lang = String(req.query.lang || 'fr').trim().toLowerCase();
  const min = Math.max(0, Math.min(10000, Number(req.query.min || 0)));
  const max = Math.max(1, Math.min(10000, Number(req.query.max || 300)));
  const limit = Math.max(1, Math.min(60, Number(req.query.limit) || 24));
  const out = [];
  const seen = new Set();

  function pushStream(s, source='twitch'){
    const login = String(s.user_login || s.login || '').toLowerCase();
    const id = String(s.id || s.user_id || login || '');
    const viewers = Number(s.viewer_count || s.viewers || 0);
    if(viewers < min || viewers > max) return;
    const key = login || id;
    if(!key || seen.has(key)) return;
    seen.add(key);
    out.push({
      id: s.id || id,
      user_id: s.user_id || '',
      login: s.user_login || s.login || '',
      display_name: s.user_name || s.display_name || s.login || '',
      title: s.title || 'Live en cours',
      game_name: s.game_name || s.category || '',
      viewer_count: viewers,
      started_at: s.started_at || null,
      thumbnail_url: String(s.thumbnail_url || '').replace('{width}','640').replace('{height}','360'),
      platform: source
    });
  }

  try{
    // Public Twitch pool, when app credentials exist.
    if(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET){
      try{
        (await swappSmallPool(lang)).forEach(s => pushStream(s, 'twitch'));
      }catch(e){
        console.warn('⚠️ /api/twitch/streams/small public pool failed:', e.message);
      }
    }

    // Viewer-followed live fallback. This is what prevents empty screens when app credentials are absent.
    const discoverOnly = String(req.query.discover || '').toLowerCase() === '1' || String(req.query.discover || '').toLowerCase() === 'true';
    const tu = req.session?.twitchUser;
    if(!discoverOnly && out.length < 6 && tu && (!tu.expiry || tu.expiry > Date.now())){
      try{
        const followed = await twitchAPI(`streams/followed?user_id=${encodeURIComponent(tu.id)}&first=100`, tu.access_token);
        (followed.data || []).forEach(s => pushStream(s, 'twitch'));
      }catch(e){
        console.warn('⚠️ /api/twitch/streams/small followed fallback failed:', e.message);
      }
    }

    // Oryon native fallback.
    if(out.length < 6){
      try{
        for(const x of discoverNativeItemsFor('', max, 'both')){
          const viewers = Number(x.viewer_count ?? x.viewers ?? 0);
          if(viewers < min || viewers > max) continue;
          const key = 'oryon:' + String(x.host_login || x.room || '').toLowerCase();
          if(!key || seen.has(key)) continue;
          seen.add(key);
          out.push({...x, platform:'oryon', viewer_count:viewers});
        }
      }catch(_){ }
    }

    out.sort((a,b) => {
      const av=Number(a.viewer_count||0), bv=Number(b.viewer_count||0);
      const aBand=(av>=30&&av<=100)?0:Math.abs(av-45);
      const bBand=(bv>=30&&bv<=100)?0:Math.abs(bv-45);
      return aBand-bBand || bv-av;
    });

    return res.json({ success:true, items: out.slice(0,limit), source: out.length ? 'live' : 'empty' });
  }catch(e){
    console.warn('⚠️ /api/twitch/streams/small fatal', e.message);
    return res.json({ success:false, error:e.message, items:[] });
  }
});

// --- ROUTES DISCOVERY (Updated for Infinite Scroll) ---

app.get('/api/categories/top', async (req, res) => {
  try {
    // On supporte la pagination via "cursor"
    const cursor = req.query.cursor;
    
    // On demande 100 cat\u00E9gories d'un coup (max Twitch)
    let url = 'games/top?first=100';
    if (cursor) url += `&after=${encodeURIComponent(cursor)}`;

    const d = await twitchAPI(url);
    if (!d.data) return res.json({ success: false });
    
    const categories = d.data.map(g => ({
      id: g.id,
      name: g.name,
      box_art_url: g.box_art_url.replace('{width}', '285').replace('{height}', '380')
    }));

    // On renvoie aussi le curseur pour la page suivante
    const nextCursor = d.pagination ? d.pagination.cursor : null;

    res.json({ success: true, categories, cursor: nextCursor });
  } catch (e) {
    res.status(500).json({ success:false, error:e.message });
  }
});


// Targeted verified genres: popular games/top omits most titles in smaller
// genres (racing, puzzles, etc). Search the real Twitch category database and
// cache results, rather than populating shelves with made-up titles.
const swappGenreCatalogue=require('./modules/swapp-genre-catalogue').createGenreCatalogue(twitchAPI);
app.get('/api/categories/genre', heavyLimiter, async(req,res)=>{
 const genre=String(req.query.genre||'').trim().toLowerCase();
 if(!Object.hasOwn(swappGenreCatalogue.SEEDS,genre))
  return res.status(400).json({success:false,error:'Genre inconnu'});
 try{
  const categories=await swappGenreCatalogue.get(genre);
  res.set('Cache-Control','public, max-age=180, stale-while-revalidate=600');
  return res.json({success:true,source:'twitch-verified',genre,categories});
 }catch(error){
  console.warn('[SWAPP GENRES] Twitch category search failed:',genre,String(error?.message||error).slice(0,160));
  return res.status(503).json({success:false,error:'Catalogue du genre temporairement indisponible'});
 }
});

// Search categories (pour la barre de recherche TwitFlix)
// - retourne un tableau de cat\u00E9gories (m\u00EAmes champs que /api/categories/top)
app.get('/api/categories/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ success: true, categories: [] });

    // Twitch: search/categories?query=...&first=50
    // Twitch does not guarantee best ordering for multi-word queries.
    // We re-rank server-side to make exact/prefix matches appear first.
    const qLow = q.toLowerCase();
    const d = await twitchAPI(`search/categories?query=${encodeURIComponent(q)}&first=50`);
    const raw = (d.data || []).map(g => ({
      id: g.id,
      name: g.name,
      box_art_url: (g.box_art_url || '').replace('{width}', '285').replace('{height}', '380')
    }));

    function norm(s){
      return String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
    }
    function scoreName(name){
      const n = norm(name);
      if(!n) return 0;
      if(n === norm(q)) return 10000;
      if(n.startsWith(norm(q))) return 8000;
      // token / word scoring
      const qTokens = norm(q).split(/\s+/).filter(Boolean);
      const nTokens = n.split(/\s+/).filter(Boolean);
      let hit = 0;
      for(const t of qTokens){ if(nTokens.includes(t)) hit += 1; }
      const contains = n.includes(norm(q)) ? 1 : 0;
      // prefer shorter names when score tie
      const lenPenalty = Math.min(200, n.length);
      return (contains*2000) + (hit*900) + (Math.max(0, 500 - lenPenalty));
    }

    const categories = raw
      .map(x => ({...x, _score: scoreName(x.name)}))
      .sort((a,b)=> (b._score - a._score) || (String(a.name).length - String(b.name).length))
      .map(({_score, ...rest}) => rest);

    return res.json({ success: true, categories });
  } catch (e) {
    try{
      await refreshGlobalStreamList();
      const rot = CACHE.globalStreamRotation || { streams: [] };
      if(rot.streams.length){
        const ids = rot.streams.slice(0, 24).map(x => x.channel).filter(Boolean);
        const qs = ids.map(login => `user_login=${encodeURIComponent(login)}`).join('&');
        const d = await twitchAPI(`streams?first=100&language=fr${qs ? '&' + qs : ''}`);
        return res.json({
          success: true,
          source: 'fallback',
          streams: (d.data || []).map(s => ({
            user_id: s.user_id,
            user_name: s.user_name,
            user_login: s.user_login,
            game_name: s.game_name,
            title: s.title,
            viewer_count: s.viewer_count,
            started_at: s.started_at,
            thumbnail_url: s.thumbnail_url
          }))
        });
      }
    }catch(_){ }
    return res.json({ success: true, source: 'fallback', streams: [] });
  }
});


// =========================================================
// Twitch Streams: Top (for LIVE banner)
//  - Returns streams filtered by language/viewers
//  - Enriches with game box art for better UI
// =========================================================
app.get('/api/twitch/streams/top', heavyLimiter, async (req, res) => {
  try {
    const lang = String(req.query.lang || '').trim();
    const minViewers = Math.max(0, parseInt(req.query.minViewers || req.query.min || '0', 10) || 0);
    const maxViewers = Math.max(0, parseInt(req.query.maxViewers || req.query.max || '0', 10) || 0);
    const limit = Math.min(100, Math.max(10, parseInt(req.query.limit || '60', 10) || 60));

    // Pull a bigger pool and filter server-side
    const first = 100;
    let url = `streams?first=${first}`;
    if (lang) url += `&language=${encodeURIComponent(lang)}`;
    const d = await twitchAPI(url);
    let items = Array.isArray(d.data) ? d.data.slice(0) : [];

    if (minViewers || maxViewers){
      items = items.filter(s => {
        const v = Number(s.viewer_count || 0);
        if (minViewers && v < minViewers) return false;
        if (maxViewers && v > maxViewers) return false;
        return true;
      });
    }

    // Preserve game diversity, but do not discard every second streamer
    // playing the same title: interleave the available streams by game.
    const byGame = new Map();
    for (const stream of items){
      const gid = String(stream.game_id || stream.game_name || 'other');
      if (!byGame.has(gid)) byGame.set(gid, []);
      byGame.get(gid).push(stream);
    }
    const unique = [];
    while(unique.length < limit){
      let added = false;
      for(const group of byGame.values()){
        const stream = group.shift();
        if(!stream) continue;
        unique.push(stream);added = true;
        if(unique.length >= limit)break;
      }
      if(!added)break;
    }
    const gameIds = Array.from(new Set(unique.map(stream=>String(stream.game_id||'')).filter(Boolean)));

    // Enrich with box art
    const artMap = {};
    if (gameIds.length){
      const chunks = [];
      for(let i=0;i<gameIds.length;i+=50) chunks.push(gameIds.slice(i,i+50));
      for(const ch of chunks){
        const q = ch.map(id => `id=${encodeURIComponent(id)}`).join('&');
        const gd = await twitchAPI(`games?${q}`);
        const arr = Array.isArray(gd.data) ? gd.data : [];
        for(const g of arr){
          artMap[String(g.id)] = (g.box_art_url || '').replace('{width}','285').replace('{height}','380');
        }
      }
    }

    const out = unique.map(s => ({
      ...s,
      box_art_url: artMap[String(s.game_id||'')] || null
    }));

    return res.json({ success: true, items: out });
  } catch (e) {
    console.warn('\u26A0\uFE0F /api/twitch/streams/top', e.message);
    return res.status(500).json({ success: false, error: e.message });
  }
});


// =========================================================
// STEAM (lightweight integration) + ADN / IA-assisted search
// =========================================================
function tokenSet(s){
  return new Set(String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim().split(/\s+/).filter(Boolean));
}
function jaccard(a,b){
  const A = tokenSet(a), B = tokenSet(b);
  if(!A.size || !B.size) return 0;
  let inter = 0;
  for(const x of A){ if(B.has(x)) inter++; }
  const uni = A.size + B.size - inter;
  return uni ? inter/uni : 0;
}
async function steamGetRecentlyPlayed(steamid){
  if(!STEAM_API_KEY) throw new Error("STEAM_API_KEY missing");
  const url = `https://api.steampowered.com/IPlayerService/GetRecentlyPlayedGames/v1/?key=${encodeURIComponent(STEAM_API_KEY)}&steamid=${encodeURIComponent(steamid)}&count=5`;
  const r = await fetch(url);
  const d = await r.json();
  const games = (d && d.response && Array.isArray(d.response.games)) ? d.response.games : [];
  return games;
}
async function steamResolveAppNames(appids){
  const out = [];
  for(const appid of (appids||[]).slice(0,3)){
    try{
      const url = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appid)}&l=english`;
      const r = await fetch(url);
      const d = await r.json();
      const entry = d && d[String(appid)];
      const name = entry && entry.success && entry.data ? entry.data.name : null;
      if(name) out.push({ appid, name });
    }catch(_){}
  }
  return out;
}

// GET /api/steam/recent?steamid=STEAMID64
app.get('/api/steam/recent', async (req,res)=>{
  try{
    let steamid = String(req.query.steamid||'').trim();
    if(!steamid) steamid = String(req.session?.steam?.steamid||'').trim();
    if(!steamid) return res.status(400).json({success:false,error:'steamid manquant'});
    const recent = await steamGetRecentlyPlayed(steamid);
    const names = await steamResolveAppNames(recent.map(x=>x.appid));
    return res.json({success:true,recent, names});
  }catch(e){
    return res.status(500).json({success:false,error:e.message});
  }
});

// GET /api/reco/personalized?steamid=STEAMID64
app.get('/api/reco/personalized', async (req,res)=>{
  try{
    let steamid = String(req.query.steamid||'').trim();
    if(!steamid) steamid = String(req.session?.steam?.steamid||'').trim();
    if(!steamid || !STEAM_API_KEY){
      return res.json({ success:true, title:'Tendances <span>FR</span>', seedGame:null, categories:[] });
    }

    const recent = await steamGetRecentlyPlayed(steamid);
    const resolved = await steamResolveAppNames(recent.map(x=>x.appid));
    const seed = resolved[0]?.name || null;
    if(!seed){
      return res.json({ success:true, title:'Tendances <span>FR</span>', seedGame:null, categories:[] });
    }

    const top = await twitchAPI('games/top?first=100');
    const pool = (top.data||[]).map(g=>({
      id: g.id,
      name: g.name,
      box_art_url: (g.box_art_url||'').replace('{width}','285').replace('{height}','380')
    }));

    const scored = pool.map(c=>{
      const sim = jaccard(seed, c.name);
      const compat = Math.max(65, Math.min(99, Math.round(65 + sim*34)));
      return { ...c, compat, _sim: sim };
    }).sort((a,b)=> b._sim - a._sim);

    const title = `Parce que tu as aim\u00E9 <span>${sanitizeText(seed,40)}</span>`;
    return res.json({ success:true, title, seedGame: seed, categories: scored.slice(0, 56) });
  }catch(e){
    return res.status(500).json({success:false,error:e.message});
  }
});

// POST /api/search/intent  { text: "comme Zomboid mais plus de craft et moins de stress" }
app.post('/api/search/intent', async (req,res)=>{
  try{
    const text = String(req.body?.text || '').trim();
    if(!text) return res.json({success:true, categories:[]});

    const low = text.toLowerCase();

    // Heuristic NLP (no external LLM required): turns a sentence into a curated set of games.
    // Goal: make queries like "comme Zomboid mais plus de craft et moins de stress" actually work.

    // 1) Extract base game after "comme" (optional)
    let base = '';
    const mm = low.match(/\bcomme\s+([^,.;]+)/i);
    if(mm) base = mm[1].split(' mais ')[0].trim();

    // 2) Detect intent signals
    const wantsCraft = /\bcraft\b|artisan|artisanat|construction|build|builder|base\b|b\u00e2tir/i.test(low);
    const wantsSurvival = /survie|survival|zombie|hardcore/i.test(low);
    const wantsCoop = /coop|co-op|multijoueur|team|groupe/i.test(low);
    const wantsRogue = /rogue|roguelite|roguelike/i.test(low);

    const lessStress = /(moins|pas)\s+(de\s+)?stress|chill|relax|calme|zen|tranquille/i.test(low);
    const moreStress = /plus\s+(de\s+)?stress|tryhard|sueur/i.test(low);
    const wantsMoreCraft = /plus\s+(de\s+)?craft|plus\s+(de\s+)?construction|plus\s+(de\s+)?b\u00e2timent/i.test(low);

    // 3) Curated KB (kept small; reliable)
    const KB = {
      base_zomboid: [
        'Project Zomboid', '7 Days to Die', 'DayZ', 'State of Decay 2', 'Dying Light', 'Unturned'
      ],
      craft: [
        'Minecraft', 'Valheim', 'Terraria', 'Raft', 'The Forest', 'Sons of the Forest', 'Subnautica', 'No Man\'s Sky', 'Astroneer'
      ],
      chill: [
        'Stardew Valley', 'Slime Rancher', 'Spiritfarer', 'No Man\'s Sky', 'Astroneer', 'Terraria', 'Minecraft'
      ],
      coop: [
        'Valheim', 'Raft', 'The Forest', 'Sons of the Forest', 'Deep Rock Galactic', 'Lethal Company'
      ],
      rogue: [
        'Hades', 'Dead Cells', 'The Binding of Isaac: Repentance', 'Risk of Rain 2'
      ]
    };

    const wants = new Set();

    // Base-driven expansion
    if(base){
      if(/zomboid/.test(base)) KB.base_zomboid.forEach(x=>wants.add(x));
      else wants.add(base);
    }

    // Intent-driven expansion
    if(wantsCraft || wantsMoreCraft) KB.craft.forEach(x=>wants.add(x));
    if(lessStress) KB.chill.forEach(x=>wants.add(x));
    if(wantsCoop) KB.coop.forEach(x=>wants.add(x));
    if(wantsRogue) KB.rogue.forEach(x=>wants.add(x));

    // If user asked for "moins de stress", avoid very stressful picks (keep it simple)
    const STRESSY = new Set(['Rust', 'Escape from Tarkov', 'Dead by Daylight', 'Call of Duty: Warzone']);

    // 4) Resolve these names to Twitch categories (exact-ish)
    const byId = new Map();
    const picks = Array.from(wants).filter(Boolean).slice(0, 18);
    for(const name of picks){
      try{
        const d = await twitchAPI(`search/categories?query=${encodeURIComponent(name)}&first=5`);
        const arr = Array.isArray(d.data) ? d.data : [];
        if(!arr.length) continue;
        // prefer exact match
        let g = arr.find(x => String(x.name||'').toLowerCase() === String(name).toLowerCase()) || arr[0];
        if(!g?.id) continue;
        if(STRESSY.has(g.name) && lessStress) continue;

        const compatBase = base ? jaccard(base, g.name) : 0.35;
        let compat = 68 + compatBase * 28;
        if(wantsCraft || wantsMoreCraft) compat += 3;
        if(lessStress) compat += 2;
        if(wantsCoop) compat += 1;
        if(moreStress) compat -= 2;
        compat = Math.max(60, Math.min(99, Math.round(compat)));

        byId.set(g.id, {
          id: g.id,
          name: g.name,
          box_art_url: (g.box_art_url||'').replace('{width}','285').replace('{height}','380'),
          compat
        });
      }catch(_){ }
    }

    // Fallback: if nothing resolved, fallback to Twitch search on the whole sentence
    if(!byId.size){
      try{
        const d = await twitchAPI(`search/categories?query=${encodeURIComponent(base || text)}&first=50`);
        for(const g of (d.data||[])){
          if(!g?.id) continue;
          if(byId.has(g.id)) continue;
          byId.set(g.id, {
            id: g.id,
            name: g.name,
            box_art_url: (g.box_art_url||'').replace('{width}','285').replace('{height}','380')
          });
        }
      }catch(_){ }
    }

    return res.json({ success:true, categories: Array.from(byId.values()).slice(0,120) });
  }catch(e){
    return res.status(500).json({success:false,error:e.message});
  }
});


// YouTube trailer search (server-side) \u2014 for TwitFlix trailers carousel
// Front can call: GET /api/youtube/trailer?q=GAME_NAME

app.get('/api/youtube/health', async (req,res)=>{
  try{
    const hasKey = !!process.env.YOUTUBE_API_KEY;
    if(!hasKey) return res.json({ ok:true, hasKey:false });

    const testQ = String(req.query.q || 'Minecraft').trim();
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=1&q=${encodeURIComponent(testQ)}&key=${encodeURIComponent(process.env.YOUTUBE_API_KEY)}`;
    const r = await fetchWithTimeout(url, {}, 5500).catch(e=>null);
    if(!r) return res.json({ ok:false, hasKey:true, fetch:false });

    const status = r.status;
    const txt = await r.text().catch(()=> '');
    let parsed = null;
    try{ parsed = JSON.parse(txt); }catch(_){ parsed = null; }

    const reason = parsed?.error?.errors?.[0]?.reason || parsed?.error?.message || null;
    return res.json({ ok: r.ok, hasKey:true, status, reason });
  }catch(e){
    return res.json({ ok:false, error:e.message });
  }
});

// Public YouTube playlist items (no API key) via Atom feed
// Front can call: GET /api/youtube/playlist?listId=PLAYLIST_ID
app.get('/api/youtube/playlist', heavyLimiter, async (req, res) => {
  try{
    let listId0 = String(req.query.listId || '').trim();
    if(!listId0) return res.status(400).json({ success:false, error:'listId manquant' });

    // Accept full YouTube URLs too (extract ?list=...)
    try{
      const m = listId0.match(/[?&]list=([^&#]+)/i);
      if(m && m[1]) listId0 = decodeURIComponent(m[1]);
    }catch(_e){ /* ignore */ }

    // Basic allow-listing: playlist ids are usually 16-34 chars of [A-Za-z0-9_-]
    const listId = listId0.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    if(!listId) return res.status(400).json({ success:false, error:'listId invalide' });

    // YouTube RSS can return 403/empty feeds in some hosting environments unless we send browser-like headers.
    const ytHeaders = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      'accept': 'application/xml,text/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'fr-FR,fr;q=0.9,en;q=0.8',
      'referer': 'https://www.youtube.com/',
    };

    const feedUrl1 = `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(listId)}`;
    const feedUrl2 = `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(listId)}&hl=fr&gl=FR`;

    async function tryFeed(url){
      const r = await fetchWithTimeout(url, { headers: ytHeaders }, 7500).catch(()=>null);
      if(!r || !r.ok) return { ok:false, status: r?.status || 0, text:'' };
      const text = await r.text().catch(()=> '');
      return { ok:true, status: r.status, text };
    }

    let fr = await tryFeed(feedUrl1);
    if(!fr.ok || !fr.text || !fr.text.includes('<entry')){
      const fr2 = await tryFeed(feedUrl2);
      if(fr2.ok) fr = fr2;
    }

    // If Atom feed fetch fails, we still try a best-effort HTML scrape.
    let xml = '';
    if(fr.ok) xml = fr.text || '';

    // Minimal parsing (enough for YT Atom feeds)
    // Entries contain: <entry> ... <yt:videoId>...</yt:videoId> <title>...</title> <media:thumbnail url="..." />
    const entries = xml ? xml.split('<entry>').slice(1) : [];
    const items = [];
    for(const chunk0 of entries){
      const chunk = chunk0.split('</entry>')[0] || chunk0;

      const vid = (chunk.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1]
        || (chunk.match(/watch\?v=([a-zA-Z0-9_-]{6,})/) || [])[1];
      if(!vid) continue;

      let title = (chunk.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
      // strip common xml entities
      title = title
        .replace(/<!\[CDATA\[|\]\]>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .trim();

      const thumb = (chunk.match(/<media:thumbnail[^>]+url="([^"]+)"/) || [])[1] || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
      items.push({ videoId: vid, title, thumb });
      if(items.length >= 120) break;
    }

    // Fallback: scrape playlist page to recover videoIds when the Atom feed is blocked/empty.
    if(!items.length){
      const pageUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`;
      const pr = await fetchWithTimeout(pageUrl, { headers: ytHeaders, redirect: 'follow' }, 9000).catch(()=>null);
      if(pr && pr.ok){
        const html = await pr.text().catch(()=> '');
        const seen = new Set();
        const re = /\"videoId\":\"([a-zA-Z0-9_-]{11})\"/g;
        let m;
        while((m = re.exec(html)) && items.length < 120){
          const vid = m[1];
          if(seen.has(vid)) continue;
          seen.add(vid);
          items.push({
            videoId: vid,
            title: vid,
            url: `https://www.youtube.com/watch?v=${vid}&list=${listId}`,
            thumb: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`
          });
        }
      }
    }

    if(!items.length && !fr.ok){
      return res.status(502).json({ success:false, error:'fetch_failed', status: fr.status || 0 });
    }


    // If we have a YouTube Data API key, filter out non-embeddable videos to prevent "Erreur 153".
    // This keeps playback inside the app (iframe) for all returned items.
    const YT_KEY = String(process.env.YOUTUBE_API_KEY || '').trim();
    if(YT_KEY && items.length){
      async function ytVideosStatus(ids){
        const out = new Map();
        const chunks = [];
        for(let i=0;i<ids.length;i+=50) chunks.push(ids.slice(i,i+50));
        for(const c of chunks){
          const url = `https://www.googleapis.com/youtube/v3/videos?part=status,snippet,contentDetails&id=${encodeURIComponent(c.join(','))}&key=${encodeURIComponent(YT_KEY)}`;
          const r = await fetchWithTimeout(url, { headers: { 'accept':'application/json' } }, 8000).catch(()=>null);
          if(!r || !r.ok) continue;
          const j = await r.json().catch(()=>null);
          const arr = j && Array.isArray(j.items) ? j.items : [];
          for(const it of arr){
            const vid = it?.id;
            const emb0 = !!it?.status?.embeddable;
            const privacy = String(it?.status?.privacyStatus || '').toLowerCase();
            const upload = String(it?.status?.uploadStatus || '').toLowerCase();
            const blocked = (it?.contentDetails?.regionRestriction?.blocked || []);
            const blockedFR = Array.isArray(blocked) && blocked.includes('FR');
            const emb = !!emb0 && (privacy ? privacy === 'public' : true) && (upload ? upload === 'processed' : true) && !blockedFR;
            const t = it?.snippet?.title || '';
            const th = it?.snippet?.thumbnails?.high?.url || it?.snippet?.thumbnails?.medium?.url || it?.snippet?.thumbnails?.default?.url || '';
            if(vid) out.set(String(vid), { embeddable: emb, title: t, thumb: th, blockedFR });
          }
        }
        return out;
      }

      async function ytFindEmbeddableReplacement(query){
        const q = String(query||'').trim();
        if(!q) return null;
        const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=1&videoEmbeddable=true&safeSearch=none&q=${encodeURIComponent(q)}&key=${encodeURIComponent(YT_KEY)}`;
        const r = await fetchWithTimeout(url, { headers: { 'accept':'application/json' } }, 8000).catch(()=>null);
        if(!r || !r.ok) return null;
        const j = await r.json().catch(()=>null);
        const it = j?.items?.[0];
        const vid = it?.id?.videoId;
        const t = it?.snippet?.title || '';
        const th = it?.snippet?.thumbnails?.high?.url || it?.snippet?.thumbnails?.medium?.url || it?.snippet?.thumbnails?.default?.url || '';
        return vid ? { videoId: String(vid), title: t, thumb: th } : null;
      }

      const ids = items.map(x=>String(x.videoId||'')).filter(Boolean);
      const st = await ytVideosStatus(ids);

      // Update titles/thumbs when available + mark embeddable
      for(const it of items){
        const s = st.get(String(it.videoId||''));
        if(s){
          it.embeddable = !!s.embeddable;
          if(s.title) it.title = s.title;
          if(s.thumb) it.thumb = s.thumb;
        }else{
          it.embeddable = false; // unknown: safer to avoid embed errors (153)
        }
        it.openUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(it.videoId)}&list=${encodeURIComponent(listId)}`;
      }

      // Try to replace non-embeddable items (limited to avoid quota spikes)
      let replaced = 0;
      for(const it of items){
        if(it.embeddable) continue;
        if(replaced >= 20) break;
        const rep = await ytFindEmbeddableReplacement(it.title);
        if(rep){
          it.videoId = rep.videoId;
          it.title = rep.title || it.title;
          it.thumb = rep.thumb || it.thumb;
          it.embeddable = true;
          it.replaced = true;
          it.openUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(it.videoId)}&list=${encodeURIComponent(listId)}`;
          replaced++;
        }
      }

      // Finally, remove items that are still not embeddable (prevents 153)
      const filtered = items.filter(x=>x.embeddable);
      // If filtering would empty the playlist, fall back to original list (better than nothing)
      if(filtered.length >= 3) {
        items.length = 0;
        for(const x of filtered) items.push(x);
      }
    }else{
      // Always include openUrl for the client
      for(const it of items){
        it.openUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(it.videoId)}&list=${encodeURIComponent(listId)}`;
        it.embeddable = true;
      }
    }

    return res.json({ success:true, listId, items });
  }catch(e){
    return res.status(500).json({ success:false, error:e.message });
  }
});


// -------- Steam trailer resolver (MP4) --------
// Uses public Steam Store endpoints (no key) to retrieve an embeddable MP4 trailer.
async function steamFindTrailerMp4(gameName, lang){
  const term = String(gameName || '').trim();
  if(!term) return null;

  const cc = (String(lang||'fr').toLowerCase()==='fr') ? 'FR' : 'US';
  const l  = (String(lang||'fr').toLowerCase()==='fr') ? 'french' : 'english';

  // storesearch: pick best match (category1=998 => games)
  const searchUrl = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=${encodeURIComponent(l)}&cc=${encodeURIComponent(cc)}&category1=998&infinite=0`;
  const sr = await fetchWithTimeout(searchUrl, { headers: { 'accept':'application/json' } }, 5500).catch(()=>null);
  if(!sr || !sr.ok) return null;
  const sj = await sr.json().catch(()=>null);
  const items = Array.isArray(sj?.items) ? sj.items : [];
  const pick = items.find(x=>x && x.id) || null;
  const appid = pick ? String(pick.id).trim() : '';
  if(!appid) return null;

  // appdetails: extract first trailer mp4 (prefer max quality)
  const detUrl = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appid)}&l=${encodeURIComponent(l)}&cc=${encodeURIComponent(cc)}`;
  const dr = await fetchWithTimeout(detUrl, { headers: { 'accept':'application/json' } }, 6500).catch(()=>null);
  if(!dr || !dr.ok) return null;
  const dj = await dr.json().catch(()=>null);
  const d = dj && dj[appid] && dj[appid].success ? dj[appid].data : null;
  const movies = Array.isArray(d?.movies) ? d.movies : [];
  const m = movies.find(x=>x && x.mp4) || null;
  if(!m) return null;

  // Note: Steam's trailer map sometimes uses numeric keys like "480" / "160".
  // Dot access would be a syntax error (e.g. m.mp4.480), so use bracket access.
  const mp4 = m?.mp4?.max || m?.mp4?.hd || m?.mp4?.['480'] || m?.mp4?.['160'] || '';
  if(!mp4) return null;

  const poster = m?.thumbnail || d?.header_image || '';
  return {
    appid,
    mp4: String(mp4),
    poster: poster ? String(poster) : '',
    title: String(d?.name || term),
    provider: 'steam'
  };
}

app.get('/api/youtube/trailer', heavyLimiter, async (req, res) => {
  const q0 = String(req.query.q || '').trim();
  const type = String(req.query.type || 'game'); // game|movie
  const lang = String(req.query.lang || 'fr');
  const debug = String(req.query.debug || '') === '1';
  if (!q0) return res.status(400).json({ success:false, error:'q manquant' });

  const q = sanitizeText(q0, 160);
  const key = (type + '|' + q).toLowerCase();

  const cached = YT_TRAILER_CACHE.get(key);
  if (cached && (Date.now() - cached.ts) < YT_CACHE_TTL_MS) {
    return res.json({ success:true, ...cached.data, cached:true });
  }

  const queries = (() => {
    const base = q;
    if (type === 'movie') {
      return [
        `${base} bande annonce officielle`,
        `${base} bande-annonce officielle`,
        `${base} trailer officiel`,
        `${base} official trailer`
      ];
    }
    // game
    return [
      `${base} trailer officiel`,
      `${base} bande annonce officielle`,
      `${base} bande-annonce officielle`,
      `${base} gameplay trailer`,
      `${base} official trailer`,
      `${base} cinematic trailer`,
      `${base} launch trailer`,
      `${base} trailer`
    ];
  })();

  
// -------- Steam MP4 first (most reliable, avoids YouTube embed errors like 153) --------
if (type === 'game') {
  try{
    const steam = await steamFindTrailerMp4(q, lang);
    if (steam && steam.mp4){
      const data = { mp4: steam.mp4, poster: steam.poster || '', title: steam.title || q };
      YT_TRAILER_CACHE.set(key, { ts: Date.now(), data });
      return res.json({ success:true, ...data, provider: 'steam' });
    }
  }catch(_e){}
}

// -------- YouTube Data API (if key works) --------
  async function ytApiSearch(query){
    if (!YOUTUBE_API_KEY) return { ok:false, reason:'missing_key' };
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=6&safeSearch=moderate&relevanceLanguage=${encodeURIComponent(lang === 'fr' ? 'fr' : 'en')}&regionCode=${encodeURIComponent(lang === 'fr' ? 'FR' : 'US')}&q=${encodeURIComponent(query)}&key=${encodeURIComponent(YOUTUBE_API_KEY)}`;
    const r = await fetchWithTimeout(url, {}, 5500).catch((e)=>({ ok:false, _err:e }));
    if (!r || r.ok === false) {
      return { ok:false, reason:'fetch_failed', err: r?._err?.message };
    }
    const status = r.status || 0;
    const text = await r.text().catch(()=> '');
    let data = null;
    try { data = JSON.parse(text || '{}'); } catch(_) { data = null; }
    if (!r.ok) {
      const reason = data?.error?.errors?.[0]?.reason || data?.error?.message || 'youtube_api_error';
      return { ok:false, reason, status, raw: debug ? text?.slice(0,400) : undefined };
    }
    const items = Array.isArray(data?.items) ? data.items : [];
    const pick = items.find(x => x?.id?.videoId) || null;
    if (!pick) return { ok:false, reason:'no_result' };

    return {
      ok:true,
      data: {
        videoId: pick.id.videoId,
        title: pick.snippet?.title || '',
        channelTitle: pick.snippet?.channelTitle || '',
        publishedAt: pick.snippet?.publishedAt || ''
      }
    };
  }

  // -------- Fallback: Invidious public instances --------
  const INVIDIOUS = [
    "https://yewtu.be",
    "https://inv.nadeko.net",
    "https://invidious.fdn.fr",
    "https://invidious.nerdvpn.de"
  ];

  async function invSearch(inst, query){
    const url = `${inst}/api/v1/search?q=${encodeURIComponent(query)}&type=video&sort_by=relevance`;
    const r = await fetchWithTimeout(url, { headers: { 'accept':'application/json' } }, 4500).catch(()=>null);
    if(!r || !r.ok) return null;
    const j = await r.json().catch(()=>null);
    if(!Array.isArray(j)) return null;
    const it = j.find(x => x && x.videoId && String(x.videoId).length === 11) || null;
    if(!it) return null;
    return {
      videoId: it.videoId,
      title: it.title || '',
      channelTitle: it.author || '',
      publishedAt: it.published || ''
    };
  }

  try {
    // 1) Try YouTube API with multiple query variants
    let lastApiErr = null;
    for (const qq of queries) {
      const r = await ytApiSearch(qq);
      if (r.ok) {
        YT_TRAILER_CACHE.set(key, { ts: Date.now(), data: r.data });
        return res.json({ success:true, ...r.data, provider:'youtube_api' });
      }
      lastApiErr = r;
      // If key missing, don't keep trying API
      if (r.reason === 'missing_key') break;
    }

    // 2) Fallback to Invidious when API fails (quota/restricted/etc.)
    const shuffled = [...INVIDIOUS].sort(()=>Math.random()-0.5);
    for (const inst of shuffled) {
      for (const qq of queries) {
        const out = await invSearch(inst, qq);
        if (out) {
          YT_TRAILER_CACHE.set(key, { ts: Date.now(), data: out });
          return res.json({ success:true, ...out, provider:'invidious' });
        }
      }
    }

    // no result
    return res.json({ success:false, error:'no_result', details: debug ? lastApiErr : undefined });
  } catch (e) {
    return res.status(500).json({ success:false, error:e.message });
  }
});



app.post('/api/stream/by_category', async (req, res) => {
  const gameId = String(req.body?.game_id || '');
  if (!gameId) return res.status(400).json({ success: false, error: 'game_id manquant' });

  try {
    // 100 streams max, FR ou global
    let sRes = await twitchAPI(`streams?game_id=${gameId}&language=fr&first=100`);
    let streams = sRes.data || [];

    if (streams.length < 5) {
      const gRes = await twitchAPI(`streams?game_id=${gameId}&first=100`);
      streams = [...streams, ...(gRes.data || [])];
    }

    // Filtre < 100 viewers
    const candidates = streams.filter(s => (s.viewer_count || 0) <= 100);

    if (candidates.length === 0) {
      // Fallback
      streams.sort((a, b) => (a.viewer_count || 0) - (b.viewer_count || 0));
      if (streams.length > 0) candidates.push(streams[0]);
    }

    if (candidates.length === 0) {
      return res.json({ success: false, message: 'Aucun stream trouv\u00E9 dans cette cat\u00E9gorie.' });
    }

    const randomStream = candidates[Math.floor(Math.random() * candidates.length)];
    
    return res.json({ 
      success: true, 
      channel: randomStream.user_login,
      game_name: randomStream.game_name
    });

  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// =========================================================
// 5. STREAMS FOLLOWED + ROTATION + BOOST
// =========================================================
app.get('/followed_streams', async (req, res) => {
  const u = req.session?.twitchUser;
  if (!u || (u.expiry && u.expiry <= Date.now())) {
    if (req.session) req.session.twitchUser = null;
    return res.status(401).json({ success: false });
  }

  try {
    const data = await twitchAPI(
      `streams/followed?user_id=${u.id}`,
      u.access_token
    );

    return res.json({
      success: true,
      streams: (data.data || []).map(s => ({
        user_id: s.user_id,
        user_name: s.user_name,
        user_login: s.user_login,
        game_name: s.game_name,
        title: s.title,
        viewer_count: s.viewer_count,
        started_at: s.started_at,
        thumbnail_url: s.thumbnail_url
      }))
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

async function refreshGlobalStreamList() {
  const now = Date.now();
  const rot = CACHE.globalStreamRotation;

  if (now - rot.lastFetchTime < rot.fetchCooldown && rot.streams.length > 0) return;

  try {
    const data = await twitchAPI(`streams?language=fr&first=100`);
    let suitable = (data.data || []).filter(s => (s.viewer_count || 0) <= 100);

    if (suitable.length === 0) suitable = (data.data || []).slice(-10);

    if (suitable.length > 0) {
      rot.streams = suitable.sort(() => 0.5 - Math.random()).map(s => ({
        channel: s.user_login,
        viewers: s.viewer_count
      }));
      rot.currentIndex = 0;
      rot.lastFetchTime = now;
    }
  } catch (e) {
    console.error("Erreur refresh streams:", e.message);
  }
}

app.get('/get_default_stream', async (req, res) => {
  const now = Date.now();
  let boost = null;

  try {
    boost = await resolveActiveBoost(now);
  } catch (e) {
    if (CACHE.boostedStream && CACHE.boostedStream.endTime > now) {
      boost = CACHE.boostedStream;
    }
  }

  if (boost) {
    return res.json({
      success: true,
      channel: boost.channel,
      mode: 'BOOST',
      startTime: Number(boost.startTime || 0),
      endTime: Number(boost.endTime || 0),
      message: `⚡ BOOST ACTIF`
    });
  }

  await refreshGlobalStreamList();
  const rot = CACHE.globalStreamRotation;

  if (rot.streams.length === 0) {
    try{
      const d = await twitchAPI('streams?first=20&language=fr');
      const first = d?.data?.[0];
      if(first?.user_login){
        return res.json({ success: true, channel: first.user_login, mode: 'FALLBACK', viewers: first.viewer_count || 0 });
      }
    }catch(_){ }
    return res.json({ success: false, error: 'no_streams' });
  }

  return res.json({
    success: true,
    channel: rot.streams[rot.currentIndex].channel,
    mode: 'AUTO',
    viewers: rot.streams[rot.currentIndex].viewers,
    message: `\uD83D\uDC41\uFE0F AUTO`
  });
});

app.post('/cycle_stream', async (req, res) => {
  const { direction } = req.body;

  const activeBoost = await resolveActiveBoost(Date.now());
  if (activeBoost && activeBoost.endTime > Date.now()) {
    return res.json({ success: false, error:'boost_active', channel: activeBoost.channel, endTime: activeBoost.endTime });
  }

  await refreshGlobalStreamList();
  const rot = CACHE.globalStreamRotation;

  if (rot.streams.length === 0) return res.json({ success: false, error:'no_streams' });

  if (direction === 'next') rot.currentIndex = (rot.currentIndex + 1) % rot.streams.length;
  else rot.currentIndex = (rot.currentIndex - 1 + rot.streams.length) % rot.streams.length;

  return res.json({ success: true, channel: rot.streams[rot.currentIndex].channel });
});


const BOOST_DURATION_MS = 10 * 60 * 1000;
const BOOST_STATE_COLLECTION = '_system_state';
const BOOST_STATE_DOC_ID = 'global_boost';

function boostStateRef(){
  return db.collection(BOOST_STATE_COLLECTION).doc(BOOST_STATE_DOC_ID);
}

async function readBoostState(){
  if(!firestoreOk) return null;
  try{
    const snap = await boostStateRef().get();
    return snap.exists ? (snap.data() || {}) : null;
  }catch(_){
    return null;
  }
}

async function setBoostStateActive(docId, payload = {}){
  if(!firestoreOk) return;
  await boostStateRef().set({
    activeBoostId: docId || null,
    activeChannel: payload.channel || null,
    activeRequester: payload.requester || null,
    activeAvatar: payload.avatar || null,
    startTime: Number(payload.startTime || 0) || null,
    endTime: Number(payload.endTime || 0) || null,
    updatedAt: Date.now()
  }, { merge:true });
}

async function clearBoostState(){
  if(!firestoreOk) return;
  await boostStateRef().set({
    activeBoostId: null,
    activeChannel: null,
    activeRequester: null,
    activeAvatar: null,
    startTime: null,
    endTime: null,
    updatedAt: Date.now()
  }, { merge:true });
}

async function activateNextQueuedBoost(now = Date.now()) {
  if(!firestoreOk) return null;
  try{
    const queuedSnap = await db.collection('boosts')
      .where('status', '==', 'queued')
      .orderBy('createdAt', 'asc')
      .limit(1)
      .get();
    if(queuedSnap.empty) return null;
    const doc = queuedSnap.docs[0];
    const data = doc.data() || {};
    const startTime = now;
    const endTime = now + BOOST_DURATION_MS;
    await doc.ref.update({
      status: 'active',
      queued: false,
      startTime,
      endTime,
      promotedAt: now,
      updatedAt: now
    });
    const active = {
      id: doc.id,
      channel: String(data.channel || '').toLowerCase(),
      requester: data.requester || '',
      avatar: data.avatar || '',
      startTime,
      endTime
    };
    await setBoostStateActive(doc.id, active);
    CACHE.boostedStream = active;
    return active;
  }catch(e){
    console.error('activateNextQueuedBoost error:', e.message);
    return null;
  }
}

async function resolveActiveBoost(now = Date.now()) {
  if (!firestoreOk) {
    if (CACHE.boostedStream && CACHE.boostedStream.endTime > now) return CACHE.boostedStream;
    CACHE.boostedStream = null;
    return null;
  }

  try{
    const state = await readBoostState();
    const stateId = String(state?.activeBoostId || '').trim();
    const stateEnd = Number(state?.endTime || 0);
    if(stateId){
      const activeDoc = await db.collection('boosts').doc(stateId).get();
      if(activeDoc.exists){
        const data = activeDoc.data() || {};
        const effectiveEnd = Number(data.endTime || stateEnd || 0);
        if((data.status === 'active' || !data.status) && effectiveEnd > now){
          CACHE.boostedStream = {
            id: activeDoc.id,
            channel: String(data.channel || state?.activeChannel || '').toLowerCase(),
            endTime: effectiveEnd,
            startTime: Number(data.startTime || state?.startTime || 0),
            requester: data.requester || state?.activeRequester || '',
            avatar: data.avatar || state?.activeAvatar || ''
          };
          return CACHE.boostedStream;
        }
        await activeDoc.ref.set({ status:'done', queued:false, finishedAt: now, updatedAt: now }, { merge:true });
      }
      await clearBoostState();
    }

    const fallbackActive = await db.collection('boosts')
      .where('status', '==', 'active')
      .orderBy('endTime', 'desc')
      .limit(1)
      .get();
    if(!fallbackActive.empty){
      const doc = fallbackActive.docs[0];
      const data = doc.data() || {};
      const effectiveEnd = Number(data.endTime || 0);
      if(effectiveEnd > now){
        const active = {
          id: doc.id,
          channel: String(data.channel || '').toLowerCase(),
          endTime: effectiveEnd,
          startTime: Number(data.startTime || 0),
          requester: data.requester || '',
          avatar: data.avatar || ''
        };
        await setBoostStateActive(doc.id, active);
        CACHE.boostedStream = active;
        return active;
      }
      await doc.ref.set({ status:'done', queued:false, finishedAt: now, updatedAt: now }, { merge:true });
      await clearBoostState();
    }

    const promoted = await activateNextQueuedBoost(now);
    if(promoted) return promoted;
  }catch (e) {
    console.error('resolveActiveBoost error:', e.message);
  }

  CACHE.boostedStream = null;
  return null;
}

app.post('/stream_boost', async (req, res) => {
  const channel = String(req.body?.channel || '').trim().toLowerCase();
  if (!channel) return res.status(400).json({ success:false, error:'channel manquant' });

  const now = Date.now();
  const requester = String(req.session?.twitchUser?.login || req.session?.twitchUser?.display_name || 'Utilisateur');
  const avatar = String(req.session?.twitchUser?.profile_image_url || '');
  try {
    if(!firestoreOk){
      return res.status(500).json({ success:false, error:'Firestore indisponible' });
    }

    const result = await db.runTransaction(async (tx) => {
      const stateSnap = await tx.get(boostStateRef());
      const state = stateSnap.exists ? (stateSnap.data() || {}) : {};
      const activeId = String(state.activeBoostId || '').trim();
      const activeEnd = Number(state.endTime || 0);
      let activeChannel = String(state.activeChannel || '').trim().toLowerCase();

      if(activeId && activeEnd > now){
        const queuedRef = db.collection('boosts').doc();
        tx.set(queuedRef, {
          channel,
          requester,
          avatar,
          queued: true,
          status: 'queued',
          createdAt: now,
          requestedAt: now,
          updatedAt: now
        });
        return { queued:true, activeChannel, activeEndsAt: activeEnd };
      }

      if(activeId){
        const oldActiveRef = db.collection('boosts').doc(activeId);
        tx.set(oldActiveRef, { status:'done', queued:false, finishedAt: now, updatedAt: now }, { merge:true });
      }

      const activeRef = db.collection('boosts').doc();
      const endTime = now + BOOST_DURATION_MS;
      tx.set(activeRef, {
        channel,
        requester,
        avatar,
        queued: false,
        status: 'active',
        startTime: now,
        endTime,
        createdAt: now,
        updatedAt: now
      });
      tx.set(boostStateRef(), {
        activeBoostId: activeRef.id,
        activeChannel: channel,
        activeRequester: requester,
        activeAvatar: avatar,
        startTime: now,
        endTime,
        updatedAt: now
      }, { merge:true });
      return { queued:false, id: activeRef.id, channel, startTime: now, endTime };
    });

    if(result.queued){
      return res.json({
        success: true,
        queued:true,
        activeChannel: result.activeChannel || '',
        activeEndsAt: Number(result.activeEndsAt || 0),
        durationMs: BOOST_DURATION_MS,
        html_response: "<p style='color:#00f2ea;'>⏳ Boost déjà actif. Demande ajoutée à la file d’attente.</p>"
      });
    }

    CACHE.boostedStream = {
      id: result.id,
      channel: result.channel,
      endTime: result.endTime,
      startTime: result.startTime,
      requester,
      avatar
    };

    return res.json({
      success: true,
      queued:false,
      channel: result.channel,
      startTime: result.startTime,
      endTime: result.endTime,
      durationMs: BOOST_DURATION_MS,
      html_response: "<p style='color:green;'>✅ Boost activé pendant 10 minutes.</p>"
    });
  } catch (e) {
    console.error('stream_boost error:', e.message);
    return res.status(500).json({ success:false, error: "Erreur DB" });
  }
});

app.get('/boost_queue', async (req, res) => {
  try{
    if(!firestoreOk){ return res.json({ success:true, items: [] }); }
    await resolveActiveBoost(Date.now());
    const snap = await db.collection('boosts').where('status','==','queued').orderBy('createdAt','asc').limit(10).get();
    const items = snap.docs.map(d=>{
      const x = d.data() || {};
      return {
        channel: x.channel || '',
        requester: x.requester || x.user || 'Utilisateur',
        avatar: x.avatar || x.profile_image_url || '',
        status: x.status || 'queued'
      };
    }).filter(x => x.channel);
    return res.json({ success:true, items });
  }catch(e){
    return res.status(500).json({ success:false, error:e.message, items: [] });
  }
});


// =========================================================
// 6. STATS
// =========================================================
app.get('/api/stats/global', async (req, res) => {
  try {
    const data = await twitchAPI('streams?first=100');
    let v = 0;
    (data.data || []).forEach(s => v += (s.viewer_count || 0));

    const est = Math.floor(v * 3.8);
    const topGame = data.data?.[0]?.game_name || "N/A";

    const history = { live: { labels: [], values: [] } };

    try {
      const snaps = await db.collection('stats_history').orderBy('timestamp', 'desc').limit(12).get();
      if (!snaps.empty) {
        snaps.docs.reverse().forEach(d => {
          const stats = d.data();
          if (stats.timestamp) {
            const date = stats.timestamp.toDate();
            const timeStr = `${date.getHours()}h${date.getMinutes() < 10 ? '0' + date.getMinutes() : date.getMinutes()}`;
            history.live.labels.push(timeStr);
            history.live.values.push(stats.total_viewers);
          }
        });
      } else {
        history.live.labels = ["-1h", "Now"];
        history.live.values = [est * 0.9, est];
      }
    } catch (e) {
      console.error("Erreur stats history:", e.message);
    }

    res.json({
      success: true,
      total_viewers: est,
      total_channels: "98k+",
      top_game_name: topGame,
      history
    });
  } catch (e) {
    res.status(500).json({ success:false, error: e.message });
  }
});

app.get('/api/stats/top_games', async (req, res) => {
  try {
    const d = await twitchAPI('games/top?first=10');
    res.json({
      games: (d.data || []).map(g => ({
        name: g.name,
        box_art_url: g.box_art_url.replace('{width}', '52').replace('{height}', '72')
      }))
    });
  } catch (e) {
    res.status(500).json({ success:false, error: e.message });
  }
});

app.get('/api/stats/languages', async (req, res) => {
  try {
    const d = await twitchAPI('streams?first=100');
    const l = {};
    (d.data || []).forEach(s => l[s.language] = (l[s.language] || 0) + 1);

    const sorted = Object.keys(l)
      .map(k => ({ name: k.toUpperCase(), percent: l[k] }))
      .sort((a, b) => b.percent - a.percent)
      .slice(0, 5);

    res.json({ languages: sorted });
  } catch (e) {
    res.status(500).json({ success:false, error: e.message });
  }
});

// =========================================================
// 7. SCAN + CRITIQUE IA
// =========================================================
app.post('/scan_target', async (req, res) => {
  const query = String(req.body?.query || '').trim().toLowerCase();
  if (!query) return res.status(400).json({ success:false, error:'query manquant' });

  try {
    const uRes = await twitchAPI(`users?login=${encodeURIComponent(query)}`);
    if (uRes.data && uRes.data.length) {
      const u = uRes.data[0];

      let channelInfo = {};
      try {
        const cRes = await twitchAPI(`channels?broadcaster_id=${u.id}`);
        if (cRes.data && cRes.data.length) channelInfo = cRes.data[0];
      } catch (e) {}

      let streamInfo = null;
      try {
        const sRes = await twitchAPI(`streams?user_id=${u.id}`);
        if (sRes.data && sRes.data.length) streamInfo = sRes.data[0];
      } catch (e) {}

      const isLive = !!streamInfo;
      const createdDate = new Date(u.created_at).toLocaleDateString('fr-FR');

      const uData = {
        id: u.id,
        login: u.login,
        display_name: u.display_name,
        profile_image_url: u.profile_image_url,
        description: u.description || "Aucune bio.",
        created_at: createdDate,
        game_name: channelInfo.game_name || "Aucun jeu d\u00E9fini",
        title: channelInfo.title || "Aucun titre",
        tags: channelInfo.tags ? channelInfo.tags.slice(0, 3).join(', ') : "Aucun",
        language: channelInfo.broadcaster_language || "fr",
        view_count: u.view_count || 0,
        is_live: isLive,
        viewer_count: isLive ? streamInfo.viewer_count : 0
      };

      CACHE.lastScanData = { type: 'user', ...uData };
      return res.json({ success: true, type: 'user', user_data: uData });
    }

    const gRes = await twitchAPI(`search/categories?query=${encodeURIComponent(query)}&first=1`);
    if (gRes.data && gRes.data.length) {
      const g = gRes.data[0];
      const sRes = await twitchAPI(`streams?game_id=${g.id}&first=20`);
      const total = (sRes.data || []).reduce((a, b) => a + (b.viewer_count || 0), 0);

      const gData = {
        name: g.name,
        box_art_url: g.box_art_url.replace('{width}', '60').replace('{height}', '80'),
        total_viewers: total,
        ai_calculated_niche_score: total < 5000 ? 4.0 : 2.0
      };

      CACHE.lastScanData = { type: 'game', ...gData };
      return res.json({ success: true, type: 'game', game_data: gData });
    }

    return res.json({ success: false });
  } catch (e) {
    res.status(500).json({ success:false, error: e.message });
  }
});

app.post('/critique_ia', async (req, res) => {
  const type = String(req.body?.type || '').trim();
  const query = String(req.body?.query || '').trim();
  if (!query) return res.status(400).json({ success:false, html_response:"<p style='color:red;'>query requis</p>" });

  // Paid feature guard: Premium or credits
  const quota = await requireActionQuota(req, res, 'critique_ia');
  if (!quota) return;


  const prompt = type === 'niche'
    ? `Analyse critique du niche "${query}" sur Twitch. Saturation? Opportunit\u00E9s? R\u00E9ponds en HTML.`
    : `Donne-moi 5 id\u00E9es de clips viraux pour "${query}". R\u00E9ponds en HTML avec <ul><li>.`;

  res.json(await runGeminiAnalysis(prompt));
});

// =========================================================
// 8. RAID
// =========================================================
app.post('/start_raid', async (req, res) => {
  const game = String(req.body?.game || '').trim();
  const max_viewers = parseInt(req.body?.max_viewers || '100', 10);

  if (!game) return res.status(400).json({ success:false, error:'game manquant' });

  try {
    const gRes = await twitchAPI(`search/categories?query=${encodeURIComponent(game)}&first=1`);
    if (!gRes.data || !gRes.data.length) return res.json({ success: false });

    const sRes = await twitchAPI(`streams?game_id=${gRes.data[0].id}&first=100&language=fr`);

    const pool = (sRes.data || [])
      .filter(s => (s.viewer_count || 0) <= max_viewers);
    const target = pool[Math.floor(Math.random() * pool.length)];

    if (!target) return res.json({ success: false });

    const thumb = target.thumbnail_url.replace('{width}', '320').replace('{height}', '180');

    return res.json({
      success: true,
      target: {
        name: target.user_name,
        login: target.user_login,
        viewers: target.viewer_count,
        thumbnail_url: thumb,
        game: target.game_name
      }
    });
  } catch (e) {
    res.status(500).json({ success:false, error: e.message });
  }
});

// =========================================================
// 9. BEST TIME TOOL
// =========================================================
app.post('/analyze_schedule', async (req, res) => {
  const game = String(req.body?.game || '').trim();
  if (!game) {
    return res.status(400).json({ success: false, html_response: '<p style="color:red;">\u274C Nom du jeu manquant</p>' });
  }
  // Paid feature guard: Premium or credits
  const quota = await requireActionQuota(req, res, 'best_time');
  if (!quota) return;


  try {
    const gRes = await twitchAPI(`search/categories?query=${encodeURIComponent(game)}&first=1`);
    if (!gRes.data || gRes.data.length === 0) {
      return res.json({ success: false, html_response: `<p style="color:red;"><strong>\u274C Jeu "${game}" non trouv\u00E9 sur Twitch</strong></p>` });
    }

    const gameName = gRes.data[0].name;
    const gameId = gRes.data[0].id;

    const sRes = await twitchAPI(`streams?game_id=${gameId}&first=100&language=fr`);
    const totalViewers = (sRes.data || []).reduce((a, b) => a + (b.viewer_count || 0), 0);
    const channelCount = (sRes.data || []).length;
    const avgViewers = Math.round(totalViewers / (channelCount || 1));

    const prompt = `Tu es expert en optimisation streaming Twitch pour le jeu "${gameName}".

\uD83D\uDCCA DONN\u00C9ES ACTUELLES:
- Cha\u00EEnes en live: ${channelCount}
- Viewers totaux: ${totalViewers}
- Moyenne viewers/cha\u00EEne: ${avgViewers}

DEMANDE: Fournis EXACTEMENT en HTML pur (pas de markdown):
1) \u23F1\uFE0F Saturation actuelle (Faible/Moyenne/Haute) + 1 phrase
2) \uD83C\uDFAF 3 cr\u00E9neaux horaires PR\u00C9CIS (Jour + heure ex: Mercredi 14h-16h) avec justification
3) \uD83D\uDCC8 Score "niche profitability" de 1 \u00E0 10
4) \uD83D\uDCA1 1 conseil actionnable

HTML STRICT: <h4>, <ul>, <li>, <p>, <strong>.`;

    const aiResponse = await runGeminiAnalysis(prompt);

    return res.json({
      success: aiResponse.success !== false,
      html_response: aiResponse.html_response || '<p style="color:red;">\u274C Erreur IA</p>'
    });
  } catch (error) {
    console.error('\u274C Analyze schedule error:', error.message);
    return res.json({ success: false, html_response: `<p style="color:red;">\u274C Erreur: ${error.message}</p>` });
  }
});

// =========================================================
// 10. ALERTS
// =========================================================
async function saveAlert(channelId, dayKey, type, payload) {
  try {
    const ref = db.collection('alerts').doc(String(channelId)).collection('items').doc(`${dayKey}_${type}`);
    await ref.set({
      channel_id: String(channelId),
      day: dayKey,
      type,
      ...payload,
      created_at: admin.firestore.Timestamp.fromMillis(Date.now())
    }, { merge: true });
  } catch (e) {
    console.error("\u274C [ALERT] saveAlert:", e.message);
  }
}

async function generateAlertsForLogin(login, days=30) {
  try {
    const uRes = await twitchAPI(`users?login=${encodeURIComponent(login)}`);
    if (!uRes.data || !uRes.data.length) return { success:false, message:"introuvable" };
    const channelId = String(uRes.data[0].id);

    const rSeries = await fetchDailyStatsAny(channelId, days);
    const series = (rSeries.docs || []).slice().sort((a,b)=>String(a.day).localeCompare(String(b.day)));
    if (!series.length) return { success:false, message:"pas de daily_stats" };
    const first = series[0]?.avg_viewers || 0;
    const last = series[series.length-1]?.avg_viewers || 0;
    const growth_percent = first > 0 ? Math.round(((last-first)/first)*100) : (last>0?100:0);

    const avg = Math.round(series.reduce((a,x)=>a+(x.avg_viewers||0),0)/series.length);
    const peak = Math.max(...series.map(x=>x.peak_viewers||0));
    const minutes_live_est = Math.round(series.reduce((a,x)=>a+(x.minutes_live_est||0),0)/series.length);
    const hoursPerWeek = Math.round((minutes_live_est/60)/(days/7));

    const volatility = 0; // simplifi\u00E9
    const growth_score = computeGrowthScore({ avgViewers: avg, growthPct: growth_percent, volatility, hoursPerWeek });
    const dayKey = yyyy_mm_dd_from_ms(Date.now());

    if (growth_percent >= 25 && growth_score >= 60) {
      await saveAlert(channelId, dayKey, "acceleration", {
        title: "\uD83D\uDE80 Acc\u00E9l\u00E9ration d\u00E9tect\u00E9e",
        message: `Ta moyenne grimpe (+${growth_percent}%). Double down sur les formats qui performent.`,
        score: growth_score
      });
    }

    if (aiClient) {
      const prompt = `Tu es un coach Twitch. Propose 1 alerte courte et actionnable pour AUJOURD'HUI (FR) pour ${login}.
Donn\u00E9es: avg=${avg}, peak=${peak}, growth=${growth_percent}%, score=${growth_score}/100.
R\u00E9ponds en JSON strict: {"title":"...","message":"...","tag":"..."} (tag = growth|niche|schedule|content).`;
      const out = await runGeminiAnalysis(prompt);
      const raw = (out.html_response || "").trim();
      try {
        const jsonStart = raw.indexOf('{');
        const jsonEnd = raw.lastIndexOf('}');
        if (jsonStart >= 0 && jsonEnd > jsonStart) {
          const obj = JSON.parse(raw.slice(jsonStart, jsonEnd+1));
          if (obj?.title && obj?.message) {
            await saveAlert(channelId, dayKey, "ia", {
              title: obj.title,
              message: obj.message,
              tag: obj.tag || "growth",
              score: growth_score
            });
          }
        }
      } catch (_) {}
    }

    return { success:true, channel_id: channelId, growth_score, growth_percent, avg_viewers: avg, peak_viewers: peak };
  } catch (e) {
    return { success:false, error: e.message };
  }
}

app.get('/api/alerts/channel_by_login/:login', async (req, res) => {
  const login = String(req.params.login||'').trim().toLowerCase();
  const limit = clamp(parseInt(req.query.limit||'10',10), 1, 50);
  if (!login) return res.status(400).json({ success:false, error:"login manquant" });

  try {
    const uRes = await twitchAPI(`users?login=${encodeURIComponent(login)}`);
    if (!uRes.data || !uRes.data.length) return res.json({ success:false, error:"introuvable" });
    const channelId = String(uRes.data[0].id);

    const q = await db.collection('alerts').doc(channelId).collection('items')
      .orderBy('created_at','desc').limit(limit).get();

    const items = q.docs.map(d => d.data());
    return res.json({ success:true, channel_id: channelId, items });
  } catch (e) {
    return res.status(500).json({ success:false, error:e.message });
  }
});

app.post('/api/alerts/generate', async (req, res) => {
  const login = String(req.body?.login || '').trim().toLowerCase();
  const days = clamp(parseInt(req.body?.days || '30', 10), 1, 180);
  if (!login) return res.status(400).json({ success:false, error:"login manquant" });

  // Paid feature guard: Premium or credits
  const quota = await requireActionQuota(req, res, 'alerts_generate');
  if (!quota) return;
  const r = await generateAlertsForLogin(login, days);
  return res.json(r);
});

// =========================================================
// 11. GAME HOURS (heatmap)
// =========================================================
app.get('/api/games/hours', async (req, res) => {
  const gameId = String(req.query.game_id || '').trim();
  const days = clamp(parseInt(req.query.days || '7', 10), 1, 30);
  if (!gameId) return res.status(400).json({ success:false, error:"game_id requis" });

  try {
    const since = Date.now() - days*24*60*60*1000;
    const snaps = await db.collection('games').doc(gameId)
      .collection('hourly_stats').where('timestamp','>=', since).get();

    const hours = Array.from({length:24},(_,h)=>({ hour:h, total_viewers:0, channels: new Set(), samples:0 }));
    snaps.forEach(d => {
      const x = d.data();
      const ts = x.timestamp || 0;
      const h = new Date(ts).getUTCHours();
      const viewers = x.viewers || 0;
      hours[h].total_viewers += viewers;
      if (x.channel_id) hours[h].channels.add(String(x.channel_id));
      hours[h].samples += 1;
    });

    const out = hours.map(o => {
      const ch = o.channels.size;
      const avgPerChan = ch ? Math.round(o.total_viewers / ch) : 0;
      const saturation = ch ? Math.min(100, Math.round((ch / Math.max(1, avgPerChan)) * 35)) : 0;
      const discoverability = avgPerChan ? Math.min(100, Math.round((avgPerChan / (avgPerChan + ch)) * 200)) : 0;
      return {
        hour: o.hour,
        channels: ch,
        total_viewers: o.total_viewers,
        avg_viewers_per_channel: avgPerChan,
        saturation_score: saturation,
        discoverability_score: discoverability
      };
    });

    const best = [...out].sort((a,b)=> (b.discoverability_score - a.discoverability_score) || (b.total_viewers - a.total_viewers))[0];

    return res.json({ success:true, game_id: gameId, days, hours: out, best });
  } catch (e) {
    return res.status(500).json({ success:false, error:e.message });
  }
});

// =========================================================
// 12. ANALYTICS PRO
// =========================================================
app.get('/api/analytics/channel_by_login/:login', async (req, res) => {
  const login = String(req.params.login || '').trim().toLowerCase();
  const days = clamp(parseInt(req.query.days || '30', 10), 1, 90);
  if (!login) return res.status(400).json({ success:false, error:'login manquant' });

  try {
    const uRes = await twitchAPI(`users?login=${encodeURIComponent(login)}`);
    if (!uRes.data || !uRes.data.length) return res.json({ success:false, error:'introuvable' });
    const channelId = String(uRes.data[0].id);

    const rSeries = await fetchDailyStatsAny(channelId, days);
    const rows = rSeries.docs || [];
    if (!rows.length) {
      return res.json({
        success:false,
        channel_id: channelId,
        message:"Pas assez de donn\u00E9es daily_stats (laisse tourner le cron quelques minutes/heures)."
      });
    }
    const labels = rows.map(r => r.day?.slice(5) || '\u2014'); // MM-DD
    const values = rows.map(r => Number(r.avg_viewers || 0));

    const avg = Math.round(values.reduce((a,b)=>a+b,0) / (values.length || 1));
    const peak = Math.max(...rows.map(r => Number(r.peak_viewers || 0)));

    const first = values[0] || 0;
    const last = values[values.length-1] || 0;
    const growth = first > 0 ? Math.round(((last - first) / first) * 100) : (last>0?100:0);

    const mean = avg;
    const variance = values.reduce((a, v) => a + Math.pow(v - mean, 2), 0) / (values.length || 1);
    const volatility = Math.round(Math.sqrt(variance));

    const totalMinutes = rows.reduce((a,r)=>a + Number(r.minutes_live_est || 0), 0);
    const hoursPerWeek = Math.round((totalMinutes / 60) / (Math.max(1, rows.length) / 7));

    const growth_score = computeGrowthScore({ avgViewers: avg, growthPct: growth, volatility, hoursPerWeek });

    return res.json({
      success:true,
      channel_id: channelId,
      days,
      kpis: {
        avg_viewers: avg,
        peak_viewers: peak,
        growth_percent: growth,
        volatility,
        hours_per_week_est: hoursPerWeek,
        days: rows.length,
        growth_score
      },
      series: { labels, values }
    });
  } catch (e) {
    return res.status(500).json({ success:false, error:e.message });
  }
});

// Simulation & IA reco
app.get('/api/simulate/growth', async (req, res) => {
  const channelId = String(req.query.channel_id || '').trim();
  const hoursPerWeek = clamp(parseFloat(req.query.hours_per_week || '0'), 0, 80);
  const days = clamp(parseInt(req.query.days || '30', 10), 7, 90);

  if (!channelId || !hoursPerWeek) return res.status(400).json({ success:false, error:'channel_id et hours_per_week requis' });

  try {
    const snaps = await db.collection('channels').doc(channelId)
      .collection('daily_stats')
      .orderBy('day', 'desc')
      .limit(days)
      .get();

    if (snaps.empty) return res.json({ success:false, message:'Pas assez de donn\u00E9es daily_stats.' });

    const series = snaps.docs.map(d => d.data()).reverse();
    const avg = Math.round(series.reduce((a, x) => a + (x.avg_viewers || 0), 0) / series.length);

    const totalMinutes = series.reduce((a, x) => a + (x.minutes_live_est || 0), 0);
    const curHoursPerWeek = Math.max(1, (totalMinutes / 60) / (series.length / 7));

    const ratio = hoursPerWeek / curHoursPerWeek;
    const k = 0.22;
    const expectedMultiplier = clamp(1 + k * Math.log(ratio), 0.6, 1.8);

    const expectedAvg = Math.round(avg * expectedMultiplier);

    return res.json({
      success:true,
      current:{ avg_viewers: avg, hours_per_week_est: Math.round(curHoursPerWeek * 10) / 10 },
      target:{ hours_per_week: hoursPerWeek, expected_avg_viewers: expectedAvg, expected_change_percent: Math.round((expectedMultiplier - 1) * 100) }
    });
  } catch (e) {
    return res.status(500).json({ success:false, error:e.message });
  }
});

app.get('/api/ai/reco', async (req, res) => {
  const login = String(req.query.login || '').trim().toLowerCase();
  const days = clamp(parseInt(req.query.days || '30', 10), 7, 90);
  if (!login) return res.status(400).json({ success:false, html_response:"<p style='color:red;'>login requis</p>" });

  // Paid feature guard: Premium or credits
  const quota = await requireActionQuota(req, res, 'ai_reco');
  if (!quota) return;

  try {
    const a = await fetch(`http://localhost:${PORT}/api/analytics/channel_by_login/${encodeURIComponent(login)}?days=${days}`).then(r=>r.json());
    if (!a.success) return res.json({ success:false, html_response:"<p style='color:red;'>Pas assez de data.</p>" });

    const k = a.kpis || {};
    const prompt = `Tu es un coach Twitch DATA-DRIVEN.
R\u00E9ponds UNIQUEMENT en HTML (<h4>, <ul>, <li>, <p>, <strong>).

KPIs:
- avg_viewers: ${k.avg_viewers}
- peak_viewers: ${k.peak_viewers}
- growth_percent: ${k.growth_percent}%
- volatility: ${k.volatility}
- hours_per_week_est: ${k.hours_per_week_est}
- growth_score: ${k.growth_score}/100

Donne 5 recommandations concr\u00E8tes + 3 exp\u00E9riences \u00E0 tester.`;

    const ai = await runGeminiAnalysis(prompt);
    return res.json(ai);
  } catch (e) {
    return res.status(500).json({ success:false, html_response:`<p style="color:red;">${e.message}</p>` });
  }
});

// =========================================================
// 13. CO-STREAM
// =========================================================
app.get('/api/costream/best', async (req, res) => {
  const login = String(req.query.login || '').trim().toLowerCase();
  const days = clamp(parseInt(req.query.days || '14', 10), 1, 60);
  if (!login) return res.status(400).json({ success:false, message:'login manquant' });

  try {
    const uRes = await twitchAPI(`users?login=${encodeURIComponent(login)}`);
    if (!uRes.data || !uRes.data.length) return res.json({ success:false, message:'Cha\u00EEne introuvable' });
    const me = uRes.data[0];

    let myStream = null;
    try {
      const sRes = await twitchAPI(`streams?user_id=${me.id}`);
      if (sRes.data && sRes.data.length) myStream = sRes.data[0];
    } catch (e) {}

    let gameId = myStream?.game_id || null;
    let gameName = myStream?.game_name || null;
    let myViewers = myStream?.viewer_count ?? null;

    if (!gameId) {
      try {
        const metaSnap = await db.collection('channels').doc(String(me.id)).get();
        if (metaSnap.exists) {
          const meta = metaSnap.data();
          gameId = meta.current_game_id || null;
          gameName = meta.current_game_name || null;
        }
      } catch (e) {}
    }

    if (!gameId) return res.json({ success:false, message:'Cha\u00EEne offline et jeu inconnu (pas assez de data).' });

    if (myViewers == null) {
      // fallback: use daily avg if exists
      try {
        const snaps = await db.collection('channels').doc(String(me.id)).collection('daily_stats').orderBy('day','desc').limit(days).get();
        if (!snaps.empty) {
          const vals = snaps.docs.map(d=>Number(d.data().avg_viewers||0));
          myViewers = Math.round(vals.reduce((a,b)=>a+b,0)/(vals.length||1));
        }
      } catch (e) {}
      if (myViewers == null) myViewers = 50;
    }

    const sGame = await twitchAPI(`streams?game_id=${encodeURIComponent(gameId)}&first=100&language=fr`);
    const candidatesLive = (sGame.data || []).filter(s => s.user_login && s.user_login.toLowerCase() !== login);

    if (!candidatesLive.length) return res.json({ success:false, message:'Aucun co-streamer FR live trouv\u00E9 sur ce jeu.' });

    const target = Math.max(5, Number(myViewers) || 50);

    const scored = candidatesLive.map(s => {
      const diff = Math.abs((s.viewer_count || 0) - target);
      const score = Math.max(0, 100 - Math.round(diff * 2)); // simple
      return { s, diff, score };
    }).sort((a,b)=> b.score - a.score);

    const bestS = scored[0].s;
    const bestScore = scored[0].score;

    let prof = null;
    try {
      const uu = await twitchAPI(`users?login=${encodeURIComponent(bestS.user_login)}`);
      if (uu.data && uu.data.length) prof = uu.data[0];
    } catch (e) {}

    const best = {
      login: bestS.user_login,
      display_name: bestS.user_name,
      profile_image_url: prof?.profile_image_url || null,
      score: bestScore,
      why: `M\u00EAme jeu (${gameName || bestS.game_name}), audience proche (${bestS.viewer_count} vs ~${target}).`
    };

    const candidates = scored.slice(1, 8).map(x => ({
      login: x.s.user_login,
      display_name: x.s.user_name,
      score: x.score
    }));

    return res.json({ success:true, best, candidates });
  } catch (e) {
    return res.status(500).json({ success:false, message:e.message });
  }
});

// =========================================================
// 14. SERVER START + SOCKET.IO
// =========================================================
const server = http.createServer(app);

// Prevent proxies (Render/Cloudflare) from closing long-polling connections too aggressively
server.keepAliveTimeout = 120000; // 120s
server.headersTimeout = 125000;   // must be > keepAliveTimeout


const io = new Server(server, {
  cors: {
    origin: (origin, cb) => corsOriginHandler(origin, cb),
    credentials: true,
    methods: ['GET', 'POST']
  },
  transports: ['websocket', 'polling'],
  pingInterval: 25000,
  pingTimeout: 60000
});

require('./modules/swapp-mairy-live').attach(io);

// Partage la session Express avec Socket.IO (multi-user)

// Helpful debug for unstable connections
io.engine.on('connection_error', (err) => {
  console.warn('\u26A0\uFE0F [SOCKET] connection_error:', err.code, err.message);
});

async function swappSocketSessionAllowed(session){
 const id=session?.oryonUser?.id;
 if(!id)return true;
 const q=session?.quanticAuth;
 if(q){
  if(!Number.isFinite(q.expiresAt)||q.expiresAt<=Date.now()||!swappQuanticBindings)return false;
  return await swappQuanticBindings.getKey(id)===q.hash;
 }
 // A legacy socket cannot bypass a Vault-only account on another Node worker.
 return !swappQuanticBindings||!await swappQuanticBindings.isVaultOnly(id);
}
io.use((socket,next)=>{
 sessionMiddleware(socket.request,{},async err=>{
  if(err)return next(err);
  try{
   if(!await swappSocketSessionAllowed(socket.request?.session))
    return next(new Error('quantic_session_revoked'));
   next();
  }catch{return next(new Error('quantic_session_guard_unavailable'))}
 });
});
// Re-check sessions during existing socket connections, not only at handshake.
// This revokes copied sessions on every worker without Redis or a VPS.
io.on('connection',socket=>{
 if(!socket.request?.session?.oryonUser?.id)return;
 let busy=false;
 const check=()=>{
  if(busy||!socket.connected)return;
  busy=true;
  socket.request.session.reload(async error=>{
   try{
    if(error||!await swappSocketSessionAllowed(socket.request?.session))socket.disconnect(true);
   }catch{socket.disconnect(true)}
   finally{busy=false}
  });
 };
 const timer=setInterval(check,10000);
 timer.unref?.();
 socket.on('disconnect',()=>clearInterval(timer));
});

// SWAPP channel moderation: registered before the native chat socket handlers.
require('./modules/swapp-channel-moderation').installChannelModeration({
  app, io, getModState, getNativeChat, getAnySocketDisplay, getOryonUserByLogin,
  saveModState: data => fs.writeFileSync(oryonModFile, JSON.stringify(data,null,2))
});

// Authenticated creator viewers and channel-local points (zero paid services).
require('./modules/swapp-channel-audience').installChannelAudience({
  app, io, getUser:getOryonUserByLogin, getUsers:readOryonUsers, getModState,
  getNativeRoom:room=>nativeLiveRooms.get(room),
  isLocalLive:isOryonLocalLiveRoom,
  mysqlUri:SWAPP_MYSQL_ACCOUNTS?(process.env.SWAPP_ACCOUNT_MYSQL_URL||process.env.SWAPP_MYSQL_URL||process.env.DATABASE_URL||''):'',
  storageFile:path.join(__dirname,'.swapp-channel-loyalty.json')
});

// SWAPP live control: owner edits persist without ending the live.
require('./modules/swapp-live-metadata').installLiveMetadata({
  app, io, getUsers:readOryonUsers, findUser:getOryonUserByLogin,
  saveUsers:writeOryonUsersAndWait, getRoom:room=>nativeLiveRooms.get(room),
  limiter:mutationLimiter
});

// Channel programme + linked Twitch game suggestion. No new DB table or paid API.
require('./modules/swapp-channel-programme').installChannelProgramme({
 app,getUsers:readOryonUsers,saveUsers:writeOryonUsersAndWait,
 findUser:getOryonUserByLogin,limiter:mutationLimiter,twitchAPI
});

// Server-side game sync during native lives, even with dashboard closed.
// Twitch linked metadata is used only when the SWAPP category is generic.
require('./modules/swapp-native-auto-game').createNativeAutoGameSync({
 twitchAPI,getUsers:readOryonUsers,saveUsers:writeOryonUsersAndWait,
 getNativeRoom:login=>nativeLiveRooms.get(login),isLocalLive:isOryonLocalLiveRoom,io
});

// SWAPP SOCIAL: voice signalling. Socket.IO transports only SDP/ICE metadata.
// Actual audio uses WebRTC between members, is never recorded by SWAPP.
require('./modules/swapp-social-voice').installSocialVoice({
  app, io,
  restoreSession: restoreOryonSessionFromRememberCookie,
  getPool: () => process.env.SWAPP_SOCIAL_FEATURES === '1' ? socialInteractionsPool : null,
  secret: oauthSigningSecret,
  iceServers: getWebRtcIceServers,
  lookupLocalUser: getOryonUserByLogin,
  isAllowedPair: socialAudioPrivacy.allowed
});


// =========================================================
// HUB: GIF picker proxy (GIPHY) + chat history
// =========================================================

function fallbackGifs(){
  return [
    {title:'GG',url:'https://media.giphy.com/media/111ebonMs90YLu/giphy.gif',preview:'https://media.giphy.com/media/111ebonMs90YLu/giphy.gif'},
    {title:'Fire',url:'https://media.giphy.com/media/xT0xeJpnrWC4XWblEk/giphy.gif',preview:'https://media.giphy.com/media/xT0xeJpnrWC4XWblEk/giphy.gif'},
    {title:'Hello',url:'https://media.giphy.com/media/ASd0Ukj0y3qMM/giphy.gif',preview:'https://media.giphy.com/media/ASd0Ukj0y3qMM/giphy.gif'},
    {title:'Hype',url:'https://media.giphy.com/media/5GoVLqeAOo6PK/giphy.gif',preview:'https://media.giphy.com/media/5GoVLqeAOo6PK/giphy.gif'}
  ];
}

app.get('/api/chat/history', async (req, res) => {
  try{
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10)));
    const msgs = await loadRecentMessages(limit);
    return res.json({ success:true, messages: msgs, firestoreOk });
  }catch(e){
    return res.status(500).json({ success:false, error:e.message });
  }
});

app.get('/api/gifs/trending', async (req, res) => {
  try{
    if (!process.env.GIPHY_API_KEY) return res.json({ success:true, gifs:fallbackGifs(), fallback:true });
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '24', 10)));
    const url = `https://api.giphy.com/v1/gifs/trending?api_key=${encodeURIComponent(process.env.GIPHY_API_KEY)}&limit=${limit}&rating=pg-13`;
    const r = await fetch(url);
    const d = await r.json();
    const gifs = (d.data || []).map(g => ({
      id: g.id,
      title: g.title,
      url: g.images?.original?.url || g.images?.downsized_large?.url || g.images?.downsized?.url,
      preview: g.images?.fixed_width?.url || g.images?.fixed_width_small?.url || g.images?.downsized?.url
    })).filter(x => x.url);
    return res.json({ success:true, gifs });
  }catch(e){
    return res.status(500).json({ success:false, error:e.message });
  }
});

app.get('/api/giphy/search', async (req,res)=>{
  req.url = '/api/gifs/search' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
  return res.redirect(307, req.url);
});

app.get('/api/gifs/search', async (req, res) => {
  try{
    if (!process.env.GIPHY_API_KEY) return res.json({ success:true, gifs:fallbackGifs(), fallback:true });
    const q = String(req.query.q || '').trim();
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '24', 10)));
    if (!q) return res.json({ success:true, gifs: [] });

    const url = `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(process.env.GIPHY_API_KEY)}&q=${encodeURIComponent(q)}&limit=${limit}&rating=pg-13&lang=fr`;
    const r = await fetch(url);
    const d = await r.json();
    const gifs = (d.data || []).map(g => ({
      id: g.id,
      title: g.title,
      url: g.images?.original?.url || g.images?.downsized_large?.url || g.images?.downsized?.url,
      preview: g.images?.fixed_width?.url || g.images?.fixed_width_small?.url || g.images?.downsized?.url
    })).filter(x => x.url);
    return res.json({ success:true, gifs });
  }catch(e){
    return res.status(500).json({ success:false, error:e.message });
  }
});


// Oryon native WebRTC rooms. The server only relays signaling messages; video stays peer-to-peer.
const nativeLiveRooms = new Map();
/*
 * SWAPP native HTTP video bridge.
 * Optional last-resort fallback when a direct WebRTC connection cannot traverse NAT.
 * Publishes short MediaRecorder fragments over authenticated same-origin HTTPS,
 * with bounded in-memory retention; never stores a VOD, creates a paid account,
 * or exposes RTMP / non-HTTPS ingest ports on Hostinger.
 */
const nativeBrowserRelays = new Map();
const SWAPP_RELAY_MAX_ROOMS = Math.max(1, Math.min(5, Number(process.env.SWAPP_HTTP_RELAY_MAX_ROOMS || 2)));
const SWAPP_RELAY_MAX_BYTES = 10 * 1024 * 1024; // per publishing room
// Browser recording and OBS HLS need a real shared filesystem on multi-worker
// Hostinger. Both transports use the same app-data root, with isolated folders.
const {createBrowserRelayShared}=require('./modules/swapp-browser-relay-shared');
const swappLiveDir=String(process.env.SWAPP_DIRECT_RELAY_SHARED_DIR||'').trim()||
  path.join(path.isAbsolute(String(process.env.ORYON_DATA_DIR||''))?process.env.ORYON_DATA_DIR:path.join(__dirname,'data'),'.swapp-live-relay');
const nativeBrowserShared=createBrowserRelayShared({
 root:path.join(swappLiveDir,'.browser-relay'),maxRooms:SWAPP_RELAY_MAX_ROOMS
});
function swappRelayRoomName(raw){
 return String(raw||'').trim().toLowerCase().replace(/[^a-z0-9_-]/g,'').slice(0,40);
}
function swappRelayLive(room){
 // A public viewer can be routed to a different Node process than the host.
 // The authenticated publisher writes an atomic shared media state on disk.
 const shared=nativeBrowserShared.state(room);
 // A recorder initialization chunk alone is not proof that playback exists.
 if(shared?.lastSeq>=1)return {...shared,shared:true};
 const r=nativeLiveRooms.get(room);
 const b=nativeBrowserRelays.get(room);
 if(!r?.host || !b || Date.now()-b.updatedAt>18000)return null;
 return b;
}
function swappRelayNotCached(res){
 res.set('Cache-Control','no-store, no-cache, must-revalidate');
 res.set('X-Content-Type-Options','nosniff');
}
app.post('/api/native/browser-relay/:room/chunk',
 express.raw({type:'application/octet-stream',limit:'2mb'}), async(req,res)=>{
  swappRelayNotCached(res);
  const room=swappRelayRoomName(req.params.room);
  // Browser upload and Socket.IO may land on separate workers.
  // Verify existing SWAPP session or remember-cookie READ-ONLY. Reissuing a
  // remember token for every 1.5s media chunk would write all MySQL accounts.
  await ORYON_USERS_READY.catch(()=>{});
  let user=getSessionIdentity(req).local;
  if(!user){
   const remembered=swappReadRememberPayload(req.cookies?.[SWAPP_REMEMBER_COOKIE]);
   const login=normalizeOryonLogin(remembered?.login);
   const stored=login&&(readOryonUsers().users||[]).find(u=>u.login===login);
   if(stored&&verifyOryonRememberToken(stored,remembered.remember_token))
    user={id:stored.id,login:stored.login};
  }
  const live=nativeLiveRooms.get(room);
  if(!room || !user || user.login!==room ||
     (live?.hostUserId&&String(user.id)!==String(live.hostUserId)))
   return res.status(403).json({success:false,error:'Diffusion non autorisée.'});
  const origin=String(req.get('origin')||'');
  if(origin){
   try{const u=new URL(origin);if(u.host!==req.get('host') || u.protocol!=='https:')return res.sendStatus(403);}
   catch(_){return res.sendStatus(403);}
  }
  const seq=Number(req.get('x-swapp-relay-seq'));
  const mime=String(req.get('x-swapp-relay-mime')||'').trim().slice(0,100);
  const data=req.body;
  if(!Number.isSafeInteger(seq)||seq<0 || !Buffer.isBuffer(data)||!data.length)
   return res.status(400).json({success:false,error:'Fragment invalide.'});
  if(!/^video\/(webm|mp4)(;[a-zA-Z0-9.,\-=" ]+)?$/.test(mime))
   return res.status(415).json({success:false,error:'Format média non accepté.'});
  // Write full media chunks to a shared filesystem with an atomic index.
  // A returning non-null result is authoritative; never fall through and
  // create competing partial timelines in process-local memory.
  let sharedResult;
  try{sharedResult=nativeBrowserShared.put(room,seq,mime,data,String(user.id))}
  catch(error){
   console.warn('[SWAPP LIVE] shared browser ingest error',String(error?.code||error?.message));
   return res.status(503).json({success:false,error:'Relais vidéo partagé inaccessible.'});
  }
  if(sharedResult){
   if(sharedResult.success)return res.json({success:true,seq,shared_storage:true});
   return res.status(sharedResult.status||503).json({success:false,error:sharedResult.error});
  }
  if(!live?.host)return res.status(503).json({success:false,error:'Relais sur plusieurs processus sans stockage commun.'});
  let b=nativeBrowserRelays.get(room);
  if(seq===0){
   if(!b && nativeBrowserRelays.size>=SWAPP_RELAY_MAX_ROOMS)
    return res.status(429).json({success:false,error:'Relais SWAPP temporairement saturé.'});
   b={mime,chunks:new Map(),init:data,bytes:data.length,firstSeq:1,lastSeq:0,updatedAt:Date.now()};
   nativeBrowserRelays.set(room,b);
   return res.json({success:true,seq});
  }
  if(!b||b.mime!==mime||b.lastSeq!==seq-1)
   return res.status(409).json({success:false,error:'Séquence désynchronisée.'});
  b.chunks.set(seq,data);
  b.bytes+=data.length;b.lastSeq=seq;b.updatedAt=Date.now();
  while(b.bytes>SWAPP_RELAY_MAX_BYTES && b.chunks.size>2){
   const first=b.chunks.keys().next().value;
   b.bytes-=b.chunks.get(first).length;
   b.chunks.delete(first);b.firstSeq=first+1;
  }
  res.json({success:true,seq});
 });
app.get('/api/native/browser-relay/:room/state',(req,res)=>{
 swappRelayNotCached(res);
 const room=swappRelayRoomName(req.params.room),b=swappRelayLive(room);
 if(!b)return res.json({success:true,active:false,shared_storage_enabled:nativeBrowserShared.enabled,worker:process.pid,reason:'no_recent_video_chunks'});
 res.json({success:true,active:true,mime:b.mime,firstSeq:b.firstSeq,lastSeq:b.lastSeq,shared_storage:b.shared===true,worker:process.pid});
});
app.get('/api/native/browser-relay/:room/segment/:seq',(req,res)=>{
 swappRelayNotCached(res);
 const room=swappRelayRoomName(req.params.room),b=swappRelayLive(room);
 const seq=Number(req.params.seq);
 if(!b || !Number.isSafeInteger(seq) || seq<0)return res.sendStatus(404);
 const data=b.shared===true?nativeBrowserShared.segment(room,seq):
  (seq===0?b.init:b.chunks.get(seq));
 if(!data)return res.sendStatus(410);
 res.type('application/octet-stream').send(data);
});
const swappBrowserRelaySweep=setInterval(()=>{
 for(const [room,b] of nativeBrowserRelays){
  if(!nativeLiveRooms.has(room)||Date.now()-b.updatedAt>22000)nativeBrowserRelays.delete(room);
 }
 nativeBrowserShared.sweep();
},25000);
swappBrowserRelaySweep.unref?.();

const swappLiveSweepTimer = setInterval(() => {
  sweepStaleOryonLiveSignals().catch(e => console.warn('[SWAPP] live sweep failed:', e.message));
}, Math.max(30000, oryonLiveSignalTimeoutMs() * 2));
if(swappLiveSweepTimer && typeof swappLiveSweepTimer.unref === 'function') swappLiveSweepTimer.unref();
const nativeChatHistory = new Map(); // room -> messages
function getNativeChat(room){
  const key = String(room || '').trim().toLowerCase();
  if(!nativeChatHistory.has(key)) nativeChatHistory.set(key, []);
  return nativeChatHistory.get(key);
}
// Public status only for members who have actually spoken in the visible chat.
// Avoid publishing a comprehensive list of all paying subscribers.
app.get('/api/swapp/subscriptions/chat-badges/:room',heavyLimiter,async(req,res)=>{
  res.set('Cache-Control','public, max-age=10');
  const room=normalizeOryonLogin(req.params.room);
  if(!room||!getOryonUserByLogin(room))return res.status(404).json({success:false,error:'Chaîne introuvable.'});
  if(!swappCreatorSubscriptions.enabled())return res.json({success:true,badges:{}});
  const authors=[...new Set(getNativeChat(room).slice(-80)
    .filter(m=>m.user_type==='oryon').map(m=>String(m.user||'').toLowerCase()))].slice(0,40);
  const known=new Map((readOryonUsers().users||[]).map(u=>[String(u.login||'').toLowerCase(),u.id]));
  const badges={};
  await Promise.all(authors.map(async(login)=>{
    const id=known.get(login);if(!id)return;
    const result=await swappCreatorSubscriptions.entitlement(id,room);
    if(result.active)badges[login]={kind:result.kind};
  }));
  return res.json({success:true,badges});
});

function computeNativeOryonScore(r){
  if(!r) return 0;
  const viewers = r.viewers ? r.viewers.size : 0;
  const messages = Number(r.chatMessages || 0);
  const ageMin = Math.max(1, Math.floor((Date.now() - Number(r.createdAt || Date.now())) / 60000));
  const lowVisibilityBoost = viewers <= 20 ? 42 : viewers <= 80 ? 28 : viewers <= 300 ? 12 : -30;
  const interaction = Math.min(28, Math.round((messages / ageMin) * 8));
  const regularity = Math.min(12, Math.floor(ageMin / 10));
  return Math.max(0, Math.min(100, lowVisibilityBoost + interaction + regularity + 18));
}
function nativeStatsPayload(room, r){
  return {
    room,
    viewers: r?.viewers ? r.viewers.size : 0,
    playing_viewers: r?.mediaViewers ? r.mediaViewers.size : 0,
    peak_viewers: r?.peakViewers || 0,
    chat_messages: r?.chatMessages || 0,
    oryon_score: computeNativeOryonScore(r),
    mode: process.env.WEBRTC_MODE || 'p2p'
  };
}
function emitNativeStats(room){
  const r = nativeLiveRooms.get(room);
  if(!r) return;
  io.to('native:' + room).emit('native:stats', nativeStatsPayload(room, r));
}

function cleanNativeRoom(room){
  const r = nativeLiveRooms.get(room);
  if(!r) return;
  if(!r.host) nativeLiveRooms.delete(room);
}

io.on('connection', async (socket) => {
  console.log('\uD83D\uDD0C [SOCKET] client connected');

  // send recent history on connect
  try{
    const msgs = await loadRecentMessages(60);
    socket.emit('chat history', msgs);
  }catch(e){}

  // simple anti-spam per socket
  let lastMsgAt = 0;

  // ORYON NATIVE LIVE: WebRTC signaling only. No video is proxied by this server.
  socket.on('native:create', (payload) => {
    const user = getOryonSocketUser(socket);
    if(!user) return socket.emit('native:error', { message: 'Compte Oryon requis pour lancer un live.' });
    const room = user.login;
    const existing = nativeLiveRooms.get(room);
    const resumed = !!existing && existing.host !== socket.id && existing.hostUserId === user.id;
    if(existing?.host && existing.host !== socket.id && !resumed)
      return socket.emit('native:error', { message: 'Tu as déjà un live actif.' });
    if(resumed){
      if(existing.reconnectTimer)clearTimeout(existing.reconnectTimer);
      // On brief network drops, the previous socket can still be alive.
      // Allow only its authenticated owner to resume, and disarm its later disconnect.
      const prior = io.sockets.sockets.get(existing.host);
      if(prior){
        prior.data.nativeRoom = null;
        prior.data.nativeRole = null;
        prior.leave('native:' + room);
        prior.emit('native:replaced', { room });
      }
      for(const viewerId of existing.viewers)
        io.to(viewerId).emit('native:reconnecting', { room });
    }
    const hostName = String(user.display_name || user.login).trim().slice(0, 40);
    // Preserve changed metadata when the browser publisher reconnects.
    const title = resumed ? existing.title : String(payload?.title || `Live de ${hostName}`).trim().slice(0, 120);
    const category = resumed ? existing.category : String(payload?.category || '').trim().slice(0, 60);
    if(!resumed)nativeBrowserRelays.delete(room);
    nativeLiveRooms.set(room, { host: socket.id, viewers: resumed ? existing.viewers : new Set(), mediaViewers:new Set(), createdAt: resumed ? existing.createdAt : Date.now(),
     pushId:resumed?existing.pushId:crypto.randomBytes(12).toString('hex'),
     pushDispatched:resumed?existing.pushDispatched:false,
     title, hostName, hostLogin:user.login, hostUserId:user.id, category, tags: String(payload?.tags || '').split(',').map(x=>x.trim()).filter(Boolean).slice(0,8), peakViewers: 0, chatMessages: 0 });
    try{ const ud=readOryonUsers(); const uu=ud.users.find(x=>x.id===user.id); if(uu){ markOryonLiveFields(uu, true, { localAgent:false, platform:'browser-webrtc', title, category, tags: payload?.tags }); uu.best_chat_messages=Math.max(Number(uu.best_chat_messages||0),0); writeOryonUsers(ud); } pushOryonEvent('live_started', user.login, {room,title}); }catch(_e){}
    socket.data.nativeRoom = room; socket.data.nativeRole = 'host';
    socket.join('native:' + room);
    socket.emit('native:created', { room, title, host_name: hostName });
    if(resumed){
      for(const viewerId of existing.viewers)
        socket.emit('native:viewer', { room, viewerId, viewers: existing.viewers.size });
    }
    socket.emit('native:chat:history', { room, messages: getNativeChat(room).slice(-80) });
    io.emit('native:lives:update');
    emitNativeStats(room);
  });

  socket.on('native:join', (payload) => {
    const room = String(payload?.room || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
    const r = nativeLiveRooms.get(room);
    const localAgentLive = isOryonLocalLiveRoom(room);
    const browserShared=Number(nativeBrowserShared.state(room)?.lastSeq||0)>=1;
    if(!room || (!r?.host && !localAgentLive && !browserShared))
      return socket.emit('native:error', { message: 'Aucun live actif dans ce salon.' });
    const maxViewers = Number(process.env.MAX_NATIVE_VIEWERS || 300);
    if(r?.viewers && r.viewers.size >= maxViewers) return socket.emit('native:error', { message: 'Salon complet : limite ' + maxViewers + ' viewers atteinte.' });
    if(r?.viewers){
      r.viewers.add(socket.id);
      r.peakViewers = Math.max(Number(r.peakViewers || 0), r.viewers.size);
    }
    socket.data.nativeRoom = room; socket.data.nativeRole = 'viewer';
    socket.join('native:' + room);
    socket.emit('native:chat:history', { room, messages: getNativeChat(room).slice(-80) });
    if(r?.host) io.to(r.host).emit('native:viewer', { room, viewerId: socket.id, viewers: r.viewers.size });
    io.emit('native:lives:update');
    if(r) emitNativeStats(room);
  });

  // Count actual browser video playback, not just connected sockets.
  socket.on('native:viewer:media', (payload) => {
    const room=String(payload?.room||'').trim().toLowerCase().replace(/[^a-z0-9_-]/g,'').slice(0,40);
    const r=nativeLiveRooms.get(room);
    if(!r?.host || socket.data.nativeRoom!==room || socket.data.nativeRole!=='viewer' || !r.viewers.has(socket.id))return;
    if(payload?.playing===true){
      r.mediaViewers.add(socket.id);
      // A real decoder-confirmed remote viewer is stronger evidence than
      // "created" or WebRTC signaling alone. Notify only on this transition.
      if(!r.pushDispatched){
       r.pushDispatched=true;
       swappLivePush.notifyLive(room,r.pushId,r.title)
        .catch(e=>console.warn('[SWAPP PUSH] browser stream alert deferred',String(e?.name||'error')));
      }
    }else r.mediaViewers.delete(socket.id);
    emitNativeStats(room);
  });

  // Only the room's host and joined viewers may exchange SDP/ICE.
  function nativeSignalTarget(payload,allowedRole){
   const room=swappRelayRoomName(payload?.room || socket.data.nativeRoom);
   const live=nativeLiveRooms.get(room),to=String(payload?.to||'');
   const target=io.sockets.sockets.get(to);
   if(!live?.host || !to || !target || socket.data.nativeRoom!==room || socket.data.nativeRole!==allowedRole)return null;
   if(allowedRole==='host'){
    if(live.host!==socket.id || !live.viewers.has(to) || target.data.nativeRoom!==room || target.data.nativeRole!=='viewer')return null;
   }else{
    if(!live.viewers.has(socket.id) || to!==live.host || target.data.nativeRoom!==room || target.data.nativeRole!=='host')return null;
   }
   return {room,to};
  }
  socket.on('native:request-offer',payload=>{
   const room=swappRelayRoomName(payload?.room || socket.data.nativeRoom),r=nativeLiveRooms.get(room);
   if(socket.data.nativeRole!=='viewer'||socket.data.nativeRoom!==room||!r?.viewers?.has(socket.id)||!r.host)return;
   io.to(r.host).emit('native:request-offer',{room,viewerId:socket.id});
  });
  socket.on('native:offer',payload=>{
   const t=nativeSignalTarget(payload,'host');
   if(t && payload?.offer?.type==='offer')io.to(t.to).emit('native:offer',{from:socket.id,room:t.room,offer:payload.offer});
  });
  socket.on('native:answer',payload=>{
   const t=nativeSignalTarget(payload,'viewer');
   if(t && payload?.answer?.type==='answer')io.to(t.to).emit('native:answer',{from:socket.id,room:t.room,answer:payload.answer});
  });
  socket.on('native:ice',payload=>{
   const t=nativeSignalTarget(payload,socket.data.nativeRole);
   if(t && payload?.candidate)io.to(t.to).emit('native:ice',{from:socket.id,room:t.room,candidate:payload.candidate});
  });

  socket.on('native:chat:history', (payload) => {
    const room = String(payload?.room || socket.data.nativeRoom || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
    if(!room) return;
    socket.emit('native:chat:history', { room, messages: getNativeChat(room).slice(-80) });
  });

  socket.on('native:chat', async (msg) => {
    const room = String(msg?.room || socket.data.nativeRoom || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
    const r = nativeLiveRooms.get(room);
    const localAgentLive = isOryonLocalLiveRoom(room);
    if(!room || (!r && !localAgentLive)) return socket.emit('native:error', { message:'Live introuvable pour le tchat.' });
    const user = getAnySocketDisplay(socket);
    if(!user) return socket.emit('native:error', { message:'Connecte-toi pour écrire dans le tchat.' });
    const {state:modState}=getModState(room);
    if((modState.banned||[]).includes(user.login)) return socket.emit('native:error', { message:'Tu es banni de ce salon.' });
    if((modState.muted||[]).includes(user.login)) return socket.emit('native:error', { message:'Tu es mute dans ce salon.' });
    const nowChat = Date.now();
    if(socket.data.nativeLastChatAt && nowChat - socket.data.nativeLastChatAt < 900) return socket.emit('native:error', { message:'Ralentis le tchat.' });
    socket.data.nativeLastChatAt = nowChat;
    const text = sanitizeText(msg?.text, 500);
    const lowerText = String(text||'').toLowerCase();
    if((modState.blocked_words||[]).some(w=>w && lowerText.includes(w))) return socket.emit('native:error', { message:'Message bloqué par la modération.' });
    let gif = '';
    if(msg?.gif && typeof msg.gif === 'string' && isValidHttpUrl(msg.gif)) gif = msg.gif.slice(0, 800);
    const supporter=user.type==='oryon'?await swappCreatorSubscriptions.entitlement(user.id,room):{active:false};
    let emote = null;
    if(msg?.emote && typeof msg.emote === 'object'){
      const code = sanitizeOryonEmoteCode(msg.emote.code);
      const payload = decorateOryonEmotesForViewer(room, user.type === 'oryon' ? user.login : '',supporter.active);
      const found = (payload.emotes || []).find(e => e.code === code);
      if(found && found.allowed) emote = { code:found.code, image_url:found.image_url };
      else if(found) return socket.emit('native:error', { message: found.gate === 'subscriber' ? 'Cette emote est réservée aux abonnés de la chaîne.' : found.gate === 'like' ? 'Aime la chaîne pour utiliser cette emote.' : 'Suis la chaîne pour utiliser cette emote.' });
    }
    if(!text && !gif && !emote) return;
    const out = { id:makeId(), room, user:user.login, user_display:user.display_name, user_type:user.type, text, gif, emote,
      supporter: supporter.active?{kind:supporter.kind}:null, ts:Date.now(), reactions:{} };
    const h = getNativeChat(room); h.push(out); while(h.length > 120) h.shift();
    if(r) r.chatMessages = Number(r.chatMessages || 0) + 1;
    try{ const ud=readOryonUsers(); const host=ud.users.find(x=>x.login===room); if(host){ host.best_chat_messages=Math.max(Number(host.best_chat_messages||0),Number(r?.chatMessages||0)); writeOryonUsers(ud); } }catch(_e){}
    io.to('native:' + room).emit('native:chat', out);
    if(r) emitNativeStats(room);
    io.emit('native:lives:update');
  });

  socket.on('native:leave', () => {
    const room = socket.data.nativeRoom; const role = socket.data.nativeRole; const r = nativeLiveRooms.get(room);
    if(r){
      if(role === 'host' && r.host === socket.id){
        for(const viewerId of r.viewers){ io.to(viewerId).emit('native:error', { message: 'Le streamer a arrêté le live.' }); io.to(viewerId).emit('native:stopped', {room}); }
        if(r.reconnectTimer)clearTimeout(r.reconnectTimer);
        nativeLiveRooms.delete(room);
        nativeBrowserRelays.delete(room);
        persistOryonLiveStateByLogin(room, false, { localAgent:false, platform:'browser-webrtc' }).catch(()=>{});
        io.emit('native:lives:update');
      }else if(role === 'viewer'){
        r.viewers.delete(socket.id);
        r.mediaViewers?.delete(socket.id);
        if(r.host) io.to(r.host).emit('native:viewer-left', { room, viewerId: socket.id, viewers: r.viewers.size });
        cleanNativeRoom(room);
        io.emit('native:lives:update');
        emitNativeStats(room);
      }
    }
    socket.leave('native:' + room);
    socket.data.nativeRoom = null; socket.data.nativeRole = null;
  });

  socket.on('chat message', async (msg) => {
    const now = Date.now();
    if (now - lastMsgAt < 650) return; // cooldown
    lastMsgAt = now;
    const sessU = socket.request?.session?.twitchUser;
    const isSessValid = !!(sessU && (!sessU.expiry || sessU.expiry > Date.now()));
    const user = sanitizeName(isSessValid ? (sessU.display_name || sessU.login || sessU.id) : (msg?.user));
    const user_display = isSessValid ? (sessU.display_name || null) : null;
    const text = sanitizeText(msg?.text, 800);

    let gif = '';
    if (msg?.gif && typeof msg.gif === 'string' && isValidHttpUrl(msg.gif)) {
      gif = msg.gif.slice(0, 800);
    }

    if (!text && !gif) return;

    const out = {
      id: makeId(),
      user,
      user_display: (typeof user_display !== 'undefined' ? user_display : null),
      text,
      gif,
      ts: now,
      reactions: {}
    };

    // XP: only if non-empty text (avoid farming with empty)
    if (text) await addXP(user, 5);

    await saveMessage(out);
    io.emit('chat message', out);
    io.emit('hub:message', out);
  });

  socket.on('hub:message', async (msg) => {
    const now = Date.now();
    if (now - lastMsgAt < 650) return; // cooldown
    lastMsgAt = now;
    const sessU = socket.request?.session?.twitchUser;
    const isSessValid = !!(sessU && (!sessU.expiry || sessU.expiry > Date.now()));
    const user = sanitizeName(isSessValid ? (sessU.display_name || sessU.login || sessU.id) : (msg?.user));
    const user_display = isSessValid ? (sessU.display_name || null) : null;
    const text = sanitizeText(msg?.text, 800);

    let gif = '';
    if (msg?.gif && typeof msg.gif === 'string' && isValidHttpUrl(msg.gif)) {
      gif = msg.gif.slice(0, 800);
    }

    if (!text && !gif) return;

    const out = {
      id: makeId(),
      user,
      user_display: (typeof user_display !== 'undefined' ? user_display : null),
      text,
      gif,
      ts: now,
      reactions: {}
    };

    // XP: only if non-empty text (avoid farming with empty)
    if (text) await addXP(user, 5);

    await saveMessage(out);
    io.emit('chat message', out);
    io.emit('hub:message', out);
  });

  
  socket.on('chat react', async (payload) => {
    try{
      const msgId = String(payload?.id || '');
      const emo = String(payload?.emoji || '').slice(0, 16);
      if (!msgId || !emo) return;

      // Update in Firestore if possible; else update memory history
      if (firestoreOk){
        const ref = db.collection(CHAT_COLLECTION).doc(msgId);
        await db.runTransaction(async (t) => {
          const snap = await t.get(ref);
          if (!snap.exists) return;
          const data = snap.data() || {};
          const reactions = data.reactions || {};
          reactions[emo] = (reactions[emo] || 0) + 1;
          t.set(ref, { reactions }, { merge: true });
        });
        const updated = (await db.collection(CHAT_COLLECTION).doc(msgId).get()).data();
        if (updated) io.emit('chat update', { id: msgId, reactions: updated.reactions || {} });
        return;
      }

      const item = inMemHistory.find(m => m.id === msgId);
      if (item){
        item.reactions = item.reactions || {};
        item.reactions[emo] = (item.reactions[emo] || 0) + 1;
        io.emit('chat update', { id: msgId, reactions: item.reactions });
      io.emit('hub:react', { id: msgId, reactions: item.reactions });
      }
    }catch(_){}
  });

  socket.on('hub:react', async (payload) => {
    try{
      const msgId = String(payload?.id || '');
      const emo = String(payload?.emoji || '').slice(0, 16);
      if (!msgId || !emo) return;

      // Update in Firestore if possible; else update memory history
      if (firestoreOk){
        const ref = db.collection(CHAT_COLLECTION).doc(msgId);
        await db.runTransaction(async (t) => {
          const snap = await t.get(ref);
          if (!snap.exists) return;
          const data = snap.data() || {};
          const reactions = data.reactions || {};
          reactions[emo] = (reactions[emo] || 0) + 1;
          t.set(ref, { reactions }, { merge: true });
        });
        const updated = (await db.collection(CHAT_COLLECTION).doc(msgId).get()).data();
        if (updated) io.emit('chat update', { id: msgId, reactions: updated.reactions || {} });
        return;
      }

      const item = inMemHistory.find(m => m.id === msgId);
      if (item){
        item.reactions = item.reactions || {};
        item.reactions[emo] = (item.reactions[emo] || 0) + 1;
        io.emit('chat update', { id: msgId, reactions: item.reactions });
      io.emit('hub:react', { id: msgId, reactions: item.reactions });
      }
    }catch(_){}
  });

  
  socket.on('disconnect', () => {
    const room = socket.data.nativeRoom;
    const role = socket.data.nativeRole;
    const r = nativeLiveRooms.get(room);
    if(r){
      if(role === 'host' && r.host === socket.id){
        // A brief Hostinger long-poll disconnect must not end a real stream.
        // The authenticated publisher can reconnect with the same account.
        r.host=null;
        for(const viewerId of r.viewers)io.to(viewerId).emit('native:reconnecting',{room});
        if(r.reconnectTimer)clearTimeout(r.reconnectTimer);
        r.reconnectTimer=setTimeout(()=>{
          if(nativeLiveRooms.get(room)!==r || r.host)return;
          for(const viewerId of r.viewers)io.to(viewerId).emit('native:stopped',{room});
          nativeLiveRooms.delete(room);
          nativeBrowserRelays.delete(room);
          persistOryonLiveStateByLogin(room,false,{localAgent:false,platform:'browser-webrtc'}).catch(()=>{});
          io.emit('native:lives:update');
        },30000);
        r.reconnectTimer.unref?.();
      }else if(role === 'viewer'){
        r.viewers.delete(socket.id);
        r.mediaViewers?.delete(socket.id);
        if(r.host) io.to(r.host).emit('native:viewer-left', { room, viewerId: socket.id, viewers: r.viewers.size });
        cleanNativeRoom(room);
        io.emit('native:lives:update');
      }
    }
    console.log('\uD83D\uDD0C [SOCKET] client disconnected');
  });
});


// ================== FANTASY MARKET (persistent, impact, max10) ==================
const FANTASY_USERS = 'fantasy_users';
const FANTASY_MARKET = 'fantasy_market';
const FANTASY_HISTORY = 'history';
const FANTASY_MAX_HOLDINGS = 10;

// Market impact parameters (tweakable)
const FANTASY_ALPHA = 0.18;  // strength
const FANTASY_SCALE = 250;   // shares scale

function clamp(n, a, b){ return Math.max(a, Math.min(b, n)); }

async function getLiveViewers(login){
  const user_login = String(login||'').toLowerCase().trim();
  if(!user_login) return 0;
  try{
    const token = await getTwitchToken();
    const url = `https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(user_login)}`;
    const r = await fetch(url, { headers: { 'Client-ID': process.env.TWITCH_CLIENT_ID, 'Authorization': `Bearer ${token}` } });
    const j = await r.json();
    const stream = j?.data?.[0];
    return Number(stream?.viewer_count || 0);
  }catch(_){
    return 0;
  }
}

// Anchor base price from viewers (simple, predictable)
async function getBasePrice(login){
  const v = await getLiveViewers(login);
  // If offline -> small base to keep market functioning
  if(!v) return 25;
  // Scale viewers to credits (soft)
  return clamp(Math.round(10 + Math.sqrt(v) * 6), 15, 5000);
}

function applyImpact(basePrice, sharesOutstanding){
  const so = Math.max(0, Number(sharesOutstanding||0));
  const mult = 1 + FANTASY_ALPHA * Math.log1p(so / FANTASY_SCALE);
  return { price: Math.max(5, Math.round(basePrice * mult)), mult };
}

async function getMarket(login){
  const key = String(login||'').toLowerCase().trim();
  if(!key) throw new Error('missing streamer');
  let sharesOutstanding = 0;

  if(firestoreOk){
    const ref = db.collection(FANTASY_MARKET).doc(key);
    const doc = await ref.get();
    if(doc.exists) sharesOutstanding = Number(doc.data()?.sharesOutstanding || 0);
    else {
      await ref.set({ login:key, sharesOutstanding:0, updatedAt: Date.now() });
      sharesOutstanding = 0;
    }
  } else {
    global.__inMemMarket = global.__inMemMarket || new Map();
    sharesOutstanding = Number(global.__inMemMarket.get(key) || 0);
  }

  const basePrice = await getBasePrice(key);
  const { price, mult } = applyImpact(basePrice, sharesOutstanding);
  return { login:key, basePrice, price, mult, sharesOutstanding };
}

async function bumpShares(login, deltaShares){
  const key = String(login||'').toLowerCase().trim();
  if(!key) return;

  if(firestoreOk){
    const ref = db.collection(FANTASY_MARKET).doc(key);
    await ref.set({
      login:key,
      sharesOutstanding: admin.firestore.FieldValue.increment(deltaShares),
      updatedAt: Date.now()
    }, { merge:true });

    const m = await getMarket(key);
    // record history point
    await db.collection(FANTASY_MARKET).doc(key).collection(FANTASY_HISTORY).add({
      ts: Date.now(),
      price: m.price,
      basePrice: m.basePrice,
      sharesOutstanding: m.sharesOutstanding,
      mult: m.mult
    });
  } else {
    global.__inMemMarket = global.__inMemMarket || new Map();
    const cur = Number(global.__inMemMarket.get(key) || 0);
    global.__inMemMarket.set(key, Math.max(0, cur + deltaShares));
  }
}

async function getUserWallet(user){
  const u = sanitizeText(user || 'Anon', 50) || 'Anon';
  if(!firestoreOk){
    global.__inMemWallet = global.__inMemWallet || new Map();
    if(!global.__inMemWallet.get(u)) global.__inMemWallet.set(u, { user:u, cash: 0, holdings: {} });
    return global.__inMemWallet.get(u);
  }
  const ref = db.collection(FANTASY_USERS).doc(u.toLowerCase());
  const doc = await ref.get();
  if(!doc.exists){
    const init = { user:u, cash: 0, holdings: {}, updatedAt: Date.now() };
    await ref.set(init);
    return init;
  }
  return doc.data();
}
async function saveUserWallet(wallet){
  if(!wallet) return;
  if(!firestoreOk){
    global.__inMemWallet.set(wallet.user, wallet);
    return;
  }
  const ref = db.collection(FANTASY_USERS).doc(String(wallet.user).toLowerCase());
  wallet.updatedAt = Date.now();
  await ref.set(wallet, { merge:true });
}

function holdingsToArray(holdings){
  return Object.entries(holdings||{}).map(([login, h])=>({ login, shares: Number(h.shares||0) }));
}

// Market endpoint for chart
app.get('/api/fantasy/market', async (req,res)=>{
  try{
    const login = sanitizeText(req.query.streamer || req.query.login || '', 50).toLowerCase();
    if(!login) return res.status(400).json({ success:false, error:'missing streamer' });

    const m = await getMarket(login);
    let history = [];
    if(firestoreOk){
      const snap = await db.collection(FANTASY_MARKET).doc(login).collection(FANTASY_HISTORY)
        .orderBy('ts','desc').limit(80).get();
      history = snap.docs.map(d=>d.data()).reverse();
    }
    res.json({ success:true, market:m, history });
  }catch(e){
    res.status(500).json({ success:false, error:e.message });
  }
});

// Profile + holdings values
// Auth helper for endpoints that must be linked to Twitch (multi-user safe)
function requireTwitchSession(req, res) {
  const u = req.session?.twitchUser;
  if (!u || (u.expiry && u.expiry <= Date.now())) {
    if (req.session) req.session.twitchUser = null;
    res.status(401).json({ success: false, error: 'Connexion Twitch obligatoire.' });
    return null;
  }
  return u;
}

// =========================================================
// BILLING (Firestore source of truth)
// - credits live in billing_users/{twitchUserId}
// - plan: free | premium
// - 1 action = 20 credits (only if not premium)
// =========================================================
const BILLING_USERS = 'billing_users';
const ENTITLEMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
function resolveBillingDocId(twitchUser){
  const primaryId = String(twitchUser?.id || '').trim();
  const altId = String((twitchUser?.login || '')).trim().toLowerCase();
  const fallbackId = String(twitchUser?.display_name || '').trim().toLowerCase();
  return primaryId || altId || fallbackId || 'unknown';
}
function getBillingAltDocIds(twitchUser){
  const ids = [
    String(twitchUser?.id || '').trim(),
    String(twitchUser?.login || '').trim().toLowerCase(),
    String(twitchUser?.display_name || '').trim().toLowerCase()
  ].filter(Boolean);
  return Array.from(new Set(ids));
}
function getAdminEntitlements(){
  return { market:true, overview:true, analytics:true, niche:true, bestTime:true, costream_match:true };
}
function getAdminCreditsFloor(){
  return Number(process.env.ADMIN_CREDITS_FLOOR || 999999);
}
function effectivePlanForUser(twitchUser, plan){
  return isAdminTwitchUser(twitchUser) ? 'admin' : String(plan || 'free').toLowerCase();
}
function isUnlimitedPlan(plan){
  const p = String(plan || '').toLowerCase();
  return p === 'admin' || p === 'premium' || p === 'pro';
}
function mergeEntitlementsForUser(twitchUser, entitlements){
  return Object.assign(
    { market:false, overview:false, analytics:false, niche:false, bestTime:false },
    entitlements || {},
    isAdminTwitchUser(twitchUser) ? getAdminEntitlements() : {}
  );
}
function computeEffectiveEntitlements(entitlements, entitlementsUntil){
  const now = Date.now();
  const ent = Object.assign({ market:false, overview:false, analytics:false, niche:false, bestTime:false }, entitlements || {});
  const until = Object.assign({}, entitlementsUntil || {});
  let changed = false;
  // Normalize Firestore timestamps / seconds to epoch ms.
  function toMs(u){
    if(!u) return 0;
    if(typeof u === 'number') return (u > 0 && u < 1e11) ? (u * 1000) : u; // seconds -> ms
    if(typeof u === 'string'){
      const n = Number(u);
      if(!Number.isFinite(n) || n <= 0) return 0;
      return (n < 1e11) ? (n * 1000) : n;
    }
    // Firestore Timestamp-like shapes
    if(typeof u.toMillis === 'function'){
      try{ return u.toMillis(); }catch(e){ return 0; }
    }
    const sec = (u._seconds ?? u.seconds);
    const ns  = (u._nanoseconds ?? u.nanoseconds);
    if(Number.isFinite(sec) && sec > 0){
      return (sec * 1000) + (Number.isFinite(ns) ? Math.floor(ns / 1e6) : 0);
    }
    return 0;
  }
  for(const k of Object.keys(ent)){
    const u = until[k];
    const ms = toMs(u);
    // If an entitlement exists without an expiry (legacy), convert it to a 7-day entitlement starting now.
    if(ent[k] === true && ms <= 0){
      until[k] = now + ENTITLEMENT_TTL_MS;
      changed = true;
      continue;
    }
    // Expire if past due.
    if(ent[k] === true && ms > 0 && ms <= now){
      ent[k] = false;
      delete until[k];
      changed = true;
    }
  }
  return { entitlements: ent, entitlementsUntil: until, changed };
}
const ACTION_COST_CREDITS = Number(process.env.ACTION_COST_CREDITS || 20);

async function getBillingDoc(twitchUser){
  if(!firestoreOk) return { credits: 0, plan: 'free', noFirestore: true, entitlements: { market:false, overview:false, analytics:false, niche:false, bestTime:false } };

  const docIds = getBillingAltDocIds(twitchUser);
  const primaryId = resolveBillingDocId(twitchUser);
  const ref = db.collection(BILLING_USERS).doc(primaryId);

  const snapshots = [];
  for(const docId of docIds){
    try{
      const snap = await db.collection(BILLING_USERS).doc(docId).get();
      if(snap.exists) snapshots.push({ id: docId, data: snap.data() || {} });
    }catch(_){ }
  }

  if(!snapshots.length){
    const init = {
      userId: primaryId,
      login: twitchUser?.login || null,
      display_name: twitchUser?.display_name || null,
      plan: isAdminTwitchUser(twitchUser) ? 'admin' : 'free',
      credits: isAdminTwitchUser(twitchUser) ? getAdminCreditsFloor() : 0,
      entitlements: mergeEntitlementsForUser(twitchUser, {}),
      entitlementsUntil: {},
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };
    await ref.set(init, { merge: true });
    return init;
  }

  const merged = {
    userId: primaryId,
    login: twitchUser?.login || snapshots.map(s=>s.data.login).find(Boolean) || null,
    display_name: twitchUser?.display_name || snapshots.map(s=>s.data.display_name).find(Boolean) || null,
    plan: 'free',
    credits: 0,
    entitlements: { market:false, overview:false, analytics:false, niche:false, bestTime:false },
    entitlementsUntil: {}
  };

  const planPriority = { free:0, premium:1, pro:2, admin:3 };
  for(const snap of snapshots){
    const cur = snap.data || {};
    const curPlan = effectivePlanForUser(twitchUser, cur.plan);
    if((planPriority[curPlan] || 0) >= (planPriority[merged.plan] || 0)) merged.plan = curPlan;
    merged.credits = Math.max(merged.credits, Number(cur.credits || 0));
    merged.entitlements = Object.assign({}, merged.entitlements, cur.entitlements || {});
    merged.entitlementsUntil = Object.assign({}, merged.entitlementsUntil, cur.entitlementsUntil || {});
    if(!merged.createdAt && cur.createdAt) merged.createdAt = cur.createdAt;
  }

  merged.plan = effectivePlanForUser(twitchUser, merged.plan);
  merged.entitlements = mergeEntitlementsForUser(twitchUser, merged.entitlements);
  if(isAdminTwitchUser(twitchUser)) merged.credits = Math.max(merged.credits, getAdminCreditsFloor());
  merged.updatedAt = admin.firestore.FieldValue.serverTimestamp();
  if(!merged.createdAt) merged.createdAt = admin.firestore.FieldValue.serverTimestamp();

  await ref.set(merged, { merge: true });

  for(const docId of docIds){
    if(docId && docId !== primaryId){
      try{
        await db.collection(BILLING_USERS).doc(docId).set({
          migratedTo: primaryId,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }catch(_){ }
    }
  }

  return merged;
}

async function getBillingRefAndDoc(twitchUser){
  const data = await getBillingDoc(twitchUser);
  return { ref: db.collection(BILLING_USERS).doc(resolveBillingDocId(twitchUser)), data };
}

async function updateBillingCredits(twitchUser, delta){
  if(!firestoreOk) return;
  const { ref, data } = await getBillingRefAndDoc(twitchUser);
  if(isAdminTwitchUser(twitchUser)){
    await ref.set({
      plan: 'admin',
      credits: Math.max(Number(data?.credits || 0), getAdminCreditsFloor()),
      entitlements: mergeEntitlementsForUser(twitchUser, data?.entitlements || {}),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return;
  }
  await ref.set({
    credits: Math.max(0, Number(data?.credits || 0) + Number(delta || 0)),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
}


async function setBillingCreditsAbsolute(twitchUser, credits){
  if(!firestoreOk) return;
  const { ref } = await getBillingRefAndDoc(twitchUser);
  const nextCredits = isAdminTwitchUser(twitchUser) ? Math.max(Number(credits || 0), getAdminCreditsFloor()) : Math.max(0, Number(credits || 0));
  await ref.set({
    credits: nextCredits,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
}

async function setBillingPlan(twitchUser, plan){
  if(!firestoreOk) return;
  const { ref } = await getBillingRefAndDoc(twitchUser);
  await ref.set({
    plan: effectivePlanForUser(twitchUser, plan),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
}

// Store (or remove) the Steam link on the Billing doc. This makes Steam persistent across browser sessions.
async function setBillingSteam(twitchUser, steam){
  if(!firestoreOk) return;
  if(!twitchUser) return;
  const { ref } = await getBillingRefAndDoc(twitchUser);
  if(!steam){
    await ref.set({ steam: admin.firestore.FieldValue.delete(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge:true });
    return;
  }
  await ref.set({
    steam: {
      steamid: String(steam.steamid||''),
      profile: steam.profile || null,
      linkedAt: steam.linkedAt ? admin.firestore.Timestamp.fromMillis(Number(steam.linkedAt)) : admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge:true });
}

async function requireActionQuota(req, res, actionName){
  const tu = requireTwitchSession(req, res);
  if(!tu) return null;
  const b = await getBillingDoc(tu);
  const plan = String(b.plan || 'free').toLowerCase();
  if(plan === 'premium') return { ok: true, plan, credits: Number(b.credits||0) };

  const credits = Number(b.credits||0);
  if(credits < ACTION_COST_CREDITS){
    res.status(402).json({ success:false, error:`Cr\u00E9dits insuffisants (${credits}). Action requiert ${ACTION_COST_CREDITS} cr\u00E9dits.`, code:'NO_CREDITS' });
    return null;
  }

  // Deduct now (server-side enforced)
  await updateBillingCredits(tu, -ACTION_COST_CREDITS);
  return { ok: true, plan, credits: credits - ACTION_COST_CREDITS };
}

app.get('/api/fantasy/profile', async (req,res)=>{
  try{
    const tu = req.session?.twitchUser;
    if(!tu){
      return res.json({ success:true, connected:false, user:'Guest', holdings:[], wallet:{cash:0}, history:[] });
    }
    if (tu.expiry && tu.expiry <= Date.now()) { req.session.twitchUser=null; return res.json({ success:true, connected:false, user:'Guest', holdings:[], wallet:{cash:0}, history:[] }); }

    const user = sanitizeText(tu.login || tu.display_name || tu.id || 'Anon', 50) || 'Anon';
    const w = await getUserWallet(user);

    const holdingsArr = holdingsToArray(w.holdings);
    const enriched = [];
    for(const it of holdingsArr){
      const m = await getMarket(it.login);
      enriched.push({
        login: it.login,
        shares: it.shares,
        price: m.price,
        value: it.shares * m.price
      });
    }

        const bill = await getBillingDoc(tu);
    // Single source of truth: billing credits == market cash
    let cash = Number(bill.credits||0);

    // One-time migration: if billing credits are 0 but legacy fantasy wallet cash exists, sync it into billing.
    if(cash <= 0 && Number(w.cash||0) > 0){
      cash = Number(w.cash||0);
      try{ await setBillingCreditsAbsolute(tu, cash); }catch(_){ }
    }

    // keep wallet cash in sync for leaderboard compatibility (do not erase holdings)
    try{ w.cash = cash; await saveUserWallet(w); }catch(_){ }res.json({ success:true, user: w.user, plan: bill.plan || 'free', credits: cash, cash, holdings: enriched });
  }catch(e){
    res.status(500).json({ success:false, error:e.message });
  }
});

// Invest (amount in credits -> shares at current market price)
app.post('/api/fantasy/invest', async (req,res)=>{
  try{
    const tu = requireTwitchSession(req, res);
    if(!tu) return;
    const user = sanitizeText(tu.login || tu.display_name || tu.id || 'Anon', 50) || 'Anon';
    // Market action consumes credits unless Premium
    const quota = await requireActionQuota(req, res, 'market_trade');
    if(!quota) return;
    const login = sanitizeText(req.body.streamer || '', 50).toLowerCase();
    const amount = Number(req.body.amount||0);

    if(!login || !amount || amount<=0) return res.status(400).json({ success:false, error:'Streamer + montant requis.' });

    const w = await getUserWallet(user);

    const bill = await getBillingDoc(tu);
    const credits = Number(bill.credits||0);
    if(amount > credits) return res.status(400).json({ success:false, error:'Cr\u00E9dits insuffisants.' });

    const isNew = !w.holdings || !w.holdings[login];
    const distinct = Object.keys(w.holdings || {}).length;
    if(isNew && distinct >= FANTASY_MAX_HOLDINGS){
      return res.status(400).json({ success:false, error:`Limite: ${FANTASY_MAX_HOLDINGS} streamers max.` });
    }

    const m = await getMarket(login);
    const shares = Math.max(1, Math.floor(amount / m.price));
    const cost = shares * m.price;

        // Deduct from billing credits (single source of truth)
    await updateBillingCredits(tu, -cost);
    // Keep fantasy wallet cash mirrored (for leaderboard)
    w.cash = credits - cost;
    w.holdings = w.holdings || {};
    w.holdings[login] = w.holdings[login] || { shares: 0 };
    w.holdings[login].shares += shares;

    await saveUserWallet(w);
    await bumpShares(login, shares);

        res.json({ success:true, shares, cost, price: m.price });
  }catch(e){
    res.status(500).json({ success:false, error:e.message });
  }
});

// Sell (amount in credits -> shares to sell)
app.post('/api/fantasy/sell', async (req,res)=>{
  try{
    const tu = requireTwitchSession(req, res);
    if(!tu) return;
    const user = sanitizeText(tu.login || tu.display_name || tu.id || 'Anon', 50) || 'Anon';
    // Market action consumes credits unless Premium
    const quota = await requireActionQuota(req, res, 'market_trade');
    if(!quota) return;
    const login = sanitizeText(req.body.streamer || '', 50).toLowerCase();
    const amount = Number(req.body.amount||0);

    if(!login || !amount || amount<=0) return res.status(400).json({ success:false, error:'Streamer + montant requis.' });

    const w = await getUserWallet(user);

    const bill = await getBillingDoc(tu);
    const credits = Number(bill.credits||0);

    const have = Number(w.holdings?.[login]?.shares || 0);
    if(!have) return res.status(400).json({ success:false, error:'Aucune position sur ce streamer.' });

    const m = await getMarket(login);
    const sharesToSell = clamp(Math.floor(amount / m.price), 1, have);
    const proceeds = sharesToSell * m.price;

    w.holdings[login].shares -= sharesToSell;
    if(w.holdings[login].shares <= 0) delete w.holdings[login];
        // Credit proceeds to billing credits (single source of truth)
    await updateBillingCredits(tu, +proceeds);
    // Keep fantasy wallet cash mirrored (for leaderboard)
    w.cash = credits + proceeds;

    await saveUserWallet(w);
    await bumpShares(login, -sharesToSell);

    res.json({ success:true, shares: sharesToSell, proceeds, price: m.price });
  }catch(e){
    res.status(500).json({ success:false, error:e.message });
  }
});

// Leaderboard by net worth
app.get('/api/fantasy/leaderboard', async (req,res)=>{
  try{
    let users = [];
    if(firestoreOk){
      const snap = await db.collection(FANTASY_USERS).limit(50).get();
      users = snap.docs.map(d=>d.data());
    }else{
      global.__inMemWallet = global.__inMemWallet || new Map();
      users = Array.from(global.__inMemWallet.values());
    }

    const items = [];
    for(const u of users){
      const holdingsArr = holdingsToArray(u.holdings);
      let worth = Number(u.cash||0);
      for(const it of holdingsArr){
        const m = await getMarket(it.login);
        worth += it.shares * m.price;
      }
      items.push({ user: u.user, netWorth: worth });
    }
    items.sort((a,b)=>b.netWorth-a.netWorth);
    res.json({ success:true, items: items.slice(0,20) });
  }catch(e){
    res.status(500).json({ success:false, error:e.message });
  }
});


const ADMIN_TWITCH_LOGINS = new Set(String(process.env.ADMIN_TWITCH_LOGINS || '').split(',').map(s => String(s || '').trim().toLowerCase()).filter(Boolean));
function getAdminTwitchIds(){
  return String(process.env.ADMIN_TWITCH_IDS || '')
    .split(',')
    .map(s => String(s || '').trim())
    .filter(Boolean);
}
function isAdminTwitchUser(u){
  if(!u) return false;
  const login = String(u.login || u.display_name || '').trim().toLowerCase();
  const uid = String(u.id || '').trim();
  if(login && ADMIN_TWITCH_LOGINS.has(login)) return true;
  if(uid && getAdminTwitchIds().includes(uid)) return true;
  return false;
}

// =========================================================
// BILLING API
// =========================================================
app.get('/api/billing/me', async (req,res)=>{
  try{
    res.set('Cache-Control','no-store');
    const tu = req.session?.twitchUser;
    if(!tu){
      return res.json({ success:true, connected:false, is_admin:false, role:'guest', plan:'free', credits:0, premium:false, pro:false });
    }
    if (tu.expiry && tu.expiry <= Date.now()) { req.session.twitchUser=null; return res.json({ success:true, connected:false, is_admin:false, role:'guest', plan:'free', credits:0, premium:false, pro:false }); }

    let b = await getBillingDoc(tu);

    // Migration safety: if billing credits are 0 but fantasy wallet cash exists, sync it once.
    if(Number(b.credits||0) <= 0){
      try{
        const userKey = sanitizeText(tu.login || tu.display_name || tu.id || 'Anon', 50) || 'Anon';
        const w = await getUserWallet(userKey);
        if(Number(w.cash||0) > 0){
          await setBillingCreditsAbsolute(tu, Number(w.cash||0));
          b = await getBillingDoc(tu);
        }
      }catch(_){}
    }

    // Apply 7-day entitlement expiry (server-side source of truth)
    const eff = computeEffectiveEntitlements(b.entitlements || {}, b.entitlementsUntil || {});
    if(eff.changed){
      try{
        const id = resolveBillingDocId(tu);
        await db.collection(BILLING_USERS).doc(id).set({ entitlements: eff.entitlements, entitlementsUntil: eff.entitlementsUntil, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge:true });
      }catch(_){}
    }

    const steam = b.steam && b.steam.steamid ? { connected:true, steamid:b.steam.steamid, profile:b.steam.profile || null } : { connected:false };
    const isAdmin = isAdminTwitchUser(tu);
    const finalPlan = effectivePlanForUser(tu, b.plan || 'free');
    const finalEntitlements = mergeEntitlementsForUser(tu, eff.entitlements);
    const finalCredits = isAdmin ? Math.max(Number(b.credits||0), getAdminCreditsFloor()) : Number(b.credits||0);
    res.json({
      success:true,
      connected:true,
      is_connected:true,
      is_admin:isAdmin,
      role:isAdmin ? 'admin' : 'user',
      login: tu.login || '',
      twitch_user_id: tu.id || '',
      plan: finalPlan,
      credits: finalCredits,
      entitlements: finalEntitlements,
      entitlementsUntil: eff.entitlementsUntil,
      steam
    });
  }catch(e){
    res.status(500).json({ success:false, error:e.message });
  }
});

// Unlock a premium feature with credits (200 by default)
app.post('/api/billing/unlock-feature', async (req,res)=>{
  try{
    const tu = requireTwitchSession(req, res);
    if(!tu) return;
    if(!firestoreOk) return res.status(503).json({ success:false, error:'firestore_unavailable' });

    const feature = String((req.body && req.body.feature) || '').trim();
    const cost = Number((req.body && req.body.cost) || 200);

    const allowed = ['overview','analytics','niche','bestTime'];
    if(!allowed.includes(feature)) return res.status(400).json({ success:false, error:'invalid_feature' });

    const { ref, data: seedData } = await getBillingRefAndDoc(tu);

    await db.runTransaction(async (tx)=>{
      const snap = await tx.get(ref);
      const cur = snap.exists ? snap.data() : (seedData || {});
      const plan = effectivePlanForUser(tu, cur.plan || 'free');
      const ent = mergeEntitlementsForUser(tu, cur.entitlements || {});
      const until = Object.assign({}, cur.entitlementsUntil || {});
      const credits = Number(cur.credits || 0);
      const now = Date.now();

      // Premium/Pro/Admin: just mark as unlocked
      if(isUnlimitedPlan(plan)){
        ent[feature] = true;
        until[feature] = now + ENTITLEMENT_TTL_MS;
        tx.set(ref, { entitlements: ent, entitlementsUntil: until, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge:true });
        return;
      }

      const isActive = (ent[feature] === true) && (!until[feature] || Number(until[feature]) > now);
      if(isActive) return; // already unlocked (active)
      // If expired, allow renew by spending credits again
      if(credits < cost) throw new Error('credits_insufficient');

      ent[feature] = true;
      until[feature] = now + ENTITLEMENT_TTL_MS;
      tx.set(ref, {
        credits: credits - cost,
        entitlements: ent,
        entitlementsUntil: until,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge:true });
    });

    const b = await ref.get();
    const data = b.data() || {};
    res.json({ success:true, credits:Number(data.credits||0), plan:data.plan||'free', entitlements:data.entitlements||{} });
  }catch(e){
    const msg = e.message === 'credits_insufficient' ? 'credits_insufficient' : e.message;
    res.status(400).json({ success:false, error: msg });
  }
});

// Unlock Market access with credits (Pass Marché)
app.post('/api/billing/unlock-market', async (req,res)=>{
  try{
    const tu = requireTwitchSession(req, res);
    if(!tu) return;
    if(!firestoreOk) return res.status(503).json({ success:false, error:'firestore_unavailable' });

    const cost = Number((req.body && req.body.cost) || 200);

    const { ref, data: seedData } = await getBillingRefAndDoc(tu);

    await db.runTransaction(async (tx)=>{
      const snap = await tx.get(ref);
      const cur = snap.exists ? snap.data() : (seedData || {});
      const plan = effectivePlanForUser(tu, cur.plan || 'free');
      const ent = mergeEntitlementsForUser(tu, cur.entitlements || {});
      const until = Object.assign({}, cur.entitlementsUntil || {});
      const credits = Number(cur.credits || 0);
      const now = Date.now();

      // Premium/Pro/Admin: just mark as unlocked
      if(isUnlimitedPlan(plan)){
        ent.market = true;
        until.market = now + ENTITLEMENT_TTL_MS;
        tx.set(ref, { entitlements: ent, entitlementsUntil: until, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge:true });
        return;
      }

      const isActive = (ent.market === true) && (!until.market || Number(until.market) > now);
      if(isActive) return; // already unlocked (active)
      // If expired, allow renew by spending credits again
      if(credits < cost) throw new Error('credits_insufficient');

      ent.market = true;
      until.market = now + ENTITLEMENT_TTL_MS;
      tx.set(ref, {
        credits: credits - cost,
        entitlements: ent,
        entitlementsUntil: until,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge:true });
    });

    const b = await ref.get();
    const data = b.data() || {};
    res.json({ success:true, credits:Number(data.credits||0), plan:data.plan||'free', entitlements:data.entitlements||{} });
  }catch(e){
    if(String(e.message||'') === 'credits_insufficient'){
      return res.status(400).json({ success:false, error:'credits_insufficient' });
    }
    res.status(500).json({ success:false, error:e.message });
  }
});


// Server-side Market access decision (single source of truth)
app.get('/api/market/access', async (req,res)=>{
  try{
    const tu = req.session?.twitchUser;
    if(!tu){
      return res.json({ success:true, connected:false, allowed:false, reason:'TWITCH_AUTH_REQUIRED' });
    }
    if (tu.expiry && tu.expiry <= Date.now()) { req.session.twitchUser=null; return res.json({ success:true, connected:false, allowed:false, reason:'TWITCH_AUTH_EXPIRED' }); }

    let b = await getBillingDoc(tu);
    // Keep market/access consistent with /api/billing/me: if billing credits are empty but fantasy wallet cash exists,
    // sync once to avoid "paid but denied" loops.
    if(Number(b.credits||0) <= 0){
      try{
        const userKey = sanitizeText(tu.login || tu.display_name || tu.id || 'Anon', 50) || 'Anon';
        const w = await getUserWallet(userKey);
        if(Number(w.cash||0) > 0){
          await setBillingCreditsAbsolute(tu, Number(w.cash||0));
          b = await getBillingDoc(tu);
        }
      }catch(_){ }
    }

    const plan = effectivePlanForUser(tu, b.plan || 'free');
    const credits = isAdminTwitchUser(tu) ? Math.max(Number(b.credits || 0), getAdminCreditsFloor()) : Number(b.credits || 0);
    const eff = computeEffectiveEntitlements(b.entitlements || {}, b.entitlementsUntil || {});
    const ent = mergeEntitlementsForUser(tu, eff.entitlements);

    // holdings from fantasy wallet (if any)
    let holdingsCount = 0;
    try{
      const userKey = sanitizeText(tu.login || tu.display_name || tu.id || 'Anon', 50) || 'Anon';
      const w = await getUserWallet(userKey);
      holdingsCount = Array.isArray(w.holdings) ? w.holdings.length : 0;
    }catch(_){}

    const isAdmin = isAdminTwitchUser(tu);
    const allowed =
      isAdmin ||
      isUnlimitedPlan(plan) ||
      (ent && ent.market === true) ||
      holdingsCount > 0;

    res.set('Cache-Control','no-store');
    res.json({ success:true, connected:true, allowed, is_admin:isAdmin, role:isAdmin ? 'admin' : 'user', plan, credits, entitlements: ent, holdingsCount });
  }catch(e){
    res.status(500).json({ success:false, error:e.message });
  }
});

async function setBillingStripeState(twitchUser, stripeState){
  if(!firestoreOk || !twitchUser) return;
  const { ref } = await getBillingRefAndDoc(twitchUser);
  const clean = Object.assign({}, stripeState || {});
  Object.keys(clean).forEach((k)=>{ if(clean[k] === undefined) delete clean[k]; });
  await ref.set({
    stripe: Object.assign({}, clean, { updatedAt: admin.firestore.FieldValue.serverTimestamp() }),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge:true });
}

async function findBillingIdentityByStripeRefs({ customerId, subscriptionId, metadata }){
  if(metadata && (metadata.twitch_user_id || metadata.twitch_login)){
    return {
      id: String(metadata.twitch_user_id || '').trim(),
      login: String(metadata.twitch_login || '').trim().toLowerCase(),
      display_name: String(metadata.twitch_login || metadata.twitch_user_id || '').trim() || null
    };
  }
  if(!firestoreOk) return null;
  const queries = [];
  if(subscriptionId) queries.push(['stripe.subscriptionId', String(subscriptionId)]);
  if(customerId) queries.push(['stripe.customerId', String(customerId)]);
  for(const [field, value] of queries){
    try{
      const snap = await db.collection(BILLING_USERS).where(field, '==', value).limit(1).get();
      if(!snap.empty){
        const data = snap.docs[0].data() || {};
        return {
          id: String(data.userId || '').trim(),
          login: String(data.login || '').trim().toLowerCase(),
          display_name: String(data.display_name || data.login || data.userId || '').trim() || null
        };
      }
    }catch(_){ }
  }
  return null;
}

async function markStripeEventProcessed(event){
  if(!firestoreOk) return true;
  const ref = db.collection(STRIPE_EVENTS).doc(String(event.id));
  const snap = await ref.get();
  if(snap.exists) return false;
  await ref.set({
    id: String(event.id),
    type: String(event.type || ''),
    created: Number(event.created || Date.now()),
    processedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge:false });
  return true;
}

async function applyStripeSessionPurchase(sessionObj){
  const md = sessionObj?.metadata || {};
  const twitchUser = {
    id: String(md.twitch_user_id || sessionObj?.client_reference_id || '').trim(),
    login: String(md.twitch_login || '').trim().toLowerCase(),
    display_name: String(md.twitch_login || md.twitch_user_id || sessionObj?.client_reference_id || '').trim() || null
  };
  if(!twitchUser.id && !twitchUser.login) throw new Error('Identité Twitch absente dans la session Stripe');

  const sku = String(md.sku || '').trim();
  const credits = Number(md.credits || 0);
  const plan = String(md.plan || '').trim().toLowerCase();

  if(sessionObj.mode === 'payment' && credits > 0){
    await updateBillingCredits(twitchUser, credits);
  }
  if(sessionObj.mode === 'subscription' && (plan === 'premium' || sku === 'premium_monthly')){
    await setBillingPlan(twitchUser, 'premium');
  }

  await setBillingStripeState(twitchUser, {
    customerId: sessionObj.customer || undefined,
    subscriptionId: sessionObj.subscription || undefined,
    lastCheckoutSessionId: sessionObj.id || undefined,
    lastPaymentIntentId: sessionObj.payment_intent || undefined,
    lastSku: sku || undefined,
    lastMode: sessionObj.mode || undefined,
    lastPaidAt: Date.now()
  });
}

async function applyStripeSubscriptionStateFromObject(subscriptionObj){
  const twitchUser = await findBillingIdentityByStripeRefs({
    customerId: subscriptionObj?.customer,
    subscriptionId: subscriptionObj?.id,
    metadata: subscriptionObj?.metadata || {}
  });
  if(!twitchUser) return;

  const status = String(subscriptionObj?.status || '').toLowerCase();
  const active = ['active','trialing','past_due'].includes(status);
  await setBillingPlan(twitchUser, active ? 'premium' : 'free');
  await setBillingStripeState(twitchUser, {
    customerId: subscriptionObj?.customer || undefined,
    subscriptionId: subscriptionObj?.id || undefined,
    subscriptionStatus: status || undefined,
    cancelAtPeriodEnd: Boolean(subscriptionObj?.cancel_at_period_end),
    currentPeriodEnd: subscriptionObj?.current_period_end ? Number(subscriptionObj.current_period_end) * 1000 : undefined
  });
}

// Stripe (optional). If not configured, returns a clear error.
let stripe = null;
try{
  if(process.env.STRIPE_SECRET_KEY){
    // eslint-disable-next-line global-require
    stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  }
}catch(_){ stripe = null; }

app.post('/api/billing/create-checkout-session', async (req,res)=>{
  try{
    const tu = requireTwitchSession(req, res);
    if(!tu) return;

    if(!stripe) return res.status(501).json({ success:false, error:'Stripe non configur\u00E9 (STRIPE_SECRET_KEY manquant).'});

    const sku = String(req.body?.sku || '').trim();
    const success_url = (process.env.BILLING_SUCCESS_URL || (req.protocol + '://' + req.get('host') + '/pricing'));
    const cancel_url  = (process.env.BILLING_CANCEL_URL  || (req.protocol + '://' + req.get('host') + '/pricing'));

    // Map sku -> priceId + metadata
    const map = {
      credits_500:  { price: process.env.STRIPE_PRICE_CREDITS_500,  mode:'payment',  credits: 500 },
      credits_1250: { price: process.env.STRIPE_PRICE_CREDITS_1250, mode:'payment',  credits: 1250 },
      premium_monthly: { price: process.env.STRIPE_PRICE_PREMIUM_MONTHLY, mode:'subscription', plan:'premium' }
    };
    const item = map[sku];
    if(!item || !item.price){
      return res.status(400).json({ success:false, error:'SKU invalide ou Price ID manquant c\u00F4t\u00E9 serveur.' });
    }

    const metadata = {
      sku,
      twitch_user_id: String(tu.id || ''),
      twitch_login: String(tu.login || ''),
      credits: item.credits ? String(item.credits) : '',
      plan: item.plan || ''
    };

    const session = await stripe.checkout.sessions.create({
      mode: item.mode,
      line_items: [{ price: item.price, quantity: 1 }],
      success_url: success_url + '?success=1',
      cancel_url: cancel_url + '?canceled=1',
      client_reference_id: String(tu.id || tu.login || ''),
      metadata,
      customer_creation: item.mode === 'payment' ? 'always' : undefined,
      subscription_data: item.mode === 'subscription' ? { metadata } : undefined
    });

    res.json({ success:true, url: session.url });
  }catch(e){
    res.status(500).json({ success:false, error:e.message });
  }
});

// Dev helper: grant credits / set plan (disabled in production)
if(process.env.NODE_ENV !== 'production'){
  app.post('/api/billing/dev/grant', async (req,res)=>{
    try{
      const tu = requireTwitchSession(req, res);
      if(!tu) return;
      const credits = Number(req.body?.credits||0);
      const plan = req.body?.plan ? String(req.body.plan) : null;
      if(credits) await updateBillingCredits(tu, credits);
      if(plan) await setBillingPlan(tu, plan);
      const b = await getBillingDoc(tu);
      res.json({ success:true, plan: b.plan||'free', credits: Number(b.credits||0) });
    }catch(e){
      res.status(500).json({ success:false, error:e.message });
    }
  });
}




// Autonomous bounded Twitch sample: one global 5-minute slot via MySQL.
// Enabled only on the production Node process with real Twitch and MySQL config.
// Setting SWAPP_LIVE_TRENDS_ENABLED=0 is the emergency off switch.
const SWAPP_LIVE_TRENDS_ENABLED=IS_PROD &&
  process.env.SWAPP_LIVE_TRENDS_ENABLED!=='0' &&
  Boolean(newsMysqlUrl && TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET);
let swappLiveTrendCollector=null;
let swappLiveTrendPool=null;
if(SWAPP_LIVE_TRENDS_ENABLED){
 try{
  const mysqlUrl=new URL(newsMysqlUrl);
  if(mysqlUrl.protocol!=='mysql:'||!mysqlUrl.hostname||!mysqlUrl.username)throw Error('mysql-url-invalid');
  const trendPool=require('mysql2/promise').createPool({
   uri:newsMysqlUrl,connectionLimit:1,waitForConnections:true,queueLimit:4,
   connectTimeout:5000,enableKeepAlive:true,timezone:'Z'
  });
  const {createTrendCollector}=require('./modules/swapp-autonomy/live-trends');
  const {replayTitle}=require('./modules/swapp-discovery-diversity');
  async function fetchLiveTrendSample(){
   let timer;
   try{
    const data=await Promise.race([
     twitchAPI('streams?first=100&language=fr'),
     new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('sample_timeout')),12000);timer.unref?.();})
    ]);
    return data?.data;
   }finally{clearTimeout(timer);}
  }
  swappLiveTrendCollector=createTrendCollector({
   db:trendPool,fetchStreams:fetchLiveTrendSample,replayTitle,enabled:true,
   log:code=>console.warn('[SWAPP LIVE TRENDS] collector',code)
  });
  swappLiveTrendPool=trendPool;
  swappLiveTrendCollector.start();
 }catch(_){console.warn('[SWAPP LIVE TRENDS] unavailable');}
}
app.get('/api/swapp/autonomy/live-trends',heavyLimiter,async(_req,res)=>{
 res.set('Cache-Control','no-store');
 res.set('X-Content-Type-Options','nosniff');
 if(!swappLiveTrendCollector)return res.status(503).json({success:false,state:'disabled',enabled:false});
 try{
  const report=await swappLiveTrendCollector.report();
  return res.json({success:true,...report});
 }catch(_){return res.status(503).json({success:false,state:'unavailable',games:[]});}
});

// Editorial opportunities share the already-open trends pool; no new connections.
// Missing modules during a partial Hostinger upload cannot break the site.
try{
 require('./modules/swapp-autonomy/editorial-radar-router').registerEditorialRadar(app,{
  getTrends:()=>swappLiveTrendCollector?swappLiveTrendCollector.report():Promise.resolve({state:'disabled'}),
  getPool:()=>swappLiveTrendPool,limiter:heavyLimiter
 });
}catch(_){
 console.warn('[SWAPP EDITORIAL RADAR] module_unavailable');
 app.get('/api/swapp/autonomy/editorial-opportunities',heavyLimiter,(_req,res)=>{
  res.set('Cache-Control','no-store');
  return res.status(503).json({success:false,state:'unavailable',opportunities:[]});
 });
}

app.get('/api/discovery/home-lives', heavyLimiter, async (req,res)=>{
  try{
    const lang = String(req.query.lang || 'fr').trim().toLowerCase();
    const limit = Math.max(1, Math.min(24, Number(req.query.limit || 3)));
    const out=[]; const seen=new Set();
    function push(x, source){
      if(!x) return;
      const login = String(x.login || x.user_login || x.host_login || x.room || x.display_name || x.user_name || '').toLowerCase();
      const key=(source||x.platform||'live')+':'+login+':'+String(x.id||'');
      if(!login || seen.has(key)) return;
      seen.add(key);
      const viewers=Number(x.viewer_count ?? x.viewers ?? 0) || 0;
      out.push({
        ...x,
        platform: source || x.platform || 'twitch',
        login: x.login || x.user_login || x.host_login || x.room || '',
        display_name: x.display_name || x.user_name || x.host_name || x.login || x.room || 'Live',
        game_name: x.game_name || x.category || x.game || 'Live',
        viewer_count: viewers,
        thumbnail_url: String(x.thumbnail_url || x.img || '').replace('{width}','1280').replace('{height}','720')
      });
    }

    // Oryon native lives first if present.
    try{ for(const x of discoverNativeItemsFor('', 100000, 'both')) push(x, 'oryon'); }catch(_){ }

    // Twitch public, progressive broadening. No followed fallback here.
    if(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET){
      const endpoints = [
        `streams?first=100&language=${encodeURIComponent(lang)}`,
        'streams?first=100'
      ];
      for(const ep of endpoints){
        try{
          const tr = await twitchAPI(ep);
          for(const s of (tr.data||[])) push(s, 'twitch');
          if(out.length >= limit) break;
        }catch(e){ console.warn('[HOME DISCOVERY] Twitch public failed:', e.message); }
      }
    }

    // The previous global viewer sort could bury every native SWAPP live.
    // Reserve bounded native visibility and diversify only the existing pool.
    // No new provider request, viewer tracking or paid recommendation engine.
    const ranked=require('./modules/swapp-home-discovery').rankHomeLives(out,{limit});
    const reportable=fairMetrics.enabled()?ranked.map(item=>({...item,fairProof:fairMetrics.issue(item,{placement:'home'})})):ranked;
    // Derived from already-fetched streams: no extra provider requests or SQL.
    let liveCuration=null;
    try{
      liveCuration=require('./modules/swapp-autonomy/live-curation')
        .createLiveCuration({items:reportable,candidates:out});
    }catch(_){console.warn('[SWAPP LIVE CURATION] unavailable');}
    if(fairMetrics.enabled())res.set('Cache-Control','private, no-store');
    if(fairOffers.enabled())res.once('finish',()=>{
      if(res.statusCode===200)fairOffers.capture(reportable,{placement:'home'});
    });
    res.json({ success:true, items: reportable, liveCuration, fairMetrics:{enabled:fairMetrics.enabled(),placement:'home',sample:'opt-in-only'}, source: ranked.length?'public-discovery':'empty', twitchConfigured:!!(TWITCH_CLIENT_ID&&TWITCH_CLIENT_SECRET), firestore:!!firestoreOk });
  }catch(e){ res.json({ success:false, error:e.message, items:[] }); }
});



// SWAPP Spotlight MVP: schedule verified Twitch streams alongside first-party game journalism.
const SWAPP_SPOTLIGHT_ENABLED=process.env.SWAPP_SPOTLIGHT_ENABLED==='1';
const {createSpotlightStore,apiError:spotlightError}=require('./modules/swapp-spotlight');
let spotlightDbPool=null;
function spotlightPool(){
  if(!(SWAPP_SPOTLIGHT_ENABLED||SWAPP_TV_QUEUE_ENABLED)||!SWAPP_MYSQL_ACCOUNTS)return null;
  if(socialInteractionsPool)return socialInteractionsPool;
  if(spotlightDbPool)return spotlightDbPool;
  const uri=process.env.SWAPP_MYSQL_URL;
  if(!uri)return null;
  try{
    const check=new URL(uri);
    if(check.protocol!=='mysql:'||!check.hostname||!check.username||!check.pathname||check.pathname==='/')return null;
    spotlightDbPool=require('mysql2/promise').createPool({
      uri,connectionLimit:3,waitForConnections:true,queueLimit:20,connectTimeout:5000,
      enableKeepAlive:true,timezone:'Z'
    });
    return spotlightDbPool;
  }catch(_){return null;}
}
const SWAPP_PREMIERE_INTEREST_ENABLED=process.env.SWAPP_PREMIERE_INTEREST_ENABLED==='1';
let swappPremiereDbPool=null;
function swappPremierePool(){
  if(!SWAPP_PREMIERE_INTEREST_ENABLED||!SWAPP_MYSQL_ACCOUNTS)return null;
  if(socialInteractionsPool)return socialInteractionsPool;
  const shared=spotlightPool();
  if(shared)return shared;
  if(swappPremiereDbPool)return swappPremiereDbPool;
  const uri=process.env.SWAPP_MYSQL_URL;
  if(!uri)return null;
  try{
    const u=new URL(uri);
    if(u.protocol!=='mysql:'||!u.hostname||!u.username||!u.pathname||u.pathname==='/')return null;
    swappPremiereDbPool=require('mysql2/promise').createPool({
      uri,connectionLimit:2,waitForConnections:true,queueLimit:20,connectTimeout:5000,
      enableKeepAlive:true,timezone:'Z'
    });
    return swappPremiereDbPool;
  }catch(_){return null}
}
const {createInterestStore,registerPremiereInterest}=require('./modules/swapp-premiere-interest');
const swappPremiereStore=createInterestStore({getPool:swappPremierePool});
registerPremiereInterest(app,{
  store:swappPremiereStore,
  enabled:()=>SWAPP_PREMIERE_INTEREST_ENABLED&&SWAPP_MYSQL_ACCOUNTS&&Boolean(swappPremierePool()),
  verifyGame:async game=>spotlightPublishedGame(game),
  restoreSession:restoreOryonSessionFromRememberCookie,
  findUser:async id=>{
    await ORYON_USERS_READY.catch(()=>{});
    if(!swappMysqlAccountsReady){
      await swappMysqlAccountsRecovery.ensure();
      if(!swappMysqlAccountsReady)return null;
    }
    return (readOryonUsers().users||[]).find(user=>String(user?.id)===String(id))||null;
  },
  isProd:IS_PROD
});
const spotlightStore=createSpotlightStore({getPool:spotlightPool});
const {createSpotlightNotices,qualifiesForSpotlight,MIN_FEATURE_VIEWERS}=require('./modules/swapp-spotlight-notices');
const spotlightNotices=createSpotlightNotices({getPool:spotlightPool});
const spotlightLiveCache=new Map();
let spotlightPublishedGamesCache={until:0,games:[]};
async function spotlightPublishedGame(game){
  if(!newsUseMysql&&!firestoreOk)throw spotlightError('spotlight_articles_unavailable',503);
  let games=spotlightPublishedGamesCache.games;
  if(Date.now()>=spotlightPublishedGamesCache.until){
    const snap=await newsStorage.collection('swapp_news_articles').where('status','==','published').limit(500).get();
    const {editorialGame}=require('./modules/swapp-news/game-identity');
    games=(snap.docs||[]).map(doc=>editorialGame(doc.data()||{})).filter(Boolean);
    spotlightPublishedGamesCache={until:Date.now()+120000,games};
  }
  const {equivalent}=require('./modules/swapp-news/game-identity');
  if(!games.some(title=>equivalent(title,game)))throw spotlightError('spotlight_game_not_covered',422);
}

function spotlightHandleError(error,res,req){
  if(error?.code==='ER_DUP_ENTRY')return res.status(409).json({success:false,error:'slot_already_reserved'});
  if(error?.status&&error.status<500)return res.status(error.status).json({success:false,error:error.message});
  recordSwappError('spotlight',req,error);
  return res.status(503).json({success:false,error:'spotlight_temporarily_unavailable'});
}
async function spotlightAuthorized(req,res,{tv=false}={}){
  if(!(tv?SWAPP_TV_QUEUE_ENABLED:SWAPP_SPOTLIGHT_ENABLED)||!SWAPP_MYSQL_ACCOUNTS)
    throw spotlightError('spotlight_not_enabled',503);
  await restoreOryonSessionFromRememberCookie(req,res,{allowUserRecovery:false});
  const id=req.session?.oryonUser?.id;
  if(!id)throw spotlightError('swapp_account_required',401);
  await ORYON_USERS_READY.catch(()=>{});
  if(!swappMysqlAccountsReady){
    await swappMysqlAccountsRecovery.ensure();
    if(!swappMysqlAccountsReady)throw spotlightError('swapp_account_storage_unavailable',503);
  }
  const user=(readOryonUsers().users||[]).find(x=>String(x.id)===String(id));
  if(!user)throw spotlightError('swapp_account_not_found',401);
  return user;
}
function spotlightWriteAllowed(req){
  if(req.get('x-swapp-spotlight-action')!=='creator')throw spotlightError('spotlight_action_header_required',403);
  const origin=req.get('origin');
  if(origin){
    let host='';
    try{const u=new URL(origin);if(u.protocol==='https:'||!IS_PROD&&u.protocol==='http:')host=u.host.toLowerCase()}catch(_){}
    if(host!==String(req.get('host')||'').toLowerCase())throw spotlightError('origin_denied',403);
  }
}
function spotlightId(req){
  const raw=String(req.params.id||'');
  if(!/^[1-9]\d{0,14}$/.test(raw))throw spotlightError('invalid_reservation_id');
  return raw;
}
async function spotlightStreamState(booking){
  const now=Date.now(),start=Date.parse(booking.start_at),end=Date.parse(booking.end_at);
  if(!Number.isFinite(start)||!Number.isFinite(end))return {state:'unverified'};
  if(now<start)return {state:'scheduled'};
  if(now>=end)return {state:'finished'};
  if(!TWITCH_CLIENT_ID||!TWITCH_CLIENT_SECRET)return {state:'verification_unavailable'};
  const id=String(booking.twitch_user_id||'');
  let hit=spotlightLiveCache.get(id);
  if(!hit||hit.until<=now){
    try{
      const response=await twitchAPI('streams?user_id='+encodeURIComponent(id)+'&first=1');
      hit={until:now+45000,live:Array.isArray(response?.data)?response.data[0]||null:null,available:true};
    }catch(_){hit={until:now+15000,live:null,available:false}}
    if(spotlightLiveCache.size>150)spotlightLiveCache.clear();
    spotlightLiveCache.set(id,hit);
  }
  if(!hit.available)return {state:'verification_unavailable'};
  const live=hit.live;
  if(!live||String(live.user_id)!==id)return {state:'offline'};
  // Compare an immutable Twitch game ID, not a fuzzy game-title substring.
  if(String(live.game_id)!==String(booking.twitch_game_id))return {state:'wrong_game'};
  return {state:'live_verified',viewers:Math.max(0,Number(live.viewer_count)||0),
    title:String(live.title||'').slice(0,130)};
}
app.get('/api/creator/spotlight/status',async(_req,res)=>{
  res.set('Cache-Control','no-store');
  if(SWAPP_SPOTLIGHT_ENABLED&&SWAPP_MYSQL_ACCOUNTS){
    await ORYON_USERS_READY.catch(()=>{});
    if(!swappMysqlAccountsReady)await swappMysqlAccountsRecovery.ensure();
  }
  res.json({success:true,enabled:Boolean(SWAPP_SPOTLIGHT_ENABLED&&SWAPP_MYSQL_ACCOUNTS&&swappMysqlAccountsReady&&spotlightPool()&&TWITCH_CLIENT_ID&&TWITCH_CLIENT_SECRET&&firestoreOk),
    accounts_mysql:SWAPP_MYSQL_ACCOUNTS&&swappMysqlAccountsReady,
    twitch_api_configured:Boolean(TWITCH_CLIENT_ID&&TWITCH_CLIENT_SECRET)});
});
app.get('/api/creator/spotlight',heavyLimiter,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
    if(!SWAPP_SPOTLIGHT_ENABLED||!SWAPP_MYSQL_ACCOUNTS)throw spotlightError('spotlight_not_enabled',503);
    const game=String(req.query.game||'');
    const {validateGame}=require('./modules/swapp-spotlight');
    validateGame(game);
    const list=await spotlightStore.list(game,{limit:12});
    // Verify only the current slot; never falsely claim a scheduled streamer is online.
    const now=Date.now(),current=list.filter(b=>Date.parse(b.start_at)<=now&&now<Date.parse(b.end_at)).slice(0,1);
    const states=new Map(await Promise.all(current.map(async b=>{
      const live=await spotlightStreamState({...b,twitch_user_id:await spotlightTwitchId(b.id)});
      if(qualifiesForSpotlight(live)){
        // Record once for the connected creator. A database error must never
        // fabricate a missing public live or interrupt the reader experience.
        await spotlightNotices.record(b,live).catch(error=>
          console.warn('[SWAPP SPOTLIGHT] Notification indisponible:',String(error.message||error).slice(0,90)));
      }
      return [b.id,live.state==='live_verified'&&!qualifiesForSpotlight(live)
        ?{state:'below_minimum_audience',minViewers:MIN_FEATURE_VIEWERS}:live];
    })));
    res.json({success:true,game,minSpotlightViewers:MIN_FEATURE_VIEWERS,
      items:list.map(b=>({...b,live:states.get(b.id)||{state:'scheduled'}}))});
  }catch(e){spotlightHandleError(e,res,req);}
});
// Fetch Twitch IDs from private reservation rows, never disclose them to the browser.
async function spotlightTwitchId(id){
  const pool=spotlightPool();
  if(!pool)return '';
  const [rows]=await pool.execute('SELECT twitch_user_id FROM swapp_creator_spotlight WHERE id=? AND status=\'reserved\' LIMIT 1',[id]);
  return String(rows[0]?.twitch_user_id||'');
}
app.get('/api/creator/spotlight/mine',heavyLimiter,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
    const user=await spotlightAuthorized(req,res);
    const list=await spotlightStore.mine(String(user.id));
    const notices=await spotlightNotices.mine(String(user.id)).catch(()=>[]);
    res.json({success:true,items:list,notices,minSpotlightViewers:MIN_FEATURE_VIEWERS});
  }catch(e){spotlightHandleError(e,res,req);}
});
app.post('/api/creator/spotlight/reservations',mutationLimiter,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
    spotlightWriteAllowed(req);
    const user=await spotlightAuthorized(req,res);
    const game=String(req.body?.game||'').trim();
    const {validateGame}=require('./modules/swapp-spotlight');
    validateGame(game);
    // Only sell/confirm a real placement if a published SWAPP article covers the game.
    await spotlightPublishedGame(game);
    // Strict exact-match Twitch category verification; never invent a game identity.
    const gameId=await twitchCategoryIdByName(game);
    if(!gameId)throw spotlightError('game_not_found_on_twitch',422);
    const item=await spotlightStore.reserve({user,game,start_at:req.body?.start_at,twitchGameId:gameId});
    res.status(201).json({success:true,item});
  }catch(e){spotlightHandleError(e,res,req);}
});
app.patch('/api/creator/spotlight/reservations/:id',mutationLimiter,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
    spotlightWriteAllowed(req);
    const user=await spotlightAuthorized(req,res);
    const item=await spotlightStore.reschedule(spotlightId(req),user,req.body?.start_at);
    res.json({success:true,item});
  }catch(e){spotlightHandleError(e,res,req);}
});
app.delete('/api/creator/spotlight/reservations/:id',mutationLimiter,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
    spotlightWriteAllowed(req);
    const user=await spotlightAuthorized(req,res);
    const item=await spotlightStore.cancel(spotlightId(req),user);
    res.json({success:true,item});
  }catch(e){spotlightHandleError(e,res,req);}
});

// Exact game discovery for ACTUS: unlike homepage recommendations, this searches Twitch by game ID.
app.get('/api/discovery/game-lives', heavyLimiter, async (req,res)=>{
  const game=String(req.query.game||'').trim().slice(0,90);
  if(game.length<2) return res.status(400).json({success:false,error:'Jeu requis',items:[]});
  const {equivalent:same,searchNames}=require('./modules/swapp-news/game-identity');
  const limit=Math.max(1,Math.min(24,Number(req.query.limit)||12));
  try{
    const items=[],seen=new Set();
    const add=(x,platform)=>{
      const login=String(x.login||x.user_login||x.host_login||x.room||'').trim().toLowerCase();
      const key=platform+':'+login;
      if(!/^[a-z0-9_]{2,25}$/.test(login)||seen.has(key)||!same(game,x.game_name||x.category||x.game))return;
      seen.add(key);
      items.push({...x,login,platform,display_name:x.display_name||x.user_name||login,
        game_name:x.game_name||x.category||x.game,viewer_count:Number(x.viewer_count??x.viewers??0)||0,
        thumbnail_url:String(x.thumbnail_url||x.img||'').replace('{width}','1280').replace('{height}','720')});
    };
    try{for(const x of discoverNativeItemsFor('',100000,'both'))add(x,'oryon')}catch(e){console.warn('[GAME DISCOVERY] native:',e.message)}
    let twitchAvailable=!!(TWITCH_CLIENT_ID&&TWITCH_CLIENT_SECRET),twitchError=false;
    if(twitchAvailable){
      try{
        const possibleGames=new Map();
        for(const name of searchNames(game)){
          const response=await twitchAPI('games?name='+encodeURIComponent(name));
          for(const candidate of response.data||[]){if(same(game,candidate.name))possibleGames.set(String(candidate.id),candidate)}
          if(possibleGames.size>=3)break;
        }
        const matches=[...possibleGames.values()].slice(0,3);
        for(const g of matches){
          let cursor='',pages=0;
          do{
            const endpoint='streams?first=100&game_id='+encodeURIComponent(g.id)+(cursor?'&after='+encodeURIComponent(cursor):'');
            const streams=await twitchAPI(endpoint);
            for(const item of streams.data||[])add(item,'twitch');
            cursor=String(streams.pagination?.cursor||'');
            pages++;
          }while(cursor&&pages<5&&items.length<Math.max(limit*4,80));
        }
      }catch(e){twitchError=true;console.warn('[GAME DISCOVERY] Twitch lookup:',e.message)}
    }
    items.sort((a,b)=>Number(['oryon','swapp'].includes(b.platform))-Number(['oryon','swapp'].includes(a.platform))||b.viewer_count-a.viewer_count);
    res.set('Cache-Control','public, max-age=25');
    // Fair Discovery: verified exact-game matches only, then rotate small
    // creators into the same shelf as established channels. No paid boosts.
    const requestedLanguage=String(req.query.lang||'').toLowerCase();
    const preferred=requestedLanguage==='fr'
      ?items.filter(x=>['oryon','swapp'].includes(x.platform)||String(x.language||'').toLowerCase()==='fr')
      :items;
    const languageFallback=requestedLanguage==='fr'&&!preferred.some(x=>Number(x.viewer_count??x.viewers)>=20);
    const visible=require('./modules/swapp-discovery-diversity').rankGameLives(languageFallback?items:preferred,{limit});
    if(twitchAvailable)await swappAddLiveAvatars(visible);
    // Public creator/game proof only; the HMAC is not tied to a viewer.
    const reportable=fairMetrics.enabled()?visible.map(item=>({...item,fairProof:fairMetrics.issue(item)})):visible;
    if(fairMetrics.enabled())res.set('Cache-Control','private, no-store');
    if(fairOffers.enabled())res.once('finish',()=>{
      if(res.statusCode===200)fairOffers.capture(reportable,{placement:'game'});
    });
    return res.json({success:true,game,items:reportable,totalCandidates:items.length,languagePreference:requestedLanguage==='fr'?'fr':null,languageFallback,
      fairMetrics:{enabled:fairMetrics.enabled(),scope:'anonymous-game-cards'},
      coverage:twitchAvailable?(twitchError?'partial':'game-search'):'native-only',
      discovery:{policy:'fair-discovery-v1',ranking:'verified-game-then-small-creators',paidBoost:false}});
  }catch(e){return res.status(503).json({success:false,error:'Recherche de lives indisponible',items:[]})}
});

// Public Swapp channel directory: every created account has a persistent public channel at /:login. /c/:login is kept as a legacy alias.
app.get('/api/oryon/channels', async (req, res) => {
  try{
    const q = String(req.query.q || '').trim().toLowerCase().slice(0, 80);
    const limit = Math.max(1, Math.min(120, parseInt(req.query.limit || '60', 10) || 60));
    const liveOnly = String(req.query.live || '').toLowerCase() === 'true';
    const lives = new Map();
    try{
      for(const [room, r] of nativeLiveRooms.entries()){
        const login = String(r?.hostLogin || room || '').toLowerCase();
        if(login) lives.set(login, oryonLiveCardFromRoom(room, r));
      }
    }catch(_e){}
    const users = (readOryonUsers().users || [])
      .filter(u => u && u.login)
      .map(u => {
        const pub = publicOryonChannelUser(u);
        const live = lives.get(String(pub.login || '').toLowerCase()) || null;
        return {
          ...pub,
          public_url: swappChannelPathForLogin(pub.login),
          live_status: (!!live || !!pub.local_agent_live) ? 'live' : (pub.live_status || 'offline'),
          is_live: !!live || !!pub.local_agent_live,
          live_title: live?.title || (pub.local_agent_live ? `Live de ${pub.display_name || pub.login}` : ''),
          live_viewers: Number(live?.viewers || 0),
          live_category: live?.category || '',
          updatedAt: u.updatedAt || u.createdAt || 0
        };
      })
      .filter(u => !q || [u.login,u.display_name,u.bio,(u.tags||[]).join(' ')].join(' ').toLowerCase().includes(q))
      .filter(u => !liveOnly || u.is_live)
      .sort((a,b) => Number(b.is_live)-Number(a.is_live) || Number(b.followers_count||0)-Number(a.followers_count||0) || Number(b.updatedAt||0)-Number(a.updatedAt||0))
      .slice(0, limit);
    res.json({success:true,items:users,count:users.length});
  }catch(e){ res.status(500).json({success:false,error:e.message,items:[]}); }
});


// Tiny uncached public heartbeat: status polling must not retransmit profile media.
app.get('/api/oryon/channel/:login/live-ping', async (req, res) => {
  try{
    await ORYON_USERS_READY.catch(()=>{});
    const login=normalizeOryonLogin(req.params.login);
    const user=(readOryonUsers().users||[]).find(u=>u.login===login);
    res.setHeader('Cache-Control','no-store');
    if(!user)return res.status(404).json({success:false,error:'Chaîne introuvable.'});
    const room=nativeLiveRooms.get(login);
    const browserCandidate=nativeBrowserShared.state(login);
    const browserMedia=browserCandidate?.lastSeq>=1?browserCandidate:null;
    const verifiedObs=swappDirectRelay.activeStreams().find(stream=>stream.login===login);
    const localLiveFresh=isOryonLiveSignalFresh(user);
    res.json({
      success:true,
      is_live:!!room||!!browserMedia||!!verifiedObs||localLiveFresh,
      source:verifiedObs?'local-agent':(room||browserMedia?'browser-webrtc':(localLiveFresh?'local-agent':'offline')),
      media_ready:!!browserMedia||!!verifiedObs
    });
  }catch(e){res.status(500).json({success:false,error:'Statut indisponible.'});}
});

app.get('/api/oryon/channel/:login/status', async (req, res) => {
  try{
    await ORYON_USERS_READY.catch(()=>{});
    await sweepStaleOryonLiveSignals().catch(()=>null);
    const login = normalizeOryonLogin(req.params.login);
    const data = readOryonUsers();
    const user = (data.users || []).find(u => u.login === login);
    if(!user) return res.status(404).json({success:false,error:'Chaîne introuvable.'});
    ensureOryonUserShape(user, { ensureStreamKey:true });
    const room = (typeof nativeLiveRooms !== 'undefined' && nativeLiveRooms?.get) ? nativeLiveRooms.get(login) : null;
    const browserCandidate=nativeBrowserShared.state(login);
    const browserMedia=browserCandidate?.lastSeq>=1?browserCandidate:null;
    const verifiedObs=swappDirectRelay.activeStreams().find(stream=>stream.login===login);
    const localLiveFresh = isOryonLiveSignalFresh(user);
    const localPlayerUrl = verifiedObs?.player_url||
      (localLiveFresh ? String(user.oryon_local_player_url || '') : '');
    const localStatusUrl = localLiveFresh ? String(user.oryon_local_status_url || '') : '';
    const localPublicBaseUrl = localLiveFresh ? String(user.oryon_local_public_base_url || '') : '';
    const publicPath = swappChannelPathForLogin(login);
    res.setHeader('Cache-Control','no-store');
    res.json({
      success:true,
      channel:publicOryonChannelUser(user),
      public_url:publicPath,
      public_abs_url:(swappPublicBase(req)||'').replace(/\/$/,'') + publicPath,
      live:{
        is_live:!!room || !!browserMedia || !!verifiedObs || localLiveFresh,
        source:verifiedObs ? 'local-agent' : (room || browserMedia ? 'browser-webrtc' : (localLiveFresh ? 'local-agent' : 'offline')),
        status:(!!room || !!browserMedia || !!verifiedObs || localLiveFresh) ? 'live' : 'offline',
        started_at:room?.createdAt || user.live_started_at || null,
        last_seen:user.channel_last_seen || user.local_agent_last_seen || null,
        ended_at:user.last_live_ended_at || null,
        title:room?.title || user.current_live_title || '',
        category:room?.category || user.current_live_category || '',
        viewers:room?.viewers ? room.viewers.size : 0,
        peak_viewers:room?.peakViewers || 0,
        player_url: room?.player_url || verifiedObs?.player_url || localPlayerUrl || '',
        embed_url: room?.embed_url || verifiedObs?.player_url || localPlayerUrl || '',
        hls_url: room?.hls_url || (/\.m3u8(\?|$)/i.test(localPlayerUrl) ? localPlayerUrl : ''),
        status_url: localStatusUrl || '',
        public_base_url: localPublicBaseUrl || '',
        provider: verifiedObs ? 'swapp-direct-hls' : (room || browserMedia ? 'browser-webrtc' : (localLiveFresh ? (user.oryon_local_provider || 'local-agent') : 'offline'))
      }
    });
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});

app.post('/api/oryon/channel/:login/sweep-live', mutationLimiter, async (req, res) => {
  try{
    const login = normalizeOryonLogin(req.params.login);
    const cur = requireOryonOwner(req, res, login);
    if(!cur) return;
    const result = await sweepStaleOryonLiveSignals();
    res.json(result);
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});


// =========================================================
// SWAPP — diagnostic fonctionnel sans changement visuel
// =========================================================
function swappBoolOk(v){ return !!v; }
function swappEnvMask(name){ return process.env[name] ? 'configured' : 'missing'; }
function swappPublicBase(req){ return safeOrigin(process.env.PUBLIC_BASE_URL) || safeOrigin(process.env.PUBLIC_APP_URL) || safeOrigin(process.env.APP_BASE_URL) || safeOrigin(process.env.RENDER_EXTERNAL_URL) || safeOrigin(req.protocol + '://' + req.get('host')); }
function swappExpectedTwitchRedirect(req){ const base = swappPublicBase(req); return base ? base.replace(/\/$/,'') + '/twitch_auth_callback' : null; }
function swappCountNativeLives(){ try{ return nativeLiveRooms instanceof Map ? nativeLiveRooms.size : 0; }catch(_){ return 0; } }
function swappCountLiveUsers(users){
  const now = Date.now();
  const timeout = Number(process.env.ORYON_LIVE_SIGNAL_TIMEOUT_MS || 120000);
  return (users || []).filter(u => !!u?.local_agent_live && (!u.local_agent_last_seen || now - Number(u.local_agent_last_seen || 0) <= timeout)).length;
}
async function buildSwappDiagnostic(req){
  try{ await ORYON_USERS_READY; }catch(_e){}
  try{ await ORYON_STATE_READY; }catch(_e){}
  try{ await sweepStaleOryonLiveSignals(); }catch(_e){}
  const users = (readOryonUsers().users || []);
  const teams = (oryonRead(ORYON_TEAMS_FILE,{teams:[]}).teams || []);
  const viewerData = readViewerLearningLocal();
  const pulse = oryonRead(ORYON_PULSE_FILE, { lives:{} });
  const expectedRedirect = swappExpectedTwitchRedirect(req);
  const configuredRedirect = REDIRECT_URI || null;
  const redirectOk = !!(configuredRedirect && expectedRedirect && configuredRedirect.replace(/\/$/,'') === expectedRedirect.replace(/\/$/,''));
  const streamerReady = users.filter(u => u?.login).map(u => ({
    login:u.login,
    public_url: swappChannelPathForLogin(u.login),
    has_stream_key:!!u.stream_key,
    has_profile:!!(u.display_name || u.bio || u.avatar_url || u.banner_url || u.offline_image_url),
    local_agent_live:!!u.local_agent_live,
    local_agent_last_seen:u.local_agent_last_seen || null,
    likes_count:Number(u.likes_count||0),
    followers_count:Number(u.followers_count||0),
    updatedAt:u.updatedAt || u.createdAt || null
  })).sort((a,b)=>Number(b.local_agent_live)-Number(a.local_agent_live) || Number(b.updatedAt||0)-Number(a.updatedAt||0)).slice(0,80);
  const checks = {
    persistence: { ok: !!firestoreOk || !!process.env.ORYON_DATA_DIR, mode: __oryonUsersPersistence, firestore:!!firestoreOk, warning: firestoreOk ? null : 'Configure Firestore ou ORYON_DATA_DIR sur Render pour éviter les pertes au redeploiement.' },
    sessions: { ok: !!configuredSessionSecret, secret: configuredSessionSecret ? 'configured' : 'temporary', warning: configuredSessionSecret ? null : 'SESSION_SECRET manquant: les connexions sautent au redemarrage.' },
    twitch: { ok: !!(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET && REDIRECT_URI), client_id:swappEnvMask('TWITCH_CLIENT_ID'), client_secret:swappEnvMask('TWITCH_CLIENT_SECRET'), redirect_uri:configuredRedirect, expected_redirect_uri:expectedRedirect, redirect_matches_public_base:redirectOk },
    public_base_url: { ok: !!swappPublicBase(req), value: swappPublicBase(req) || null },
    video: { ok: getOryonVideoEngine().obs_ready || getWebRtcConfigPayload().mode === 'p2p', engine:getOryonVideoEngine(), webrtc:getWebRtcConfigPayload() }
  };
  const required_env = [];
  if(!checks.persistence.ok) required_env.push('FIREBASE_SERVICE_KEY ou FIREBASE_SERVICE_ACCOUNT ou ORYON_DATA_DIR');
  if(!checks.sessions.ok) required_env.push('SESSION_SECRET');
  if(!TWITCH_CLIENT_ID) required_env.push('TWITCH_CLIENT_ID');
  if(!TWITCH_CLIENT_SECRET) required_env.push('TWITCH_CLIENT_SECRET');
  if(!REDIRECT_URI) required_env.push('TWITCH_REDIRECT_URI=https://swapp.tv/twitch_auth_callback');
  if(configuredRedirect && expectedRedirect && !redirectOk) required_env.push('TWITCH_REDIRECT_URI doit correspondre a ' + expectedRedirect);
  return {
    success:true,
    generatedAt:new Date().toISOString(),
    app:'Swapp',
    ready: Object.values(checks).every(x => !!x.ok),
    checks,
    required_env,
    counts:{
      accounts:users.length,
      public_channels:users.filter(u=>u?.login).length,
      teams:teams.length,
      native_live_rooms:swappCountNativeLives(),
      local_agent_live_channels:swappCountLiveUsers(users),
      viewer_profiles:Object.keys(viewerData || {}).length,
      pulse_lives:Object.keys(pulse?.lives || {}).length,
      likes:users.reduce((n,u)=>n+(Array.isArray(u.swapp_likes)?u.swapp_likes.length:0),0)
    },
    streamer_ready:streamerReady,
    routes:{
      viewer:['/api/oryon/viewer/choice','/api/oryon/viewer/history','/api/oryon/viewer/feed','/api/swapp/feed','/api/swapp/likes','/api/swapp/like'],
      streamer:['/api/oryon/profile','/api/oryon/stream-key','/api/oryon/local-agent/config','/:login'],
      discovery:['/api/discovery/home-lives','/api/oryon/discover','/api/oryon/channels'],
      diagnostics:['/api/swapp/diagnostic','/api/swapp/readiness','/api/oryon/channel/:login/readiness'], admin_backup:['/api/swapp/admin/export','/api/swapp/admin/import']
    }
  };
}

function buildSwappFeatureStatus(){
  return {
    success:true,
    features:{
      twitch:!!(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET),
      swapp_accounts:true,
      swapp_channels:true,
      swapp_likes:true,
      swapp_feed:true,
      password_recovery:swappPasswordResetEmailConfigured(),
      password_recovery_provider:process.env.RESEND_API_KEY?'resend':(process.env.SENDGRID_API_KEY?'sendgrid':(swappSmtpConfigured()?'smtp':null)),
      obs_engine:getOryonVideoEngine().obs_ready,
      steam:!!STEAM_API_KEY,
      youtube:!!YOUTUBE_API_KEY,
      ai:!!aiClient,
      billing:!!process.env.STRIPE_SECRET_KEY
    },
    hide_when_false:['steam','youtube','ai','billing'],
    note:'Le front peut utiliser cet endpoint pour masquer les modules non configurés sans modifier le visuel global.'
  };
}
app.get('/api/swapp/features', (req,res) => {
  res.setHeader('Cache-Control','no-store');
  res.json(buildSwappFeatureStatus());
});



// =========================================================
// SWAPP — sauvegarde/restauration admin Firestore
// =========================================================
function swappCloneJson(value){
  return JSON.parse(JSON.stringify(value ?? null));
}
function swappBackupVersion(){ return 1; }
function swappStateFileMap(){
  return {
    teams: ORYON_TEAMS_FILE,
    planning: ORYON_PLANNING_FILE,
    progress: ORYON_PROGRESS_FILE,
    events: ORYON_EVENTS_FILE,
    admin_log: ORYON_ADMIN_FILE,
    reports: path.join(ORYON_DATA_DIR, '.oryon-reports.json'),
    pulse: ORYON_PULSE_FILE
  };
}
async function buildSwappAdminExport(req){
  try{ await ORYON_USERS_READY; }catch(_e){}
  try{ await ORYON_STATE_READY; }catch(_e){}
  const stateFiles = swappStateFileMap();
  const generic = {};
  for(const [name, file] of Object.entries(stateFiles)){
    generic[name] = swappCloneJson(oryonRead(file, {}));
  }
  const usersPayload = normalizeOryonUsersPayload(readOryonUsers(), { ensureStreamKey:true });
  return {
    success:true,
    app:'Swapp',
    kind:'swapp_admin_backup',
    version:swappBackupVersion(),
    exportedAt:new Date().toISOString(),
    exportedBy:req?.session?.oryonUser?.login || 'api-key',
    sensitive:true,
    note:'Contient comptes, hashes de mots de passe, stream keys, likes et données de chaînes. Ne pas partager publiquement.',
    persistence:{ firestore:!!firestoreOk, source:firestoreSource || null, mode:__oryonUsersPersistence },
    counts:{
      users: usersPayload.users.length,
      teams: Array.isArray(generic.teams?.teams) ? generic.teams.teams.length : 0,
      viewer_profiles: Object.keys(readViewerLearningLocal() || {}).length
    },
    data:{
      users: usersPayload.users,
      login_conflicts: usersPayload.login_conflicts || [],
      viewer_learning: swappCloneJson(readViewerLearningLocal() || {}),
      generic
    }
  };
}
function swappMergeArraysByKey(current, incoming, keyFn, max = 5000){
  const out = [];
  const seen = new Set();
  const push = (item) => {
    if(!item || typeof item !== 'object') return;
    const key = String(keyFn(item) || '').trim();
    if(!key || seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  (Array.isArray(incoming) ? incoming : []).forEach(push);
  (Array.isArray(current) ? current : []).forEach(push);
  return out.slice(0, max);
}
function swappMergePlainObjects(current, incoming){
  if(!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return current || {};
  if(!current || typeof current !== 'object' || Array.isArray(current)) return swappCloneJson(incoming);
  return { ...current, ...incoming };
}
function swappMergeGenericState(name, current, incoming, mode){
  const inc = incoming && typeof incoming === 'object' ? swappCloneJson(incoming) : {};
  if(mode === 'replace') return inc;
  const cur = current && typeof current === 'object' ? swappCloneJson(current) : {};
  if(name === 'teams') return { ...cur, ...inc, teams: swappMergeArraysByKey(cur.teams, inc.teams, t => t.slug || t.id || t.name) };
  if(name === 'planning') return { ...cur, ...inc, items: swappMergeArraysByKey(cur.items, inc.items, x => x.id || `${x.login}_${x.when}_${x.title}`) };
  if(name === 'events') return { ...cur, ...inc, events: swappMergeArraysByKey(cur.events, inc.events, x => x.id || `${x.type}_${x.actor}_${x.ts}`) };
  if(name === 'reports') return { ...cur, ...inc, reports: swappMergeArraysByKey(cur.reports, inc.reports, x => x.id || `${x.login}_${x.ts}_${x.reason}`) };
  if(name === 'admin_log'){
    const globalBans = Array.from(new Set([...(inc.globalBans || []), ...(cur.globalBans || [])].map(normalizeOryonLogin).filter(Boolean)));
    return { ...cur, ...inc, globalBans };
  }
  if(name === 'progress') return { ...cur, ...inc, users: { ...(cur.users || {}), ...(inc.users || {}) } };
  if(name === 'pulse') return { ...cur, ...inc, lives: { ...(cur.lives || {}), ...(inc.lives || {}) } };
  return swappMergePlainObjects(cur, inc);
}
function swappValidateBackupPayload(raw){
  const backup = raw?.backup && typeof raw.backup === 'object' ? raw.backup : raw;
  const data = backup?.data && typeof backup.data === 'object' ? backup.data : backup;
  const users = Array.isArray(data?.users) ? data.users : [];
  const generic = data?.generic && typeof data.generic === 'object' ? data.generic : {};
  const viewerLearning = data?.viewer_learning && typeof data.viewer_learning === 'object' ? data.viewer_learning : {};
  return { backup, data, users, generic, viewerLearning };
}
async function importSwappAdminBackup(raw, options = {}){
  const mode = options.mode === 'replace' ? 'replace' : 'merge';
  const dryRun = !!options.dryRun;
  const parsed = swappValidateBackupPayload(raw || {});
  if(!Array.isArray(parsed.users)) throw new Error('backup_users_invalid');
  const currentUsers = normalizeOryonUsersPayload(readOryonUsers(), { ensureStreamKey:true }).users;
  const incomingUsers = normalizeOryonUsersPayload({ users: parsed.users }, { ensureStreamKey:true }).users;
  const mergedUsers = mode === 'replace'
    ? incomingUsers
    : swappMergeArraysByKey(currentUsers, incomingUsers, u => u.id || u.login || u.email, 20000);
  const normalized = normalizeOryonUsersPayload({ users: mergedUsers }, { ensureStreamKey:true });
  const currentViewer = readViewerLearningLocal() || {};
  const nextViewer = mode === 'replace' ? swappCloneJson(parsed.viewerLearning || {}) : { ...currentViewer, ...(parsed.viewerLearning || {}) };
  const stateFiles = swappStateFileMap();
  const nextGeneric = {};
  for(const [name, file] of Object.entries(stateFiles)){
    nextGeneric[name] = swappMergeGenericState(name, oryonRead(file, {}), parsed.generic?.[name] || {}, mode);
  }
  const counts = {
    users: normalized.users.length,
    viewer_profiles:Object.keys(nextViewer || {}).length,
    teams:Array.isArray(nextGeneric.teams?.teams) ? nextGeneric.teams.teams.length : 0,
    mode,
    dry_run:dryRun
  };
  if(dryRun) return { success:true, imported:false, dry_run:true, counts, conflicts:normalized.login_conflicts || [] };
  if(IS_PROD && (!SWAPP_MYSQL_ACCOUNTS || !swappMysqlAccountsReady)){
    throw new Error('mysql_accounts_required_for_import_in_production');
  }
  await writeOryonUsersAndWait({ users: normalized.users });
  __oryonViewerLearningCache = nextViewer || {};
  writeViewerLearningLocal();
  for(const [name, file] of Object.entries(stateFiles)){
    await persistOryonGenericState(file, nextGeneric[name] || {});
  }
  return { success:true, imported:true, counts, conflicts:normalized.login_conflicts || [], persistence:__oryonUsersPersistence };
}

app.get('/api/swapp/admin/export', async (req,res) => {
  try{
    if(!requireSwappAdmin(req,res)) return;
    const payload = await buildSwappAdminExport(req);
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Disposition', `attachment; filename="swapp-backup-${new Date().toISOString().slice(0,10)}.json"`);
    res.json(payload);
  }catch(e){ recordSwappError('admin_export', req, e); res.status(500).json({ success:false, error:'Export indisponible.' }); }
});

app.post('/api/swapp/admin/import', async (req,res) => {
  try{
    if(!requireSwappAdmin(req,res)) return;
    const mode = String(req.body?.mode || req.query?.mode || 'merge').toLowerCase() === 'replace' ? 'replace' : 'merge';
    const dryRun = String(req.body?.dry_run ?? req.query?.dry_run ?? '').toLowerCase() === 'true' || req.body?.dry_run === true;
    const result = await importSwappAdminBackup(req.body, { mode, dryRun });
    res.setHeader('Cache-Control','no-store');
    res.json(result);
  }catch(e){ recordSwappError('admin_import', req, e); res.status(400).json({ success:false, error:'Import impossible.', detail:swappSanitizeErrorMessage(e) }); }
});

app.get('/api/swapp/diagnostic', async (req, res) => {
  try{
    if(!requireSwappAdmin(req,res)) return;
    const payload = await buildSwappDiagnostic(req);
    payload.admin = { protected:true, by:req.session?.oryonUser?.login || 'api-key' };
    payload.features = buildSwappFeatureStatus().features;
    payload.recent_errors = swappRecentErrors.slice(0, 80);
    res.setHeader('Cache-Control','no-store');
    res.json(payload);
  }catch(e){ recordSwappError('diagnostic', req, e); res.status(500).json({success:false,error:'Diagnostic indisponible.'}); }
});

app.get('/api/swapp/admin/errors', (req,res) => {
  if(!requireSwappAdmin(req,res)) return;
  res.setHeader('Cache-Control','no-store');
  res.json({ success:true, count:swappRecentErrors.length, items:swappRecentErrors });
});
app.delete('/api/swapp/admin/errors', (req,res) => {
  if(!requireSwappAdmin(req,res)) return;
  swappRecentErrors.splice(0, swappRecentErrors.length);
  res.json({ success:true, cleared:true });
});

app.get('/api/swapp/readiness', async (req, res) => {
  try{
    const d = await buildSwappDiagnostic(req);
    const publicChecks = {
      persistence:{ ok:!!d.checks.persistence.ok, mode:d.checks.persistence.mode },
      sessions:{ ok:!!d.checks.sessions.ok },
      twitch:{ ok:!!d.checks.twitch.ok, redirect_matches_public_base:!!d.checks.twitch.redirect_matches_public_base },
      public_base_url:{ ok:!!d.checks.public_base_url.ok },
      video:{ ok:!!d.checks.video.ok, mode:d.checks.video.engine?.mode || null }
    };
    res.status(d.ready ? 200 : 503).json({
      success:true,
      ready:d.ready,
      counts:d.counts,
      checks:publicChecks,
      features:buildSwappFeatureStatus().features
    });
  }catch(e){ recordSwappError('readiness', req, e); res.status(500).json({success:false,ready:false,error:'Readiness indisponible.'}); }
});

app.get('/api/oryon/channel/:login/readiness', async (req, res) => {
  try{
    await ORYON_USERS_READY.catch(()=>{});
    await sweepStaleOryonLiveSignals().catch(()=>null);
    const login = normalizeOryonLogin(req.params.login);
    const user = (readOryonUsers().users || []).find(u => u.login === login);
    if(!user) return res.status(404).json({success:false,ready:false,error:'Chaîne introuvable.'});
    const live = nativeLiveRooms.get(login) || null;
    const localLiveFresh = !!(user.local_agent_live && (!user.local_agent_last_seen || Date.now() - Number(user.local_agent_last_seen || 0) <= oryonLiveSignalTimeoutMs()));
    const publicUrl = swappChannelPathForLogin(login);
    res.json({
      success:true,
      ready:true,
      login,
      public_url:publicUrl,
      public_abs_url:(swappPublicBase(req)||'').replace(/\/$/,'') + publicUrl,
      has_stream_key:!!user.stream_key,
      is_live:!!live || localLiveFresh,
      live_source:live ? 'browser-webrtc' : (localLiveFresh ? 'local-agent' : 'offline'),
      profile:publicOryonChannelUser(user)
    });
  }catch(e){ res.status(500).json({success:false,ready:false,error:e.message}); }
});

process.on('unhandledRejection', (reason) => {
  recordSwappError('unhandled_rejection', null, reason);
});
process.on('uncaughtException', (err) => {
  recordSwappError('uncaught_exception', null, err);
  if(IS_PROD) setTimeout(() => process.exit(1), 250);
});

const listener = LISTEN_PORT === undefined ? server.listen() : server.listen(LISTEN_PORT);
listener.on('listening', () => {
  const addr = listener.address && listener.address();
  const shown = typeof addr === 'object' && addr ? (addr.port || 'passenger') : (LISTEN_PORT || 'passenger');
  console.log(`\n🚀 [SERVER] Démarré via ${IS_PASSENGER_HOSTING ? 'Passenger/Hostinger' : 'Node'} sur ${shown}`);
  console.log('✅ Routes prêtes');
});
listener.on('error', (err) => {
  console.error('❌ [SERVER] Erreur démarrage:', err && err.stack ? err.stack : err);
  try { fs.writeFileSync(path.join(__dirname, 'startup-error.log'), String(err && err.stack ? err.stack : err)); } catch (_) {}
  process.exit(1);
});


// =========================================================
// 9. SAFE ERROR HANDLER (\u00E9vite crash silencieux)
// =========================================================
app.use((err, req, res, next) => {
  try{
    console.error('[ERROR]', req.__rid || '-', err && (err.stack || err.message || err));
  }catch(_){}
  if(res.headersSent) return next(err);
  return res.status(500).json({ success:false, error:'internal_error', rid: req.__rid || null });
});


// Home vitrine final route — followed Twitch status with logos
app.get('/api/twitch/followed/status', heavyLimiter, async (req, res) => {
  try{
    const tu = req.session?.twitchUser;
    if(!tu || (tu.expiry && tu.expiry <= Date.now())) return res.status(401).json({ success:false, error:'Twitch non connecté.', items:[] });
    let follows = [];
    try{
      const data = await twitchAPI(`channels/followed?user_id=${encodeURIComponent(tu.id)}&first=100`, tu.access_token);
      follows = (data.data || []).map(f => ({
        user_id: String(f.broadcaster_id || ''),
        login: String(f.broadcaster_login || ''),
        display_name: String(f.broadcaster_name || f.broadcaster_login || ''),
        followed_at: f.followed_at || null,
        is_live: false,
        viewer_count: 0
      })).filter(x => x.user_id || x.login);
    }catch(e){
      follows = [];
    }
    if(!follows.length){
      const live = await twitchAPI(`streams/followed?user_id=${encodeURIComponent(tu.id)}&first=100`, tu.access_token);
      follows = (live.data || []).map(s => ({
        user_id:s.user_id, login:s.user_login, display_name:s.user_name,
        title:s.title, game_name:s.game_name, viewer_count:s.viewer_count || 0,
        started_at:s.started_at, thumbnail_url:String(s.thumbnail_url || '').replace('{width}','640').replace('{height}','360'),
        is_live:true, platform:'twitch'
      }));
    }
    const ids = follows.map(x => x.user_id).filter(Boolean).slice(0,100);
    const loginsNoId = follows.filter(x => !x.user_id && x.login).map(x => x.login).slice(0,100);
    let users = [];
    if(ids.length){
      const u = await twitchAPI('users?' + ids.map(id => 'id=' + encodeURIComponent(id)).join('&'), tu.access_token);
      users = users.concat(u.data || []);
    }
    if(loginsNoId.length){
      const u = await twitchAPI('users?' + loginsNoId.map(l => 'login=' + encodeURIComponent(l)).join('&'), tu.access_token);
      users = users.concat(u.data || []);
    }
    const userById = new Map(users.map(u => [String(u.id), u]));
    const userByLogin = new Map(users.map(u => [String(u.login).toLowerCase(), u]));
    let streams=[];
    if(ids.length){
      const s = await twitchAPI('streams?' + ids.map(id => 'user_id=' + encodeURIComponent(id)).join('&'), tu.access_token);
      streams = s.data || [];
    }
    const streamById = new Map(streams.map(s => [String(s.user_id), s]));
    const items = follows.map(f => {
      const u = userById.get(String(f.user_id)) || userByLogin.get(String(f.login || '').toLowerCase()) || {};
      const s = streamById.get(String(f.user_id)) || null;
      return {
        user_id: f.user_id || u.id || '',
        login: f.login || u.login || '',
        display_name: f.display_name || u.display_name || f.login || '',
        profile_image_url: u.profile_image_url || f.profile_image_url || '',
        is_live: !!s || !!f.is_live,
        viewer_count: s?.viewer_count || f.viewer_count || 0,
        title: s?.title || f.title || '',
        game_name: s?.game_name || f.game_name || '',
        started_at: s?.started_at || f.started_at || null,
        thumbnail_url: s?.thumbnail_url ? String(s.thumbnail_url).replace('{width}','640').replace('{height}','360') : (f.thumbnail_url || ''),
        platform:'twitch'
      };
    }).sort((a,b)=>(Number(b.is_live)-Number(a.is_live)) || (Number(b.viewer_count||0)-Number(a.viewer_count||0)) || String(a.display_name).localeCompare(String(b.display_name)));
    res.json({ success:true, items });
  }catch(e){
    console.warn('⚠️ /api/twitch/followed/status', e.message);
    res.status(500).json({ success:false, error:e.message, items:[] });
  }
});


// =========================================================
// ORYON CLIENT RECOVERY — last-resort local rehydration
// =========================================================
function sanitizePanelUrl(raw){
  const s = String(raw || '').trim().slice(0,1000);
  if(!s) return '';
  try{
    const u = new URL(s);
    if(u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
  }catch(_){ }
  return '';
}
function publicRecoverUserPayload(input){
  const login = normalizeOryonLogin(input?.login || input?.user?.login || '');
  if(!login) return null;
  const panelsRaw = Array.isArray(input?.channel_vignettes) ? input.channel_vignettes : (Array.isArray(input?.channel_panels) ? input.channel_panels : []);
  const panels = panelsRaw.map((v, idx) => ({
    image_url:String(v?.image_url || v?.image || '').trim().slice(0,1200000),
    title:String(v?.title || '').trim().slice(0,60),
    description:String(v?.description || v?.text || '').trim().slice(0,220),
    link_url:sanitizePanelUrl(v?.link_url || v?.url || v?.href || '')
  })).filter(v=>v.image_url).slice(0,8);
  return {
    login,
    display_name:String(input?.display_name || input?.user?.display_name || login).trim().slice(0,40) || login,
    email:normalizeOryonEmail(input?.email || input?.user?.email || `${login}@local.oryon.invalid`),
    bio:String(input?.bio || input?.user?.bio || '').trim().slice(0,500),
    avatar_url:String(input?.avatar_url || input?.user?.avatar_url || '').trim().slice(0,2000000),
    banner_url:String(input?.banner_url || input?.user?.banner_url || '').trim().slice(0,5000000),
    offline_image_url:String(input?.offline_image_url || input?.user?.offline_image_url || '').trim().slice(0,5000000),
    tags:safeTags(input?.tags || input?.user?.tags || []),
    channel_badges:Array.isArray(input?.channel_badges || input?.user?.channel_badges) ? (input.channel_badges || input.user.channel_badges).map(b=>({icon:String(b?.icon||'').slice(0,4),label:String(b?.label||'').slice(0,28),note:String(b?.note||'').slice(0,70)})).filter(b=>b.icon&&b.label).slice(0,8) : [],
    channel_panels:panels,
    channel_vignettes:panels
  };
}
app.post('/api/oryon/client-recover', async (req, res) => {
  try{
    try{ await loadOryonUsersPersistent(); }catch(_){}
    const backup = publicRecoverUserPayload(req.body?.user || req.body?.backup || req.body || {});
    if(!backup) return res.status(400).json({success:false,error:'Sauvegarde locale invalide.'});
    const token = String(req.body?.remember_token || req.body?.token || '').trim();
    const data = readOryonUsers();
    let user = (data.users||[]).find(u => u.login === backup.login);
    if(user){
      if(await swappAccountRequiresVault(user))return res.status(403).json({success:false,error:'quantic_vault_required'});
      if(!token || !verifyOryonRememberToken(user, token)) return res.status(401).json({success:false,error:'Ce pseudo existe déjà. Reconnecte-toi avec le mot de passe ou un jeton valide.'});
      Object.assign(user, {...backup, id:user.id, password_hash:user.password_hash, remember_tokens:user.remember_tokens, createdAt:user.createdAt || Date.now(), updatedAt:Date.now()});
      ensureOryonUserShape(user, { ensureStreamKey:true });
    }else{
      if(!oryonLoginAvailable(data, backup.login)) return res.status(409).json({success:false,error:'Ce pseudo est déjà réservé.'});
      user = ensureOryonUserShape({
        id: crypto.randomBytes(12).toString('hex'),
        ...backup,
        email_verified:true,
        password_hash: hashOryonPassword(crypto.randomBytes(18).toString('hex')),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        recovered_from_client:true
      }, { ensureStreamKey:true });
      data.users.push(user);
    }
    const remember_token = issueOryonRememberToken(user, data);
    const persistResult = await writeOryonUsersAndWait(data);
    req.session.oryonUser = sessionOryonUser(user);
    req.session.twitchUser = user.twitch_link || null;
    setOryonRememberCookie(res, user, remember_token);
    req.session.save(() => res.json({success:true,user:publicOryonUser(user),remember_token,persistence:persistResult||null,recovered:true}));
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});

app.post('/api/oryon/teams/recover', (req, res) => {
  try{
    const cur = requireOryon(req,res); if(!cur) return;
    const incoming = Array.isArray(req.body?.teams) ? req.body.teams : [];
    const data = oryonRead(ORYON_TEAMS_FILE,{teams:[]});
    data.teams = data.teams || [];
    let added = 0;
    for(const raw of incoming.slice(0,30)){
      const name = String(raw?.name || '').trim().slice(0,60);
      if(name.length < 3) continue;
      const slug = slugifyOryon(raw?.slug || name);
      const members = Array.isArray(raw?.members) ? raw.members : [];
      const belongs = members.some(m => m?.login === cur.login) || String(raw?.owner || raw?.creator_login || '').toLowerCase() === cur.login;
      if(!belongs) continue;
      if(data.teams.some(t => t.slug === slug)) continue;
      data.teams.unshift({
        id:String(raw?.id || crypto.randomBytes(10).toString('hex')).slice(0,40),
        slug,
        name,
        description:String(raw?.description || '').trim().slice(0,600),
        logo_url:String(raw?.logo_url || '').slice(0,2000000),
        banner_url:String(raw?.banner_url || '').slice(0,5000000),
        tags:safeTags(raw?.tags || []),
        members: members.length ? members : [{login:cur.login,display_name:cur.display_name||cur.login,role:'fondateur',joinedAt:Date.now()}],
        points:Number(raw?.points || 0),
        createdAt:Number(raw?.createdAt || Date.now())
      });
      added++;
    }
    if(added) oryonWrite(ORYON_TEAMS_FILE,data);
    res.json({success:true,added,items:(data.teams||[]).map(publicTeam)});
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});


// =========================================================
// ORYON PULSE LIVE — silent reactions / streamer signal
// =========================================================
const ORYON_PULSE_FILE = path.join(ORYON_DATA_DIR || __dirname, 'oryon_pulse.json');

function pulseSafeKey(v){
  return String(v || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:_-]/g, '')
    .slice(0,90);
}
function readPulseStore(){
  return oryonRead(ORYON_PULSE_FILE, { lives:{} });
}
function writePulseStore(data){
  return oryonWrite(ORYON_PULSE_FILE, data);
}
function publicPulseLive(entry){
  entry = entry || {};
  const recent = Array.isArray(entry.recent) ? entry.recent : [];
  const now = Date.now();
  const hot30 = recent.filter(x => now - Number(x.t || 0) < 30000).length;
  const hot120 = recent.filter(x => now - Number(x.t || 0) < 120000).length;
  return {
    total: Number(entry.total || 0),
    hot30,
    hot120,
    moments: Array.isArray(entry.moments) ? entry.moments.slice(-12) : [],
    reactions: entry.reactions || {},
    updatedAt: entry.updatedAt || null
  };
}
app.post('/api/pulse/live', (req, res) => {
  try{
    const key = pulseSafeKey(req.body?.key);
    if(!key) return res.status(400).json({success:false,error:'Clé live manquante.'});
    const reaction = String(req.body?.reaction || 'heart').replace(/[^a-z0-9_-]/gi,'').slice(0,24) || 'heart';
    const meta = req.body?.meta && typeof req.body.meta === 'object' ? req.body.meta : {};
    const data = readPulseStore();
    data.lives = data.lives || {};
    const entry = data.lives[key] || { total:0, reactions:{}, recent:[], moments:[] };
    const now = Date.now();
    entry.total = Number(entry.total || 0) + 1;
    entry.reactions = entry.reactions || {};
    entry.reactions[reaction] = Number(entry.reactions[reaction] || 0) + 1;
    entry.recent = (Array.isArray(entry.recent) ? entry.recent : []).filter(x => now - Number(x.t || 0) < 180000);
    entry.recent.push({ t:now, reaction });
    const hot30 = entry.recent.filter(x => now - Number(x.t || 0) < 30000).length;
    entry.moments = Array.isArray(entry.moments) ? entry.moments : [];
    const lastMoment = entry.moments[entry.moments.length - 1];
    if(hot30 >= 8 && (!lastMoment || now - Number(lastMoment.t || 0) > 45000)){
      entry.moments.push({
        t: now,
        label: 'Moment Pulse',
        count: hot30,
        title: String(meta.title || meta.name || 'Live').slice(0,90)
      });
      entry.moments = entry.moments.slice(-20);
    }
    entry.meta = {
      source: String(meta.source || '').slice(0,30),
      login: String(meta.login || '').slice(0,80),
      name: String(meta.name || '').slice(0,100),
      game: String(meta.game || '').slice(0,100),
      title: String(meta.title || '').slice(0,160)
    };
    entry.updatedAt = now;
    data.lives[key] = entry;
    writePulseStore(data);
    res.json({ success:true, pulse:publicPulseLive(entry) });
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});
app.get('/api/pulse/live/:key', (req, res) => {
  try{
    const key = pulseSafeKey(req.params.key);
    const data = readPulseStore();
    res.json({ success:true, pulse:publicPulseLive(data.lives?.[key]) });
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});

// =========================================================
// ORYON AFTERLIVE — creator summary from Pulse moments
// =========================================================
app.get('/api/afterlive/:login', (req, res) => {
  try{
    const login = String(req.params.login || '').toLowerCase().replace(/[^a-z0-9_-]/g,'').slice(0,80);
    if(!login) return res.status(400).json({success:false,error:'Pseudo manquant.'});
    const key = pulseSafeKey('oryon:' + login);
    const data = readPulseStore();
    const entry = data.lives?.[key] || { total:0, reactions:{}, moments:[], recent:[] };
    const pulse = publicPulseLive(entry);
    const reactions = pulse.reactions || {};
    const reactionTotal = Object.values(reactions).reduce((a,b)=>a+Number(b||0),0);
    const topReaction = Object.entries(reactions).sort((a,b)=>Number(b[1])-Number(a[1]))[0] || ['heart',0];
    const moments = (pulse.moments || []).slice(-8).map(m => ({
      t:Number(m.t||0),
      label:String(m.label || 'Moment Pulse').slice(0,60),
      count:Number(m.count||0),
      title:String(m.title || '').slice(0,90)
    }));
    const score = Math.min(100, Math.round((Number(pulse.total||0)*1.8) + (moments.length*12) + (Number(pulse.hot120||0)*3)));
    const advice = [];
    if(Number(pulse.total||0) < 10) advice.push('Invite les viewers à pulser quand un moment leur plaît.');
    if(!moments.length) advice.push('Les moments chauds apparaîtront quand plusieurs réactions arrivent rapidement.');
    if(moments.length) advice.push('Revois les moments Pulse : ce sont tes meilleurs candidats pour clips et shorts.');
    if(Number(pulse.hot120||0) > 0) advice.push('Ton live reçoit encore des signaux récents : relance une question ou une action simple.');
    res.json({
      success:true,
      login,
      key,
      summary:{
        totalPulse:Number(pulse.total||0),
        reactionTotal,
        topReaction:{type:topReaction[0],count:Number(topReaction[1]||0)},
        moments,
        hot30:Number(pulse.hot30||0),
        hot120:Number(pulse.hot120||0),
        score,
        updatedAt:pulse.updatedAt||null,
        advice
      }
    });
  }catch(e){ res.status(500).json({success:false,error:e.message}); }
});