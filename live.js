import { RELAY_WS_URL } from './config.js?v=48';

// live.js — Mode Pupitre : couche réseau WebSocket leader↔followers.
// Aucun effet de bord à l'import. Ne touche ni au DOM ni à IndexedDB.
// ---------------------------------------------------------------------------
// PROTOCOLE (JSON, {t:'type', ...}) :
//   Client→Relais : hello · snapshot · state · ping
//   Relais→Client : welcome · snapshot · state · peers · leader-gone · pong · error
// ---------------------------------------------------------------------------

// État module-level (une seule WS active à la fois)
let ws = null;
let _role = null;         // 'leader' | 'follower'
let _token = null;
let _handlers = {};
let _lastSnapshot = null; // mémorisé pour re-push après reconnexion leader
let _reconnectDelay = 1000;          // back-off courant
const RECONNECT_DELAYS = [1000, 2000, 5000, 10000];
let _reconnectTimer = null;
let _pingTimer = null;
let _welcomeTimer = null;
let _wasLive = false;     // la session a-t-elle déjà été établie ?
let _failures = 0;        // échecs de suite depuis le dernier 'welcome'
let _pongPending = false; // ping parti, pong pas encore revenu
let _pongSeen = false;    // ce relais répond bien aux pings
const PING_EVERY = 25_000;
const WELCOME_TIMEOUT = 10_000;

// ---------------------------------------------------------------------------
// 1. getJoinToken() — lit location.hash pour extraire un token d'invitation
// ---------------------------------------------------------------------------
export function getJoinToken() {
  try {
    const hash = location.hash; // ex. '#join=abc123'
    if (!hash) return null;
    const match = hash.match(/^#join=(.+)$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 2. isRelayConfigured() — vérifie qu'une URL de relais est définie
// ---------------------------------------------------------------------------
export function isRelayConfigured() {
  return Boolean(RELAY_WS_URL && RELAY_WS_URL.trim());
}

// ---------------------------------------------------------------------------
// Interne : génère 16 octets aléatoires encodés base64url (sans padding)
// ---------------------------------------------------------------------------
function generateToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  // Construit une binary string depuis le Uint8Array pour btoa
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

// ---------------------------------------------------------------------------
// Interne : envoie un objet JSON sur la WS ouverte (absorbe les erreurs)
// ---------------------------------------------------------------------------
function wsSend(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch (err) {
    console.warn('[live] wsSend error:', err);
  }
}

// ---------------------------------------------------------------------------
// Interne : ping applicatif toutes les 25 s. Un Wi-Fi qui tombe ne ferme pas
// toujours la socket : si le pong précédent n'est jamais revenu, la liaison est
// morte. On ne conclut que si ce relais a déjà répondu à un ping.
// ---------------------------------------------------------------------------
function startPing() {
  stopPing();
  const ping = () => { _pongPending = true; wsSend({ t: 'ping' }); };
  // Premier ping tout de suite : sans lui, une coupure des 25 premières secondes
  // passerait inaperçue.
  ping();
  _pingTimer = setInterval(() => {
    if (_pongPending && _pongSeen) { connectionLost(); return; }
    ping();
  }, PING_EVERY);
}

function stopPing() {
  if (_pingTimer !== null) {
    clearInterval(_pingTimer);
    _pingTimer = null;
  }
}

function cancelWelcomeTimer() {
  if (_welcomeTimer !== null) {
    clearTimeout(_welcomeTimer);
    _welcomeTimer = null;
  }
}

// Remet à zéro le suivi de liaison (nouvelle session ou fermeture volontaire).
function resetLink() {
  cancelReconnect();
  dropSocket();
  resetDelay();
  _wasLive = false;
  _failures = 0;
  _pongSeen = false;
}

// ---------------------------------------------------------------------------
// Interne : annule un éventuel timer de reconnexion en attente
// ---------------------------------------------------------------------------
function cancelReconnect() {
  if (_reconnectTimer !== null) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Interne : calcule le prochain délai de back-off et l'incrémente
// ---------------------------------------------------------------------------
function nextDelay() {
  const d = _reconnectDelay;
  const idx = RECONNECT_DELAYS.indexOf(d);
  _reconnectDelay = idx >= 0 && idx < RECONNECT_DELAYS.length - 1
    ? RECONNECT_DELAYS[idx + 1]
    : 10_000;
  // B1 : jitter +0..30% pour désynchroniser les reconnexions simultanées de N
  // followers (ex. redémarrage du relais) → pas de pic de charge groupé sur le T450.
  return Math.round(d + Math.random() * d * 0.3);
}

function resetDelay() {
  _reconnectDelay = RECONNECT_DELAYS[0];
}

// ---------------------------------------------------------------------------
// Interne : abandonne la socket courante.
// B2 : ses handlers sont neutralisés d'abord. `close()` est async : sans ça, son
// `onclose` se déclenche après réassignation et replanifie une 2ᵉ reconnexion →
// double socket + double timer + compteur peers faussé. Ses minuteries partent avec elle.
// ---------------------------------------------------------------------------
function dropSocket() {
  stopPing();
  cancelWelcomeTimer();
  if (!ws) return;
  ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
  try { ws.close(); } catch { /* ignore */ }
  ws = null;
}

// ---------------------------------------------------------------------------
// Interne : la liaison est tombée ou n'a pas abouti. On le DIT, puis on réessaie
// tout seul. Une session déjà établie est annoncée coupée aussitôt ; à la toute
// première connexion, un seul échec reste « en cours ».
// ---------------------------------------------------------------------------
function connectionLost() {
  dropSocket();
  _failures += 1;
  _handlers.onStatus?.(_wasLive || _failures >= 2 ? 'offline' : 'connecting');
  cancelReconnect();
  _reconnectTimer = setTimeout(() => {
    _reconnectTimer = null;
    openWs();
  }, nextDelay());
}

// Refus définitifs du relais, sans reconnexion : 1009 = message trop gros, 1008 = policy
// violation. Par opposition aux erreurs passagères d'une liaison qui va revenir.
const REFUSALS = { 1009: 'payload-too-large', 1008: 'ws-policy-1008' };
export const isRefusal = (code) => Object.values(REFUSALS).includes(code);

// ---------------------------------------------------------------------------
// Interne : ouvre la WS et câble les handlers.
// Réutilisée pour la connexion initiale ET les reconnexions.
// ---------------------------------------------------------------------------
function openWs() {
  // B2/B3 : annuler tout timer de reconnexion en attente avant d'ouvrir.
  cancelReconnect();
  dropSocket();

  ws = new WebSocket(RELAY_WS_URL);
  // Un relais éteint peut laisser la demande sans réponse pendant des minutes.
  _welcomeTimer = setTimeout(connectionLost, WELCOME_TIMEOUT);

  ws.onopen = () => {
    // Envoi du hello avec le rôle et le token courants
    wsSend({ t: 'hello', role: _role, token: _token, ver: 1 });
    // Re-push snapshot après reconnexion leader
    if (_role === 'leader' && _lastSnapshot) {
      wsSend({ t: 'snapshot', ..._lastSnapshot });
    }
  };

  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }

    switch (m.t) {
      case 'welcome':
        cancelWelcomeTimer();
        resetDelay();
        _failures = 0;
        _wasLive = true;
        startPing();
        _handlers.onStatus?.('live');
        if (m.peers !== undefined) _handlers.onPeers?.(m.peers);
        break;
      case 'snapshot':
        // Reçu par le follower
        _handlers.onSnapshot?.(m.setlist, m.songs);
        break;
      case 'state':
        _handlers.onState?.(m);
        break;
      case 'peers':
        _handlers.onPeers?.(m.peers);
        break;
      case 'leader-gone':
        _handlers.onLeaderGone?.();
        break;
      case 'pong':
        _pongPending = false;
        _pongSeen = true;
        break;
      case 'error':
        _handlers.onError?.(m.code);
        break;
    }
  };

  // Pas de onerror : il est toujours suivi d'un onclose, qui décide de l'état à annoncer.
  ws.onclose = (ev) => {
    const refusal = REFUSALS[ev.code];
    if (refusal) {
      dropSocket();
      _handlers.onStatus?.('offline');
      _handlers.onError?.(refusal);
      return;
    }
    connectionLost();
  };
}

// ---------------------------------------------------------------------------
// 3. createSession(handlers) — côté LEADER
//    Rejette avec Error('relay-not-configured') si RELAY_WS_URL est vide.
//    Résout en { token, joinUrl } quand la WS est établie (welcome reçu).
// ---------------------------------------------------------------------------
export function createSession(handlers = {}) {
  if (!isRelayConfigured()) {
    // Pas de relais configuré : on prévient et on arrête proprement.
    handlers.onStatus?.('offline');
    return Promise.reject(new Error('relay-not-configured'));
  }

  // B3 : repartir d'un état propre (un timer/ping d'une session précédente non
  // close()ée ne doit pas survivre avec les nouveaux role/token).
  resetLink();
  _role = 'leader';
  _token = generateToken();
  _handlers = { ...handlers };
  _lastSnapshot = null;

  const joinUrl = location.origin + location.pathname + '#join=' + _token;

  return new Promise((resolve, reject) => {
    const originalOnStatus = _handlers.onStatus;
    let settled = false;

    _handlers.onStatus = (s) => {
      originalOnStatus?.(s);
      if (!settled && s === 'live') {
        settled = true;
        resolve({ token: _token, joinUrl });
      }
    };

    _handlers.onError = (code) => {
      handlers.onError?.(code);
      if (!settled) {
        settled = true;
        reject(new Error(code));
      }
    };

    _handlers.onStatus('connecting');
    openWs();
  });
}

// ---------------------------------------------------------------------------
// 4. pushSnapshot({ setlist, songs }) — LEADER envoie/mémorise le snapshot
// ---------------------------------------------------------------------------
export function pushSnapshot({ setlist, songs }) {
  if (_role !== 'leader') return;
  _lastSnapshot = { setlist, songs };
  wsSend({ t: 'snapshot', setlist, songs });
}

const SNAPSHOT_MAX = 250_000; // au-delà de 256 Ko, le relais ferme la session (1009)
const jsonSize = (o) => new Blob([JSON.stringify(o)]).size;
// Programme trop gros : l'ordre entier, mais les grilles à partir du morceau affiché, tant
// qu'il y a la place. `from` dit alors d'où l'on est parti.
export function fitSnapshot(snap, currentId, max = SNAPSHOT_MAX) {
  if (jsonSize(snap) <= max) return snap;
  const { setlist } = snap;
  const at = setlist.songIds.indexOf(currentId);
  const songs = {};
  let room = max - jsonSize({ setlist, songs });
  for (const id of [...setlist.songIds.slice(at), ...setlist.songIds.slice(0, at).reverse()]) {
    room -= jsonSize({ [id]: snap.songs[id] });
    if (room < 0) break;
    songs[id] = snap.songs[id];
  }
  return { setlist, songs, from: currentId };
}

// ---------------------------------------------------------------------------
// 5. pushState(stateObj) — LEADER envoie l'état courant
//    stateObj : { songId, idx, semitones, capo, scrollPct, first, twocol, font }
//    Pas de throttle ici — géré par l'appelant (app.js).
// ---------------------------------------------------------------------------
export function pushState(stateObj) {
  if (_role !== 'leader') return;
  wsSend({ t: 'state', ...stateObj });
}

// ---------------------------------------------------------------------------
// 6. joinSession(token, handlers) — côté FOLLOWER
//    Rejette avec Error('relay-not-configured') si RELAY_WS_URL est vide.
//    handlers : { onSnapshot, onState, onLeaderGone, onStatus, onError }
// ---------------------------------------------------------------------------
export function joinSession(token, handlers = {}) {
  if (!isRelayConfigured()) {
    handlers.onStatus?.('offline');
    return Promise.reject(new Error('relay-not-configured'));
  }

  // B3 : repartir d'un état propre (cf. createSession).
  resetLink();
  _role = 'follower';
  _token = token;
  _handlers = { ...handlers };

  handlers.onStatus?.('connecting');
  openWs();
}

// ---------------------------------------------------------------------------
// 7. close() — fermeture propre (supprime la reconnexion auto)
// ---------------------------------------------------------------------------
export function close() {
  resetLink();
  _role = null;
  _token = null;
  _handlers = {};
  _lastSnapshot = null;
}
