// app.js — Orchestration complète de MuseDesk
// Vanilla ES6 modules, aucune dépendance externe.
// ---------------------------------------------------------------------------
import * as db from './db.js?v=47';
import { renderSongHTML, sheetSummary, sourceLines, detectKey, transposeChord, parseSong, isChord, foldText } from './parser.js?v=47';
import { initSync, syncNow, GoogleDriveProvider, isSyncEnabled, getProvider } from './sync.js?v=47';
import { LocalFolderProvider } from './fsprovider.js?v=47';
import { GOOGLE_CLIENT_ID, GETSONGBPM_API_KEY } from './config.js?v=47';
import { extractChordSheetFromPDF, titleFromFilename } from './pdfimport.js?v=47';
import * as live from './live.js?v=47';
import { findChord, barreSpan } from './chords.js?v=47';
import { DRUM_STYLES, normalizeDrums, normalizeBpm, bpmFromTaps, generateBar, pickSample, beatsPerBar, KIT_SAMPLES,
  estimateSongBars, introFromElapsed, scrollProgress, endingBar, improviseBar } from './drums.js?v=47';
import { tempoCurve, durationLabel, dropIndex, MIN_TEMPOS } from './programme.js?v=47';
import { fifthOf, dialKey, dialSegments, ALPHABET, letterOf, sortByLetter, plates } from './bibliotheque.js?v=47';
import { createDrumPlayer } from './drumplayer.js?v=47';
import { parseMidi, buildDrumTrack } from './midi.js?v=47';
import { findMidi } from './midisearch.js?v=47';
import { fetchSongBpm } from './getsongbpm.js?v=47';
import { fetchReccoBpm } from './reccobeats.js?v=47';

// ============================================================
// ÉTAT APPLICATIF
// ============================================================
const state = {
  // Bibliothèque
  songs: [],
  setlists: [],
  filter: 'all',       // 'all' | 'favorites' | 'recent' | 'tag:…'
  keyFilter: '',       // case du cadran choisie (« Am »), '' = toutes les tonalités
  sortBy: 'title',     // 'title' | 'artist' | 'recent'
  libView: 'fiches',   // 'fiches' | 'index', retenu d'une séance à l'autre
  searchQuery: '',

  // Lecteur
  current: null,       // morceau ouvert
  semitones: 0,        // transposition courante
  capo: 0,
  fontSize: 26,        // px
  showChords: true,
  scrollActive: false,
  scrollSpeed: 3,      // 1-10
  scrollRaf: null,
  scrollAcc: 0,
  scrollTimer: null,   // C3 : timer du défilement par paliers (prefers-reduced-motion)
  twoCol: false,

  // Setlist
  currentSetlistId: null,
  concertMode: false,  // true = navigation dans une setlist
  concertIndex: 0,     // position dans la setlist

  // Diagrammes d'accords
  showDiagrams: false,
  showConductor: true, // colonne « plan du morceau » du Lecteur (écran large)

  // Édition en cours (null = import, id = édition)
  editingSongId: null,
};

// ============================================================
// MODE PUPITRE (multijoueur live leader→followers) — état + adaptateurs
// ============================================================
const pupitre = {
  active: false,          // session live en cours (leader OU follower)
  role: null,             // 'leader' | 'follower'
  memSongs: null,         // {songId: song} en mémoire (follower, hors IndexedDB)
  memSetlist: null,       // setlist reçue (follower)
  peers: 0,               // nb followers connectés (vu côté leader)
  joinUrl: null,          // P2 : lien de session mémorisé tant que le leader diffuse
                          //      (réaffiché à la réouverture SANS recréer de session)
  shared: null,           // dernier { setlist, songs } envoyé aux pupitres (leader)
  refused: false,         // le relais a fermé la session pour de bon : lien mort
  _scrollTimer: null,     // throttle scroll leader
  applyingRemote: false,  // true pendant l'application d'un state distant (anti-boucle)
};
const isFollower = () => pupitre.active && pupitre.role === 'follower';

// Adaptateur : en mode follower on lit le morceau depuis le snapshot mémoire,
// jamais dans IndexedDB (données de session éphémères). Sinon db.getSong normal.
async function getSongForRender(songId) {
  if (isFollower() && pupitre.memSongs) return pupitre.memSongs[songId] || null;
  return db.getSong(songId);
}
// Idem pour la setlist courante.
async function getSetlistForRender(setlistId) {
  if (isFollower() && pupitre.memSetlist) return pupitre.memSetlist;
  const sl = await db.getSetlist(setlistId);
  return sl && { ...sl, songIds: playableIds(sl) };
}

// Morceaux d'une setlist qui existent dans la bibliothèque. Une synchro peut laisser
// l'identifiant d'un morceau effacé ailleurs : en concert il ouvrait un écran vide,
// et le compteur annonçait un morceau de trop. L'enregistrement, lui, reste intact.
// Une seule fois chacun : d'anciennes versions ont pu enregistrer deux fois le même.
function playableIds(sl) {
  return [...new Set(sl?.songIds)].filter((id) => state.songs.some((s) => s.id === id));
}

// ============================================================
// RACCOURCIS DOM
// ============================================================
const $ = (sel) => document.querySelector(sel);
// Pictogramme au trait, tiré des symboles #ico-… d'index.html. Toujours décoratif :
// le bouton qui le porte dit son action en toutes lettres (texte ou aria-label).
const countOf = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;
const picto = (name) => `<svg class="picto" aria-hidden="true" focusable="false"><use href="#ico-${name}"/></svg>`;

// Mémoïsation de detectKey : parseSong est coûteux et était rappelé pour
// CHAQUE carte à CHAQUE frappe de recherche / re-render. Le contenu est la clé.
const _keyCache = new Map();
function keyOf(content) {
  if (_keyCache.has(content)) return _keyCache.get(content);
  const k = detectKey(content);
  _keyCache.set(content, k);
  return k;
}

// B (audit) : mémoïsation des accords distincts d'un morceau — même esprit que
// _keyCache ci-dessus. parseSong() est coûteux et songsInScope() est
// rappelé à CHAQUE frappe clavier dans la recherche ; sans cache on re-parse
// TOUTE la bibliothèque à chaque caractère tapé. Le contenu est la clé (auto-
// invalidé si le morceau est édité, puisque la clé change avec lui).
const _chordsCache = new Map();
function chordsOf(content) {
  if (_chordsCache.has(content)) return _chordsCache.get(content);
  const seen = new Set();
  for (const item of parseSong(content)) {
    if (item.type !== 'line') continue;
    for (const seg of item.segments) {
      if (seg.chord && isChord(seg.chord)) seen.add(seg.chord.toLowerCase());
    }
  }
  const list = [...seen];
  _chordsCache.set(content, list);
  return list;
}

// Transposition effective affichée = transpose manuel − capo.
// Capo N = on FRETTE des accords plus simples (décalés de −N demi-tons),
// la hauteur sonore réelle restant celle de la tonalité transposée.
function effSemitones() {
  return state.semitones - state.capo;
}

// Vues
const viewLibrary = $('#view-library');
const viewReader  = $('#view-reader');
const viewSetlist = $('#view-setlist');

// ============================================================
// DONNÉES DE DÉMO (seed au 1er lancement)
// ============================================================
const DEMO_SONGS = [
  {
    title: "Knockin' On Heaven's Door",
    artist: 'Bob Dylan',
    tags: ['Feu de camp', 'Facile'],
    favorite: true,
    content: [
      '[Intro]',
      'G        D         Am',
      '',
      '[Verse 1]',
      'G            D            Am',
      "Mama take this badge off of me",
      'G            D            C',
      "I can't use it anymore",
      'G              D           Am',
      "It's gettin' dark too dark to see",
      'G            D          C',
      "I feel I'm knockin' on heaven's door",
      '',
      '[Chorus]',
      "Knock-[G]knock-[D]knockin' on [Am]heaven's [C]door",
      "Knock-[G]knock-[D]knockin' on [Am]heaven's [C]door",
    ].join('\n'),
  },
  {
    title: 'Wonderwall',
    artist: 'Oasis',
    tags: ['Acoustique', 'Rock'],
    favorite: true,
    content: [
      '[Intro]',
      'Em7    G       Dsus4   A7sus4',
      '',
      '[Verse]',
      'Em7              G',
      'Today is gonna be the day',
      'Dsus4                  A7sus4',
      "That they're gonna throw it back to you",
      'Em7            G',
      "By now you should've somehow",
      'Dsus4                A7sus4',
      'Realized what you gotta do',
      '',
      '[Chorus]',
      'C          D            Em7',
      "Because maybe you're gonna be the one that saves me",
      'C       D          Em7    G',
      "And after all you're my wonderwall",
    ].join('\n'),
  },
  {
    title: 'Let It Be',
    artist: 'The Beatles',
    tags: ['Acoustique', 'Classique'],
    favorite: false,
    content: [
      '[Verse]',
      'C              G',
      'When I find myself in times of trouble',
      'Am             F',
      'Mother Mary comes to me',
      'C                 G',
      'Speaking words of wisdom',
      'F    C',
      'Let it be',
      '',
      '[Chorus]',
      'C    G     Am   F',
      'Let it be, let it be',
      'C    G       F    C',
      'Let it be, let it be',
      'C              G',
      'Whisper words of wisdom',
      'F    C',
      'Let it be',
    ].join('\n'),
  },
  {
    title: 'Zombie',
    artist: 'The Cranberries',
    tags: ['Rock'],
    favorite: false,
    content: [
      '[Verse]',
      'Em                C',
      'Another head hangs lowly',
      'G                D',
      'Child is slowly taken',
      'Em                    C',
      'And the violence caused such silence',
      'G                    D',
      "Who are we mistaken?",
      '',
      '[Chorus]',
      'Em            C',
      "But you see it's not me",
      'G                  D',
      "It's not my family",
      'Em                C',
      "In your head, in your head",
      'G           D',
      'They are fighting',
    ].join('\n'),
  },
  {
    title: 'Hotel California',
    artist: 'Eagles',
    tags: ['Rock', 'Classique'],
    favorite: false,
    content: [
      '[Intro]',
      'Bm   F#   A   E   G   D   Em   F#',
      '',
      '[Verse]',
      'Bm                     F#',
      'On a dark desert highway, cool wind in my hair',
      'A                          E',
      'Warm smell of colitas rising up through the air',
      'G                      D',
      'Up ahead in the distance I saw a shimmering light',
      'Em                         F#',
      'My head grew heavy and my sight grew dim',
      '',
      '[Chorus]',
      'G              D               F#',
      'Welcome to the Hotel California',
      'Bm                   G',
      'Such a lovely place, such a lovely face',
    ].join('\n'),
  },
];

// ============================================================
// DÉMARRAGE
// ============================================================
async function boot() {
  loadReaderPrefs(); // item 2 (itér.6) : taille de texte / vitesse de défilement, avant tout usage
  await db.initDB();
  await seedIfEmpty();
  state.songs    = await db.getAllSongs();
  state.setlists = await db.getAllSetlists();
  buildDial();
  renderLibrary();
  playBootSequence(); // « Le cran au-dessus » G5/G4 — cartes déjà montées (renderLibrary)
  bindAllEvents();
  registerServiceWorker();
  initSyncProviders();
  await maybeStartFollower();
}

// « Le cran au-dessus » — G5/G4 : iris d'ouverture + wordmark tracé à l'encre,
// UNE FOIS par session (sessionStorage). Joue aussi côté follower Pupitre :
// c'est une action LOCALE (l'app s'ouvre sur CE device), contrairement aux
// gestes théâtraux de concert qui sont coupés côté follower parce que
// déclenchés à DISTANCE par le leader — cf. direction-cran-au-dessus.md §7.
function playBootSequence() {
  const veil = $('#boot-veil');
  if (!veil) return;
  let already = false, reduced = false;
  try { already = !!sessionStorage.getItem('md-boot-played'); } catch { /* privé/quota : rejoue, tant pis */ }
  try { reduced = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* pas de garde-fou dispo */ }
  if (already || reduced) { veil.remove(); return; }
  try { sessionStorage.setItem('md-boot-played', '1'); } catch { /* non bloquant */ }
  // 1ère carte de la grille (ou l'illustration d'état vide, qui a déjà son
  // propre tracé G4 — cf. styles.css .empty-illu .illu-main) reçoit le sceau.
  const firstTitle = document.querySelector('#song-grid .t');
  if (firstTitle) firstTitle.classList.add('boot-seal');
  void veil.offsetWidth; // force le reflow avant de déclencher l'animation
  veil.classList.add('open');
  // Craft fix (gate) : budget réaligné sur styles.css .boot-veil.open —
  // le mot se trace d'abord (.06+.42=.48s), PUIS l'iris s'ouvre (.64s) =
  // 1.12s, + petite marge pour ne jamais retirer le voile en cours
  // d'animation (à l'ancien 900ms, l'iris n'aurait été qu'à mi-course).
  setTimeout(() => veil.remove(), 1150);
}

// Détecte un lien #join=… et bascule l'app en mode follower (lecture seule).
async function maybeStartFollower() {
  const token = live.getJoinToken();
  if (!token || !live.isRelayConfigured()) return;
  pupitre.active = true;
  pupitre.role = 'follower';
  document.body.classList.add('pupitre-follower');
  showFollowerBanner('connecting');
  try {
    live.joinSession(token, {
      onStatus: (st) => showFollowerBanner(st),
      onSnapshot: (setlist, songs) => {
        pupitre.memSetlist = setlist;
        pupitre.memSongs = songs || {};
        state.currentSetlistId = setlist ? setlist.id : null;
        refreshFollowedSong();
        // Le leader renvoie son snapshot en revenant : le suivi a repris.
        if (pupitre.followStatus === 'leader-gone') showFollowerBanner('live');
      },
      onState: (s) => { applyRemoteState(s); },
      onLeaderGone: () => showFollowerBanner('leader-gone'),
      onError: (code) => showFollowerBanner('error:' + code),
    });
  } catch (err) {
    console.warn('[pupitre] follower join failed:', err);
    showFollowerBanner('offline');
  }
}

// --- Mode Pupitre : démarrage d'une session LEADER + QR -------------------
async function buildCurrentSnapshot() {
  // Cas normal : le morceau courant appartient à la setlist partagée → on envoie
  // la setlist + le contenu de TOUS ses morceaux (le follower n'a pas la base).
  const sl = state.currentSetlistId ? await getSetlistForRender(state.currentSetlistId) : null;
  if (sl && sl.songIds.length &&
      state.current && sl.songIds.includes(state.current.id)) {
    const songs = {};
    for (const id of sl.songIds) {
      const s = await db.getSong(id);
      if (s) songs[id] = s;
    }
    return { setlist: sl, songs };
  }
  // P3 — hors setlist (ou morceau courant absent de la setlist courante) :
  // partager le morceau courant SEUL (pseudo-setlist mono) plutôt que de laisser
  // le follower « live » sur un écran vide. id '_solo' ne collisionne pas (uuids).
  if (state.current) {
    const song = state.current;
    return {
      setlist: { id: '_solo', name: song.title, songIds: [song.id], overrides: {} },
      songs: { [song.id]: song },
    };
  }
  return null;
}

// P2 — met à jour le statut de session à la fois dans le dialogue ET sur le
// bouton toolbar (#btn-pupitre), pour qu'une perte de connexion soit visible même
// dialogue fermé (F4). st ∈ 'connecting'|'live'|'offline'|'error'.
function updatePupitreStatus(st, code) {
  pupitre._lastStatus = st;
  pupitre._lastCode = code;
  if (st === 'error' && pupitre.joinUrl && isRefusal(code)) {
    pupitre.refused = true;
    showPupitreLink();
  }
  showPupitreState();
  updateBtnPupitreIndicator();
  // De retour après une coupure : les pupitres n'ont reçu que la setlist, pas les
  // changements faits entre-temps. On leur redonne la position courante.
  if (st === 'live' && pupitre.joinUrl && pupitre.role === 'leader') pushLiveStateNow();
}
// Refus définitif du relais (live.js ne se reconnecte pas), par opposition aux
// erreurs passagères d'une reconnexion.
const isRefusal = (code) => code === 'payload-too-large' || String(code).startsWith('ws-policy-');
// La diffusion est-elle interrompue ? Le compteur et le bouton ne doivent alors
// plus annoncer des pupitres « connectés » : ils ne reçoivent plus rien.
function isPupitreCut() {
  return pupitre._lastStatus === 'offline' || pupitre._lastStatus === 'error';
}
// Ce que la fenêtre dit de la session, en une phrase et une explication.
function pupitreWords() {
  const { _lastStatus: st, _lastCode: code, joinUrl, peers: n, shared } = pupitre;
  const stale = 'Les pupitres ne reçoivent plus tes changements.';
  if (st === 'live') {
    const solo = shared?.setlist.id === '_solo';
    return [
      n ? `${n} pupitre${n > 1 ? 's' : ''} te ${n > 1 ? 'suivent' : 'suit'}` : 'En attente du premier pupitre',
      solo ? 'Tu partages ce morceau seul. Démarre le concert depuis une setlist pour enchaîner les morceaux.'
        : shared ? `Programme partagé : « ${shared.setlist.name} ».` : '',
    ];
  }
  if (st === 'offline' && joinUrl) return ['Liaison coupée', `${stale} Nouvel essai en cours…`];
  if (st === 'offline') return ['Relais injoignable', `Vérifie la connexion de ta tablette${pupitre.active ? '. Nouvel essai en cours…' : ', puis réessaie.'}`];
  if (st === 'error') return [translateLiveError(code), joinUrl ? stale : ''];
  return ['Connexion…', ''];
}
const STANDS_MAX = 8; // deux rangées ; au-delà, la dernière case dit combien il en reste
function showPupitreState() {
  const [head, note] = pupitreWords();
  const cut = isPupitreCut();
  // Réécrire le même texte le ferait relire à chaque pupitre qui arrive.
  if ($('#pupitre-status').textContent !== head) $('#pupitre-status').textContent = head;
  $('#pupitre-status').classList.toggle('cut', cut);
  if ($('#pupitre-note').textContent !== note) $('#pupitre-note').textContent = note;
  // Une petite case par pupitre, allumée ; la suivante attend, en pointillés.
  const n = pupitre.joinUrl ? pupitre.peers : 0;
  const box = $('#pupitre-stands');
  const before = Number(box.dataset.lit || 0);
  const lit = n > STANDS_MAX ? STANDS_MAX - 1 : n;
  box.innerHTML = Array.from({ length: lit }, (_, i) => `<span class="stand on${i >= before ? ' in' : ''}">${picto('stand')}</span>`).join('')
    + (n > STANDS_MAX ? `<span class="stand on">+${n - lit}</span>` : n < STANDS_MAX ? `<span class="stand">${picto('stand')}</span>` : '');
  box.dataset.lit = lit;
  box.classList.toggle('cut', cut);
  // Chaque bouton n'est là que s'il peut servir. Celui qui s'efface rend son foyer.
  const gone = {
    '#pupitre-copy': !pupitre.joinUrl || pupitre.refused,
    '#pupitre-end': !pupitre.active, // aussi pendant l'attente : sinon la session s'ouvre toute seule
    '#pupitre-retry': !cut || (!!pupitre.joinUrl && !pupitre.refused), // coupée, elle revient seule
  };
  for (const [id, hide] of Object.entries(gone)) {
    if (hide && $(id) === document.activeElement) $('#pupitre-close').focus();
    $(id).hidden = hide;
  }
}
function updatePupitrePeers(n) {
  const prev = pupitre.peers;
  pupitre.peers = n;
  showPupitreState();
  updateBtnPupitreIndicator();
  // Vérifié en E2E contre le vrai relais : celui-ci rejoue le SNAPSHOT au
  // retardataire mais PAS le dernier state → il resterait bloqué à la position
  // par défaut jusqu'au prochain geste du leader. Quand un peer rejoint (n monte),
  // on re-pousse la position courante pour le rattraper immédiatement.
  if (n > prev && pupitre.active && pupitre.role === 'leader') pushLiveStateNow();
}
// F4 — reflète l'état de diffusion sur le bouton toolbar (classe .active + compteur peers).
function updateBtnPupitreIndicator() {
  const bp = $('#btn-pupitre');
  if (!bp) return;
  const leaderLive = pupitre.active && pupitre.role === 'leader' && !!pupitre.joinUrl;
  const cut = leaderLive && isPupitreCut();
  bp.classList.toggle('active', leaderLive && !cut);
  bp.classList.toggle('pupitre-offline', cut);
  const label = bp.querySelector('span');
  if (cut) {
    label.textContent = 'Liaison coupée';
    bp.setAttribute('aria-label', 'Session Pupitre interrompue : les pupitres ne reçoivent plus tes changements. Ouvrir le panneau.');
  } else if (leaderLive) {
    const n = pupitre.peers;
    label.textContent = `En direct${n > 0 ? ` · ${n}` : ''}`;
    bp.setAttribute('aria-label', `Session Pupitre active — ${n} pupitre${n > 1 ? 's' : ''} connecté${n > 1 ? 's' : ''}. Ouvrir le panneau.`);
  } else {
    label.textContent = 'Mode Pupitre';
    bp.removeAttribute('aria-label');
  }
}

// P2 — crée la session UNE SEULE FOIS. Réappels = no-op (le token/joinUrl est
// conservé) : rouvrir le dialogue pour un retardataire ne régénère plus le QR et
// ne casse plus les followers déjà connectés (F2).
async function ensurePupitreSession() {
  if (!live.isRelayConfigured()) return false;
  if (pupitre.active && pupitre.role === 'leader' && pupitre.joinUrl && !pupitre.refused) return true; // déjà en cours
  pupitre.active = true;
  pupitre.role = 'leader';
  pupitre.joinUrl = null;
  pupitre.shared = null; // nouvelle session : rien de ce que l'ancienne a reçu ne compte
  pupitre.refused = false;
  pupitre.peers = 0;
  updatePupitreStatus('connecting');
  try {
    const { joinUrl } = await live.createSession({
      onStatus: (st) => updatePupitreStatus(st),
      onPeers:  (n)  => updatePupitrePeers(n),
      onError:  (code) => updatePupitreStatus('error', code),
    });
    pupitre.joinUrl = joinUrl;
    await shareSnapshot();
    pushLiveStateNow();
    showPupitreState();
    updateBtnPupitreIndicator();
    return true;
  } catch (err) {
    console.warn('[pupitre] createSession failed:', err);
    // Sans fermeture, live.js continuerait d'essayer et ouvrirait une session dont
    // l'application ne saurait rien.
    live.close();
    pupitre.active = false; pupitre.role = null; pupitre.joinUrl = null;
    // Le relais a répondu par un refus : son motif, déjà affiché, reste à l'écran.
    if (pupitre._lastStatus !== 'error') updatePupitreStatus('offline');
    else { showPupitreState(); updateBtnPupitreIndicator(); }
    return false;
  }
}

// Ouvre le dialogue et RÉAFFICHE le lien + QR mémorisés (crée la session au
// premier appel seulement). C'est le point d'entrée du bouton toolbar.
async function openPupitreDialog() {
  const dlg = $('#pupitre-dialog');
  $('#pupitre-url').hidden = true;
  $('#pupitre-copy span').textContent = 'Copier le lien';
  showPupitreLink(); // avant d'ouvrir : le foyer ne doit pas tomber sur un bouton qui s'efface
  if (!dlg.open) dlg.showModal();
  await ensurePupitreSession();
  showPupitreLink();
}

// Le code et le lien n'existent qu'une fois la session établie : avant, leur place
// est tenue, pour que la fenêtre ne saute pas quand ils arrivent.
function showPupitreLink() {
  const url = pupitre.refused ? '' : pupitre.joinUrl || '';
  $('#pupitre-url').value = url;
  const box = $('#pupitre-qr');
  box.classList.toggle('wait', !url);
  if (url) renderPupitreQR(url);
  else {
    box.innerHTML = picto('stand');
    delete box.dataset.url;
    box.removeAttribute('role'); // rien à scanner : ne pas annoncer de code
    box.removeAttribute('aria-label');
  }
  showPupitreState();
}

// P2 — termine proprement la session leader et remet le bouton à l'état repos.
function endPupitreSession() {
  live.close();
  pupitre.active = false;
  pupitre.role = null;
  pupitre.joinUrl = null;
  pupitre.peers = 0;
  pupitre.shared = null;
  pupitre.refused = false;
  pupitre._lastStatus = null;
  updateBtnPupitreIndicator();
}

// Rend le QR dans #pupitre-qr, en tracé : net à toute taille, là où l'image de la lib
// était petite et floue. Sans la lib (global `qrcode`), il reste le lien à recopier.
function renderPupitreQR(url) {
  const box = $('#pupitre-qr');
  if (box.dataset.url === url) return;
  box.dataset.url = url;
  try {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const from = x;
        while (x < n && qr.isDark(y, x)) x++;
        if (x > from) d += `M${from} ${y}h${x - from}v1h${from - x}z`;
      }
    }
    box.setAttribute('role', 'img');
    box.setAttribute('aria-label', 'Code à scanner pour suivre ce pupitre');
    // Quatre modules de marge : la norme, sans laquelle certains appareils ne lisent pas.
    box.innerHTML = `<svg viewBox="-4 -4 ${n + 8} ${n + 8}" shape-rendering="crispEdges" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`;
  } catch (e) {
    console.warn('[pupitre] QR render failed:', e);
    box.textContent = 'Code indisponible : recopie le lien ci-contre.';
    $('#pupitre-url').hidden = false;
  }
}

// Traduit un code d'erreur relais technique en message FR. Partagé par le bandeau
// follower ET le statut leader (#pupitre-status) — avant, seul le follower traduisait.
function translateLiveError(code) {
  const errorFR = {
    'payload-too-large': 'Setlist trop volumineuse pour être partagée',
    'relay-not-configured': 'Relais non configuré',
  };
  return errorFR[code]
    || (String(code).startsWith('ws-policy-') ? 'Connexion refusée par le relais' : 'Erreur de connexion');
}

// Dit au suiveur où il en est. Dans le Lecteur, l'état tient dans la barre d'outils ; le
// bandeau n'est là qu'avant le premier morceau, sur la bibliothèque. Seul le texte change :
// « Quitter le suivi » garde son foyer et n'est pas ré-annoncé (Issue 9).
function showFollowerBanner(status) {
  const [tone, label] = {
    connecting: ['', 'Connexion au pupitre…'],
    live: ['live', 'Tu suis le pupitre'],
    offline: ['cut', 'Liaison coupée, nouvel essai…'],
    'leader-gone': ['cut', 'Le pupitre s’est arrêté'],
  }[status] || ['cut', status.startsWith('error:') ? translateLiveError(status.slice(6)) : status];
  pupitre.followStatus = status;
  document.querySelectorAll('.follower-state').forEach((el) => {
    el.className = `follower-state ${tone}`;
    el.title = status.startsWith('error:') ? status.slice(6) : ''; // code technique, au survol
    if (el.textContent !== label) el.textContent = label;
  });
  $('#follower-banner').hidden = !viewReader.hidden;
}

// Le programme a changé sous le morceau affiché : texte, position et suivant se relisent.
function refreshFollowedSong() {
  if (!state.current) return;
  const fresh = pupitre.memSongs[state.current.id];
  if (fresh && songChanged(fresh)) {
    state.current = fresh;
    setReaderTitleText(fresh);
    applyTranspose();
  }
  followPosition();
}
// Place du morceau dans le programme reçu, et celui qui vient après : de quoi préparer
// son capo pendant la fin de l'autre.
function followPosition() {
  const ids = pupitre.memSetlist?.songIds || [];
  const at = ids.indexOf(state.current?.id);
  state.concertIndex = Math.max(0, at);
  updateSetlistPositionBadge();
  updateEndOfSetAffordance();
  const box = $('#follower-next');
  box.hidden = at < 0 || ids.length < 2;
  const next = ids.slice(at + 1).map((id) => pupitre.memSongs[id]).find(Boolean);
  if (!next) { // la suite d'un gros programme peut être encore en route
    box.innerHTML = `<span class="nx-label">${at < ids.length - 1 ? 'Ensuite, un autre morceau' : 'Dernier morceau du programme'}</span>`;
    return;
  }
  const { semitones = 0, capo = 0 } = (pupitre.memSetlist.overrides || {})[next.id] || {};
  const key = keyOf(next.content);
  box.innerHTML = `<span class="nx-label">Ensuite</span>
    <span class="nx-song"><b>${escapeHTML(next.title)}</b> <span>${escapeHTML(next.artist || '')}</span></span>
    ${key ? keyPlateHTML(transposeKey(key, semitones)) : ''}${capo > 0 ? `<span class="nx-capo">capo&nbsp;${escapeHTML(capo)}</span>` : ''}`;
}

// C5c : quitte le mode follower — coupe la WS, retire #join=… de l'URL (sinon un
// rechargement relancerait maybeStartFollower), nettoie l'état et revient à la
// bibliothèque (les données locales du follower n'ont jamais été touchées).
function leaveFollowerMode() {
  live.close();
  pupitre.active = false;
  pupitre.role = null;
  pupitre.memSongs = null;
  pupitre.memSetlist = null;
  document.body.classList.remove('pupitre-follower');
  history.replaceState(null, '', location.pathname + location.search);
  state.currentSetlistId = null;
  closeReader();       // stoppe scroll/métronome et bascule sur la bibliothèque
  renderLibrary();
  $('#follower-banner').hidden = true;
}

// Écran d'erreur fatale : sans ça, un échec d'initDB (Safari privé, quota
// dépassé, IndexedDB désactivé) laisse une page blanche muette. On affiche un
// message lisible plutôt que de mourir en silence dans la console.
let _fatalShown = false;
function showFatalError(err) {
  if (_fatalShown) return;
  _fatalShown = true;
  console.error('MuseDesk — erreur fatale au démarrage:', err);
  const o = document.createElement('div');
  o.setAttribute('role', 'alert');
  o.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;'
    // Craft fix #2 — couleurs LITTÉRALES et non des var(--…) : cet écran doit
    // s'afficher même si styles.css n'a pas chargé. Elles étaient restées sur
    // le brun/terracotta du thème abandonné ; réalignées à la main sur les
    // valeurs de « Partition Gravée » (--bg / --text / --text-2 / --accent).
    + 'justify-content:center;padding:24px;background:#12131c;color:#e9e4d2;'
    + 'font-family:system-ui,sans-serif;text-align:center';
  o.innerHTML = '<div style="max-width:34rem">'
    + '<div style="font-size:40px;margin-bottom:12px">🎼</div>'
    + '<h1 style="font-size:20px;margin:0 0 10px">MuseDesk n’a pas pu démarrer</h1>'
    + '<p style="color:#a9a08c;line-height:1.5;margin:0 0 16px">Le stockage local est peut-être '
    + 'inaccessible (navigation privée, espace disque saturé, ou stockage désactivé). '
    + 'Réessaie dans une fenêtre normale ou libère de l’espace.</p>'
    + '<button id="md-fatal-reload" style="font:inherit;padding:9px 18px;border-radius:8px;'
    + 'border:none;background:#c9a45c;color:#12131c;font-weight:600;cursor:pointer">Recharger</button>'
    + '</div>';
  document.body.appendChild(o);
  const btn = o.querySelector('#md-fatal-reload');
  if (btn) btn.addEventListener('click', () => location.reload());
}

async function seedIfEmpty() {
  const all = await db.getAllSongs();
  if (all.length > 0) return;

  // Ajouter les morceaux de démo
  const songIds = [];
  for (const s of DEMO_SONGS) {
    const added = await db.addSong({ ...s, demo: true });
    songIds.push(added.id);
  }

  // Créer une setlist de démo avec les 4 premiers
  await db.addSetlist({
    demo: true,
    name: 'Jam vendredi',
    songIds: songIds.slice(0, 4),
    overrides: {
      [songIds[0]]: { semitones: 0, capo: 2 },  // Knockin' capo 2
      [songIds[3]]: { semitones: 1, capo: 0 },  // Zombie +1
    },
  });
}

// ============================================================
// ROUTEUR DE VUES
// ============================================================
function showViewInner(name) {
  viewLibrary.hidden = name !== 'library';
  viewReader.hidden  = name !== 'reader';
  viewSetlist.hidden = name !== 'setlist';
  $('#follower-banner').hidden = !isFollower() || name === 'reader'; // là, l'état est dans la barre
  // Issue 2 — poser `hidden` sur la vue qui contient le focus le renvoie sur
  // <body> : on repose le focus sur le h1 de la vue affichée (fait aussi office
  // d'annonce du changement de contexte pour les lecteurs d'écran).
  const view = name === 'library' ? viewLibrary : name === 'reader' ? viewReader : viewSetlist;
  const h = view && view.querySelector('h1');
  if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
  closeDrawer(); // M12 : changer de vue ferme le tiroir mobile s'il était ouvert
}

// Boucle Atelier (Éclat B) — item 1 : View Transitions sur la bascule de vue.
// showView() devient un wrapper synchrone autour de showViewInner() : TOUT le
// corps (les 3 `hidden`, le focus du h1, closeDrawer()) s'exécute DANS le
// callback de startViewTransition — jamais reporté à .ready/.finished, sinon
// le focus clignoterait hors-sync avec le rendu (WCAG 2.4.3, garde-fou 8c).
// `apply` (optionnel) : code additionnel à exécuter dans le MÊME callback,
// après showViewInner — utilisé par le morph de titre (item 2) pour poser/
// nettoyer le view-transition-name synchroniquement avec le changement de vue.
let suppressNextViewTransition = false; // consommé une fois par le rideau (item 4) : le
                                         // rideau EST déjà la transition, pas de cross-fade en double dessous.
function currentViewName() {
  if (!viewLibrary.hidden) return 'library';
  if (!viewReader.hidden)  return 'reader';
  if (!viewSetlist.hidden) return 'setlist';
  return null;
}
function showView(name, apply) {
  const run = () => { showViewInner(name); if (apply) apply(); };
  // Ne transitionne pas si la vue ne change pas (sinon openReader() qui
  // rappelle showView('reader') à CHAQUE morceau en concert déclencherait un
  // cross-fade de vue à chaque fois, en collision avec le page-turn — item 3).
  const same = currentViewName() === name;
  // Régression rattrapée (passe critique finale) : playCurtainAround() et
  // withPageTurn() avaient chacun leur garde `isFollower()`, mais PAS le
  // cross-fade racine — un follower dont le leader lance un morceau depuis la
  // bibliothèque voyait donc une transition plein écran de 420 ms qu'il n'a pas
  // déclenchée. Même raison que les deux autres gardes : côté follower le
  // changement est piloté à distance, sans anticipation motrice — c'est de
  // l'auto-play, pas une réponse à un geste.
  if (same || suppressNextViewTransition || isFollower() || !document.startViewTransition) {
    suppressNextViewTransition = false;
    run();
    return;
  }
  // « Le cran au-dessus » G6 — asymétrie ouverture/fermeture : seul le RETOUR
  // Lecteur -> Bibliothèque/Setlists reçoit le scale-out (html.vt-close),
  // jamais l'ouverture. Même pattern de cleanup que vt-page (withPageTurn).
  const closingReader = currentViewName() === 'reader' && name !== 'reader';
  if (closingReader) document.documentElement.classList.add('vt-close');
  try {
    const vt = document.startViewTransition(run);
    const cleanup = () => document.documentElement.classList.remove('vt-close');
    vt.finished.then(cleanup, cleanup);
  } catch {
    // Repli défensif : une transition déjà en vol (rare, ex. double-clic très
    // rapide) fait lever l'API — on ne bloque jamais la navigation dessus.
    document.documentElement.classList.remove('vt-close');
    run();
  }
}

// ============================================================
// M12 — TIROIR MOBILE (hamburger) : sidebars en overlay <700px
// ============================================================
function setDrawer(open) {
  document.body.classList.toggle('drawer-open', open);
  document.querySelectorAll('.drawer-toggle').forEach((b) => b.setAttribute('aria-expanded', String(open)));
}
function closeDrawer() { setDrawer(false); }
// Le tiroir replié est en visibility:hidden : le foyer qu'il tenait revient au bouton ☰.
function focusDrawerToggle() { document.querySelector('.view:not([hidden]) .drawer-toggle')?.focus(); }
function setupDrawer() {
  // Délégation : couvre le hamburger biblio (statique) ET celui de la vue setlist
  // (généré dans le detail-head). Un seul handler, pas de double-toggle.
  document.body.addEventListener('click', (e) => {
    if (e.target.closest('.drawer-toggle')) setDrawer(!document.body.classList.contains('drawer-open'));
  });
  $('#drawer-backdrop')?.addEventListener('click', closeDrawer);
  // Escape ferme le tiroir en priorité (capture avant les autres handlers Escape).
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('drawer-open')) { e.stopPropagation(); closeDrawer(); focusDrawerToggle(); }
  }, true);
  // Cliquer une action dans une sidebar ferme le tiroir (on a navigué).
  ['#lib-sidebar', '#set-sidebar'].forEach((sel) => {
    document.querySelector(sel)?.addEventListener('click', (e) => {
      if (!e.target.closest('.nav-item, .chip, .btn, .set-item, .back')) return;
      if (document.body.classList.contains('drawer-open')) focusDrawerToggle();
      closeDrawer();
    });
  });
}

// ============================================================
// VUE BIBLIOTHÈQUE
// ============================================================

// C (audit) : timestamp de tri « Récents » — dernière ouverture RÉELLE si
// connue, sinon repli sur updatedAt (morceau jamais ouvert depuis ce fix, ou
// importé avant lui — aucune migration IndexedDB requise).
const recencyOf = (s) => s.lastOpenedAt || s.updatedAt || '';

// Morceaux retenus par la barre latérale et la recherche, sans la tonalité : c'est ce
// que compte le cadran, qui n'allume que les cases où il reste quelque chose à jouer.
function songsInScope() {
  let list = [...state.songs];

  // Filtre sidebar
  if (state.filter === 'favorites') {
    list = list.filter((s) => s.favorite);
  } else if (state.filter === 'recent') {
    list = byRecency(list).slice(0, 12);
  } else if (state.filter !== 'all') {
    list = list.filter((s) => (s.tags || []).includes(state.filter.slice(4))); // 'tag:…'
  }

  // Filtre recherche — B (audit) : étend la recherche au CONTENU des accords
  // (le placeholder/aria-label du champ promettent « un titre, un artiste, un
  // accord » — chordsOf() est mémoïsé par contenu, donc pas de re-parse à
  // chaque frappe). « F#m » retrouve tout morceau qui contient cet accord.
  const q = foldText(state.searchQuery).trim();
  if (q) {
    list = list.filter((s) =>
      foldText(s.title).includes(q) ||
      foldText(s.artist).includes(q) ||
      (s.tags || []).some((t) => foldText(t).includes(q)) ||
      chordsOf(s.content).some((c) => c.includes(q))
    );
  }
  return list;
}

const byRecency = (songs) => [...songs].sort((a, b) => recencyOf(b).localeCompare(recencyOf(a)));

// Champ qui range la liste par ordre alphabétique, '' quand elle suit les dates.
// « Récents » est toujours dans l'ordre des dernières ouvertures.
function letterField() {
  if (state.filter === 'recent' || state.sortBy === 'recent') return '';
  return state.sortBy === 'artist' ? 'artist' : 'title';
}

// A-L1 (audit animation) : animate=false pour les rendus de MISE À JOUR
// (recherche, tri, favori, sync, import/édition) — l'entrée échelonnée des
// cartes ne rejoue qu'au premier affichage ou au vrai changement de vue/filtre.
function renderLibrary({ animate = true } = {}) {
  const scope = songsInScope();
  const picked = state.keyFilter
    ? scope.filter((s) => dialKey(keyOf(s.content)) === state.keyFilter) : scope;
  const field = letterField();
  const songs = field ? sortByLetter(picked, field) : byRecency(picked);

  // Badges sidebar
  $('#badge-all').textContent = state.songs.length;
  $('#badge-fav').textContent = state.songs.filter((s) => s.favorite).length;
  $('#badge-rec').textContent = Math.min(state.songs.length, 12);
  $('#badge-sets').textContent = state.setlists.length;

  // Titre topbar
  // Avec une tonalité, le titre et sa plaque se lisent d'un trait : « Morceaux en [Am] ».
  const key = state.keyFilter;
  const titles = { all: key ? 'Morceaux' : 'Tous les morceaux', favorites: 'Favoris', recent: 'Récents' };
  const title = titles[state.filter] || `Tag : ${state.filter.slice(4)}`;
  $('#lib-title').innerHTML = escapeHTML(title) + (key ? ` en<span class="sr-only"> ${key}</span>` : '');
  const count = `${songs.length}<span class="sr-only"> morceau${songs.length > 1 ? 'x' : ''}</span>`;
  // Zone d'annonce : la réécrire à l'identique la ferait relire à chaque synchro.
  if ($('#lib-count').innerHTML !== count) $('#lib-count').innerHTML = count;
  const chip = $('#lib-key'); // rappelle le filtre du cadran, caché dans le tiroir sur téléphone
  chip.hidden = !key;
  chip.dataset.fifth = fifthOf(key) ?? '';
  chip.querySelector('b').textContent = key;
  chip.setAttribute('aria-label', `${key} : revenir à toutes les tonalités`);
  $('#lib-sort').parentElement.hidden = state.filter === 'recent';
  document.querySelectorAll('#lib-view button').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.dataset.view === state.libView)));

  renderGrid(songs, { libraryEmpty: state.songs.length === 0, animate, field });
  renderTagList();
  renderDial(scope);
  renderAlphaBar(songs, field);
}

// Une autre sélection se lit depuis le haut.
function reselect({ animate = false } = {}) {
  renderLibrary({ animate });
  $('.grid-scroll').scrollTop = 0;
}

// La couleur d'un morceau vient de sa tonalité, jamais de son titre : styles.css donne
// une teinte à chaque case du cycle des quintes ([data-fifth]). Les tonalités voisines
// (C, G, D) ont des teintes voisines, et un relatif mineur porte la couleur de son
// majeur. Sans accord dans la grille, pas de couleur : elle ne voudrait rien dire.
const fifthAttr = (key) => { const f = fifthOf(key); return f === null ? '' : ` data-fifth="${f}"`; };

const titleOf = (song) => song.title || 'Sans titre';
// Largeur du mot le plus long, en cadratins : la fiche en tire le corps du titre, sinon
// « Californication » et « HALLELUJAH » perdaient leur dernière lettre à la ligne. Mesurée,
// pas comptée : dix capitales sont plus larges que douze minuscules.
const ruler = document.createElement('canvas').getContext('2d');
const longestWord = (title) => {
  ruler.font = '700 100px "Cormorant Garamond", Georgia, serif';
  return Math.max(1, ...title.split(/[\s-]+/).map((word) => ruler.measureText(word).width / 100)).toFixed(2);
};
const favButton = (song) => `<button type="button" class="fav${song.favorite ? ' on' : ''}" title="Favori"
  aria-label="${escapeHTML(`« ${titleOf(song)} » en favori`)}" aria-pressed="${!!song.favorite}">${picto('star')}</button>`;
// Le titre est seul activable au clavier : la ligne entière contient déjà un <button>.
const openLabel = (song, key) => `role="button" tabindex="0" aria-label="${escapeHTML(
  `Ouvrir « ${titleOf(song)} »${song.artist ? `, ${song.artist}` : ''}${key ? `, en ${key}` : ''}`)}"`;

// Une fiche : le dos coloré porte la tonalité, comme la tranche d'une partition.
function cardHTML(song, field) {
  const key = keyOf(song.content);
  return `<article class="card" data-id="${escapeHTML(song.id)}"${field ? ` data-letter="${letterOf(song[field])}"` : ''}>
    <span class="spine${key.length > 2 ? ' tight' : ''}"${fifthAttr(key)} aria-hidden="true">${key ? escapeHTML(key) : picto('note')}</span>
    <div class="body">
      <div class="t" style="--word:${longestWord(titleOf(song))}" ${openLabel(song, key)}>${escapeHTML(titleOf(song))}</div>
      <div class="a">${escapeHTML(song.artist || '—')}</div>
      <div class="tg">${escapeHTML((song.tags || []).join(', '))}</div>
    </div>
    ${favButton(song)}
  </article>`;
}

// Une ligne de l'Index. Rangé par artiste, l'artiste passe devant.
function entryHTML(song) {
  const key = keyOf(song.content);
  return `<article class="entry" data-id="${escapeHTML(song.id)}">
    <div class="names" ${openLabel(song, key)}><span class="t">${escapeHTML(titleOf(song))}</span><span class="a">${escapeHTML(song.artist || '')}</span></div>
    <span class="dots" aria-hidden="true"></span>
    ${favButton(song)}
    ${keyPlateHTML(key, { mute: true })}
  </article>`;
}

const plateHTML = (sections) => `<div class="plate">${sections.map(({ letter, more, songs }) => `
  <section class="letter${songs.length > 5 ? ' long' : ''}"${letter && !more ? ` data-letter="${letter}"` : ''}>
    ${letter ? `<h2>${letter}${more ? '<small>suite</small>' : ''}</h2>` : ''}${songs.map(entryHTML).join('')}
  </section>`).join('')}</div>`;

function renderGrid(songs, { libraryEmpty = false, animate = true, field } = {}) {
  const grid = $('#song-grid');
  const index = state.libView === 'index';
  grid.className = `song-grid${index ? ' index' : ''}${index && field === 'artist' ? ' by-artist' : ''}${animate ? '' : ' no-anim'}`;

  if (!songs.length) {
    // Bibliothèque encore vierge vs. simple filtre/recherche sans résultat :
    // deux temps morts distincts, deux tons — l'un accueille, l'autre rassure.
    // Éclat D : illustration gravée distincte selon la situation — le pupitre
    // (rien importé) n'a pas la même histoire que la loupe (filtre sans match).
    grid.innerHTML = libraryEmpty
      ? `<p class="empty"><svg class="empty-illu" viewBox="0 0 200 170" aria-hidden="true" focusable="false"><use href="#illu-pupitre"/></svg>Le pupitre est encore vierge.<br>
          <small>Ajoute une première partition : elle t'attend pour prendre l'encre.</small></p>`
      : `<p class="empty"><svg class="empty-illu" viewBox="0 0 200 170" aria-hidden="true" focusable="false"><use href="#illu-loupe"/></svg>Rien sous ce filtre, pour l'instant.<br>
          <small>Élargis la recherche, ou ajoute un nouveau morceau.</small></p>`;
    return;
  }
  grid.innerHTML = index
    ? plates(songs, field).map(plateHTML).join('')
    : songs.map((song) => cardHTML(song, field)).join('');
}

const songItems = () => [...document.querySelectorAll('#song-grid [data-id]')];

// Un seul écouteur pour toute la grille : elle est reconstruite à chaque rendu.
function onGridClick(e) {
  const item = e.target.closest('[data-id]');
  if (!item) return;
  if (e.target.closest('.fav')) toggleFavorite(item);
  else openReader(item.dataset.id, { sourceTitleEl: item.querySelector('.t') });
}

async function toggleFavorite(item) {
  const { id } = item.dataset;
  const at = songItems().indexOf(item);
  const saved = await db.toggleFavorite(id);
  const song = state.songs.find((s) => s.id === id);
  if (!saved || !song) return;
  song.favorite = saved.favorite;
  renderLibrary({ animate: false });

  // Issue 6 — renderLibrary() reconstruit la grille : le foyer revient sur l'étoile, ou
  // sur la suivante quand le morceau vient de quitter les Favoris.
  const items = songItems();
  const same = items.find((el) => el.dataset.id === id);
  const star = (same || items[Math.min(at, items.length - 1)])?.querySelector('.fav');
  (star || $('#lib-title')).focus({ preventScroll: true });
  // Item 6 (Éclat B) : tampon d'encre, à l'ajout seulement. La classe s'en va à la fin
  // de l'animation (animationend, cf. bindAllEvents).
  if (same && song.favorite) star.classList.add('fav-stamp');
  scheduleAutoSync();
}

// Tous les tags, les plus fournis d'abord.
function renderTagList() {
  const counts = new Map();
  for (const s of state.songs) {
    for (const t of new Set(s.tags)) counts.set(t, (counts.get(t) || 0) + 1);
  }
  const list = $('#tag-list');
  const held = list.contains(document.activeElement) ? document.activeElement.dataset.filter : null;
  $('#tag-label').hidden = !counts.size;
  list.innerHTML = [...counts]
    .sort(([a, n], [b, m]) => m - n || a.localeCompare(b, 'fr', { sensitivity: 'base' }))
    .map(([tag, n]) => `<button type="button" class="chip" data-filter="${escapeHTML(`tag:${tag}`)}" aria-pressed="${state.filter === `tag:${tag}`}" aria-label="${escapeHTML(`${tag}, ${n} morceau${n > 1 ? 'x' : ''}`)}">${escapeHTML(tag)}<em>${n}</em></button>`)
    .join('');
  if (held) [...list.children].find((el) => el.dataset.filter === held)?.focus();
}

// ---- Cadran des tonalités ----
// Construit une fois ; chaque rendu ne change que l'état des cases, le foyer y reste.
function buildDial() {
  const dial = $('#key-dial');
  dial.innerHTML = `<defs>${dialSegments().filter((s) => !s.minor).map(({ fifth }) => `
    <linearGradient id="dial-${fifth}" data-fifth="${fifth}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" class="from"/><stop offset="1" class="to"/></linearGradient>`).join('')}</defs>
    ${dialSegments().map(({ key, fifth, minor, path, x, y }) => `
    <g class="seg${minor ? ' minor' : ''}" data-key="${key}" data-fifth="${fifth}"><path d="${path}" style="--lit:url(#dial-${fifth})"/><text x="${x}" y="${y}" dy=".36em">${key}</text></g>`).join('')}
    <g class="hub" aria-hidden="true"><circle r="40"/><text class="name" y="-2"></text><text class="sub" y="14"></text></g>`;

  dial.addEventListener('click', (e) => {
    const seg = e.target.closest('.seg[role]');
    if (seg) pickKey(seg.dataset.key);
    else if (e.target.closest('.hub') && state.keyFilter) pickKey(state.keyFilter);
  });
  // Un seul arrêt de tabulation ; les flèches font le tour des cases allumées. Entrée et
  // Espace sont traités ici : le relais général appelle .click(), que SVG n'a pas.
  dial.addEventListener('keydown', (e) => {
    const lit = [...dial.querySelectorAll('.seg[role]')];
    const at = lit.indexOf(e.target.closest('.seg'));
    if (at < 0) return;
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (e.key === 'Enter' || e.key === ' ') pickKey(lit[at].dataset.key);
    else if (step) {
      const next = lit[(at + step + lit.length) % lit.length];
      lit[at].setAttribute('tabindex', '-1');
      next.setAttribute('tabindex', '0');
      next.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });
}

function renderDial(scope) {
  const counts = new Map();
  for (const s of scope) {
    const key = dialKey(keyOf(s.content));
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  }
  const dial = $('#key-dial');
  const held = dial.contains(document.activeElement);
  const plural = (n) => `${n || 'aucun'} morceau${n > 1 ? 'x' : ''}`;
  const lit = [...dial.querySelectorAll('.seg')].filter((seg) => {
    const { key } = seg.dataset;
    const n = counts.get(key) || 0;
    const on = key === state.keyFilter;
    seg.classList.toggle('lit', n > 0);
    seg.classList.toggle('on', on);
    if (!n && !on) {
      ['role', 'tabindex', 'aria-pressed', 'aria-label'].forEach((a) => seg.removeAttribute(a));
      seg.setAttribute('aria-hidden', 'true');
      return false;
    }
    seg.removeAttribute('aria-hidden');
    seg.setAttribute('role', 'button');
    seg.setAttribute('aria-pressed', String(on));
    seg.setAttribute('aria-label', `${key}, ${plural(n)}`);
    return true;
  });
  const stop = lit.find((seg) => seg === document.activeElement)
    || lit.find((seg) => seg.classList.contains('on')) || lit[0];
  lit.forEach((seg) => seg.setAttribute('tabindex', seg === stop ? '0' : '-1'));
  // La case qui tenait le foyer vient de s'éteindre : il passe à une case allumée.
  if (held && stop !== document.activeElement) (stop || $('#lib-title')).focus();
  dial.classList.toggle('filtered', !!state.keyFilter);
  dial.querySelector('.name').textContent = state.keyFilter || 'Toutes';
  dial.querySelector('.sub').textContent = state.keyFilter ? plural(counts.get(state.keyFilter)) : 'tonalités';
}

// Toucher la tonalité déjà choisie rend toutes les autres.
function pickKey(key) {
  state.keyFilter = state.keyFilter === key ? '' : key;
  reselect();
  // Ici plutôt que dans setupDrawer() : au clavier il n'y a pas de clic, et une case qui
  // s'éteint n'est déjà plus un bouton quand le tiroir la regarde.
  if (document.body.classList.contains('drawer-open')) { focusDrawerToggle(); closeDrawer(); }
}

// Barre alphabet : les lettres du titre, ou de l'artiste quand il range la liste.
// Elle disparaît quand la liste suit les dates : elle n'y mènerait nulle part.
function renderAlphaBar(songs, field) {
  const bar = $('#alpha-bar');
  bar.hidden = !field || !songs.length;
  const present = new Set(field ? songs.map((s) => letterOf(s[field])) : []);
  const what = field === 'artist' ? 'artistes' : 'titres';
  bar.innerHTML = ALPHABET.map((l) => {
    if (present.has(l)) {
      const goal = l === '#' ? `autres ${what}` : `${what} en ${l}`;
      return `<button type="button" data-letter="${l}" aria-label="Aller aux ${goal}">${l}</button>`;
    }
    // Issue 15 — lettre sans morceau : repère visuel seul, muet pour les lecteurs d'écran.
    return l === '#' ? '' : `<span aria-hidden="true">${l}</span>`;
  }).join('');
}

function onAlphaClick(e) {
  const letter = e.target.closest('button')?.dataset.letter;
  if (!letter) return;
  // A11y (Partition Gravée) : même garde que pageBy() — un behavior:'smooth'
  // explicite prime sur le bloc CSS prefers-reduced-motion.
  const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  const goal = [...document.querySelectorAll('#song-grid [data-letter]')].find((el) => el.dataset.letter === letter);
  if (state.libView !== 'index') {
    goal.scrollIntoView({ behavior, block: 'start' });
    return;
  }
  // Une longue lettre commence au bas d'une colonne et finit en haut de l'autre. Son
  // cadre part alors du haut de la planche : on descend assez pour que la lettrine et
  // son premier titre soient à l'écran.
  const scroller = $('.grid-scroll');
  const { top } = scroller.getBoundingClientRect();
  const start = goal.getBoundingClientRect().top - top - 18;
  const firstTitle = goal.querySelector('.entry').getBoundingClientRect().bottom - top - scroller.clientHeight + 8;
  const by = Math.max(start, firstTitle);
  // Au-delà de deux écrans, d'un coup : le trajet durait plus que l'éclairage de la lettre.
  scroller.scrollBy({ top: by, behavior: Math.abs(by) > 2 * scroller.clientHeight ? 'auto' : behavior });
  // La lettre arrive dans l'une des deux colonnes : elle se signale.
  goal.classList.add('found');
}

// Changement de filtre sidebar
function setFilter(filter) {
  state.filter = filter;
  // Issue 7 — exposer le filtre courant aux lecteurs d'écran (pas que la classe).
  document.querySelectorAll('#lib-sidebar [data-filter]').forEach((el) => {
    const on = el.dataset.filter === filter;
    el.classList.toggle('active', on);
    el.setAttribute('aria-pressed', String(on));
  });
  // Harden (P0) — #nav-setlists n'a plus de data-filter (c'est une destination,
  // pas un filtre) : la boucle ci-dessus ne l'atteint plus, on le désélectionne
  // donc explicitement dès qu'un vrai filtre reprend la main.
  setSetlistNavActive(false);
  renderLibrary();
}

// Harden (P0) — état actif/aria de l'entrée « Setlists », pilotée à la main
// depuis qu'elle est sortie du système de filtres (cf. setFilter/openSetlistView).
function setSetlistNavActive(on) {
  const el = $('#nav-setlists');
  if (!el) return;
  el.classList.toggle('active', on);
  el.setAttribute('aria-pressed', String(on));
}

// ============================================================
// VUE LECTEUR
// ============================================================

// Boucle Atelier (Éclat B) — item 2 : titre/artiste isolés dans 2 spans distincts
// dans #reader-title (voir index.html). Factorisé : utilisé par openReader() ET
// par saveEdit() (re-render du morceau courant après édition) — même rendu,
// un seul endroit à maintenir.
function setReaderTitleText(song) {
  $('#reader-title-song').textContent = song.title;
  $('#reader-title-artist').textContent = song.artist ? ' — ' + song.artist : '';
}

// --- Micro-interaction S2 : « l'encre des repères » (styles.css) -------------
// Arme le geste d'ouverture d'une partition : les repères de section et le
// badge de tonalité se posent sur la page une fois qu'elle est arrivée. Tout
// le mouvement est en CSS (durées, retards, neutralisation reduced-motion) —
// cette fonction ne fait que poser la fenêtre de temps pendant laquelle il a
// le droit de se jouer.
let _sheetFreshTimer = null;
function markSheetFresh() {
  // Jamais sur scène : en concert, le morceau suivant doit apparaître net et
  // sans cérémonie — la théâtralité y est déjà portée par le rideau (item 4)
  // et le page-turn (item 3), en ajouter une troisième couche serait du bruit
  // dans le champ périphérique d'un musicien qui joue. Jamais côté follower
  // non plus : le changement y est piloté à DISTANCE par le leader, aucune
  // anticipation motrice à accompagner (même garde que showView/withPageTurn).
  // Doublé par le préfixe `body:not(.concert-live)` de chaque règle CSS.
  if (state.concertMode || isFollower()) return;
  if (!viewReader) return;
  if (_sheetFreshTimer) clearTimeout(_sheetFreshTimer);
  // Les .section sont reconstruites à chaque renderSong() : leur animation
  // repart de zéro toute seule. #reader-key, lui, PERSISTE d'un morceau à
  // l'autre — sans ce retrait + reflow, deux ouvertures rapprochées (moins de
  // 420ms) ne le rejoueraient pas, la classe étant déjà posée.
  viewReader.classList.remove('sheet-fresh');
  void viewReader.offsetWidth;
  viewReader.classList.add('sheet-fresh');
  // Retrait par TIMER, pas sur animationend : plusieurs éléments animent sous
  // la même classe, le premier animationend venu couperait tous les autres en
  // vol. 420ms = fin de la piste la plus tardive (.21s de retard + .16s) + marge.
  _sheetFreshTimer = setTimeout(() => {
    viewReader.classList.remove('sheet-fresh');
    _sheetFreshTimer = null;
  }, 420);
}

async function openReader(songId, opts = {}) {
  // Boucle Atelier (Éclat B) — item 2 : morph carte/ligne -> lecteur. Le nom de
  // transition est posé sur la SEULE source cliquée (carte ou ligne setlist),
  // synchroniquement et AVANT tout await — la capture "avant" de la View
  // Transition a lieu à l'appel de startViewTransition() dans showView(), donc
  // avant que quoi que ce soit d'async ait pu changer le DOM. Jamais une classe
  // CSS statique sur tous les titres : deux éléments avec le même nom font
  // échouer silencieusement toute la transition. Désactivé en follower (8b) :
  // le changement de morceau y est piloté à distance, aucune anticipation
  // motrice à accompagner d'un morph.
  if (opts.sourceTitleEl && !isFollower()) {
    opts.sourceTitleEl.style.viewTransitionName = 'song-title';
  }
  const song = await getSongForRender(songId);
  if (!song) {
    if (opts.sourceTitleEl) opts.sourceTitleEl.style.viewTransitionName = ''; // pas de morph pour rien
    return;
  }
  state.current = song;
  state.semitones = opts.semitones ?? 0;
  state.capo      = opts.capo      ?? 0;
  acquireWakeLock(); // item 1 (itér.6) : écran allumé tant qu'on est dans le lecteur

  // C (audit) : lastOpenedAt = dernière ouverture RÉELLE, distinct d'updatedAt
  // (qui reste le marqueur de contenu/sync — cf. db.touchLastOpened, aucun
  // scheduleAutoSync ici). Alimente le filtre/tri « Récents » sans re-figer
  // l'ordre à l'import. Pas en mode follower : le morceau vient du snapshot
  // mémoire (pupitre.memSongs), jamais stocké dans l'IndexedDB de ce poste.
  if (!isFollower()) {
    const openedAt = new Date().toISOString();
    song.lastOpenedAt = openedAt;
    const cached = state.songs.find((s) => s.id === songId);
    if (cached) cached.lastOpenedAt = openedAt;
    db.touchLastOpened(songId).catch((err) => console.warn('[lastOpenedAt]', err));
  }

  // Titre + badge tonalité
  setReaderTitleText(song);
  const key = detectKey(song.content);
  const keyBadge = $('#reader-key');
  if (key) {
    keyBadge.textContent = state.semitones
      ? `${key} → ${transposeKey(key, state.semitones)}`
      : key;
    keyBadge.style.display = '';
  } else {
    keyBadge.style.display = 'none';
  }

  renderSong();
  $('#reader-content').scrollTo(0, 0); // avant le premier envoi aux pupitres
  applyFontSize();
  syncLiveBar();
  syncTransposePanel();
  await updateSetlistPositionBadge();  // C8 : badge « n/N » en lecture setlist
  updateEndOfSetAffordance();          // item 4 (itér.6) : recalcule pour le morceau qui vient de s'ouvrir

  // Tempo mémorisé par morceau (pré-réglage du métronome, comme Soundbrenner).
  if (Number.isFinite(song.bpm) && song.bpm >= 40) setMetroBPM(song.bpm);
  updateMetroUI();

  // S'assurer que le panneau transpose est fermé à l'ouverture
  $('#transpose-panel').hidden = true;
  $('#btn-transpose-toggle').classList.remove('active');
  $('#btn-transpose-toggle').setAttribute('aria-expanded', 'false');

  // Item 2 (suite) : le nom de transition est posé sur la DESTINATION (le span
  // titre du lecteur) et retiré de la SOURCE, synchroniquement, DANS le même
  // callback que le changement de vue (showViewInner) — avant que la "nouvelle"
  // capture de la View Transition n'ait lieu. Si la vue ne change pas (ex.
  // concertNext/Prev, qui ne passent jamais sourceTitleEl), rien de tout ça
  // n'est exécuté par erreur : ce bloc dépend uniquement d'opts.sourceTitleEl.
  showView('reader', () => {
    if (opts.sourceTitleEl && !isFollower()) {
      $('#reader-title-song').style.viewTransitionName = 'song-title';
      opts.sourceTitleEl.style.viewTransitionName = '';
    }
    // Micro-interaction S2 : armée DANS ce callback, donc au même instant que
    // le démontage/remontage des vues — c'est la seule position où la classe
    // est posée avant la capture "après" de la View Transition, condition pour
    // que le geste soit rendu dans le nouveau calque et pas après coup.
    markSheetFresh();
    // Retour au début, sur les deux axes : en deux colonnes, les pages tournent à
    // l'horizontale. Ici, parce que caché, le Lecteur garde son ancien défilement.
    $('#reader-content').scrollTo(0, 0);
    pushLiveStateNow();
  });
}

// --- Mode Pupitre : émission de l'état (leader) ---------------------------
function currentLiveState() {
  const rc = document.querySelector('#reader-content');
  return {
    songId: state.current ? state.current.id : null,
    idx: state.concertIndex,
    semitones: state.semitones,
    capo: state.capo,
    scrollPct: rc ? readerProgress(rc) : 0,
    first: rc ? firstLineOfPage(rc) : -1,
    twocol: state.twoCol,
    font: state.fontSize,
  };
}
// Où l'on en est dans le morceau, de 0 à 1, sur l'axe du mode : en deux colonnes les
// pages défilent à l'horizontale, et les pupitres restaient sur la première.
function readerProgress(rc) {
  const max = state.twoCol ? rc.scrollWidth - rc.clientWidth : rc.scrollHeight - rc.clientHeight;
  return max > 0 ? Math.min(1, (state.twoCol ? rc.scrollLeft : rc.scrollTop) / max) : 0;
}
// En deux colonnes, le nombre de pages change d'un écran à l'autre ; les lignes de la grille,
// non. On désigne donc la première de la page, et chaque pupitre ouvre la sienne.
const gridLines = (rc) => [...rc.querySelectorAll('.section, .line')];
function lineLeft(rc, el) {
  const box = el.getClientRects()[0]; // absente si la ligne est masquée
  return box ? box.left - rc.getBoundingClientRect().left + rc.scrollLeft : NaN;
}
function firstLineOfPage(rc) {
  if (!state.twoCol || !rc.clientWidth) return -1;
  const stride = colPageStride(rc);
  const left = Math.min(Math.round(rc.scrollLeft / stride) * stride, rc.scrollWidth - rc.clientWidth);
  return gridLines(rc).findIndex((el) => lineLeft(rc, el) >= left);
}
function showLinePage(rc, { first, scrollPct }) {
  const stride = colPageStride(rc);
  const line = Number.isInteger(first) && gridLines(rc)[first];
  const x = line ? lineLeft(rc, line) : NaN;
  const { columnCount, paddingLeft } = getComputedStyle(rc);
  const col = stride / (Number(columnCount) || 1);
  rc.scrollLeft = Number.isNaN(x)
    ? Math.round(scrollPct * (rc.scrollWidth - rc.clientWidth) / stride) * stride
    : Math.round((x - parseFloat(paddingLeft)) / col) * col;
}
function pushLiveStateNow() {
  if (!(pupitre.active && pupitre.role === 'leader')) return;
  // L'état d'abord si les pupitres ont ce morceau : relire tout le programme prend du temps.
  const needs = needsSnapshot();
  if (!needs || (pupitre.shared && !songChanged(pupitre.shared.songs[state.current.id]))) live.pushState(currentLiveState());
  if (!needs) return;
  // Un seul envoi à la fois : ouvrir un morceau pousse l'état plusieurs fois de suite.
  if (pupitre._sharing) return;
  pupitre._sharing = true;
  shareSnapshot().catch((err) => console.warn('[pupitre]', err)).finally(() => {
    pupitre._sharing = false;
    if (pupitre.role === 'leader') live.pushState(currentLiveState());
  });
}
// Le morceau à l'écran a-t-il quitté ce que les pupitres ont reçu ? Pris hors de la setlist,
// retouché depuis, dans un autre concert, ou dans un programme remanié : sans nouvel envoi,
// ils restaient sur l'ancien, et « Ensuite » annonçait le mauvais morceau ou le mauvais capo.
const songChanged = (sent) => sent?.content !== state.current.content || sent?.title !== state.current.title;
function needsSnapshot() {
  const { shared } = pupitre;
  if (!state.current) return false;
  if (!shared) return true; // session établie Lecteur fermé : rien n'est encore parti
  if (songChanged(shared.songs[state.current.id])) return true;
  const sl = state.concertMode && state.setlists.find((s) => s.id === state.currentSetlistId);
  const ids = sl ? playableIds(sl) : [];
  const at = ids.indexOf(state.current.id);
  if (at < 0) return false;
  if (sl.id !== shared.setlist.id || programmeKey(sl) !== programmeKey(shared.plan)) return true;
  // Programme envoyé en partie : la suite part avant de manquer.
  return shared.from && shared.from !== state.current.id && at + 1 < ids.length && !shared.songs[ids[at + 1]];
}
// Ordre et réglages d'un programme. Ceux du morceau affiché voyagent déjà avec l'état : les
// compter renverrait tout le programme à chaque appui sur ±½.
function programmeKey(sl) {
  return JSON.stringify(playableIds(sl).map((id) => {
    const { semitones = 0, capo = 0 } = (id !== state.current.id && sl.overrides?.[id]) || {};
    return [id, semitones, capo];
  }));
}
const SNAPSHOT_MAX = 250_000; // au-delà de 256 Ko, le relais ferme la session pour de bon
const jsonSize = (o) => new Blob([JSON.stringify(o)]).size;
// Programme trop gros : l'ordre entier, mais les grilles à partir du morceau affiché, tant
// qu'il y a la place.
function fitSnapshot(snap) {
  if (jsonSize(snap) <= SNAPSHOT_MAX) return snap;
  const { setlist } = snap;
  const at = setlist.songIds.indexOf(state.current.id);
  const songs = {};
  let room = SNAPSHOT_MAX - jsonSize({ setlist, songs });
  for (const id of [...setlist.songIds.slice(at), ...setlist.songIds.slice(0, at).reverse()]) {
    if (!snap.songs[id]) continue;
    room -= jsonSize({ [id]: snap.songs[id] });
    if (room < 0) break;
    songs[id] = snap.songs[id];
  }
  return { setlist, songs, from: state.current.id };
}
async function shareSnapshot() {
  // Le programme tel que la mémoire le connaît : c'est elle que needsSnapshot relit. Relevé
  // avant la lecture : un réglage fait pendant l'envoi passait pour parti.
  const known = structuredClone(state.setlists.find((s) => s.id === state.currentSetlistId));
  let snap = await buildCurrentSnapshot();
  if (!snap || pupitre.role !== 'leader') return;
  // Le contenu affiché fait foi : la base peut n'avoir pas encore la dernière retouche.
  if (state.current && snap.songs[state.current.id]) snap.songs[state.current.id] = state.current;
  snap = fitSnapshot(snap);
  pupitre.shared = { ...snap, plan: known?.id === snap.setlist.id ? known : snap.setlist };
  // À lui seul au-dessus de la limite : le dire, et le noter comme parti, sinon chaque cran
  // de défilement renverrait un programme vide.
  const { current } = state;
  if (current && snap.setlist.songIds.includes(current.id) && !snap.songs[current.id]) {
    pupitre.shared.songs = { ...snap.songs, [current.id]: current };
    showToast('Morceau trop long pour les pupitres : ils gardent le précédent.');
  }
  live.pushSnapshot(snap);
  showPupitreState();
}
// Throttle ~150ms pour le scroll (haute fréquence) ; immédiat pour le reste.
function pushLiveStateThrottled() {
  if (!(pupitre.active && pupitre.role === 'leader')) return;
  if (pupitre._scrollTimer) return;
  pupitre._scrollTimer = setTimeout(() => {
    pupitre._scrollTimer = null;
    pushLiveStateNow();
  }, 150);
}

// --- Mode Pupitre : application d'un état distant (follower, lecture seule) --
async function applyRemoteState(s) {
  // Un morceau pas encore reçu : rien à montrer, et surtout pas son défilement sur l'ancien.
  if (!s || (s.songId && !pupitre.memSongs?.[s.songId])) return;
  pupitre.applyingRemote = true;
  try {
    // 1. Bon morceau ? (ouvre depuis le snapshot mémoire si changement)
    if (s.songId && (!state.current || state.current.id !== s.songId)) {
      state.concertIndex = Math.max(0, (pupitre.memSetlist?.songIds || []).indexOf(s.songId));
      await openReader(s.songId, { semitones: s.semitones || 0, capo: s.capo || 0 });
      followPosition();
      // Annonce lecteur d'écran (uniquement au changement de morceau, pas au scroll/transpose)
      const ann = document.querySelector('#follower-announcer');
      if (ann && state.current) ann.textContent = `Le leader est passé à « ${state.current.title} »`;
    } else if (state.semitones !== (s.semitones || 0) || state.capo !== (s.capo || 0)) {
      // Seulement si le ton change : la grille se redessinait à chaque cran de défilement.
      state.semitones = s.semitones || 0;
      state.capo = s.capo || 0;
      applyTranspose();
    }
    // 2. Issue 12 — on N'IMPOSE PLUS la police du leader : le follower garde SA
    // taille de lecture (un écran 27" ne doit pas dicter 26px à une tablette 8").
    // scrollPct étant en %, la synchro de position reste juste quelle que soit la
    // hauteur rendue localement. Le 2col reste synchronisé (impacte la structure).
    const rc = document.querySelector('#reader-content');
    const wantTwoCol = !!s.twocol;
    if (state.twoCol !== wantTwoCol) {
      state.twoCol = wantTwoCol;
      document.querySelector('#btn-twocol')?.classList.toggle('active', state.twoCol);
      document.querySelector('#btn-twocol')?.setAttribute('aria-pressed', String(state.twoCol));
      renderSong();
    }
    // 3. Scroll en dernier, sur la hauteur finale
    if (rc && typeof s.scrollPct === 'number') {
      if (state.twoCol) showLinePage(rc, s);
      else rc.scrollTop = s.scrollPct * (rc.scrollHeight - rc.clientHeight);
    }
  } finally {
    pupitre.applyingRemote = false;
  }
}

function renderSong() {
  const content = $('#reader-content');
  content.innerHTML = renderSongHTML(state.current.content, { semitones: effSemitones() });

  // Mode 2 colonnes
  content.classList.toggle('two-col', state.twoCol);
  // Mode sans accords
  content.classList.toggle('no-chords', !state.showChords);

  // Diagrammes (re-render car la transposition peut avoir changé)
  renderChordDiagrams();
  renderConductor();
}

// --- « Le Conducteur » : plan du morceau + doigtés, à droite de la grille ----
// Lu depuis le DOM rendu, pas re-parsé : les accords sont déjà transposés et
// chaque entrée pointe directement sur son repère [Verse]/[Chorus].
// La section en cours est celle que franchit une ligne de lecture qui descend
// du haut au bas de l'écran à mesure du défilement : avec une ligne fixe en
// haut, les dernières sections ne seraient jamais atteintes (le défilement
// s'arrête avant).
const conductor = { marks: [], current: -1, pin: null };

function renderConductor() {
  const content = $('#reader-content');
  const list = $('#conductor-sections');
  conductor.marks = [...content.querySelectorAll('.section')];
  conductor.current = -1;
  conductor.pin = null;

  list.innerHTML = '';
  conductor.marks.forEach((mark, i) => {
    const chords = new Set();
    for (let el = mark.nextElementSibling; el && !el.matches('.section'); el = el.nextElementSibling) {
      for (const c of el.querySelectorAll('.chord')) if (c.textContent.trim()) chords.add(c.textContent.trim());
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.section = String(i);
    btn.disabled = isFollower();
    btn.innerHTML = `<b lang="en">${escapeHTML(mark.textContent)}</b>` +
      (chords.size ? `<span class="conductor-seq">${[...chords].map(escapeHTML).join(' · ')}</span>` : '');
    const li = document.createElement('li');
    li.append(btn);
    list.append(li);
  });

  const chords = getDistinctChords();
  $('#conductor-diagrams').replaceChildren(...chords.map(chordDiagramItem));
  $('#conductor-plan').hidden = !conductor.marks.length;
  $('#conductor-chords').hidden = !chords.length || !state.showChords;
  // 2 colonnes : la grille a besoin de toute la largeur.
  const visible = state.showConductor && !state.twoCol &&
    (conductor.marks.length > 0 || (chords.length > 0 && state.showChords));
  $('#view-reader').classList.toggle('with-conductor', visible);
  updateConductor();
}

function updateConductor() {
  if (!conductor.marks.length || !$('#view-reader').classList.contains('with-conductor')) return;
  const content = $('#reader-content');
  // Section choisie au doigt : elle le reste tant que la page n'a pas bougé.
  if (conductor.pin && Math.abs(content.scrollTop - conductor.pin.top) > 24) conductor.pin = null;
  let index = 0;
  if (conductor.pin) {
    index = conductor.pin.index;
  } else {
    const max = content.scrollHeight - content.clientHeight;
    const pct = max > 0 ? content.scrollTop / max : 0;
    const line = content.getBoundingClientRect().top + pct * content.clientHeight;
    conductor.marks.forEach((m, i) => { if (m.getBoundingClientRect().top <= line) index = i; });
  }
  if (index === conductor.current) return;
  conductor.current = index;
  [...$('#conductor-sections').children].forEach((li, i) => {
    if (i === index) li.firstChild.setAttribute('aria-current', 'true');
    else li.firstChild.removeAttribute('aria-current');
  });
  // Plan plus long que la colonne : suivre, sans jamais bouger la page elle-même.
  const list = $('#conductor-sections');
  const li = list.children[index];
  list.scrollTop = li.offsetTop - (list.clientHeight - li.offsetHeight) / 2;
}

function goToSection(index) {
  if (isFollower()) return; // le leader mène
  const content = $('#reader-content');
  const mark = conductor.marks[index];
  if (!mark) return;
  // Saut immédiat, sans défilement animé : en jouant, on veut lire tout de suite.
  content.scrollTop += mark.getBoundingClientRect().top - content.getBoundingClientRect().top - 24;
  conductor.pin = { index, top: content.scrollTop };
  updateConductor();
}

// --- Item 1 (itér.6) : écran toujours allumé (Wake Lock) --------------------
// Scénario nominal sur scène : tablette posée sur un pupitre, 3-4 min sans le
// moindre contact tactile pendant que le musicien joue — ni l'auto-scroll ni
// le métronome ne comptent comme « activité utilisateur » pour Android/iOS,
// l'écran s'éteint donc en plein morceau. Actif pour LEADER *et* FOLLOWER
// (contrairement aux animations, cf. showView) : l'écran du follower est
// aussi posé sur un pupitre — jamais de garde isFollower() ici.
let wakeLockSentinel = null;

async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) return; // Firefox notamment : dégradation silencieuse, jamais d'erreur visible
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    // Ouverture/fermeture rapide du lecteur (avant que la promesse ait eu le
    // temps de résoudre) : closeReader a pu appeler releaseWakeLock() PENDANT
    // l'attente, à un moment où wakeLockSentinel était encore null (rien à
    // relâcher). Sans ce garde-fou, le verrou obtenu APRÈS coup resterait actif
    // alors qu'on est déjà revenu en bibliothèque.
    if (!state.current) { sentinel.release().catch(() => {}); return; }
    wakeLockSentinel = sentinel;
    // Le navigateur relâche le verrou tout seul au passage en arrière-plan
    // MAIS ne le redemande jamais tout seul au retour (piège classique de
    // l'API) — sans ce listener, wakeLockSentinel resterait une référence
    // obsolète et visibilitychange ci-dessous ne saurait pas qu'il faut
    // ré-acquérir.
    wakeLockSentinel.addEventListener('release', () => { wakeLockSentinel = null; });
  } catch {
    // Batterie faible, document non visible, permission refusée… : la promesse
    // peut être rejetée, on l'attrape pour ne jamais laisser passer de
    // rejection non gérée dans la console d'un outil de scène.
    wakeLockSentinel = null;
  }
}

function releaseWakeLock() {
  wakeLockSentinel?.release().catch(() => {}); // idem : jamais de rejection non gérée
  wakeLockSentinel = null;
}

// Ré-acquisition au retour au premier plan (cf. commentaire acquireWakeLock) —
// uniquement si le lecteur est toujours ouvert (state.current) : un aller-
// retour vers une autre app pendant qu'on est en bibliothèque ne doit rien
// redemander.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushBpm(); // l'app peut ne jamais revenir
  if (document.visibilityState === 'visible' && state.current && !wakeLockSentinel) {
    acquireWakeLock();
  }
});

function closeReader(opts = {}) {
  stopScroll();
  cleanupMetronome(); // arrêt propre du métronome
  releaseWakeLock();  // item 1 : plus besoin de garder l'écran allumé hors lecteur

  // `ceremony: false` — le rideau de clôture célèbre la FIN D'UN CONCERT. Les
  // fermetures techniques du lecteur (édition d'un morceau, sortie du mode
  // Pupitre) passent par ici aussi : sans cet opt-out, enregistrer une édition
  // sur le dernier titre d'une setlist déclencherait 780 ms de cérémonie pour
  // un geste qui n'a rien d'une fin de set.
  const closingCeremony = opts.ceremony !== false && isEndOfSetClosing();

  const finish = () => {
    state.current      = null;
    state.concertMode  = false;
    document.body.classList.remove('concert-live'); // « cran au-dessus » G2/G3 : reflet CSS de concertMode
    state.twoCol       = false;
    $('#reader-content').classList.remove('two-col', 'no-chords', 'set-end');
    $('#btn-twocol').classList.remove('active');
    $('#btn-twocol').setAttribute('aria-pressed', 'false');
    // Le morceau qu'on referme est le dernier ouvert : une liste rangée par date bouge.
    showView('library', () => { if (!letterField()) renderLibrary({ animate: false }); });
    opts.afterView?.();
  };

  if (closingCeremony) return playCurtainAround(finish, { closing: true });
  finish();
}

// Item 3 (itér.6) — distingue une VRAIE fin de set d'une sortie anticipée :
// mode concert + setlist réelle + arrivé sur le DERNIER morceau. Échap à la
// 3e chanson sur 10 ne doit déclencher aucune cérémonie, une vraie fin de set
// oui. Coupé en follower (8b, défense en profondeur — le follower ne ferme de
// toute façon jamais ainsi son lecteur). Volontairement synchrone : lu depuis
// state.setlists (déjà en mémoire, comme renderSetlistSidebar) plutôt que
// getSetlistForRender (async) — appelé depuis closeReader() avant tout reset,
// aucune raison de faire attendre l'appelant pour cette vérification.
function isEndOfSetClosing() {
  if (isFollower() || !state.concertMode || !state.currentSetlistId) return false;
  const total = playableIds(state.setlists.find((s) => s.id === state.currentSetlistId)).length;
  return total > 0 && state.concertIndex === total - 1;
}

// --- Item 2 (itér.6) : persistance des préférences de lecture --------------
// fontSize/scrollSpeed sont des réglages de CONFORT propres à CET appareil
// (pas du contenu) : localStorage, jamais IndexedDB ni la couche de sync
// (même motif que musedesk:lastSyncOk / _syncHealth ci-dessous — try/catch
// nu, quota dépassé ou navigation privée ne doivent jamais planter la fonction
// appelante).
function persistReaderPrefs() {
  try {
    localStorage.setItem('musedesk:fontSize', String(state.fontSize));
    localStorage.setItem('musedesk:scrollSpeed', String(state.scrollSpeed));
    localStorage.setItem('musedesk:conductor', state.showConductor ? '1' : '0');
  } catch { /* quota/private mode */ }
}
// Relecture au boot, avec validation défensive : un localStorage corrompu ou
// trafiqué (édition manuelle, extension tierce…) ne doit jamais produire une
// taille de police ou une vitesse absurde. On borne aux MÊMES limites que les
// handlers (14-48 dans changeFont, 1-10 dans setScrollSpeed) — valeur absente
// ou non numérique -> on garde le défaut déjà posé dans `state`.
function loadReaderPrefs() {
  try {
    const raw = localStorage.getItem('musedesk:fontSize');
    if (raw !== null) {
      const fs = Number(raw);
      if (Number.isFinite(fs)) state.fontSize = Math.max(14, Math.min(48, fs));
    }
  } catch { /* quota/private mode */ }
  try {
    const raw = localStorage.getItem('musedesk:scrollSpeed');
    if (raw !== null) {
      const sp = Number(raw);
      if (Number.isFinite(sp)) state.scrollSpeed = Math.max(1, Math.min(10, sp));
    }
  } catch { /* quota/private mode */ }
  try {
    state.showConductor = localStorage.getItem('musedesk:conductor') !== '0';
    if (localStorage.getItem('musedesk:libView') === 'index') state.libView = 'index';
  } catch { /* quota/private mode */ }
}

// --- Taille de police -------------------------------------------------------
function applyFontSize() {
  $('#reader-content').style.fontSize = state.fontSize + 'px';
  $('#font-slider').value = state.fontSize;
  updateConductor(); // les repères ont bougé
  pushLiveStateNow();
  persistReaderPrefs(); // item 2 : écrit à chaque changement (A-/A+, curseur panneau)
}
function changeFont(delta) {
  // Issue 12 — autorisé aussi en follower : régler SA propre taille de lecture
  // (le follower ne pousse rien — pushLiveState ne s'exécute que pour le leader).
  state.fontSize = Math.max(14, Math.min(48, state.fontSize + delta));
  applyFontSize();
}

// --- Transposition ----------------------------------------------------------
function transposeKey(key, semitones) {
  // Transpose la tonalité affichée dans le badge
  return transposeChord(key, semitones);
}

// ── Persistance des overrides capo/transpose PAR SETLIST (itér.5) ───────────
// sl.overrides était LU partout (badges de la setlist, préremplissage concert
// via openConcertSong) mais JAMAIS écrit par l'UI : régler le capo d'un morceau
// ouvert depuis une setlist ne se sauvait pas. Ces deux fonctions ferment le
// trou, sans nouvelle UI (« auto depuis le Lecteur »).
async function persistSetlistOverride() {
  // Uniquement quand on joue un morceau DEPUIS une setlist réelle : jamais en
  // follower (lecture seule), ni hors setlist. La pseudo-setlist '_solo'
  // (getSetlistForRender) n'est jamais stockée → db.getSetlist renverra null.
  if (isFollower() || !state.concertMode || !state.currentSetlistId || !state.current) return;
  // Snapshot AVANT l'await : robuste si l'état change (navigation next/prev) le
  // temps de l'écriture async — on persiste bien le morceau qu'on vient de régler.
  const setlistId = state.currentSetlistId;
  const songId    = state.current.id;
  const semitones = state.semitones;
  const capo      = state.capo;
  const sl = await db.getSetlist(setlistId);
  if (!sl) return;
  sl.overrides = sl.overrides || {};
  if (semitones === 0 && capo === 0) {
    delete sl.overrides[songId];               // retour au défaut = pas d'override
  } else {
    sl.overrides[songId] = { semitones, capo };
  }
  await db.updateSetlist(sl);
  const cached = state.setlists.find((s) => s.id === setlistId);
  if (cached) cached.overrides = sl.overrides; // cache mémoire cohérent (badges au retour)
  pushLiveStateNow(); // le morceau a pu changer pendant l'écriture
  scheduleAutoSync();
}

// Changement capo/transpose déclenché par l'UTILISATEUR : re-rend puis persiste.
// Distinct de applyTranspose() seul (appelé à l'ouverture et en follower), qui
// ne doit RIEN écrire.
function applyTransposeAndPersist() {
  applyTranspose();
  persistSetlistOverride().catch((err) => console.warn('[override]', err));
}

function applyTranspose() {
  if (!state.current) return;
  renderSong();
  syncTransposePanel();
  syncLiveBar();
  pushLiveStateNow();
}

function syncTransposePanel() {
  if (!state.current) return;
  const key = detectKey(state.current.content) || '?';
  const transKey = state.semitones ? transposeKey(key, state.semitones) : key;

  $('#t-from').textContent = key;
  $('#t-to').textContent   = state.semitones !== 0 ? ` → ${transKey}` : '';

  // Capo — Issue 5 : exposer l'état sélectionné aux lecteurs d'écran (pas que .on)
  document.querySelectorAll('#capo-row span').forEach((el) => {
    const on = Number(el.dataset.capo) === state.capo;
    el.classList.toggle('on', on);
    el.setAttribute('aria-pressed', String(on));
  });

  // Badge toolbar — tonalité sonore (+ capo en aide de jeu)
  const keyBadge = $('#reader-key');
  const capoTxt = state.capo > 0 ? ` · Capo ${state.capo}` : '';
  keyBadge.textContent = transKey + capoTxt;
  keyBadge.style.display = (transKey && transKey !== '?') || state.capo > 0 ? '' : 'none';
}

function syncLiveBar() {
  if (!state.current) return;
  const key = detectKey(state.current.content) || '—';
  $('#lb-key').textContent = state.semitones ? transposeKey(key, state.semitones) : key;
  $('#lb-play').textContent = state.scrollActive ? '⏸' : '▶';
  $('#lb-play').setAttribute('aria-pressed', String(state.scrollActive));
}

// --- Auto-scroll ------------------------------------------------------------
// C7 : point unique de mise à jour de la vitesse (sliders panneau + livebar +
// boutons ±) — garde les trois contrôles synchronisés, plage 1-10.
function setScrollSpeed(v) {
  state.scrollSpeed = Math.max(1, Math.min(10, v));
  const lb = $('#lb-speed');
  const ps = $('#speed-slider');
  if (lb) lb.value = state.scrollSpeed;
  if (ps) ps.value = state.scrollSpeed;
  persistReaderPrefs(); // item 2 (itér.6) : écrit à chaque changement (sliders + boutons ±)
}

function toggleScroll() {
  if (isFollower()) return;                              // B6 : follower lecture seule
  // Bouton unique : si l'option batterie est active pour ce morceau, ▶ lance
  // la batterie ET le défilement calé sur elle (voir startAccompaniment).
  if (state.scrollActive) { stopScroll(); return; }
  if (state.current && normalizeDrums(state.current.drums).enabled) { startAccompaniment(); return; }
  startScroll();
}

function startScroll() {
  state.scrollActive = true;
  $('#lb-play').textContent = '⏸';
  $('#lb-play').setAttribute('aria-pressed', 'true');
  $('#btn-scroll').classList.add('active');
  $('#btn-scroll').textContent = '⏸ Scroll';
  $('#btn-scroll').setAttribute('aria-pressed', 'true');

  const content = $('#reader-content');

  // C3 (A3 audit) : prefers-reduced-motion — le glissement continu en rAF est un
  // risque vestibulaire que la règle CSS ne peut pas couvrir (scroll impératif JS).
  // On ne DÉSACTIVE pas l'auto-scroll (fonctionnalité centrale sur scène) : on le
  // remplace par des paliers discrets. Débit équivalent au mode continu :
  // vitesse continue ≈ speed × 0.3 px/frame ≈ speed × 18 px/s (à 60 fps) ;
  // chaque palier saute ~2 lignes rendues (≈ fontSize × 1.5 × 2) et l'intervalle
  // est dérivé de ce débit → même vitesse de lecture, sans mouvement continu.
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const tick = () => {
      if (!state.scrollActive) return;
      const stepPx = Math.max(1, Math.round(state.fontSize * 1.5 * 2)); // ~2 lignes
      content.scrollBy(0, stepPx);
      // Arrêt automatique en bas (même seuil que le mode continu)
      if (content.scrollTop + content.clientHeight >= content.scrollHeight - 2) {
        stopScroll();
        return;
      }
      const pxPerSec = state.scrollSpeed * 18; // recalculé à chaque palier (slider vivant)
      state.scrollTimer = setTimeout(tick, (stepPx / pxPerSec) * 1000);
    };
    const firstPxPerSec = state.scrollSpeed * 18;
    const firstStep = Math.max(1, Math.round(state.fontSize * 1.5 * 2));
    state.scrollTimer = setTimeout(tick, (firstStep / firstPxPerSec) * 1000);
    return;
  }

  const step = () => {
    if (!state.scrollActive) return;
    state.scrollAcc += state.scrollSpeed * 0.3;
    if (state.scrollAcc >= 1) {
      const px = Math.floor(state.scrollAcc);
      content.scrollBy(0, px);
      state.scrollAcc -= px;
      // Arrêt automatique en bas
      if (content.scrollTop + content.clientHeight >= content.scrollHeight - 2) {
        stopScroll();
        return;
      }
    }
    state.scrollRaf = requestAnimationFrame(step);
  };
  state.scrollRaf = requestAnimationFrame(step);
}

function stopScroll() {
  if (accomp.active) stopAccompaniment();                // arrête aussi la batterie
  state.scrollActive = false;
  if (state.scrollRaf) cancelAnimationFrame(state.scrollRaf);
  state.scrollRaf = null;
  if (state.scrollTimer) clearTimeout(state.scrollTimer);  // C3 : mode paliers
  state.scrollTimer = null;
  state.scrollAcc = 0;
  const btn = $('#btn-scroll');
  if (btn) {
    btn.classList.remove('active');
    btn.textContent = '▶ Scroll';
    btn.setAttribute('aria-pressed', 'false');
  }
  const lbPlay = $('#lb-play');
  if (lbPlay) {
    lbPlay.textContent = '▶';
    lbPlay.setAttribute('aria-pressed', 'false');
  }
}

// --- Pagination --------------------------------------------------------------
// 1 colonne  : défilement vertical d'~une hauteur d'écran.
// 2 colonnes : les colonnes débordent HORIZONTALEMENT (overflow-x), on pagine
//   d'une "page" = N colonnes côte à côte. Le pas n'est PAS clientWidth : à cause
//   de l'asymétrie padding (gauche+droite) vs un seul column-gap interne, scroller
//   de clientWidth dérive de (padL+padR-gap) px par page → le texte finit rogné au
//   bord dès la 3e/4e page. Le bon pas vaut clientWidth - padL - padR + gap (vérifié
//   géométriquement : chaque page retombe pile sur le bord gauche). On positionne en
//   ABSOLU (page * pas) pour éliminer toute dérive cumulative d'arrondi.
function colPageStride(content) {
  const cs = getComputedStyle(content);
  const padL = parseFloat(cs.paddingLeft)  || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  const gap  = parseFloat(cs.columnGap)    || 0;
  return Math.max(1, content.clientWidth - padL - padR + gap);
}

// P1 — pagine DANS le morceau et retourne true si un déplacement a eu lieu,
// false si on était déjà en butée (début/fin). Le mode concert s'en sert pour
// ne changer de morceau qu'une fois arrivé au bout — sinon un tap réflexe en
// bord d'écran saute au morceau suivant en plein milieu (l'accident de scène).
// Item 4 (itér.6) — extrait de pageBy : lecture SEULE de « peut-on encore
// paginer EN AVANT dans le morceau courant », sans provoquer le moindre scroll
// (contrairement à pageBy(1), qui a un effet de bord). Sert à la fois à pageBy
// ci-dessous et à l'affordance de fin de set (updateEndOfSetAffordance).
function isAtContentEnd() {
  const content = $('#reader-content');
  const margin = 2; // tolérance arrondi subpixel, cf. pageBy
  if (state.twoCol) {
    const stride = colPageStride(content);
    const cur = Math.round(content.scrollLeft / stride);
    const maxPage = Math.round((content.scrollWidth - content.clientWidth) / stride);
    return cur >= maxPage;
  }
  return content.scrollTop + content.clientHeight >= content.scrollHeight - margin;
}

function pageBy(dir) {
  if (isFollower()) return false;                       // B6 : follower lecture seule
  const content = $('#reader-content');
  const margin = 2;                                     // tolérance arrondi subpixel
  // A-L2 (même logique que C3 sur l'auto-scroll) : un behavior:'smooth' explicite
  // en JS PRIME sur le scroll-behavior:auto!important du bloc reduced-motion
  // (spec CSSOM View) — la garde doit donc être posée ici, côté JS.
  const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'auto' : 'smooth';
  if (state.twoCol) {
    const stride = colPageStride(content);
    const cur = Math.round(content.scrollLeft / stride);
    const maxPage = Math.round((content.scrollWidth - content.clientWidth) / stride);
    const next = cur + dir;
    if (next < 0 || next > maxPage) return false;       // butée colonne
    content.scrollTo({ left: Math.max(0, next) * stride, behavior });
    return true;
  }
  const atTop    = content.scrollTop <= margin;
  const atBottom = isAtContentEnd();
  if (dir > 0 && atBottom) return false;
  if (dir < 0 && atTop)    return false;
  content.scrollBy({ top: dir * content.clientHeight * 0.9, behavior });
  return true;
}

function nextPage() { pageBy(1); }
function prevPage() { pageBy(-1); }

// --- Item 4 (itér.6) : fin de set silencieuse -------------------------------
// Arbitrage manager : PAS de sortie automatique du lecteur (un musicien peut
// vouloir rester sur le dernier morceau pour un rappel) — on SIGNALE la fin,
// sobrement, on ne la provoque jamais. Inclut le follower (contrairement à
// isEndOfSetClosing) : même logique que updateSetlistPositionBadge, dont le
// badge est justement affiché « (concertMode || isFollower()) ».
function isAtLastSongOfSet() {
  if (!state.currentSetlistId || !(state.concertMode || isFollower())) return false;
  const total = isFollower()
    ? (pupitre.memSetlist?.songIds?.length || 0)
    : playableIds(state.setlists.find((s) => s.id === state.currentSetlistId)).length;
  return total > 0 && state.concertIndex === total - 1;
}

// Atténue sobrement (pas de blocage, pas de son, pas de texte) l'affordance
// « suivant » une fois qu'il n'y a plus rien après : dernier morceau du set ET
// arrivé en bas de sa dernière page. Le badge #reader-setpos (déjà « n/N »)
// et la zone .tap.r sont les deux affordances concernées — cf. spec. La classe
// est posée sur #reader-content, dont .tap.r est le voisin (cf. styles.css).
function updateEndOfSetAffordance() {
  const atEnd = isAtLastSongOfSet() && isAtContentEnd();
  $('#reader-content')?.classList.toggle('set-end', atEnd);
  $('#reader-setpos')?.classList.toggle('at-end', atEnd);
}

// --- Boucle Atelier (Éclat B) — item 4 : lever de rideau (entrée en concert) --
// Voile d'encre "Partition Gravée" — OPACITÉ/MASQUE UNIQUEMENT (aucun scale,
// zoom ou parallaxe : garde-fou A11y vestibulaire). #curtain est aria-hidden
// en dur (index.html) et pointer-events:none en CSS : jamais de piège de focus,
// jamais de blocage de clic, même à pleine opacité.
// `updateFn` (async) s'exécute PENDANT que le rideau couvre l'écran — le swap
// de contenu (via openSetlistSong -> ... -> openReader -> showView) est donc
// invisible. `suppressNextViewTransition` évite qu'un cross-fade de vue (item 1)
// se rejoue EN DESSOUS du rideau : le rideau EST déjà la transition.
// `opts.closing` (item 3, itér.6) : variante clôture (fin de set, cf.
// closeReader/isEndOfSetClosing) — même mécanique, emphase inversée. On
// referme un ouvrage, on ne l'ouvre pas : c'est la RETOMBÉE (dropMs) qui porte
// le geste dramatique (+130ms sur les 640ms de la levée d'entrée, dans la
// fourchette +100/+150ms demandée), la levée qui suit redevient le geste bref
// (180ms, symétrique de la retombée d'entrée). Toujours les MÊMES tokens CSS
// (--t-curtain-drop/--t-curtain-rise), juste réassignés en inline pour cet
// appel précis — aucun nouveau concept de durée.
function playCurtainAround(updateFn, opts = {}) {
  const el = $('#curtain');
  // 8b : jamais côté follower — garde explicite même si openConcertMode() n'est
  // de toute façon jamais appelé par un follower (défense en profondeur).
  if (isFollower() || !el) return Promise.resolve(updateFn());
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // 8a : sous reduced-motion, apparition/disparition INSTANTANÉES (le fondu
  // CSS lui-même est déjà écrasé à .001ms par la règle générique du fichier —
  // ici on raccourcit juste le SÉQUENCEMENT JS pour ne pas laisser un voile
  // opaque figé à l'écran pendant 640ms sans raison).
  const dropMs = reduced ? 0 : (opts.closing ? 640 + 130 : 180);
  const riseMs = reduced ? 0 : (opts.closing ? 180 : 640);
  el.style.setProperty('--t-curtain-drop', dropMs + 'ms');
  el.style.setProperty('--t-curtain-rise', riseMs + 'ms');
  return new Promise((resolve) => {
    el.classList.add('covering');
    setTimeout(async () => {
      suppressNextViewTransition = true;
      await updateFn();
      // Pont inline (même technique que la maquette) : .covering retiré SANS
      // .revealing encore posé retomberait un instant sur la règle de base
      // (opacity:0, sans transition) → flash d'un frame. On fige l'opacité à 1
      // en inline le temps du pont, puis on la relâche au même rAF que l'ajout
      // de .revealing pour que sa transition (var(--t-curtain-rise)) démarre
      // bien depuis 1, sans à-coup.
      el.style.opacity = '1';
      el.classList.remove('covering');
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          el.classList.add('revealing');
          el.style.opacity = '';
          setTimeout(() => {
            el.classList.remove('revealing');
            resolve();
          }, riseMs + 20);
        });
      });
    }, dropMs + 10);
  });
}

// --- Boucle Atelier (Éclat B) — item 3 : page-turn 3D (concert next/prev) ----
// Transition NOMMÉE distincte de la bascule de vue (item 1) : View Transitions
// natif, jamais un clonage manuel de DOM (la capture native est hors arbre
// d'accessibilité ; un clone laissé dans le DOM serait lu en double par un
// lecteur d'écran). #reader-content est stable (cf. renderSong) : on lui pose
// un view-transition-name le temps du flip, scopé sous html.vt-page pour que
// ::view-transition-old/new(reader-sheet) n'entrent jamais en collision avec
// ceux du cross-fade racine (item 1) ou du morph de titre (item 2).
let pageTurnInFlight = false; // garde-fou anti-boucle : un seul flip à la fois
function withPageTurn(dir, updateFn) {
  const el = $('#reader-content');
  // 8b : jamais côté follower (concertNext/Prev retournent déjà avant, B6 —
  // garde explicite ici en plus, par sécurité).
  if (isFollower() || !el || !document.startViewTransition || pageTurnInFlight) {
    return Promise.resolve(updateFn());
  }
  pageTurnInFlight = true;
  document.documentElement.style.setProperty('--pageturn-dir', String(dir));
  el.style.viewTransitionName = 'reader-sheet';
  document.documentElement.classList.add('vt-page');
  let vt;
  try {
    vt = document.startViewTransition(async () => { await updateFn(); });
  } catch {
    // Repli défensif (ex. transition déjà en vol) : swap instantané, jamais bloquant.
    document.documentElement.classList.remove('vt-page');
    el.style.viewTransitionName = '';
    pageTurnInFlight = false;
    return Promise.resolve(updateFn());
  }
  const cleanup = () => {
    document.documentElement.classList.remove('vt-page');
    el.style.viewTransitionName = '';
    pageTurnInFlight = false;
  };
  vt.finished.then(cleanup, cleanup);
  return vt.finished;
}

// --- Concert mode (setlist enchaînée) ---------------------------------------
async function openConcertMode(setlistId) {
  const sl = await getSetlistForRender(setlistId);
  if (!sl || !sl.songIds.length) return;
  // live: true — c'est LE point d'entrée en représentation (rideau + sobriété
  // de scène). L'autre appelant (clic sur une ligne de setlist) reste en
  // préparation : même chaînage, mais l'app garde sa personnalité.
  await playCurtainAround(() => openSetlistSong(setlistId, 0, { live: true }));
}

// A (audit) : chemin UNIQUE pour ouvrir un morceau depuis une setlist — que ce
// soit via « Démarrer le concert » (idx=0) ou un clic direct sur une ligne
// (idx=n, cf. renderSetlistDetail). Pose systématiquement concertMode +
// currentSetlistId + concertIndex avant de déléguer à openConcertSong : être
// « dans » la setlist ne dépend plus de PAR OÙ on est entré (fixe la perte
// silencieuse du chaînage auto + du badge n/N signalée par l'audit).
// `opts.sourceTitleEl` (Éclat B item 2) : ligne cliquée directement dans la
// setlist -> morph titre. Absent pour l'entrée « Démarrer le concert » (item 4,
// rideau) et pour concertNext/Prev (item 3, page-turn) : chacun son effet.
async function openSetlistSong(setlistId, idx, opts = {}) {
  state.concertMode      = true;
  // Harden (critique P1) — DEUX concepts distincts, longtemps confondus :
  //   • state.concertMode = « je suis dans une setlist » (chaînage automatique,
  //     badge n/N, overrides capo/transpose) — vrai dans les deux entrées ;
  //   • body.concert-live = « je suis en REPRÉSENTATION » (sobriété de scène :
  //     contrôles à conséquence masqués, zones de page perceptibles, aucune
  //     fioriture) — réservé à l'entrée par « ▶ Démarrer le concert ».
  // Avant, la classe était posée dès qu'on ouvrait un morceau depuis une
  // setlist, donc aussi en répétition chez soi : la personnalité de l'app
  // disparaissait dans un contexte qui n'avait rien d'une scène, et le mode
  // « concert » ne décrivait pas ce que son nom promettait.
  document.body.classList.toggle('concert-live', !!opts.live);
  state.currentSetlistId = setlistId;
  state.concertIndex     = idx;
  await openConcertSong(opts);
}

async function openConcertSong(opts = {}) {
  const sl = await getSetlistForRender(state.currentSetlistId);
  if (!sl) return;
  const songId = sl.songIds[state.concertIndex];
  const override = (sl.overrides || {})[songId] || {};
  await openReader(songId, {
    semitones: override.semitones || 0,
    capo:      override.capo      || 0,
    sourceTitleEl: opts.sourceTitleEl,
  });
}

// Une synchro peut raccourcir la liste pendant le concert : la position se relit sur le
// morceau joué, sinon « suivant » en sautait un. Si c'est lui qu'on a retiré, le suivant
// a pris sa place. Rend les positions voisines.
function realignConcert(sl) {
  const at = sl.songIds.indexOf(state.current?.id);
  if (at < 0) {
    const gap = Math.min(state.concertIndex, sl.songIds.length);
    return { prev: gap - 1, next: gap };
  }
  state.concertIndex = at;
  return { prev: at - 1, next: at + 1 };
}

async function concertNext() {
  if (isFollower()) return;                              // B6 : follower lecture seule
  if (pageBy(1)) return;                                 // P1 : d'abord paginer dans le morceau
  const sl = await getSetlistForRender(state.currentSetlistId); // B5 : snapshot mémoire en follower (ici: leader)
  if (!sl) return;
  const { next } = realignConcert(sl);
  if (next < sl.songIds.length) {
    state.concertIndex = next;
    await withPageTurn(1, () => openConcertSong());       // openReader repositionne le scroll en haut
  }
}

async function concertPrev() {
  if (isFollower()) return;                              // B6 : follower lecture seule
  if (pageBy(-1)) return;                                // P1 : d'abord remonter dans le morceau
  const sl = await getSetlistForRender(state.currentSetlistId);
  if (!sl) return;
  const { prev } = realignConcert(sl);
  if (prev >= 0) {
    state.concertIndex = prev;
    await withPageTurn(-1, () => openConcertSong());
  }
}

// C8 : badge « n/N » à côté du titre du lecteur quand la lecture vient d'une
// setlist (mode concert leader, ou follower qui suit la setlist du leader).
// Masqué en lecture individuelle. L'état existait déjà (concertMode/concertIndex).
async function updateSetlistPositionBadge() {
  const badge = $('#reader-setpos');
  if (!badge) return;
  const inSetlist = (state.concertMode || isFollower()) && state.currentSetlistId;
  const sl = inSetlist ? await getSetlistForRender(state.currentSetlistId) : null;
  if (sl && sl.songIds && sl.songIds.length > (isFollower() ? 1 : 0)) {
    badge.textContent = `${state.concertIndex + 1}/${sl.songIds.length}`;
    badge.style.display = '';
  } else {
    badge.style.display = 'none';
  }
}

// ============================================================
// VUE SETLIST
// ============================================================

function openSetlistView() {
  // Harden (P0) — c'est ici que « Setlists » devient l'entrée active : elle ne
  // passe plus par setFilter(), qui aurait re-déclenché un rendu de biblio.
  document.querySelectorAll('#lib-sidebar [data-filter]').forEach((el) => {
    el.classList.remove('active');
    el.setAttribute('aria-pressed', 'false');
  });
  setSetlistNavActive(true);
  state.setlists && renderSetlistSidebar();
  if (state.setlists.length > 0 && !state.currentSetlistId) {
    state.currentSetlistId = state.setlists[0].id;
  }
  renderSetlistDetail();
  showView('setlist');
}

// « Le cran au-dessus » G4(b) — sceau posé UNE FOIS sur la setlist tout juste
// créée (cf. #setlist-form submit), consommé au prochain rendu du sidebar.
let _newlyCreatedSetlistId = null;

function renderSetlistSidebar() {
  const list = $('#setlist-list');
  list.innerHTML = '';
  for (const sl of state.setlists) {
    const el = document.createElement('div');
    const current = sl.id === state.currentSetlistId;
    el.className = `set-item${current ? ' active' : ''}`;
    el.setAttribute('aria-current', current ? 'true' : 'false'); // Issue 7
    const justCreated = sl.id === _newlyCreatedSetlistId;
    el.innerHTML = `
      ${escapeHTML(sl.name)}
      <span class="count">${playableIds(sl).length}</span>
      ${justCreated ? '<svg class="seal-stamp" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="#illu-seal"/></svg>' : ''}
    `;
    // Craft fix (gate, TIC) : le sceau doit être un one-shot VISUEL, pas
    // seulement un flag consommé en mémoire — _newlyCreatedSetlistId est
    // remis à null plus bas, mais le <svg class="seal-stamp"> lui-même
    // restait dans le DOM jusqu'au PROCHAIN renderSetlistSidebar() (un clic
    // ailleurs) : badge permanent tant que rien ne re-rend le sidebar.
    // Retrait par TIMER (cohérent avec le reste de la passe, cf. .sheet-fresh
    // dans openReader) plutôt qu'un animationend. Craft fix #2 : 260ms ne
    // laissait que ~20ms APRÈS la fin du tracé (--t-seal = .24s) — le sceau
    // finissait de se dessiner et disparaissait dans la foulée, lu comme un
    // clignotement. 1100ms = le tracé, puis ~860ms où la coche reste posée :
    // le temps de la voir. `el` référencé par closure : si le sidebar se
    // re-rend avant le timer, ce nœud est déjà détaché, .remove() ne fait
    // simplement rien.
    if (justCreated) {
      const sealHost = el;
      setTimeout(() => { sealHost.querySelector('.seal-stamp')?.remove(); }, 1100);
    }
    el.addEventListener('click', () => {
      state.currentSetlistId = sl.id;
      renderSetlistSidebar();
      renderSetlistDetail();
    });
    makeA11yButton(el, sl.name); // focusable au clavier, comme les .nav-item
    list.appendChild(el);
  }
  _newlyCreatedSetlistId = null; // one-shot : ne rejoue pas au prochain rendu (sélection, etc.)
}

// F (audit) : FLIP ciblé sur la SEULE ligne déplacée (↑/↓ clavier ou drag&drop).
// renderSetlistDetail({animate:false}) reconstruit tout #setlist-rows → sans
// ceci la ligne déplacée saute sans transition. beforeRect = rect mesurée
// AVANT le re-render (FIRST) ; on retrouve la même ligne (par songId) APRÈS
// coup (LAST), on pose l'écart en transform (INVERT) puis on transitionne vers
// 0 (PLAY). Ne touche à AUCUNE autre ligne — pas de retour du clignotement
// plein-liste que le fix A-L1 avait supprimé. Reduced-motion : le bloc global
// écrase déjà transition-duration à .001ms (règle !important, qui bat un style
// inline non-important) ; le early-return ci-dessous est une optimisation en
// plus, pas une nécessité.
function flipRow(songId, beforeRect) {
  if (!beforeRect || !songId) return;
  if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const rows = document.querySelectorAll('#setlist-rows .song-row');
  const after = [...rows].find((r) => r.dataset.songId === songId);
  if (!after) return;
  const dy = beforeRect.top - after.getBoundingClientRect().top;
  if (!dy) return;
  // Durée proportionnelle à la distance parcourue : un échange adjacent ↑/↓
  // (dy ≈ une hauteur de ligne) garde le feel .26s existant, mais un
  // drag&drop du bas vers le haut d'une longue setlist (dy = plusieurs
  // centaines de px) ne doit pas traverser l'écran à vitesse démultipliée —
  // clamp [180ms, 420ms] plutôt qu'une durée fixe.
  const dur = Math.min(420, Math.max(180, Math.abs(dy) * .55));
  after.style.transition = 'none';
  after.style.transform  = `translateY(${dy}px)`;
  void after.offsetHeight; // force le reflow : committe l'état "before" avant de transitionner
  after.style.transition = `transform ${dur}ms var(--ease-out-expo)`;
  after.style.transform  = 'translateY(0)';
  // Nettoyage des styles inline — sur transitionend, AVEC fallback timeout
  // (même précaution que dismissEl/D) : translateY(0) est un no-op visuel donc
  // rien ne « saute » si transitionend ne part jamais, mais on évite de laisser
  // un style inline pour toujours sur une ligne qu'aucun re-render ne retouche.
  let cleaned = false;
  const clean = () => {
    if (cleaned) return;
    cleaned = true;
    after.style.transition = '';
    after.style.transform  = '';
  };
  after.addEventListener('transitionend', clean, { once: true });
  setTimeout(clean, dur + 150); // marge au-delà de dur (proportionnelle, comme l'ancien 400 vs .26s)
}

// A-L1 (audit animation) : animate=false pour les mutations (reorder, retrait,
// ajout picker, sync) — rowSlide ne rejoue qu'à l'ouverture de la vue ou au
// changement de setlist affichée.
async function renderSetlistDetail({ animate = true } = {}) {
  const detail = $('#set-detail');
  if (animate) _openRowId = null; // autre setlist ou retour sur la vue : lignes repliées

  if (!state.currentSetlistId) {
    // Éclat D : même illustration « carnet » que la setlist vidée plus bas —
    // dans les deux cas l'ordre du concert n'existe pas encore, seul le texte change.
    // Sur téléphone la barre latérale est repliée : sans menu ni bouton ici, l'écran
    // n'avait aucune issue.
    detail.innerHTML = `
      <div class="set-kicker">${DRAWER_TOGGLE}Programme</div>
      <p class="set-empty"><svg class="empty-illu" viewBox="0 0 200 170" aria-hidden="true" focusable="false"><use href="#illu-carnet"/></svg>Aucune setlist pour l'instant.<br>
        <small>Compose la première : l'ordre du concert commence ici.</small>
        <button type="button" class="btn btn-primary" id="btn-first-setlist">＋ Nouvelle setlist</button></p>`;
    detail.querySelector('#btn-first-setlist').addEventListener('click', () => $('#btn-new-setlist').click());
    return;
  }

  const sl = await db.getSetlist(state.currentSetlistId);
  if (!sl || sl.deleted) {
    // Supprimée sur un autre appareil pendant qu'elle était à l'écran.
    state.setlists = await db.getAllSetlists();
    state.currentSetlistId = state.setlists[0]?.id || null;
    renderSetlistSidebar();
    return renderSetlistDetail({ animate });
  }
  sl.songIds = [...new Set(sl.songIds)]; // cf. playableIds : la base se répare à la première action

  // Un morceau supprimé sur un autre appareil peut rester cité dans la setlist : il
  // n'a pas de ligne, donc jamais de position à l'écran égale à celle de songIds.
  // Toutes les actions passent par l'identifiant du morceau.
  const songMap = new Map(state.songs.map((s) => [s.id, s]));
  const rows = playableIds(sl).map((id) => {
    const song = songMap.get(id);
    const { semitones = 0, capo = 0 } = (sl.overrides || {})[id] || {};
    const written = keyOf(song.content);
    const how = [
      capo > 0 ? `capo\u00a0${capo}` : '',
      semitones && written ? `original\u00a0en\u00a0${written}` : '',
      semitones && !written ? `transposé\u00a0de\u00a0${semitones > 0 ? '+' : ''}${semitones}` : '',
    ].filter(Boolean).join(', ');
    // La tonalité JOUÉE, comme le badge du Lecteur : la liste annonçait G là où l'on joue F.
    return { song, how, key: written && transposeKey(written, semitones) };
  });
  const count = rows.length;

  const head = document.createElement('div');
  head.className = 'detail-head';
  head.innerHTML = `
    <div class="set-title">
      <div class="set-kicker">${DRAWER_TOGGLE}Programme</div>
      <h1>${escapeHTML(sl.name)}</h1>
      <div class="set-meta">${count ? `${count} morceau${count > 1 ? 'x' : ''}, environ ${durationLabel(count)}` : 'Aucun morceau'}</div>
    </div>
    <div class="set-actions">
      <button class="btn" id="btn-rename-setlist" title="Renommer" aria-label="Renommer la setlist">${picto('pen')}</button>
      <button class="btn btn-danger" id="btn-delete-setlist" title="Supprimer" aria-label="Supprimer la setlist">${picto('bin')}</button>
      <button class="play-btn" id="btn-start-concert"${count ? '' : ' disabled'}>${picto('play')}Démarrer le concert</button>
    </div>
  `;
  // Le re-rendu détruit le bouton qui a le foyer : on le rend à son remplaçant. Sauf
  // Supprimer, où une seconde Entrée effacerait la setlist suivante.
  const held = document.activeElement;
  const heldId = detail.contains(held) && held.id !== 'btn-delete-setlist' ? held.id : '';
  // Vidage juste avant le rendu (après l'await) : évite la duplication
  // si deux appels concurrents passent leur await en même temps.
  detail.innerHTML = '';
  detail.appendChild(head);
  if (count) detail.insertAdjacentHTML('beforeend', concertCurveHTML(rows, { animate }));

  const list = document.createElement('div');
  list.id = 'setlist-rows';
  if (!animate) list.classList.add('no-anim'); // A-L1 : coupe rowSlide sur les updates

  rows.forEach(({ song, how, key }, idx) => {
    const row = document.createElement('div');
    row.className = 'song-row';
    row.draggable = true;
    row.dataset.songId = song.id;
    row.innerHTML = `
      <span class="num">${idx + 1}</span>
      <div class="song-info">
        <div class="t">${escapeHTML(song.title)}</div>
        <span class="a">${escapeHTML(song.artist || '')}</span><span class="dots" aria-hidden="true"></span><span class="how">${escapeHTML(how)}</span>
      </div>
      ${keyPlateHTML(key)}
      <button type="button" class="row-more" aria-expanded="false" aria-label="Déplacer ou retirer « ${escapeHTML(song.title)} »">${picto('grip')}</button>
      <div class="row-actions">
        <button type="button" class="row-move" data-dir="-1" title="Monter" aria-label="Monter « ${escapeHTML(song.title)} »"${idx === 0 ? ' disabled' : ''}>${picto('up')}<span class="lbl">Monter</span></button>
        <button type="button" class="row-move" data-dir="1" title="Descendre" aria-label="Descendre « ${escapeHTML(song.title)} »"${idx === count - 1 ? ' disabled' : ''}>${picto('down')}<span class="lbl">Descendre</span></button>
        <button type="button" class="row-x" title="Retirer" aria-label="Retirer « ${escapeHTML(song.title)} » de la setlist">${picto('x')}<span class="lbl">Retirer</span></button>
      </div>
    `;
    // Issue 3 — le titre devient activable au clavier (la ligne ne peut pas être
    // role=button : elle contient déjà des <button>). Le clic bulle vers la liste.
    makeA11yButton(row.querySelector('.song-info'),
      `Ouvrir « ${song.title} »${key ? `, en ${key}` : ''}${how ? `, ${how}` : ''}`);
    list.appendChild(row);
  });

  // Setlist existante mais vidée de tous ses morceaux : état visuel dédié.
  if (!count) {
    const emptyMsg = document.createElement('div');
    emptyMsg.className = 'set-empty compact';
    emptyMsg.innerHTML = `<svg class="empty-illu" viewBox="0 0 200 170" aria-hidden="true" focusable="false"><use href="#illu-carnet"/></svg>Cette setlist est vide.<br>
      <small>Ajoute un premier morceau pour démarrer le concert.</small>`;
    list.appendChild(emptyMsg);
  }

  // Issue 1 (Critical) — seul chemin vers le sélecteur : un vrai bouton.
  const add = document.createElement('button');
  add.type = 'button';
  add.id = 'btn-add-song';
  add.className = 'add-row';
  add.innerHTML = `${picto('plus')}Ajouter un morceau`;
  add.addEventListener('click', () => openPickerDialog(sl));
  list.appendChild(add);

  bindSetlistRows(list, sl);
  detail.appendChild(list);
  showOpenRow();

  head.querySelector('#btn-rename-setlist').addEventListener('click', () => openRenameSetlist(sl));
  head.querySelector('#btn-delete-setlist').addEventListener('click', () => deleteSetlistWithUndo(sl));
  head.querySelector('#btn-start-concert').addEventListener('click', () => openConcertMode(sl.id));
  if (heldId) document.getElementById(heldId)?.focus({ preventScroll: true });
}

const DRAWER_TOGGLE = `<button class="drawer-toggle btn" aria-label="Ouvrir la liste des setlists"
  aria-expanded="false" aria-controls="set-sidebar">☰</button>`;

// Plaque de tonalité aux couleurs du cycle des quintes. Sans accord dans la grille, la
// place reste vide. `mute` : la ligne dit déjà la tonalité, le lecteur d'écran la passe.
function keyPlateHTML(key, { mute = false } = {}) {
  return key
    ? `<span class="key-plate"${fifthAttr(key)}${mute ? ' aria-hidden="true"' : ''}>${escapeHTML(key)}</span>`
    : '<span class="key-plate none" aria-hidden="true"></span>';
}

// La courbe du concert : le tempo de chaque morceau, au-dessus d'un ruban aux
// couleurs des tonalités. Les positions sont en pourcentages, rien n'est mesuré :
// le tracé suit la largeur de l'écran sans JavaScript.
function concertCurveHTML(rows, { animate }) {
  const tempos = rows.map(({ song }) => normalizeBpm(song.bpm));
  const curve = tempoCurve(tempos);
  const known = tempos.filter((bpm) => bpm !== null).length;
  const spoken = rows.map(({ song }, i) => `${song.title} ${tempos[i] ?? 'sans tempo'}`).join(', ');
  const plot = curve ? `
    <div class="curve-cap">Tempo du concert</div>
    <div class="curve-plot" role="img" aria-label="Tempo du concert : ${escapeHTML(spoken)}">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" focusable="false"><polyline points="${curve.line}"/></svg>
      ${curve.points.map(({ x, y, bpm, label }, i) => {
        const edge = i === 0 ? ' first' : i === rows.length - 1 ? ' last' : '';
        return `<i class="curve-pt${bpm === null ? ' unknown' : ''}${edge}" style="left:${x}%;--h:${100 - y}%">${label ? `<b>${label}</b>` : ''}</i>`;
      }).join('')}
    </div>` : rows.length >= MIN_TEMPOS ? `
    <p class="curve-cap">Règle le tempo d'au moins ${MIN_TEMPOS} morceaux pour voir la courbe du concert (${known} sur ${rows.length}).</p>` : '';
  return `<div class="set-curve${animate ? '' : ' no-anim'}">${plot}
    <div class="curve-keys" aria-hidden="true">${rows.map(({ key }) =>
      `<span${fifthAttr(key) || ' class="none"'}><b>${escapeHTML(key || '')}</b></span>`).join('')}</div>
  </div>`;
}

// Sur téléphone, les trois boutons d'une ligne ne tiennent pas à côté du titre : ils
// se déplient sous la ligne dont on touche la poignée. Une seule à la fois.
let _openRowId = null;
function showOpenRow() {
  document.querySelectorAll('#setlist-rows .song-row').forEach((row) => {
    const open = row.dataset.songId === _openRowId;
    row.classList.toggle('open', open);
    row.querySelector('.row-more').setAttribute('aria-expanded', String(open));
  });
}

const setlistRow = (songId) =>
  [...document.querySelectorAll('#setlist-rows .song-row')].find((r) => r.dataset.songId === songId);

// Glisser en cours. Hors de la liste : une synchro peut la re-rendre pendant que le
// morceau est tenu, et le geste était alors perdu sans un mot.
let dragged = null; // identifiant du morceau tenu
let drop = null;    // { over, after }

// Dernier appui sur une action de ligne : { songId, dir, x, y, at }. La ligne se déplace,
// pas le doigt : un appui répété au même endroit répète l'action sur le MÊME morceau.
// Sans cela il tombait sur la ligne voisine, défaisait le déplacement ou ouvrait le
// Lecteur. Après un retrait (dir 0), il ne fait rien.
const REPEAT_MS = 1200;
const REPEAT_PX = 40;
let _rowTap = null;
function repeatsRowTap(e) {
  return !!_rowTap && e.detail > 0 // 0 au clavier, où le foyer suit déjà la ligne
    && e.timeStamp - _rowTap.at < REPEAT_MS
    && Math.hypot(e.clientX - _rowTap.x, e.clientY - _rowTap.y) < REPEAT_PX;
}

// Actions des lignes, déléguées à la liste : ouvrir, déplier, déplacer, retirer, glisser.
function bindSetlistRows(list, sl) {
  list.addEventListener('click', (e) => {
    const act = (songId, dir) => {
      _rowTap = { songId, dir, x: e.clientX, y: e.clientY, at: e.timeStamp };
      const shown = playableIds(sl);
      const neighbour = dir && shown[shown.indexOf(songId) + dir];
      if (neighbour) moveSetlistSong(sl, songId, sl.songIds.indexOf(neighbour), { dir });
    };
    if (repeatsRowTap(e)) { act(_rowTap.songId, _rowTap.dir); return; }
    const row = e.target.closest('.song-row');
    if (!row) return;
    const id = row.dataset.songId;
    if (e.target.closest('.row-more')) {
      _openRowId = _openRowId === id ? null : id;
      showOpenRow();
      return;
    }
    const move = e.target.closest('.row-move');
    if (move) { act(id, Number(move.dataset.dir)); return; }
    if (e.target.closest('.row-x')) { act(id, 0); removeSetlistSong(sl, id); return; }
    if (e.target.closest('.row-actions')) return; // entre deux boutons : ni action ni ouverture
    // A (audit) — passe TOUJOURS par openSetlistSong (pose concertMode/concertIndex) :
    // le chaînage et le badge n/N survivent à un aller-retour lecteur ↔ liste.
    // Item 2 (Éclat B) : source du morph = le titre de CETTE ligne.
    openSetlistSong(sl.id, playableIds(sl).indexOf(id), { sourceTitleEl: row.querySelector('.song-info .t') });
  });

  // Glisser-déposer : un trait doré montre la place exacte où le morceau tombera.
  const clearMarker = () => list.querySelectorAll('.drop-before, .drop-after')
    .forEach((r) => r.classList.remove('drop-before', 'drop-after'));
  // Une synchro peut retirer le morceau tenu, ou celui qu'il survole : le geste s'annule.
  const holding = () => dragged && sl.songIds.includes(dragged);
  const landing = () => dropIndex(sl.songIds.indexOf(dragged), sl.songIds.indexOf(drop.over), drop.after);

  list.addEventListener('dragstart', (e) => {
    // Texte sélectionné sous le pointeur : la cible est alors un nœud texte, sans closest().
    const from = e.target.closest ? e.target : e.target.parentElement;
    const row = from.closest('.song-row');
    if (!row) return;
    dragged = row.dataset.songId;
    e.dataTransfer.effectAllowed = 'move';
    // Après la capture de l'image de glisser, qui sinon serait déjà estompée.
    requestAnimationFrame(() => { if (dragged) row.classList.add('dragging'); });
  });
  list.addEventListener('dragover', (e) => {
    if (!holding()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const row = e.target.closest('.song-row');
    if (!row) return; // entre deux lignes : la dernière place annoncée reste valable
    const r = row.getBoundingClientRect();
    drop = { over: row.dataset.songId, after: e.clientY > r.top + r.height / 2 };
    clearMarker();
    if (landing() !== sl.songIds.indexOf(dragged)) row.classList.add(drop.after ? 'drop-after' : 'drop-before');
  });
  list.addEventListener('dragleave', (e) => {
    if (list.contains(e.relatedTarget)) return;
    clearMarker();
    drop = null;
  });
  list.addEventListener('drop', (e) => {
    if (!holding() || !drop || !sl.songIds.includes(drop.over)) return;
    e.preventDefault();
    const to = landing();
    if (to !== sl.songIds.indexOf(dragged)) moveSetlistSong(sl, dragged, to);
    dragged = drop = null; // la ligne tenue a pu être re-rendue : son dragend n'arrive plus ici
  });
  list.addEventListener('dragend', () => {
    clearMarker();
    list.querySelector('.dragging')?.classList.remove('dragging');
    dragged = drop = null;
  });
}

// Déplace un morceau à la position `to` de songIds. `dir` : flèche utilisée, pour lui
// rendre le focus après le re-rendu et permettre plusieurs déplacements de suite.
async function moveSetlistSong(sl, songId, to, { dir } = {}) {
  const from = sl.songIds.indexOf(songId);
  if (from < 0) return; // splice(-1) aurait effacé le dernier morceau
  const beforeRect = setlistRow(songId)?.getBoundingClientRect(); // F (audit) : FIRST, avant mutation
  sl.songIds.splice(from, 1);
  sl.songIds.splice(to, 0, songId);
  await db.updateSetlist(sl);
  state.setlists = await db.getAllSetlists();
  await renderSetlistDetail({ animate: false });
  scheduleAutoSync();
  const row = setlistRow(songId);
  // Ligne dépliée (téléphone) : la page défile d'autant, le bouton reste sous le doigt et
  // l'on descend de trois places en trois appuis au même endroit.
  if (dir && beforeRect && row?.classList.contains('open')) {
    $('#set-detail').scrollTop += row.getBoundingClientRect().top - beforeRect.top;
  }
  flipRow(songId, beforeRect); // F (audit) : LAST + INVERT + PLAY, ligne déplacée seule
  if (!dir) return;
  (row?.querySelector(`.row-move[data-dir="${dir}"]:not(:disabled)`)
    || row?.querySelector('.row-move:not(:disabled)'))?.focus();
}

// Retirer de la setlist — C2 (U1 audit) : retrait effectif immédiat mais
// annulable via toast (transposition et capo sont restaurés aussi).
async function removeSetlistSong(sl, songId) {
  const at = sl.songIds.indexOf(songId);
  if (at < 0) return;
  const title = state.songs.find((s) => s.id === songId)?.title || '';
  const removedOverride = sl.overrides ? sl.overrides[songId] : undefined;
  const refresh = async () => {
    state.setlists = await db.getAllSetlists();
    renderSetlistSidebar();
    await renderSetlistDetail({ animate: false });
    scheduleAutoSync();
  };
  const row = setlistRow(songId);
  const heir = row?.nextElementSibling?.dataset.songId || row?.previousElementSibling?.dataset.songId;
  sl.songIds.splice(at, 1);
  if (sl.overrides) delete sl.overrides[songId];
  await db.updateSetlist(sl);
  await refresh();
  // Le re-rendu détruit le bouton : au clavier, on reprend sur la ligne voisine.
  // Sur téléphone la croix de la voisine est repliée : c'est alors sa poignée.
  const near = setlistRow(heir);
  [near?.querySelector('.row-x'), near?.querySelector('.row-more'), $('#btn-add-song')]
    .find((el) => el?.offsetParent)?.focus({ preventScroll: true });
  showToast(`« ${title} » retiré de la setlist`, 'Annuler', async () => {
    const cur = await db.getSetlist(sl.id);
    if (!cur || cur.deleted || cur.songIds.includes(songId)) return; // rien à restaurer
    cur.songIds.splice(Math.min(at, cur.songIds.length), 0, songId);
    if (removedOverride) cur.overrides = { ...cur.overrides, [songId]: removedOverride };
    await db.updateSetlist(cur);
    await refresh();
    setlistRow(songId)?.querySelector('.song-info').focus({ preventScroll: true });
  });
}

// F7 — CRUD setlist : renommage + suppression (db.deleteSetlist existait mais
// n'était câblé nulle part). _setlistRenameId bascule le dialogue setlist du
// mode « créer » au mode « renommer » (partage le même formulaire).
let _setlistRenameId = null;
function openRenameSetlist(sl) {
  _setlistRenameId = sl.id;
  const dlg = $('#setlist-dialog');
  dlg.querySelector('h2').textContent = 'Renommer la setlist';
  $('#sl-submit').textContent = 'Renommer';
  $('#sl-name').value = sl.name;
  dlg.showModal();
  $('#sl-name').focus();
  $('#sl-name').select();
}
async function deleteSetlistWithUndo(sl) {
  const snapshot = { ...sl }; // pour restaurer par-dessus le tombstone si undo
  await db.deleteSetlist(sl.id);
  state.setlists = await db.getAllSetlists();
  state.currentSetlistId = state.setlists[0] ? state.setlists[0].id : null;
  renderSetlistSidebar();
  renderSetlistDetail();
  scheduleAutoSync();
  showToast(`Setlist « ${sl.name} » supprimée`, 'Annuler', async () => {
    await db.updateSetlist(snapshot); // put réécrit le tombstone avec la setlist complète
    state.setlists = await db.getAllSetlists();
    state.currentSetlistId = snapshot.id;
    renderSetlistSidebar();
    renderSetlistDetail();
    scheduleAutoSync();
  });
}

// Dialogue picker
function openPickerDialog(sl) {
  const dialog = $('#picker-dialog');
  const listEl = $('#picker-list');
  const searchEl = $('#picker-search');
  searchEl.value = '';

  const available = () => state.songs.filter((s) => !sl.songIds.includes(s.id));
  // Chaque ajout relit la setlist : une synchro a pu la changer pendant que la fenêtre
  // était ouverte, et réécrire l'ancienne version effaçait le travail de l'autre
  // appareil. À la file, deux appuis rapides ne s'écrasent pas non plus.
  let adding = Promise.resolve();
  const addSong = (songId) => (adding = adding.catch(() => {}).then(async () => {
    const cur = await db.getSetlist(sl.id);
    if (!cur || cur.deleted) { dialog.close(); return; } // supprimée ailleurs
    const next = cur.songIds.includes(songId) ? cur : { ...cur, songIds: [...cur.songIds, songId] };
    if (next !== cur) await db.updateSetlist(next);
    Object.assign(sl, next); // après l'écriture : un refus laisse le morceau à ajouter
  }));
  const renderPicker = (q = '') => {
    listEl.innerHTML = '';
    listEl.scrollTop = 0;
    const filtered = available().filter((s) =>
      foldText(s.title).includes(q) || foldText(s.artist).includes(q));
    if (!filtered.length) {
      listEl.innerHTML = `<p class="picker-none">${
        !state.songs.length ? "Ta bibliothèque est vide : importe d'abord un morceau."
          : !available().length ? 'Tout ton répertoire est déjà dans cette setlist.'
            : 'Aucun morceau ne répond à cette recherche.'}</p>`;
      return;
    }
    for (const song of filtered) {
      // Toute la ligne ajoute le morceau : elle réagissait déjà au survol, mais seul
      // un bouton de 27 px de haut répondait au doigt.
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'picker-item';
      item.setAttribute('aria-label', `Ajouter « ${song.title} »${song.artist ? `, ${song.artist}` : ''}`);
      item.innerHTML = `
        <span class="pi-text">
          <span class="pi-title">${escapeHTML(song.title)}</span>
          <span class="pi-artist">${escapeHTML(song.artist || '')}</span>
        </span>
        ${keyPlateHTML(keyOf(song.content))}
        ${picto('plus')}
      `;
      // Micro-interaction S3 : « le morceau part au pupitre » (cf. styles.css).
      // `taken` est un drapeau de CLÔTURE, pas seulement un verrou d'animation :
      // sans lui, deux appuis rapides ajoutaient deux fois le même morceau pendant
      // que les await étaient en vol.
      let taken = false;
      item.addEventListener('click', async () => {
        if (taken) return;
        taken = true;
        // Deux cas où la ligne doit disparaître SANS départ animé ni attente :
        // sur scène (aucune fioriture — doublé par `body:not(.concert-live)` en
        // CSS) et en mouvement réduit (demander moins de mouvement ne doit pas
        // se payer en latence : le geste est supprimé, pas rejoué au ralenti).
        let reduced = false;
        try { reduced = matchMedia('(prefers-reduced-motion: reduce)').matches; }
        catch { /* pas de garde-fou dispo : on garde le départ animé */ }
        const instant = reduced || document.body.classList.contains('concert-live');
        // Posé AVANT tout await : le départ répond au doigt, pas à l'IndexedDB.
        if (!instant) item.classList.add('taken');
        // On retire CETTE ligne au lieu de tout re-rendre : la liste gardait sinon
        // sa première position à chaque ajout, et le clavier perdait sa place.
        const leave = () => {
          const next = item.nextElementSibling || item.previousElementSibling;
          const focused = document.activeElement === item;
          const wasListed = listEl.contains(item);
          item.remove();
          if (!wasListed) return; // liste re-rendue entre-temps (recherche, autre setlist)
          if (!next) {
            renderPicker(foldText(searchEl.value).trim());
            if (focused) searchEl.focus();
          } else if (focused) next.focus({ preventScroll: true });
        };
        try {
          await addSong(song.id);
        } catch (err) {
          console.error("MuseDesk — ajout à la setlist refusé :", err);
          item.classList.remove('taken');
          taken = false;
          // Dans la fenêtre : un toast passerait derrière elle.
          listEl.querySelector('.picker-none')?.remove();
          listEl.insertAdjacentHTML('afterbegin',
            `<p class="picker-none" role="alert">« ${escapeHTML(song.title)} » n'a pas été ajouté : le stockage du navigateur a refusé. Réessaie.</p>`);
          listEl.scrollTop = 0;
          return;
        }
        listEl.querySelector('[role="alert"]')?.remove();
        state.setlists = await db.getAllSetlists();
        renderSetlistSidebar();
        renderSetlistDetail({ animate: false });
        scheduleAutoSync();
        if (instant) leave();
        else setTimeout(leave, 180); // le temps du départ animé
      });
      listEl.appendChild(item);
    }
  };

  renderPicker();
  // F8 — assignation (pas addEventListener) : évite l'accumulation de listeners
  // à chaque réouverture du dialogue.
  searchEl.oninput = (e) => renderPicker(foldText(e.target.value).trim());
  dialog.showModal();
}

// ============================================================
// DIALOGUE AJOUTER UN MORCEAU
// ============================================================
function openImportDialog() {
  $('#import-dialog').showModal(); // avant la composition : fermé, rien n'a de hauteur
  composePreview();
  $('#imp-content').focus();
}

// Ligne d'état d'un dialogue : vide, elle ne prend pas de place. tone = '' | 'ok' | 'error'.
function setDialogStatus(id, text, tone = '') {
  const el = $(id);
  el.textContent = text;
  el.className = `dialog-status ${tone}`.trim();
}

// La page se compose pendant la frappe, telle que le Lecteur la montrera : une grille
// mal alignée se voit avant d'être rangée.
function composePreview({ typing = false } = {}) {
  const raw = $('#imp-content').value;
  const empty = !raw.trim();
  const { chords, parts, key } = sheetSummary(raw);
  $('#imp-page').innerHTML = empty
    ? '<p class="page-empty"><svg class="empty-illu" viewBox="0 0 200 170" aria-hidden="true" focusable="false"><use href="#illu-pupitre"/></svg>La page se composera ici.</p>'
    : renderSongHTML(raw);
  const count = empty ? '' : !chords ? 'Aucun accord reconnu'
    : countOf(chords, 'accord') + (parts ? `, ${countOf(parts, 'partie')}` : '');
  if ($('#imp-count').textContent !== count) $('#imp-count').textContent = count; // sinon relu à chaque lettre
  const plate = $('#imp-key');
  plate.innerHTML = key ? escapeHTML(key) : picto('note');
  plate.classList.toggle('tight', key.length > 2);
  const fifth = fifthOf(key);
  if (fifth === null) delete plate.dataset.fifth; else plate.dataset.fifth = fifth;
  _sheetStarts = empty ? [] : sourceLines(raw);
  // Une annulation laisse le passage rétabli sélectionné : la page suit alors la grille.
  const { selectionStart, selectionEnd } = $('#imp-content');
  if (typing && selectionStart === selectionEnd) showTypedLine(); else followSheet();
}

// --- La page suit la grille, ligne à ligne : une ligne d'accords et ses paroles n'en
// font qu'une sur la page, les deux volets n'ont donc jamais les mêmes proportions.
let _sheetStarts = [];  // ligne de la grille où commence chaque bloc de la page
let _composing = 0;     // composition en attente pendant la frappe
let _sheetTop = 0;      // défilement de la grille déjà suivi

// Hauteur, dans la page, d'une ligne de la grille (fractions comprises), et longueur de
// la plus longue ligne du bloc.
function pageYOf(line) {
  const page = $('#imp-page');
  const next = _sheetStarts.findIndex((start) => start > line);
  const i = (next === -1 ? _sheetStarts.length : next) - 1;
  const block = page.children[i];
  if (!block) return { top: 0, bottom: 0, at: 0, wide: 1 };
  const box = block.getBoundingClientRect();
  const top = box.top - page.getBoundingClientRect().top - page.clientTop + page.scrollTop;
  const rows = $('#imp-content').value.split('\n').slice(_sheetStarts[i], next === -1 ? undefined : _sheetStarts[next]);
  return { top, bottom: top + box.height, at: top + box.height * Math.min(1, (line - _sheetStarts[i]) / rows.length),
    wide: Math.max(1, ...rows.map((row) => row.length)) };
}

// Pendant la frappe : la ligne où l'on écrit reste sous les yeux.
function showTypedLine() {
  const sheet = $('#imp-content'), page = $('#imp-page');
  const before = sheet.value.slice(0, sheet.selectionEnd).split('\n');
  let { top, bottom, wide } = pageYOf(before.length - 1);
  const air = 24, room = page.clientHeight - 2 * air;
  if (bottom - top > room) { // ligne repliée, plus haute que le volet : la rangée du curseur
    const at = top + (bottom - top) * before.at(-1).length / wide;
    top = Math.max(top, Math.min(at - room / 2, bottom - room));
    bottom = top + room;
  }
  if (top - air < page.scrollTop) page.scrollTop = top - air;
  else if (bottom + air > page.scrollTop + page.clientHeight) page.scrollTop = bottom + air - page.clientHeight;
  _sheetTop = sheet.scrollTop; // son événement de défilement peut arriver après nous
}

// Au défilement : le repère glisse du haut du volet (début de la grille) à son bas (fin),
// pour que les deux bouts se rejoignent.
function followSheet() {
  if (_composing) return; // la frappe fait défiler la grille : showTypedLine s'en charge
  const sheet = $('#imp-content'), page = $('#imp-page');
  const range = sheet.scrollHeight - sheet.clientHeight;
  const done = range > 0 ? Math.min(1, sheet.scrollTop / range) : 0;
  const { lineHeight, paddingTop } = getComputedStyle(sheet);
  const line = (sheet.scrollTop + done * sheet.clientHeight - parseFloat(paddingTop)) / parseFloat(lineHeight);
  const margin = parseFloat(getComputedStyle(page).paddingTop);
  page.scrollTop = pageYOf(Math.max(0, line)).at - margin - done * (page.clientHeight - 2 * margin);
}

// Import depuis un fichier PDF : ouvre l'explorateur, extrait le texte, et
// PRÉREMPLIT le formulaire pour relecture (l'extraction n'est jamais parfaite).
async function handlePdfPick(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = ''; // permet de re-sélectionner le même fichier ensuite
  if (!file) return;
  setDialogStatus('#imp-pdf-status', 'Lecture du PDF…');
  try {
    const { artist, title, text } = await extractChordSheetFromPDF(file);
    const fallbackTitleObj = titleFromFilename(file.name);
    if (!$('#imp-title').value.trim()) $('#imp-title').value = title || fallbackTitleObj.title;
    if (!$('#imp-artist').value.trim() && (artist || fallbackTitleObj.artist)) {
        $('#imp-artist').value = artist || fallbackTitleObj.artist;
    }
    $('#imp-content').value = text;
    composePreview();
    setDialogStatus('#imp-pdf-status', 'Texte repris du PDF. Relis la page avant d\'enregistrer.', 'ok');
  } catch (err) {
    setDialogStatus('#imp-pdf-status', err.message, 'error');
    // Téléphone couché : la réponse tombait sous le bord de la fenêtre.
    $('#imp-pdf-status').scrollIntoView({ block: 'nearest' });
  }
}

async function saveImport(e) {
  e.preventDefault();
  const title   = $('#imp-title').value.trim();
  const artist  = $('#imp-artist').value.trim();
  const tags    = $('#imp-tags').value.split(',').map((t) => t.trim()).filter(Boolean);
  const content = $('#imp-content').value;
  if (!title || !content.trim()) return;
  // Harden (critique P1) — db.js ne contenait aucun catch et tous les appelants
  // faisaient `await` à nu : un quota dépassé, une navigation privée ou une
  // éviction produisaient un unhandledrejection dans la console et RIEN à
  // l'écran. L'utilisateur venait de coller sa grille : le dialogue reste donc
  // ouvert avec sa saisie intacte, et l'échec est nommé.
  let created;
  try {
    created = await db.addSong({ title, artist, tags, content });
  } catch (err) {
    console.error('Import impossible:', err);
    showToast("Enregistrement impossible — le stockage du navigateur a refusé. Ta saisie est conservée.", null, null, 12000, 'toast-danger');
    return;
  }
  closeDialog($('#import-dialog'));
  e.target.reset();
  setDialogStatus('#imp-pdf-status', '');
  state.songs = await db.getAllSongs();
  renderLibrary({ animate: false });
  scheduleAutoSync();
  // F9 — feedback explicite : sinon un import masqué par un filtre actif
  // (Favoris, tag) donne l'impression que le morceau a disparu.
  showToast(`« ${title} » ajouté`, 'Ouvrir', () => { if (created && created.id) openReader(created.id); }, 10000, 'toast-ink');
}

// ============================================================
// MÉTRONOME (Web Audio API)
// ============================================================
const metro = {
  bpm:       90,
  isPlaying: false,
  ctx:       null,       // AudioContext créé à la demande
  nextTime:  0,          // prochain temps à scheduler (en secondes audio)
  beatCount: 0,          // compteur de temps (pour l'accent)
  lookahead: 25,         // ms — intervalle du scheduler setInterval
  scheduleAhead: 0.1,    // secondes — fenêtre de pré-scheduling
  timer:     null,       // retour de setInterval
  tapTimes:  [],         // timestamps des taps pour le tap tempo
};

// Initialise ou récupère l'AudioContext (doit suivre un geste utilisateur)
function getAudioContext() {
  if (!metro.ctx) {
    metro.ctx = new (window.AudioContext || window.webkitAudioContext)();
  }
  // Résout la suspension automatique sur certains navigateurs
  if (metro.ctx.state === 'suspended') metro.ctx.resume();
  return metro.ctx;
}

// Joue un clic à l'instant audioTime
function scheduleClick(audioTime, accent) {
  const ctx   = getAudioContext();
  const osc   = ctx.createOscillator();
  const gain  = ctx.createGain();

  osc.connect(gain);
  gain.connect(ctx.destination);

  // Accent sur le 1er temps : fréquence et volume plus élevés
  osc.frequency.value = accent ? 1200 : 880;
  gain.gain.setValueAtTime(accent ? 0.6 : 0.35, audioTime);
  gain.gain.exponentialRampToValueAtTime(0.0001, audioTime + 0.06);

  osc.start(audioTime);
  osc.stop(audioTime + 0.07);
}

// Scheduler lookahead : appeler toutes les metro.lookahead ms
function metronomeTick() {
  const ctx = getAudioContext();
  while (metro.nextTime < ctx.currentTime + metro.scheduleAhead) {
    const beat = metro.beatCount % 4; // mesure à quatre temps, le premier accentué
    scheduleClick(metro.nextTime, beat === 0);
    scheduleBeatPulse(metro.nextTime - ctx.currentTime, beat); // E (audit) : pouls visuel, MÊME échéance que le clic audio
    metro.nextTime += 60 / metro.bpm;
    metro.beatCount++;
  }
}

// E (audit) : pouls visuel du métronome — branché sur CE scheduler audio
// existant (pas de 2e système de timing). scheduleClick() planifie le clic à
// audioTime sur l'horloge Web Audio (ctx.currentTime) ; on planifie le flash
// visuel avec un setTimeout DOM au même délai relatif, seule façon de faire
// coïncider les deux horloges. Le décalage résiduel (dérive setTimeout) est
// négligeable sur la fenêtre de pré-scheduling (100ms).
let _beatClearTimer = null;
function scheduleBeatPulse(delaySeconds, beat) {
  setTimeout(() => flashBeat(beat), Math.max(0, delaySeconds * 1000));
}
// Allume le point du temps joué ; à l'arrêt, le premier attend.
function showBeat(beat) {
  [...$('#metro-beats').children].forEach((dot, i) => dot.classList.toggle('on', i === beat));
}
function flashBeat(beat) {
  // Un clic déjà planifié avant l'arrêt joue quand même (Web Audio) : on
  // n'affiche PAS le flash correspondant si le métronome est arrêté entre
  // temps — contrairement à l'audio, un flash visuel isolé sur une UI à
  // l'arrêt se remarque et lirait comme un bug.
  if (!metro.isPlaying) return;
  showBeat(beat);
  const targets = [$('#metro-bpm-display'), $('#lb-bpm')];
  for (const el of targets) {
    if (!el) continue;
    el.classList.remove('beat', 'beat-accent');
    void el.offsetWidth; // reflow : relance l'anim même si un beat précédent tournait encore
    el.classList.add('beat');
    if (beat === 0) el.classList.add('beat-accent');
  }
  clearTimeout(_beatClearTimer);
  _beatClearTimer = setTimeout(() => {
    for (const el of targets) el?.classList.remove('beat', 'beat-accent');
  }, 300);
}

function startMetronome() {
  if (metro.isPlaying) return;
  const ctx     = getAudioContext();
  metro.nextTime  = ctx.currentTime + 0.05;
  metro.beatCount = 0;
  metro.isPlaying = true;
  metro.timer     = setInterval(metronomeTick, metro.lookahead);
  updateMetroUI();
}

function stopMetronome() {
  if (!metro.isPlaying) return;
  clearInterval(metro.timer);
  metro.timer     = null;
  metro.isPlaying = false;
  // E (audit) : coupe net le pouls visuel — flashBeat() se re-garde déjà sur
  // isPlaying pour les flashs pas encore déclenchés, ceci nettoie un flash EN
  // COURS pour ne pas le laisser finir son animation après l'arrêt.
  clearTimeout(_beatClearTimer);
  $('#metro-bpm-display')?.classList.remove('beat', 'beat-accent');
  $('#lb-bpm')?.classList.remove('beat', 'beat-accent');
  showBeat(0);
  updateMetroUI();
}

function toggleMetronome() {
  metro.isPlaying ? stopMetronome() : startMetronome();
}

// La courbe du concert lit state.songs, que l'écriture en base ne rafraîchit pas : sans
// ceci, un tempo réglé au Lecteur n'y paraissait qu'au redémarrage de l'app.
function rememberBpm(songId, bpm) {
  const cached = state.songs.find((s) => s.id === songId);
  if (cached) cached.bpm = bpm;
}

let _bpmSave = null; // { id, bpm, timer } : le tempo réglé, en attente d'écriture
function setMetroBPM(bpm) {
  metro.bpm = Math.max(40, Math.min(240, bpm));
  updateMetroUI();
  if (isFollower() || !state.current || state.current.bpm === metro.bpm) return;
  // Persiste le tempo sur le morceau ouvert, une fois le réglage posé (débounce). Si un
  // autre morceau attend encore l'écriture du sien, elle part tout de suite : le régler
  // puis passer au suivant dans la même seconde perdait le premier.
  const { id } = state.current;
  if (_bpmSave?.id !== id) flushBpm();
  clearTimeout(_bpmSave?.timer);
  state.current.bpm = metro.bpm;
  rememberBpm(id, metro.bpm);
  _bpmSave = { id, bpm: metro.bpm, timer: setTimeout(flushBpm, 700) };
}
async function flushBpm() {
  if (!_bpmSave) return;
  const { id, bpm, timer } = _bpmSave;
  clearTimeout(timer);
  _bpmSave = null;
  try {
    const song = await db.getSong(id);
    if (!song) return;
    song.bpm = bpm;
    await db.updateSong(song);
    scheduleAutoSync();
  } catch (err) { console.warn('[tempo]', err); }
}

function updateMetroUI() {
  const display   = $('#metro-bpm-display');
  const playStop  = $('#metro-playstop');
  const lbBpm     = $('#lb-bpm');
  if (display)  display.textContent  = metro.bpm;
  if (playStop) playStop.textContent = metro.isPlaying ? 'Arrêter' : 'Lancer';
  if (lbBpm)    lbBpm.textContent    = `♩ = ${metro.bpm}`;
  placeMetroPop();
}

// La bulle se pose au-dessus de la barre et sa pointe vise le tempo, où qu'il soit : la
// barre se recentre et passe à la ligne selon l'écran, un décalage fixe visait à côté.
function placeMetroPop() {
  const pop = $('#metronome-popover');
  if (pop.hidden) return;
  const tempo = $('#lb-bpm').getBoundingClientRect();
  const half = pop.offsetWidth / 2;
  const aim = tempo.left + tempo.width / 2;
  const left = Math.max(half + 8, Math.min(window.innerWidth - half - 8, aim));
  pop.style.left = `${left}px`;
  pop.style.bottom = `${window.innerHeight - $('.livebar').getBoundingClientRect().top + 14}px`;
  pop.style.setProperty('--tip', `${aim - left}px`);
}

// Tap tempo : moyenne glissante des 4 derniers taps
function tapTempo() {
  const now = performance.now();
  metro.tapTimes.push(now);
  // Garde uniquement les taps récents (< 3 secondes d'intervalle)
  metro.tapTimes = metro.tapTimes.filter((t) => now - t < 3000);
  if (metro.tapTimes.length >= 2) {
    const intervals = [];
    for (let i = 1; i < metro.tapTimes.length; i++) {
      intervals.push(metro.tapTimes[i] - metro.tapTimes[i - 1]);
    }
    const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    setMetroBPM(Math.round(60000 / avg));
  }
}

// Ouvre/ferme le popover métronome — D (audit) : fermeture animée (miroir de
// metroIn), ouverture inchangée. cancelDismiss() couvre le retoggle rapide
// (re-ouvrir pendant qu'une fermeture précédente est encore en vol).
function toggleMetronomePopover() {
  const pop = $('#metronome-popover');
  if (pop.hidden) {
    cancelDismiss(pop);
    pop.hidden = false;
    updateMetroUI();
    // Partition Gravée #2 : bascule en plaque dorée gravée (.mini.active), même
    // langage que #btn-transpose-toggle/#btn-twocol/#btn-scroll à l'ouverture.
    $('#lb-bpm')?.classList.add('active');
    $('#lb-bpm')?.setAttribute('aria-expanded', 'true');
    // C4a : à l'ouverture, focus sur le premier contrôle du popover (utilisateur clavier)
    $('#metro-minus5')?.focus();
  } else closeMetroPop();
}
function closeMetroPop() {
  const pop = $('#metronome-popover');
  $('#lb-bpm').classList.remove('active');
  $('#lb-bpm').setAttribute('aria-expanded', 'false');
  dismissEl(pop, () => { pop.hidden = true; });
}

// Arrêt propre du métronome quand on quitte le lecteur — hide INSTANTANÉ
// délibéré (comme showView) : la vue lecteur entière disparaît au même instant,
// une sortie animée du seul popover n'aurait rien à montrer derrière elle.
function cleanupMetronome() {
  stopMetronome();
  const pop = $('#metronome-popover');
  if (pop) pop.hidden = true;
  $('#lb-bpm')?.classList.remove('active');
  $('#lb-bpm')?.setAttribute('aria-expanded', 'false');
}

// ============================================================
// ÉDITION & SUPPRESSION D'UN MORCEAU
// ============================================================

// Ouvre le dialogue d'édition prérempli avec le morceau courant
function openEditDialog(song) {
  state.editingSongId = song.id;
  $('#edit-title').value   = song.title   || '';
  $('#edit-artist').value  = song.artist  || '';
  $('#edit-tags').value    = (song.tags   || []).join(', ');
  $('#edit-content').value = song.content || '';
  fillDrumFields(song);
  renderMidiStatus(null);
  showBpmSource(null);
  refreshMidiStatus(song.id);
  $('#edit-dialog').showModal();
  $('#edit-title').focus();
}

// --- Réglages « accompagnement batterie » du dialogue Éditer ----------------
let _editTaps = [];
function fillDrumFields(song) {
  const d = normalizeDrums(song.drums);
  const sel = $('#edit-drum-style');
  if (!sel.options.length) {
    for (const s of DRUM_STYLES) sel.add(new Option(s.label, s.id));
  }
  $('#edit-drums-enabled').checked = d.enabled;
  $('#edit-bpm').value   = normalizeBpm(song.bpm) ?? '';
  $('#edit-intro').value = d.intro;
  sel.value              = d.style;
  $('#edit-impro').value = d.impro;
  _editTaps = [];
  syncDrumFieldsUI();
}
function syncDrumFieldsUI() {
  $('#edit-drums-fields').hidden = !$('#edit-drums-enabled').checked;
  $('#edit-impro-val').textContent = $('#edit-impro').value;
  $('#edit-impro').style.setProperty('--fill', `${$('#edit-impro').value}%`);
}
function readDrumFields() {
  return {
    drums: normalizeDrums({
      enabled: $('#edit-drums-enabled').checked,
      intro:   $('#edit-intro').value,
      impro:   $('#edit-impro').value,
      style:   $('#edit-drum-style').value,
    }),
    bpm: normalizeBpm($('#edit-bpm').value),
  };
}
// Moteur batterie partagé (même AudioContext que le métronome).
const drumPlayer = createDrumPlayer({ getContext: getAudioContext, samples: KIT_SAMPLES });

// Charge le kit en affichant l'avancement sur un bouton. Renvoie false si échec.
async function ensureKit(btn) {
  if (drumPlayer.isLoaded()) return true;
  const label = btn?.textContent;
  try {
    await drumPlayer.loadKit((n, total) => { if (btn) btn.textContent = `Sons ${n}/${total}…`; });
    return true;
  } catch (err) {
    console.error('Kit batterie :', err);
    showToast("Impossible de charger les sons de batterie. Vérifie la connexion (premier chargement).", null, null, 8000, 'toast-danger');
    return false;
  } finally {
    if (btn) btn.textContent = label;
  }
}

// Bouton « Écouter » du dialogue Éditer : essaie le style au tempo saisi, en
// boucle, en relisant les champs à chaque mesure (on peut régler en écoutant).
async function toggleDrumPreview() {
  const btn = $('#edit-drum-preview');
  if (drumPlayer.playing) { stopDrumPreview(); return; }
  stopMetronome();
  if (!(await ensureKit(btn))) return;
  const style = () => $('#edit-drum-style').value;
  drumPlayer.start({
    bpm: normalizeBpm($('#edit-bpm').value) || 100,
    beats: beatsPerBar(style()),
    barSource: (bar) => generateBar(style(), bar, { impro: Number($('#edit-impro').value) })
      .map((e) => ({ ...e, sample: pickSample(e.inst, e.v) })),
  });
  btn.textContent = '⏹ Arrêter';
  btn.setAttribute('aria-pressed', 'true');
}
function stopDrumPreview() {
  if (drumPlayer.playing) drumPlayer.stop();
  const btn = $('#edit-drum-preview');
  if (btn) { btn.textContent = '▶ Écouter'; btn.setAttribute('aria-pressed', 'false'); }
}

// --- Lecture accompagnée (bouton unique : batterie + défilement) ----------
// La batterie donne l'horloge : la position du texte est DÉRIVÉE des mesures
// écoulées sur l'horloge audio (drumPlayer.elapsedBars), jamais d'un compteur
// de frames — le défilement ne peut donc pas dériver par rapport au son.
// Immobile pendant l'intro, puis parcours linéaire de toute la hauteur en
// `songBars` mesures au BPM fixe du morceau. Leader / appareil seul : le
// follower du Mode Pupitre ne passe jamais ici (toggleScroll le coupe) et
// reçoit la position par scrollPct comme pour le défilement classique.
const accomp = { active: false, raf: null, songId: null, intro: 0, songBars: 0, lastPx: 0, singer: false };

function songShape(content) {
  let chords = 0, lines = 0;
  for (const it of parseSong(content)) {
    if (it.type !== 'line') continue;
    lines++;
    for (const seg of it.segments) if (seg.chord) chords++;
  }
  return { chords, lines };
}

function seedFromId(id) {
  let h = 2166136261;
  for (const c of String(id || '')) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

async function startAccompaniment() {
  const song = state.current;
  const drums = normalizeDrums(song.drums);
  const bpm = normalizeBpm(song.bpm);
  if (!bpm) {
    showToast('Tempo inconnu : renseigne le BPM dans « Éditer » (saisie ou tap tempo). Défilement classique en attendant.', null, null, 7000);
    startScroll();
    return;
  }
  stopMetronome();
  stopDrumPreview();
  if (!(await ensureKit($('#btn-scroll')))) { startScroll(); return; }
  // Partie MIDI du morceau (squelette) si elle existe, sinon rythme du style.
  let track = null;
  try { track = await loadDrumTrack(song.id, bpm, beatsPerBar(drums.style)); }
  catch (err) { console.warn('MIDI batterie illisible, rythme du style :', err); }
  if (!state.current || state.current.id !== song.id || state.scrollActive) return; // lecteur changé pendant le chargement

  Object.assign(accomp, {
    active: true, songId: song.id, intro: drums.intro,
    songBars: track ? Math.max(1, track.totalBars - drums.intro) : estimateSongBars(songShape(song.content)),
    lastPx: 0, singer: false,
  });
  const seed = seedFromId(song.id);
  const toSamples = (evs) => evs.map((e) => ({ ...e, sample: pickSample(e.inst, e.v) }));
  const beats = track ? track.beatsPerBar : beatsPerBar(drums.style);
  drumPlayer.start({
    bpm,
    beats,
    barSource: (bar) => {
      const end = track ? track.totalBars : accomp.intro + accomp.songBars;
      if (bar > end) return null;
      if (bar === end) return toSamples(endingBar());
      if (track) return toSamples(improviseBar(track.bars[bar] || [], { bar, beats, impro: drums.impro, introBars: accomp.intro, seed }));
      return toSamples(generateBar(drums.style, bar, { impro: drums.impro, introBars: accomp.intro, seed }));
    },
  });

  state.scrollActive = true;
  $('#lb-play').textContent = '⏸';
  $('#lb-play').setAttribute('aria-pressed', 'true');
  const btn = $('#btn-scroll');
  btn.classList.add('active');
  btn.textContent = '⏸ Batterie';
  btn.setAttribute('aria-pressed', 'true');
  updateAccompUI();

  const content = $('#reader-content');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const loop = () => {
    if (!accomp.active) return;
    if (!drumPlayer.playing || !state.current || state.current.id !== accomp.songId) { stopScroll(); return; }
    const max = Math.max(0, content.scrollHeight - content.clientHeight);
    const target = scrollProgress(drumPlayer.elapsedBars(), accomp.intro, accomp.songBars) * max;
    const d = target - accomp.lastPx;
    // Mouvement relatif (scrollBy) : un coup de doigt du musicien est conservé
    // comme décalage au lieu d'être écrasé. Reduced-motion : paliers de ~2 lignes (C3).
    const minStep = reduced ? Math.max(1, Math.round(state.fontSize * 3)) : 1;
    if (Math.abs(d) >= minStep) {
      const step = Math.trunc(d);
      content.scrollBy(0, step);
      accomp.lastPx += step;
    }
    accomp.raf = requestAnimationFrame(loop);
  };
  accomp.raf = requestAnimationFrame(loop);
}

function stopAccompaniment() {
  accomp.active = false;
  if (accomp.raf) cancelAnimationFrame(accomp.raf);
  accomp.raf = null;
  if (drumPlayer.playing) drumPlayer.stop();
  updateAccompUI();
}

function updateAccompUI() {
  const singer = $('#lb-singer');
  const intro = $('#lb-intro');
  if (singer) singer.hidden = !accomp.active || accomp.singer;
  if (intro) intro.hidden = !accomp.active;
  const val = $('#lb-intro-val');
  if (val) val.textContent = `${accomp.intro} mes.`;
  placeMetroPop(); // la barre vient de changer de taille : la bulle reste sur le tempo
}

// « Le chanteur entre ici » : mesures écoulées arrondies → nouvelle intro,
// appliquée tout de suite (le texte démarre maintenant) et mémorisée.
function singerEntersHere() {
  if (!accomp.active || isFollower()) return;
  accomp.singer = true;
  setAccompIntro(introFromElapsed(drumPlayer.elapsedBars()));
  showToast(`Intro enregistrée : ${accomp.intro} mesure${accomp.intro > 1 ? 's' : ''}. Corrige avec −1 / +1 si besoin.`, null, null, 5000);
}

let _introSaveTimer = null;
function setAccompIntro(n) {
  accomp.intro = introFromElapsed(n);
  updateAccompUI();
  const id = accomp.songId, intro = accomp.intro;
  clearTimeout(_introSaveTimer);
  _introSaveTimer = setTimeout(async () => {
    const song = await db.getSong(id);
    if (!song) return;
    song.drums = { ...normalizeDrums(song.drums), intro };
    await db.updateSong(song);
    if (state.current && state.current.id === id) state.current.drums = song.drums;
    scheduleAutoSync();
  }, 500);
}

// --- Partie MIDI du morceau (option batterie) ------------------------------
// Le fichier brut reste en local (store meta d'IndexedDB, clé drum-midi:<id>,
// quelques dizaines de Ko) : il n'est PAS synchronisé avec le morceau — un
// autre appareil le récupère de son côté (recherche ou import).
const midiKey = (id) => `drum-midi:${id}`;
const _trackCache = new Map(); // songId → { bpm, at, track }

async function loadDrumTrack(songId, bpm, beatsHint) {
  const rec = await db.getMeta(midiKey(songId));
  if (!rec || !rec.bytes) return null;
  const c = _trackCache.get(songId);
  if (c && c.bpm === bpm && c.at === rec.at) return c.track;
  const track = buildDrumTrack(parseMidi(rec.bytes), { bpm, beatsPerBar: beatsHint });
  _trackCache.set(songId, { bpm, at: rec.at, track });
  return track;
}

function renderMidiStatus(rec, track) {
  const src = rec && (rec.source === 'import' ? 'fichier importé' : 'MIDI-Search');
  $('#drum-midi-status').textContent = rec
    ? `Partie MIDI : ${rec.matched || 'sans titre'} (${src}${track ? `, ${track.totalBars} mesures` : ''}).`
    : 'Partie MIDI : aucune. Rythme généré selon le style.';
  $('#drum-midi-remove').hidden = !rec;
}

// Tempo venu d'un service en ligne : nom et lien vers la fiche (GetSongBPM :
// exigé par la licence CC BY 4.0).
function showBpmSource(gsb) {
  const el = $('#edit-bpm-source');
  if (!el || state.editingSongId == null) return;
  el.hidden = !gsb;
  if (gsb) { const a = el.querySelector('a'); a.href = gsb.uri; a.textContent = gsb.source; }
}

// GetSongBPM si une clé est renseignée, sinon (ou s'il ne trouve rien) ReccoBeats, sans clé.
async function lookupOnlineBpm(title, artist, signal) {
  const gsb = GETSONGBPM_API_KEY ? await fetchSongBpm(title, artist, { apiKey: GETSONGBPM_API_KEY, signal }) : null;
  return gsb || fetchReccoBpm(title, artist, { signal });
}

async function refreshMidiStatus(songId) {
  const rec = await db.getMeta(midiKey(songId));
  if (state.editingSongId === songId) renderMidiStatus(rec || null);
  return rec || null;
}

// Procédure complète avec barre de progression : MIDI (recherche ou import),
// téléchargement, calage du tempo, chargement des sons.
const proc = { ctrl: null, timer: null };
const PROC_PHASES = {
  search:   [0, 70, 'Recherche du MIDI'],
  download: [70, 80, 'Téléchargement du MIDI'],
  bpm:      [80, 90, 'Calage du tempo'],
  sounds:   [90, 100, 'Chargement des sons'],
};
function procUI(on) {
  $('#drum-proc').hidden = !on;
  $('#drum-midi-search').disabled = on;
  $('#drum-midi-import').disabled = on;
}
function procPhase(name) {
  const [a, b, label] = PROC_PHASES[name];
  clearInterval(proc.timer);
  const bar = $('#drum-proc-bar'), lab = $('#drum-proc-label');
  const t0 = performance.now();
  bar.value = a;
  lab.textContent = `${label}…`;
  // Durée inconnue (la recherche prend 51 à 78 s, mesuré) : la barre s'approche
  // de la borne de la phase sans jamais l'atteindre, et affiche le temps écoulé.
  const tau = name === 'search' ? 30000 : 1500;
  proc.timer = setInterval(() => {
    const ms = performance.now() - t0;
    bar.value = a + (b - a) * 0.95 * (1 - Math.exp(-ms / tau));
    if (name === 'search') lab.textContent = `${label}… ${Math.round(ms / 1000)} s (compter environ 1 min)`;
  }, 250);
}

async function runDrumProcedure({ file = null } = {}) {
  const songId = state.editingSongId;
  if (!songId || proc.ctrl) return;
  const title = $('#edit-title').value.trim();
  const artist = $('#edit-artist').value.trim();
  const style = $('#edit-drum-style').value; // lu tout de suite : le dialogue peut être fermé pendant la recherche
  if (!file && !title) { showToast('Renseigne le titre (et l’artiste) pour chercher le MIDI.', null, null, 5000); return; }
  proc.ctrl = new AbortController();
  procUI(true);
  const open = () => state.editingSongId === songId && $('#edit-dialog').open;
  // Tempo en ligne en parallèle de la recherche MIDI (réponse en 1 à 2 s).
  const gsbPromise = !title ? Promise.resolve(null) : lookupOnlineBpm(title, artist, proc.ctrl.signal).catch(() => null);
  const saveBpm = async (bpm) => {
    if (open()) { $('#edit-bpm').value = bpm; return; }
    const song = await db.getSong(songId);
    if (song) { song.bpm = bpm; await db.updateSong(song); rememberBpm(songId, bpm); scheduleAutoSync(); }
  };
  const typedBpm = async () => open() ? normalizeBpm($('#edit-bpm').value) : normalizeBpm((await db.getSong(songId))?.bpm);
  try {
    let bytes, matched, source;
    if (file) {
      procPhase('download');
      bytes = await file.arrayBuffer();
      matched = file.name.replace(/\.midi?$/i, '');
      source = 'import';
    } else {
      const r = await findMidi(title, artist, { signal: proc.ctrl.signal, onPhase: procPhase });
      bytes = r.bytes; matched = r.matched || r.name; source = 'midi-search';
    }

    procPhase('bpm');
    // Point de départ du calage : tempo saisi, sinon tempo en ligne (juste à
    // une octave près) ; l'estimation sur les frappes du MIDI affine autour (±6 %).
    const gsb = await gsbPromise;
    const typed = await typedBpm();
    const hint = typed || (gsb && normalizeBpm(gsb.bpm));
    if (!typed && gsb) showBpmSource(gsb);
    const m = parseMidi(bytes);
    const track = buildDrumTrack(m, { bpm: hint, bpmOctaveFree: !typed, beatsPerBar: beatsPerBar(style) });
    // Tempo : fichier re-généré → estimé sur les frappes ; MIDI réel → tempo écrit.
    let found = track.fake ? Math.round(track.bpm) : (m.tempos[0] ? Math.round(60e6 / m.tempos[0].uspq) : null);
    found = normalizeBpm(found);
    const rec = { bytes, matched, source, at: Date.now() };
    await db.setMeta(midiKey(songId), rec);
    _trackCache.delete(songId);
    let tempoMsg = '';
    if (found && (!typed || (track.fake && found !== typed))) {
      tempoMsg = typed ? ` Tempo calé sur le MIDI : ${found} (au lieu de ${typed}).`
        : gsb ? ` Tempo : ${found} (${gsb.source} ${gsb.bpm}, calé sur le MIDI).` : ` Tempo : ${found}.`;
      await saveBpm(found);
    } else if (!typed && hint) await saveBpm(hint);
    if (state.editingSongId === songId) renderMidiStatus(rec, track);

    procPhase('sounds');
    await ensureKit(null);
    $('#drum-proc-bar').value = 100;
    showToast(`MIDI prêt : ${matched}, ${track.totalBars} mesures.${tempoMsg}`, null, null, 7000);
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.error('Procédure MIDI :', err);
      // Pas de MIDI, mais le service en ligne a peut-être le tempo : on le garde (rythme du style).
      const gsb = await gsbPromise;
      let extra = '';
      if (gsb && !(await typedBpm())) { await saveBpm(gsb.bpm); showBpmSource(gsb); extra = ` Tempo ${gsb.source} : ${gsb.bpm} (il tombe parfois au double : vérifie au tap, corrige avec ÷2).`; }
      showToast(`${err.message}. Tu peux importer un fichier .mid à la place.${extra}`, null, null, 9000, 'toast-danger');
    }
  } finally {
    clearInterval(proc.timer);
    proc.ctrl = null;
    procUI(false);
  }
}

async function removeDrumMidi() {
  const songId = state.editingSongId;
  if (!songId) return;
  await db.delMeta(midiKey(songId));
  _trackCache.delete(songId);
  renderMidiStatus(null);
}

// Tempo en ligne souvent au double (ReccoBeats : Wonderwall 174 au lieu de 87) ;
// sans MIDI pour recaler l'octave, on corrige d'un clic. Hors bornes 40-240 : inchangé.
function scaleEditBpm(factor) {
  const bpm = normalizeBpm($('#edit-bpm').value);
  if (!bpm) return;
  const next = normalizeBpm(Math.round(bpm * factor));
  if (next && next >= 40 && next <= 240) $('#edit-bpm').value = next;
}

function editTap() {
  _editTaps.push(performance.now());
  _editTaps = _editTaps.slice(-9);
  const bpm = bpmFromTaps(_editTaps);
  if (bpm) $('#edit-bpm').value = bpm;
}

// Sauvegarde les modifications
async function saveEdit(e) {
  e.preventDefault();
  const title   = $('#edit-title').value.trim();
  const artist  = $('#edit-artist').value.trim();
  const tags    = $('#edit-tags').value.split(',').map((t) => t.trim()).filter(Boolean);
  const content = $('#edit-content').value;
  if (!title || !content.trim()) return;

  const song = await db.getSong(state.editingSongId);
  if (!song) return;

  song.title   = title;
  song.artist  = artist;
  song.tags    = tags;
  song.content = content;
  const { drums, bpm } = readDrumFields();
  song.drums   = drums;
  // Un champ BPM vidé n'efface pas un tempo déjà connu (celui du métronome).
  if (bpm) song.bpm = bpm;

  // Harden (critique P1) — même raison que saveImport : sur échec, on garde le
  // dialogue et le texte édité plutôt que de fermer sur une modification perdue.
  try {
    await db.updateSong(song);
  } catch (err) {
    console.error('Édition impossible:', err);
    showToast("Enregistrement impossible — le stockage du navigateur a refusé. Tes modifications sont conservées.", null, null, 12000, 'toast-danger');
    return;
  }
  closeDialog($('#edit-dialog'));

  state.songs = await db.getAllSongs();

  // Si on est dans le lecteur, re-render le morceau courant
  if (state.current && state.current.id === state.editingSongId) {
    state.current = song;
    if (normalizeBpm(song.bpm)) setMetroBPM(song.bpm); // tempo saisi dans Éditer → métronome
    setReaderTitleText(song);
    applyTranspose(); // tonalité de la barre et pupitres compris : ils restaient sur l'ancienne grille
  }
  renderLibrary({ animate: false });
  scheduleAutoSync();
  state.editingSongId = null;
}

// Supprime le morceau en cours d'édition
// C6 (M7 audit) : l'impact sur les setlists est annoncé AVANT confirmation, et
// les références (songIds + overrides) sont purgées après — plus d'orphelins
// silencieusement masqués par playableIds().
async function deleteSongFromEdit() {
  if (!state.editingSongId) return;
  const id = state.editingSongId;
  const allSetlists = await db.getAllSetlists();
  const affected = allSetlists.filter((sl) => (sl.songIds || []).includes(id));
  const msg = affected.length
    ? `Supprimer ce morceau définitivement ? Il sera aussi retiré de ${affected.length} setlist${affected.length > 1 ? 's' : ''}.`
    : 'Supprimer ce morceau définitivement ?';
  const ok = confirm(msg);
  if (!ok) return;
  await db.deleteSong(id);
  for (const sl of affected) {
    sl.songIds = sl.songIds.filter((sid) => sid !== id);
    if (sl.overrides) delete sl.overrides[id];
    await db.updateSetlist(sl);
  }
  state.setlists = await db.getAllSetlists();
  closeDialog($('#edit-dialog'));
  state.songs = await db.getAllSongs();
  state.editingSongId = null;

  // Si on était dans le lecteur sur ce morceau → retour bibliothèque.
  // Fermeture TECHNIQUE : pas de rideau de clôture même si on se trouve sur le
  // dernier titre d'une setlist en concert (on vient d'éditer, pas de finir).
  if (state.current) {
    closeReader({ ceremony: false });
  }
  renderLibrary({ animate: false });
  scheduleAutoSync();
}

// ============================================================
// DIAGRAMMES D'ACCORDS GUITARE (SVG inline)
// ============================================================

// Génère un SVG de manche de guitare (5 frettes × 6 cordes)
function buildChordSVG(name, data) {
  const W = 64, H = 90;
  const PL = 10, PT = 22, PR = 6, PB = 6; // padding
  const cols = 6;   // cordes
  const rows = 5;   // frettes affichées

  const frets = data.frets; // -1 = ×, 0 = ○, n = frette n
  const validFrets = frets.filter((f) => f > 0);

  // Fenêtre de frettes à afficher (base 1, commence là où les doigts sont)
  let startFret = 1;
  if (validFrets.length > 0) {
    const minF = Math.min(...validFrets);
    // Depuis le sillet tant que tout y tient ; sinon on part du premier doigt.
    startFret = Math.max(...validFrets) <= rows ? 1 : minF;
  }

  const cw = (W - PL - PR) / (cols - 1); // espacement inter-cordes
  const rh = (H - PT - PB) / rows;       // hauteur d'une frette

  const cx = (col) => PL + col * cw;
  const cy = (row) => PT + row * rh;

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="chord-svg" title="${name}">`;

  // Nom de l'accord
  svg += `<text x="${W/2}" y="9" text-anchor="middle" class="chord-svg-name">${escapeHTML(name)}</text>`;

  // Sillet (frette 0) — double trait si on démarre à 1
  if (startFret === 1) {
    svg += `<rect x="${PL-1}" y="${PT-4}" width="${W-PL-PR+2}" height="4" rx="1" class="chord-svg-nut"/>`;
  } else {
    // Indicateur de position (numéro de frette)
    svg += `<text x="${W-2}" y="${PT - 4}" text-anchor="end" class="chord-svg-fret-num">${startFret}fr</text>`;
  }

  // Lignes de frettes
  for (let r = 0; r <= rows; r++) {
    const y = cy(r);
    svg += `<line x1="${PL}" y1="${y}" x2="${W-PR}" y2="${y}" class="chord-svg-fret"/>`;
  }

  // Lignes de cordes
  for (let c = 0; c < cols; c++) {
    const x = cx(c);
    svg += `<line x1="${x}" y1="${PT}" x2="${x}" y2="${PT + rows * rh}" class="chord-svg-string"/>`;
  }

  // Barré (si présent)
  const span = barreSpan(data);
  if (span) {
    const y = cy(data.barre - startFret) + rh / 2;
    const [x1, x2] = span.map(cx);
    svg += `<rect x="${x1}" y="${y - 5}" width="${x2 - x1}" height="10" rx="5" class="chord-svg-barre"/>`;
  }

  // Points (doigts) et symboles corde vide / étouffée
  for (let c = 0; c < cols; c++) {
    const f = frets[c];
    const x = cx(c); // corde 0 = mi grave, à gauche (convention des diagrammes)
    if (f === -1) {
      // Corde étouffée ×
      svg += `<text x="${x}" y="${PT - 6}" text-anchor="middle" class="chord-svg-mute">×</text>`;
    } else if (f === 0) {
      // Corde à vide ○
      svg += `<circle cx="${x}" cy="${PT - 7}" r="4" class="chord-svg-open"/>`;
    } else {
      // Doigt sur une frette
      const row = f - startFret;
      if (row >= 0 && row < rows) {
        const y = cy(row) + rh / 2;
        svg += `<circle cx="${x}" cy="${y}" r="6" class="chord-svg-dot"/>`;
      }
    }
  }

  svg += `</svg>`;
  return svg;
}

// Collecte les accords distincts du morceau courant (dans l'ordre d'apparition)
function getDistinctChords() {
  if (!state.current) return [];
  const items = parseSong(state.current.content);
  const seen  = new Set();
  const out   = [];

  for (const item of items) {
    if (item.type !== 'line') continue;
    for (const seg of item.segments) {
      if (!seg.chord) continue;
      // Transpose selon l'état courant (transpose manuel − capo)
      const eff = effSemitones();
      const chord = eff ? transposeChord(seg.chord, eff) : seg.chord;
      // Extrait la racine + qualité (sans basse /X)
      const root  = chord.split('/')[0];
      if (!seen.has(root) && isChord(root)) {
        seen.add(root);
        out.push(root);
      }
    }
  }
  return out;
}

// Une case de diagramme (bande du bas et colonne du Conducteur)
function chordDiagramItem(chord) {
  const data = findChord(chord);
  const wrap = document.createElement('div');
  wrap.className = 'chord-diagram-item';
  wrap.innerHTML = data
    ? buildChordSVG(chord, data)
    : `<div class="chord-diagram-unknown">${escapeHTML(chord)}</div>`; // inconnu : juste le nom
  return wrap;
}

// Affiche ou cache la bande de diagrammes
function renderChordDiagrams() {
  const bar = $('#chord-diagrams-bar');
  if (!bar) return;

  // D (audit) : sortie animée (miroir de fadeUp) quand la bande était visible.
  if (!state.showDiagrams) {
    if (!bar.hidden) dismissEl(bar, () => { bar.hidden = true; });
    return;
  }

  const chords = getDistinctChords();
  if (!chords.length) {
    if (!bar.hidden) dismissEl(bar, () => { bar.hidden = true; });
    return;
  }

  cancelDismiss(bar); // annule une fermeture en vol si re-affichée vite (retoggle)
  bar.innerHTML = '';
  for (const chord of chords) {
    bar.appendChild(chordDiagramItem(chord));
  }
  bar.hidden = false;
}

// Popover : tap sur un accord dans le texte → mini-diagramme flottant.
// (inspiré de Songbook/LinkeSOFT — voir un doigté sans activer toute la bande)
let _chordPopupEl = null;
function showChordPopup(chordName, anchorEl) {
  // Remplacement immédiat d'un popover déjà affiché (tap sur un AUTRE accord) :
  // ce n'est pas une fermeture perçue par l'utilisateur, pas besoin de sortie
  // animée ici — hideChordPopup() (animée) reste le chemin du toggle/clic-ailleurs.
  if (_chordPopupEl) { _chordPopupEl.remove(); _chordPopupEl = null; }
  const root = chordName.split('/')[0];
  const data = findChord(root);
  const pop = document.createElement('div');
  pop.className = 'chord-popup';
  pop.innerHTML = data
    ? buildChordSVG(root, data)
    : `<div class="chord-diagram-unknown">${escapeHTML(root)}</div>`;
  document.body.appendChild(pop);

  // Positionne au-dessus de l'accord, recentré et borné à l'écran.
  const r = anchorEl.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let left = r.left + r.width / 2 - pw / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - pw - 8));
  let top = r.top - ph - 8;
  if (top < 8) top = r.bottom + 8; // bascule en dessous si pas de place au-dessus
  pop.style.left = left + 'px';
  pop.style.top  = top + 'px';
  _chordPopupEl = pop;
}
function hideChordPopup() {
  if (!_chordPopupEl) return;
  const el = _chordPopupEl;
  _chordPopupEl = null;
  dismissEl(el, () => el.remove()); // D (audit) : sortie animée (miroir de panelIn)
}

// ============================================================
// SYNCHRO — orchestration (Fichier local PC + Google Drive mobile)
// ============================================================
let _autoSyncTimer = null;
let _periodicSync  = null;

// P7 — santé de la synchro : on distingue « fichier lié » (permission) de
// « synchro qui marche » (succès réel). lastOk est persisté pour afficher
// « dernière synchro : il y a X » même après un rechargement.
const _syncHealth = {
  lastOk: (() => { try { return localStorage.getItem('musedesk:lastSyncOk') || null; } catch { return null; } })(),
  lastError: null,
};
function markSyncOk() {
  _syncHealth.lastOk = new Date().toISOString();
  _syncHealth.lastError = null;
  try { localStorage.setItem('musedesk:lastSyncOk', _syncHealth.lastOk); } catch { /* quota/private mode */ }
  refreshSyncStatusIfOpen();
}
// Le navigateur nomme ses erreurs de fichier et de réseau en anglais.
function syncErrorText(err) {
  if (err?.name === 'NotFoundError') return 'le fichier a été déplacé ou supprimé.';
  if (err?.name === 'NotAllowedError') return "l'accès au fichier a été refusé.";
  if (err?.name === 'QuotaExceededError') return "il n'y a plus assez de place pour l'enregistrer.";
  if (err instanceof TypeError && /fetch|network|load failed/i.test(err.message)) return "le réseau n'a pas répondu.";
  if (err instanceof DOMException || !err?.message) return 'le fichier est occupé ou illisible.';
  return err.message;
}
function markSyncError(err) {
  _syncHealth.lastError = syncErrorText(err);
  refreshSyncStatusIfOpen();
}
// Ne rafraîchit l'UI Réglages que si le dialogue est ouvert (évite le travail DOM inutile).
function refreshSyncStatusIfOpen() {
  if ($('#settings-dialog')?.open) updateSettingsUI();
}

// Choix du provider au démarrage + reconnexion automatique.
async function initSyncProviders() {
  // 1) Fichier local (PC) — prioritaire s'il a déjà été lié une fois.
  if (LocalFolderProvider.isSupported() && await LocalFolderProvider.hasSavedHandle()) {
    const fs = new LocalFolderProvider();
    initSync(fs);
    const perm = await fs.reconnect();
    if (perm === 'granted') {
      await autoSyncNow();      // synchro immédiate au boot
      startPeriodicSync();
    }
    // si 'prompt' → l'UI Réglages propose "Reconnecter" (1 clic, geste requis)
    updateSettingsUI();
    return;
  }

  // 2) Google Drive (mobile / fallback) si un Client ID est configuré.
  if (GOOGLE_CLIENT_ID) {
    const drive = new GoogleDriveProvider({ clientId: GOOGLE_CLIENT_ID });
    initSync(drive);
    const ok = await drive.reconnectSilently();
    if (ok) {
      await autoSyncNow();
      startPeriodicSync();
    }
    updateSettingsUI();
    return;
  }

  // 3) Rien de configuré → app 100% locale.
  updateSettingsUI();
}

// Synchro immédiate (silencieuse) + rafraîchit la vue visible.
// Relit la base et rafraîchit la vue affichée, sans perturber le Lecteur. Après un échec
// aussi : ce que la copie a lu est déjà enregistré quand son écriture échoue.
async function reloadAfterSync() {
  state.songs    = await db.getAllSongs();
  state.setlists = await db.getAllSetlists();
  if (!viewSetlist.hidden) { renderSetlistSidebar(); renderSetlistDetail({ animate: false }); }
  else if (!viewLibrary.hidden) renderLibrary({ animate: false });
}

async function autoSyncNow() {
  if (!isSyncEnabled()) return null;
  try {
    const provider = getProvider();
    if (provider?.isAuthenticated && !(await provider.isAuthenticated())) return null;
    const res = await syncNow().finally(reloadAfterSync);
    if (res?.ok) markSyncOk(); // après la relecture : les Réglages comptent les morceaux reçus
    return res;
  } catch (e) {
    // P7 — plus de silence total : on mémorise l'échec pour l'exposer dans Réglages
    // (le statut ne doit pas rester « ✅ synchro auto » si ça échoue en boucle).
    markSyncError(e);
    return null; // on réessaiera à la prochaine modif / au prochain intervalle
  }
}

// Débounce : après une modif, on pousse au bout de quelques secondes.
function scheduleAutoSync() {
  if (!isSyncEnabled()) return;
  clearTimeout(_autoSyncTimer);
  _autoSyncTimer = setTimeout(autoSyncNow, 2500);
}

// Filet de fond : récupère les modifs venues des autres appareils.
function startPeriodicSync() {
  if (_periodicSync) return;
  _periodicSync = setInterval(autoSyncNow, 3 * 60 * 1000);
}

// Met à jour le dialogue Réglages selon le stockage actif.
async function updateSettingsUI() {
  $('#settings-count').textContent = `${countOf(state.songs.length, 'morceau', 'morceaux')} et ${countOf(state.setlists.length, 'setlist')}`;
  const setState = (id, text, on = false) => {
    if ($(id).textContent !== text) $(id).textContent = text; // sinon le lecteur d'écran le relit
    $(id).classList.toggle('on', on);
  };
  const provider = getProvider();
  const isFs     = provider instanceof LocalFolderProvider;
  // Le statut dit la dernière copie RÉUSSIE, pas seulement l'autorisation (P7).
  const health = _syncHealth.lastError ? ['Dernière copie en échec', false]
    : [_syncHealth.lastOk ? `À jour ${formatRelativeDate(_syncHealth.lastOk)}` : 'Active', true];

  // ---- Copie automatique dans un fichier ----
  const canLink = LocalFolderProvider.isSupported();
  $('#settings-fs-section').hidden = !canLink;
  if (canLink) {
    const linked = isFs && await provider.isAuthenticated();
    const asleep = !linked && isFs && await LocalFolderProvider.hasSavedHandle();
    setState('#settings-fs-status', ...(linked ? health : asleep ? ['Autorisation à renouveler'] : ['Pas encore réglée']));
    // Fichier déplacé ou supprimé : on peut en choisir un autre sans tout arrêter.
    $('#settings-fs-link').hidden      = asleep || (linked && !_syncHealth.lastError);
    $('#settings-fs-open').hidden      = $('#settings-fs-link').hidden;
    $('#settings-fs-reconnect').hidden = !asleep;
    $('#settings-fs-unlink').hidden    = !linked && !asleep;
  }

  // ---- Google Drive ----
  $('#settings-drive-section').hidden = !GOOGLE_CLIENT_ID;
  if (GOOGLE_CLIENT_ID) {
    const authed = provider instanceof GoogleDriveProvider && await provider.isAuthenticated();
    setState('#settings-drive-status', ...(authed ? health : ['Déconnecté']));
    $('#settings-btn-connect').hidden    = authed;
    $('#settings-btn-sync').hidden       = !authed;
    $('#settings-btn-disconnect').hidden = !authed;
  }

  if (_syncHealth.lastError) showSettingsError(`La copie automatique a échoué : ${_syncHealth.lastError}`);
  else if ($('#settings-sync-result').classList.contains('error')) setDialogStatus('#settings-sync-result', '');
}

// C10 : les erreurs de copie automatique s'affichent dans le dialogue, pas dans un alert().
function showSettingsError(msg) { setDialogStatus('#settings-sync-result', msg, 'error'); }

// ============================================================
// CÂBLAGE GLOBAL DES ÉVÉNEMENTS
// ============================================================
function bindAllEvents() {
  // Craft fix #2 (gate round 2, risque device) — sur iOS Safari, l'état
  // :active n'est PAS appliqué au toucher tant que l'élément ou un de ses
  // ancêtres ne porte pas d'écouteur tactile. Or le seul touchstart du projet
  // est sur readerContent, alors que les gestes tactiles signature (« le
  // poinçon » sur .btn/.mini, cf. styles.css) vivent dans la toolbar, en
  // dehors. Sans ceci, le retour au contact ne se joue pas sur l'iPad — la
  // cible principale en pupitre. Écouteur vide et passif sur le body : il ne
  // fait rien, sa seule existence débloque :active pour tous les descendants.
  document.body.addEventListener('touchstart', () => {}, { passive: true });

  // ---- Bibliothèque ----
  $('#btn-import').addEventListener('click', openImportDialog);
  $('#import-form').addEventListener('submit', saveImport);
  $('#imp-cancel').addEventListener('click', () => closeDialog($('#import-dialog')));
  $('#imp-pdf-btn').addEventListener('click', () => $('#imp-pdf-input').click());
  $('#imp-pdf-input').addEventListener('change', handlePdfPick);
  $('#imp-content').addEventListener('input', () => {
    clearTimeout(_composing);
    _composing = setTimeout(() => { _composing = 0; composePreview({ typing: true }); }, 60);
  });
  // Une ligne longue fait aussi défiler la grille de côté : la page n'a pas à bouger.
  $('#imp-content').addEventListener('scroll', (e) => {
    if (e.target.scrollTop === _sheetTop) return;
    _sheetTop = e.target.scrollTop;
    followSheet();
  }, { passive: true });

  $('#lib-search').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    reselect();
  });

  $('#lib-sort').addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    reselect();
  });

  // Nav sidebar (les tags sont reconstruits à chaque rendu : un seul écouteur)
  $('#lib-sidebar').addEventListener('click', (e) => {
    const filter = e.target.closest('[data-filter]')?.dataset.filter;
    if (!filter) return;
    if (filter === 'all') state.keyFilter = ''; // « Tous les morceaux » les montre vraiment tous
    // Un tag se retire comme une tonalité, en le retouchant. La tonalité, elle, reste.
    setFilter(filter === state.filter && filter.startsWith('tag:') ? 'all' : filter);
    $('.grid-scroll').scrollTop = 0;
  });
  $('#lib-key').addEventListener('click', () => { pickKey(state.keyFilter); $('#lib-title').focus(); });
  $('#lib-view').addEventListener('click', (e) => {
    const view = e.target.closest('button')?.dataset.view;
    if (!view || view === state.libView) return;
    state.libView = view;
    try { localStorage.setItem('musedesk:libView', view); } catch { /* quota/private mode */ }
    reselect({ animate: true });
  });
  $('#song-grid').addEventListener('click', onGridClick);
  $('#alpha-bar').addEventListener('click', onAlphaClick);

  // ---- Lecteur ----
  $('#btn-back').addEventListener('click', () => {
    // afterView (itér.6, item 3) : passé en callback plutôt qu'appelé après
    // closeReader() — la clôture de fin de set (rideau) est asynchrone, un
    // simple enchaînement synchrone re-basculerait sur la setlist AVANT que
    // le voile ait fini de couvrir l'écran.
    closeReader({ afterView: () => {
      if (state.currentSetlistId) {
        // On RESTE dans la setlist courante (pas de reset) : sinon renderSetlistDetail,
        // rappelé ensuite par un reorder/retrait ↑↓✕, verrait currentSetlistId=null et
        // afficherait « Aucune setlist » alors que la donnée est intacte (régression
        // trouvée à l'itér.2 boucle Atelier). concertMode (remis à false par
        // closeReader) protège de tout faux « mode concert » ; le surlignage sidebar
        // reste cohérent avec la setlist qu'on vient de jouer.
        openSetlistView();
      }
    } });
  });

  $('#btn-font-dec').addEventListener('click', () => changeFont(-2));
  $('#btn-font-inc').addEventListener('click', () => changeFont(+2));

  $('#btn-scroll').addEventListener('click', toggleScroll);
  $('#lb-play').addEventListener('click', toggleScroll);
  $('#lb-singer')?.addEventListener('click', singerEntersHere);
  $('#lb-intro-dec')?.addEventListener('click', () => setAccompIntro(accomp.intro - 1));
  $('#lb-intro-inc')?.addEventListener('click', () => setAccompIntro(accomp.intro + 1));

  // Vitesse scroll (panneau + live bar + boutons ± partagent la même valeur — C7)
  $('#speed-slider').addEventListener('input', (e) => setScrollSpeed(Number(e.target.value)));
  $('#lb-speed').addEventListener('input', (e) => setScrollSpeed(Number(e.target.value)));
  // C7 (M14 audit) : pas ±1 au clic, plus précis qu'un slider en jouant (pattern .metro-step)
  $('#lb-speed-dec')?.addEventListener('click', () => setScrollSpeed(state.scrollSpeed - 1));
  $('#lb-speed-inc')?.addEventListener('click', () => setScrollSpeed(state.scrollSpeed + 1));

  // Taille via slider panneau
  $('#font-slider').addEventListener('input', (e) => {
    state.fontSize = Number(e.target.value);
    applyFontSize();
  });

  // ---- Interactions tactiles / clic sur le contenu du lecteur ----
  // (#reader-content est stable ; renderSong recrée son innerHTML, donc on
  //  délègue ici plutôt que de re-binder à chaque rendu.)
  const readerContent = $('#reader-content');

  // Bords de l'écran = page précédente / suivante. Les chevrons (.tap) sont posés
  // PAR-DESSUS la grille sans capter le doigt : ils restent en place quand le texte
  // défile, et un glissement parti du bord continue de faire défiler. C'est donc la
  // position du clic qui compte, mesurée sur les chevrons eux-mêmes.
  const taps = ['l', 'r'].map((side) => document.querySelector(`.reader-body > .tap.${side}`));
  const tapAt = (x, y) => (isFollower() ? null : taps.find((tap) => {
    const r = tap.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }) || null);
  // Au bord, seul un appui SUR les lettres de l'accord ouvre son diagramme : le bloc
  // .chord s'étend sur toute la syllabe, il volerait les appuis de changement de page.
  const isOnChordText = (chordEl, x, y) => {
    const range = document.createRange();
    range.selectNodeContents(chordEl);
    const r = range.getBoundingClientRect();
    return x >= r.left - 6 && x <= r.right + 6 && y >= r.top - 4 && y <= r.bottom + 4;
  };
  const lightTap = (e) => {
    const tap = e ? tapAt(e.clientX, e.clientY) : null;
    taps.forEach((t) => t.classList.toggle('hot', t === tap));
    readerContent.classList.toggle('on-tap', !!tap);
  };
  readerContent.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') lightTap(e); }, { passive: true });
  // À la souris, relâcher une sélection de texte au bord n'est pas un appui.
  let mousePress = null;
  readerContent.addEventListener('pointerdown', (e) => {
    mousePress = e.pointerType === 'mouse' ? { x: e.clientX, y: e.clientY } : null;
    lightTap(e);
  }, { passive: true });
  readerContent.addEventListener('pointerup', (e) => { if (e.pointerType !== 'mouse') lightTap(null); }, { passive: true });
  readerContent.addEventListener('pointercancel', () => lightTap(null), { passive: true });
  readerContent.addEventListener('pointerleave', () => lightTap(null), { passive: true });

  readerContent.addEventListener('click', (e) => {
    if (mousePress && Math.hypot(e.clientX - mousePress.x, e.clientY - mousePress.y) > 10) return;
    const chordEl = e.target.closest('.chord');
    const tap = tapAt(e.clientX, e.clientY);
    if (tap && !(chordEl && chordEl.textContent.trim() && isOnChordText(chordEl, e.clientX, e.clientY))) {
      hideChordPopup();
      const forward = tap.classList.contains('r');
      if (state.concertMode) { if (forward) concertNext(); else concertPrev(); }
      else if (forward) nextPage();
      else prevPage();
      return;
    }
    if (chordEl && chordEl.textContent.trim()) {
      // Tap sur un accord → diagramme flottant (toggle).
      if (_chordPopupEl && _chordPopupEl.dataset.for === chordEl.textContent) {
        hideChordPopup();
      } else {
        showChordPopup(chordEl.textContent.trim(), chordEl);
        if (_chordPopupEl) _chordPopupEl.dataset.for = chordEl.textContent;
      }
    }
  });

  // Ferme le popover d'accord à tout clic ailleurs / scroll / changement de morceau.
  document.addEventListener('click', (e) => {
    if (_chordPopupEl && !e.target.closest('.chord') && !e.target.closest('.chord-popup')) {
      hideChordPopup();
    }
  });
  readerContent.addEventListener('scroll', hideChordPopup, { passive: true });
  readerContent.addEventListener('scroll', pushLiveStateThrottled, { passive: true });
  readerContent.addEventListener('scroll', updateEndOfSetAffordance, { passive: true }); // item 4 (itér.6)

  // Item 5 (Éclat B) : repli du rail de progression — UNIQUEMENT si l'API
  // scroll-driven native n'est pas supportée (sinon zéro listener, tout en CSS).
  let supportsScrollTimeline = true;
  try { supportsScrollTimeline = CSS.supports('timeline-scope', '--page'); }
  catch { supportsScrollTimeline = false; }
  if (!supportsScrollTimeline) {
    document.documentElement.classList.add('no-scroll-timeline');
    readerContent.addEventListener('scroll', () => {
      readerContent.parentElement.style.setProperty('--scroll-pct', readerProgress(readerContent).toFixed(3));
    }, { passive: true });
  }

  // Item 7 (Éclat B) : balayage de lumière one-shot sur les boutons "plaque
  // pressée" (.btn-primary/.play-btn/.play), à l'ACTIVATION (clic), jamais au
  // survol. Délégation globale plutôt qu'un handler par bouton : plusieurs
  // instances existent (statiques ET générées dynamiquement, ex. dialogues) —
  // diff minimal, couvre tout sans re-binder à chaque rendu.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-primary, .play-btn, .play');
    if (!btn) return;
    // Anti-empilement : un re-clic rapide relance depuis 0 plutôt que d'empiler.
    btn.classList.remove('sweep-once');
    void btn.offsetWidth; // force reflow
    btn.classList.add('sweep-once');
  });
  // Nettoyage des classes d'animation one-shot (items 6 & 7) une fois jouées —
  // évite qu'elles s'accumulent silencieusement dans le DOM.
  document.addEventListener('animationend', (e) => {
    if (e.animationName === 'lightSweep') e.target.classList.remove('sweep-once');
    if (e.animationName === 'favStamp')   e.target.classList.remove('fav-stamp');
    if (e.animationName === 'letterFound') e.target.classList.remove('found');
  });
  // Ouvrir un morceau cache la liste et annule l'animation : sans ceci, la lettre se
  // rallumait à chaque retour.
  document.addEventListener('animationcancel', (e) => {
    if (e.animationName === 'letterFound') e.target.classList.remove('found');
  });

  // Item 2 (Éclat A) : deboss réactif au pointeur — --mx/--my réorientent le
  // relief gravé de .card (et le chanfrein de l'item 3, même
  // source) comme si la lampe d'atelier suivait la souris. UN SEUL listener
  // pointermove délégué sur document, throttlé par requestAnimationFrame :
  // au plus un getBoundingClientRect() par frame, et seulement sur l'élément
  // actuellement survolé (pas un listener par carte, pas de boucle rAF qui
  // tourne au repos — le rAF n'est planifié que si le pointeur BOUGE réellement).
  // Gate pointer:fine + reduced-motion, miroir du @media (pointer: fine) en
  // CSS : coût nul sur tablette de scène, effet neutralisé si l'utilisateur
  // demande moins de mouvement (--mx/--my restent alors à 50/50, cf. valeur
  // par défaut posée sur .card dans styles.css).
  const debossPointerFine = window.matchMedia('(pointer: fine)').matches;
  const debossReduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (debossPointerFine && !debossReduceMotion) {
    let debossPending = false;
    let debossX = 0, debossY = 0, debossTarget = null;

    const updateDeboss = () => {
      debossPending = false;
      if (!debossTarget) return;
      const r = debossTarget.getBoundingClientRect();
      let mx = (debossX - r.left) / r.width * 100;
      let my = (debossY - r.top) / r.height * 100;
      mx = Math.max(0, Math.min(100, mx));
      my = Math.max(0, Math.min(100, my));
      debossTarget.style.setProperty('--mx', mx.toFixed(1));
      debossTarget.style.setProperty('--my', my.toFixed(1));
    };

    document.addEventListener('pointermove', (e) => {
      debossX = e.clientX;
      debossY = e.clientY;
      debossTarget = e.target.closest('.card');
      if (!debossPending) {
        debossPending = true;
        requestAnimationFrame(updateDeboss);
      }
    }, { passive: true });
  }

  // Swipe horizontal tactile = page précédente / suivante (mode mains libres tablette)
  let _swipeX = null, _swipeY = null;
  readerContent.addEventListener('touchstart', (e) => {
    const t = e.changedTouches[0];
    _swipeX = t.clientX; _swipeY = t.clientY;
  }, { passive: true });
  readerContent.addEventListener('touchend', (e) => {
    if (_swipeX === null) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - _swipeX, dy = t.clientY - _swipeY;
    // Swipe franc et horizontal (évite de déclencher pendant un scroll vertical).
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.6) {
      if (state.concertMode) { dx < 0 ? concertNext() : concertPrev(); }
      else                   { dx < 0 ? nextPage()    : prevPage(); }
    }
    _swipeX = _swipeY = null;
  }, { passive: true });

  // Toggle 2 colonnes
  $('#btn-twocol').addEventListener('click', () => {
    state.twoCol = !state.twoCol;
    $('#btn-twocol').classList.toggle('active', state.twoCol);
    $('#btn-twocol').setAttribute('aria-pressed', String(state.twoCol));
    $('#reader-content').scrollTo({ top: 0, left: 0 });
    renderSong();
    pushLiveStateNow();
  });

  // Panneau transpose — D (audit) : fermeture animée (miroir de panelIn),
  // ouverture inchangée (cancelDismiss couvre le retoggle rapide).
  $('#btn-transpose-toggle').addEventListener('click', () => {
    const panel = $('#transpose-panel');
    const btn = $('#btn-transpose-toggle');
    if (panel.hidden) {
      cancelDismiss(panel);
      panel.hidden = false;
      btn.classList.add('active');
      btn.setAttribute('aria-expanded', 'true');
      // C4a : à l'ouverture, focus sur le premier contrôle du panneau
      $('#btn-t-down')?.focus();
    } else {
      btn.classList.remove('active');
      btn.setAttribute('aria-expanded', 'false');
      dismissEl(panel, () => { panel.hidden = true; });
    }
  });

  $('#btn-t-up').addEventListener('click', () => {
    state.semitones++;
    applyTransposeAndPersist();
  });
  $('#btn-t-down').addEventListener('click', () => {
    state.semitones--;
    applyTransposeAndPersist();
  });
  $('#btn-t-reset').addEventListener('click', () => {
    state.semitones = 0;
    applyTransposeAndPersist();
  });

  // Live bar transpo
  $('#lb-t-up').addEventListener('click', () => { state.semitones++; applyTransposeAndPersist(); });
  $('#lb-t-down').addEventListener('click', () => { state.semitones--; applyTransposeAndPersist(); });

  // Capo
  document.querySelectorAll('#capo-row span').forEach((el) => {
    el.addEventListener('click', () => {
      state.capo = Number(el.dataset.capo);
      applyTransposeAndPersist();   // re-rend + persiste dans sl.overrides si en concert
    });
  });

  // Toggle accords
  $('#toggle-chords').addEventListener('click', () => {
    state.showChords = !state.showChords;
    $('#toggle-chords').classList.toggle('on', state.showChords);
    $('#toggle-chords').textContent = state.showChords ? '✓' : '';
    $('#toggle-chords').setAttribute('aria-pressed', String(state.showChords));
    $('#reader-content').classList.toggle('no-chords', !state.showChords);
    renderConductor();
  });

  // ---- Métronome ----
  $('#lb-bpm').addEventListener('click', toggleMetronomePopover);

  $('#metro-minus5').addEventListener('click', () => { setMetroBPM(metro.bpm - 5); });
  $('#metro-minus1').addEventListener('click', () => { setMetroBPM(metro.bpm - 1); });
  $('#metro-plus1').addEventListener('click',  () => { setMetroBPM(metro.bpm + 1); });
  $('#metro-plus5').addEventListener('click',  () => { setMetroBPM(metro.bpm + 5); });
  $('#metro-tap').addEventListener('click', () => { tapTempo(); });
  $('#metro-playstop').addEventListener('click', toggleMetronome);
  window.addEventListener('resize', placeMetroPop);

  // Fermer le popover métronome en cliquant ailleurs
  document.addEventListener('click', (e) => {
    const pop = $('#metronome-popover');
    if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('#lb-bpm')) closeMetroPop();
  });

  // ---- Édition morceau ----
  $('#btn-edit-song').addEventListener('click', () => {
    if (state.current) openEditDialog(state.current);
  });

  $('#edit-form').addEventListener('submit', saveEdit);
  $('#edit-drums-enabled').addEventListener('change', async (e) => {
    syncDrumFieldsUI();
    // Coche : lance la procédure complète si aucun MIDI n'est encore associé.
    if (e.target.checked && $('#edit-title').value.trim() && !(await refreshMidiStatus(state.editingSongId))) runDrumProcedure();
  });
  $('#drum-midi-search').addEventListener('click', () => runDrumProcedure());
  $('#drum-midi-import').addEventListener('click', () => $('#drum-midi-file').click());
  $('#drum-midi-file').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) runDrumProcedure({ file: f });
  });
  $('#drum-midi-remove').addEventListener('click', removeDrumMidi);
  $('#drum-proc-cancel').addEventListener('click', () => proc.ctrl?.abort());
  $('#edit-impro').addEventListener('input', syncDrumFieldsUI);
  $('#edit-tap').addEventListener('click', editTap);
  $('#edit-bpm-half').addEventListener('click', () => scaleEditBpm(0.5));
  $('#edit-bpm-double').addEventListener('click', () => scaleEditBpm(2));
  $('#edit-drum-preview').addEventListener('click', toggleDrumPreview);
  // Tempo ou style changés pendant l'écoute : on relance pour appliquer.
  for (const id of ['#edit-bpm', '#edit-drum-style']) {
    $(id).addEventListener('change', () => { if (drumPlayer.playing) { stopDrumPreview(); toggleDrumPreview(); } });
  }
  $('#edit-dialog').addEventListener('close', stopDrumPreview);
  $('#edit-cancel').addEventListener('click', () => {
    closeDialog($('#edit-dialog'));
    state.editingSongId = null;
  });
  $('#edit-delete').addEventListener('click', deleteSongFromEdit);

  // ---- Toggle diagrammes ----
  $('#toggle-diagrams').addEventListener('click', () => {
    state.showDiagrams = !state.showDiagrams;
    $('#toggle-diagrams').classList.toggle('on', state.showDiagrams);
    $('#toggle-diagrams').textContent = state.showDiagrams ? '✓' : '';
    $('#toggle-diagrams').setAttribute('aria-pressed', String(state.showDiagrams));
    renderChordDiagrams();
  });

  // ---- Conducteur ----
  const syncConductorBox = () => {
    $('#toggle-conductor').classList.toggle('on', state.showConductor);
    $('#toggle-conductor').textContent = state.showConductor ? '✓' : '';
    $('#toggle-conductor').setAttribute('aria-pressed', String(state.showConductor));
  };
  syncConductorBox(); // préférence relue au démarrage
  $('#toggle-conductor').addEventListener('click', () => {
    state.showConductor = !state.showConductor;
    syncConductorBox();
    persistReaderPrefs();
    renderConductor();
  });
  $('#conductor-sections').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    goToSection(Number(btn.dataset.section));
    // Au doigt ou à la souris, rendre le focus : sinon Espace (pédale) relancerait
    // ce saut au lieu de lancer le défilement. Au clavier, le focus reste.
    if (e.detail > 0) btn.blur();
  });
  $('#reader-content').addEventListener('scroll', updateConductor, { passive: true });
  // Couvre aussi le passage caché → visible : avant, toutes les mesures valent 0.
  new ResizeObserver(() => { conductor.current = -1; updateConductor(); }).observe($('#reader-content'));

  // ---- Réglages ----
  $('#nav-settings').addEventListener('click', () => {
    updateSettingsUI();
    $('#settings-dialog').showModal();
  });
  $('#settings-close').addEventListener('click', () => closeDialog($('#settings-dialog')));
  $('#settings-btn-about').addEventListener('click', () => $('#about-dialog').showModal());
  $('#about-close').addEventListener('click', () => closeDialog($('#about-dialog')));

  // ---- Fichier local (File System Access) ----
  const linkFile = async (existing) => {
    let provider = getProvider();
    if (!(provider instanceof LocalFolderProvider)) {
      provider = new LocalFolderProvider();
      initSync(provider);
    }
    try {
      await provider.signIn({ existing }); // sélecteur du navigateur (geste utilisateur)
      await autoSyncNow();
      startPeriodicSync();
      updateSettingsUI();
    } catch (err) {
      // AbortError = l'utilisateur a fermé le sélecteur, pas une vraie erreur.
      // C10 : statut inline plutôt qu'alert() natif (esthétique + non bloquant)
      if (err && err.name !== 'AbortError') showSettingsError(`Ce fichier n'a pas pu être choisi : ${syncErrorText(err)}`);
    }
  };
  $('#settings-fs-link').addEventListener('click', () => linkFile(false));
  $('#settings-fs-open').addEventListener('click', () => linkFile(true));

  $('#settings-fs-reconnect')?.addEventListener('click', async () => {
    const provider = getProvider();
    if (!(provider instanceof LocalFolderProvider)) return;
    const ok = await provider.ensurePermission();
    if (ok) { await autoSyncNow(); startPeriodicSync(); }
    updateSettingsUI();
  });

  $('#settings-fs-unlink')?.addEventListener('click', async () => {
    const provider = getProvider();
    if (provider instanceof LocalFolderProvider) await provider.signOut();
    if (_periodicSync) { clearInterval(_periodicSync); _periodicSync = null; }
    _syncHealth.lastError = null; // l'échec d'une copie arrêtée ne concerne plus personne
    updateSettingsUI();
  });

  // ---- Google Drive : connexion manuelle (popup de consentement) ----
  // ---- Sauvegarde locale (Harden P1 : la donnée doit pouvoir sortir) ----
  // exportAll/exportAllSetlists incluent les tombstones (suppressions), comme
  // pour la synchro : une restauration ne doit pas ressusciter un morceau
  // effacé sur un autre appareil.
  $('#settings-btn-export').addEventListener('click', async () => {
    const btn = $('#settings-btn-export');
    btn.disabled = true;
    try {
      const [songs, setlists] = await Promise.all([db.exportAll(), db.exportAllSetlists()]);
      const stamp = new Date().toISOString().slice(0, 10);
      const blob  = new Blob(
        [JSON.stringify({ format: 'musedesk-backup', version: 1, exportedAt: new Date().toISOString(), songs, setlists }, null, 2)],
        { type: 'application/json' }
      );
      const url = URL.createObjectURL(blob);
      const a   = document.createElement('a');
      a.href = url;
      a.download = `musedesk-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Laisser au navigateur le temps de démarrer le téléchargement.
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      const alive = (list) => list.filter((r) => !r.deleted).length;
      setDialogStatus('#settings-backup-status', `Copie enregistrée : ${countOf(alive(songs), 'morceau', 'morceaux')} et ${countOf(alive(setlists), 'setlist')}.`, 'ok');
    } catch (err) {
      console.error('Export impossible:', err);
      setDialogStatus('#settings-backup-status', "La copie n'a pas pu être faite : le stockage n'a pas répondu.", 'error');
    } finally {
      btn.disabled = false;
    }
  });

  $('#settings-btn-import').addEventListener('click', () => $('#settings-import-input').click());

  $('#settings-import-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      // Validation explicite : un fichier étranger doit être refusé AVANT
      // d'écrire quoi que ce soit, pas à mi-parcours.
      if (!data || typeof data !== 'object' || (!Array.isArray(data.songs) && !Array.isArray(data.setlists))) {
        throw new Error('structure inattendue');
      }
      const { songs, setlists, skipped } = await db.restoreBackup(data);
      state.songs    = await db.getAllSongs();
      state.setlists = await db.getAllSetlists();
      renderLibrary({ animate: false });
      scheduleAutoSync();
      const nSongs = songs.written, nSets = setlists.written, kept = songs.kept + setlists.kept;
      setDialogStatus('#settings-backup-status', `Restauré : ${countOf(nSongs, 'morceau', 'morceaux')} et ${countOf(nSets, 'setlist')}.`
        + (kept > 1 ? ` ${kept} éléments déjà à jour, gardés tels quels.` : kept ? ' 1 élément déjà à jour, gardé tel quel.' : '')
        + (skipped > 1 ? ` ${skipped} éléments illisibles, ignorés.` : skipped ? ' 1 élément illisible, ignoré.' : ''), 'ok');
      updateSettingsUI();
    } catch (err) {
      console.error('Restauration impossible:', err);
      // Tout passe ou rien : un échec laisse le répertoire tel qu'il était.
      setDialogStatus('#settings-backup-status', err instanceof DOMException
        ? "Rien n'a été restauré : le stockage n'a pas répondu."
        : "Rien n'a été restauré : ce fichier n'est pas une copie de MuseDesk.", 'error');
    } finally {
      e.target.value = ''; // permet de re-sélectionner le même fichier
    }
  });

  $('#settings-btn-connect').addEventListener('click', async () => {
    if (!GOOGLE_CLIENT_ID) return;
    let provider = getProvider();
    if (!(provider instanceof GoogleDriveProvider)) {
      provider = new GoogleDriveProvider({ clientId: GOOGLE_CLIENT_ID });
      initSync(provider);
    }
    const btn = $('#settings-btn-connect');
    btn.disabled  = true;
    btn.textContent = '…';
    try {
      await provider.signIn();        // popup de consentement
      await autoSyncNow();
      startPeriodicSync();
      updateSettingsUI();
    } catch (err) {
      // C10 : statut inline plutôt qu'alert() natif
      showSettingsError(`Connexion impossible : ${syncErrorText(err)}`);
    } finally {
      btn.disabled  = false;
      btn.textContent = 'Se connecter';
    }
  });

  $('#settings-btn-sync').addEventListener('click', async () => {
    const btn = $('#settings-btn-sync');
    btn.disabled    = true;
    btn.textContent = '…';
    setDialogStatus('#settings-sync-result', '');

    try {
      const res = await syncNow().finally(reloadAfterSync);
      if (res.skipped) throw new Error('la connexion à Google a expiré. Reconnecte-toi.');
      markSyncOk();
      setDialogStatus('#settings-sync-result', `Synchronisé : ${countOf(res.pulled, 'élément reçu', 'éléments reçus')}, ${countOf(res.pushed, 'envoyé')}.`, 'ok');
    } catch (err) {
      markSyncError(err); // les Réglages le disent, et proposent de se reconnecter
    }
    btn.disabled    = false;
    btn.textContent = 'Synchroniser';
  });

  $('#settings-btn-disconnect').addEventListener('click', async () => {
    const provider = getProvider();
    if (provider) await provider.signOut();
    if (_periodicSync) { clearInterval(_periodicSync); _periodicSync = null; }
    _syncHealth.lastError = null;
    setDialogStatus('#settings-sync-result', '');
    updateSettingsUI();
  });

  // ---- Setlist ----
  $('#nav-setlists').addEventListener('click', () => {
    state.currentSetlistId = state.setlists[0]?.id || null;
    openSetlistView();
  });

  $('#btn-set-back').addEventListener('click', () => {
    state.currentSetlistId = null;
    showView('library');
    // Harden (P0) — setFilter() plutôt que renderLibrary() : le filtre réel
    // (all / favoris / récents / tag) n'a jamais été écrasé par la visite des
    // setlists, mais son entrée de nav a été désactivée par openSetlistView().
    // setFilter la réactive ET rend la bibliothèque. C'est ce retour qui était
    // un no-op sur les moteurs sans startViewTransition.
    setFilter(state.filter);
  });

  $('#btn-new-setlist').addEventListener('click', () => {
    _setlistRenameId = null;
    $('#setlist-dialog').querySelector('h2').textContent = 'Nouvelle setlist';
    $('#sl-submit').textContent = 'Créer';
    $('#setlist-dialog').showModal();
    $('#sl-name').value = '';
    $('#sl-name').focus();
  });

  $('#sl-cancel').addEventListener('click', () => { _setlistRenameId = null; closeDialog($('#setlist-dialog')); });
  $('#setlist-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('#sl-name').value.trim();
    if (!name) return;
    const isRename = !!_setlistRenameId;
    if (isRename) {
      const sl = await db.getSetlist(_setlistRenameId);
      if (sl) { sl.name = name; await db.updateSetlist(sl); }
      _setlistRenameId = null;
      state.setlists = await db.getAllSetlists();
      // on garde la setlist renommée sélectionnée (currentSetlistId inchangé)
    } else {
      await db.addSetlist({ name });
      state.setlists = await db.getAllSetlists();
      if (state.setlists[0]) state.currentSetlistId = state.setlists[0].id;
      _newlyCreatedSetlistId = state.currentSetlistId; // « cran au-dessus » G4(b) : sceau au prochain rendu
    }
    closeDialog($('#setlist-dialog'));
    renderSetlistSidebar();
    // Renommage : même contenu, pas de re-animation ; création : nouvelle setlist affichée.
    renderSetlistDetail({ animate: !isRename });
    scheduleAutoSync();
  });

  // Picker
  $('#picker-cancel').addEventListener('click', () => closeDialog($('#picker-dialog')));

  // ---- Tiroir mobile (hamburger) ----
  setupDrawer();

  // ---- Accessibilité : div/span cliquables → boutons focusables ----
  document.querySelectorAll('.nav-item').forEach((el) => makeA11yButton(el));
  document.querySelectorAll('#capo-row span').forEach((el) =>
    makeA11yButton(el, el.dataset.capo === '0' ? 'Sans capo' : `Capo ${el.dataset.capo}`));
  makeA11yButton($('#toggle-chords'), 'Afficher les accords');
  makeA11yButton($('#toggle-diagrams'), 'Afficher les diagrammes guitare');
  makeA11yButton($('#toggle-conductor'), 'Afficher le plan du morceau');
  // aria-labels sur les boutons-icônes du lecteur
  $('#btn-font-dec')?.setAttribute('aria-label', 'Réduire la taille du texte');
  $('#btn-font-inc')?.setAttribute('aria-label', 'Agrandir la taille du texte');
  $('#lb-t-down')?.setAttribute('aria-label', 'Transposer un demi-ton plus bas');
  $('#lb-t-up')?.setAttribute('aria-label', 'Transposer un demi-ton plus haut');
  $('#lb-play')?.setAttribute('aria-label', 'Lecture / pause du défilement');
  $('#lb-bpm')?.setAttribute('aria-label', 'Métronome');

  // Active Entrée/Espace sur tout élément rôle=bouton qui n'est pas un vrai bouton.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = document.activeElement;
    if (el && el.getAttribute('role') === 'button' &&
        !el.matches('button, a, input, textarea, select')) {
      e.preventDefault();
      el.click();
    }
  });

  // ---- A2 : gestion du focus des dialogs (a11y) ----
  // Couvre TOUS les <dialog> : focus initial à l'ouverture + retour du focus sur
  // l'élément déclencheur à la fermeture (sinon l'utilisateur clavier est éjecté
  // en haut de page). showModal() natif gère déjà le piège de focus + Escape.
  const dialogTriggers = new WeakMap(); // un par fenêtre : « À propos » s'ouvre par-dessus Réglages
  const _origShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function (...args) {
    dialogTriggers.set(this, document.activeElement);
    const r = _origShowModal.apply(this, args);
    const first = this.querySelector(
      'input:not([type=hidden]):not([disabled]), button:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    if (first) { try { first.focus(); } catch { /* ignore */ } }
    return r;
  };
  document.querySelectorAll('dialog').forEach((dlg) => {
    dlg.addEventListener('close', () => {
      const t = dialogTriggers.get(dlg);
      dialogTriggers.delete(dlg);
      // Le bouton d'origine a pu être re-rendu (même id) ou se trouver dans le tiroir replié.
      const back = t && (t.isConnected ? t : t.id && document.getElementById(t.id));
      if (!back) return;
      if (getComputedStyle(back).visibility === 'hidden') focusDrawerToggle();
      else { try { back.focus(); } catch { /* ignore */ } }
    });
  });

  // ---- Raccourcis clavier globaux ----
  document.addEventListener('keydown', (e) => {
    const inReader = !viewReader.hidden;
    const inLibrary = !viewLibrary.hidden;
    const inDialog = !!document.querySelector('dialog[open]');
    if (inDialog) return;
    // A1 : ne pas voler les flèches/espace quand le focus est sur un contrôle de
    // saisie (sliders de vitesse/taille, recherche…) — sinon ils sont inutilisables.
    // C4 : exception pour Escape, qui doit fermer le panneau ouvert même quand le
    // focus est sur un slider à l'intérieur (sinon l'utilisateur clavier est coincé).
    if (e.key !== 'Escape' && e.target.matches('input, textarea, select')) return;

    if (inReader) {
      if (e.key === 'Escape') {
        // C4b (M1 audit) : Escape contextuel — ferme d'abord le popover/panneau
        // ouvert en rendant le focus au bouton déclencheur ; ne quitte le lecteur
        // que s'il n'y a rien à fermer.
        const metroPop = $('#metronome-popover');
        const tPanel = $('#transpose-panel');
        if (metroPop && !metroPop.hidden) {
          metroPop.hidden = true;
          const lb = $('#lb-bpm');
          lb?.classList.remove('active');
          lb?.setAttribute('aria-expanded', 'false');
          lb?.focus();
        } else if (tPanel && !tPanel.hidden) {
          tPanel.hidden = true;
          const tBtn = $('#btn-transpose-toggle');
          tBtn?.classList.remove('active');
          tBtn?.setAttribute('aria-expanded', 'false');
          tBtn?.focus();
        } else if (_chordPopupEl) {
          // 3e overlay du Lecteur (doigté d'accord) — sans cette branche, Echap
          // sur ce popover retombait dans le else et fermait tout le lecteur.
          hideChordPopup();
        } else if (!isFollower()) { // le suiveur sort par « Quitter le suivi »
          // afterView : cf. commentaire du même motif sur #btn-back.
          closeReader({ afterView: () => {
            if (state.currentSetlistId) openSetlistView();
          } });
        }
      }
      if (e.key === ' ') { e.preventDefault(); toggleScroll(); }
      if (e.key === '+' || e.key === '=') changeFont(+2);
      if (e.key === '-') changeFont(-2);
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        if (state.concertMode) concertNext();
        else nextPage();
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (state.concertMode) concertPrev();
        else prevPage();
      }
    }
    if (inLibrary) {
      if (e.key === '/') {
        e.preventDefault();
        $('#lib-search').focus();
      }
    }
  });

  // ---- Mode Pupitre (leader) ----
  // Révèle le bouton si un relais est configuré (sinon mode solo strict).
  if (live.isRelayConfigured()) {
    const bp = $('#btn-pupitre');
    if (bp) bp.hidden = false;
  }
  $('#btn-pupitre')?.addEventListener('click', () => { openPupitreDialog(); });
  $('#pupitre-close')?.addEventListener('click', () => closeDialog($('#pupitre-dialog')));
  $('#pupitre-end')?.addEventListener('click', () => { endPupitreSession(); closeDialog($('#pupitre-dialog')); });
  $('#pupitre-retry')?.addEventListener('click', () => { $('#pupitre-close').focus(); openPupitreDialog(); });
  $('#pupitre-copy')?.addEventListener('click', async () => {
    const input = $('#pupitre-url');
    try {
      await navigator.clipboard.writeText(input.value);
      $('#pupitre-copy span').textContent = 'Lien copié';
    } catch { // presse-papiers refusé : le lien se montre, prêt à être copié à la main
      $('#pupitre-copy span').textContent = 'Copier le lien';
      input.hidden = false;
      input.select();
    }
  });
  document.querySelectorAll('.follower-leave').forEach((b) => b.addEventListener('click', leaveFollowerMode));
}

// ============================================================
// UTILITAIRES
// ============================================================
function escapeHTML(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ============================================================
// D (audit) : SORTIES ANIMÉES SYMÉTRIQUES
// ============================================================
// Tout ce qui APPARAÎT est animé (dialogIn, panelIn, floatUp, fadeUp…) ; sans
// ceci, tout ce qui DISPARAÎT coupait sec. dismissEl() ajoute .closing, laisse
// l'animation …Out (miroir CSS de l'entrée) se jouer, PUIS exécute le hide réel
// (remove/hidden/close()). Fallback timeout court si aucune animation ne part
// (élément sans règle .closing correspondante) — reduced-motion écrase déjà
// les durées mais l'événement animationend part quand même (cf. styles.css,
// bloc prefers-reduced-motion : les sélecteurs .closing y sont explicitement
// épargnés de l'écrasement `animation:none` pour garder ce chemin rapide).
//
// _dismissGen : jeton par élément (WeakMap) pour ignorer un dismiss devenu
// obsolète si l'élément a été RÉ-AFFICHÉ avant la fin de sa propre sortie
// (retoggle rapide transpose/métronome/diagrammes) — sinon le hide tardif
// fermerait un panneau que l'utilisateur vient juste de rouvrir.
const _dismissGen = new WeakMap();
function dismissEl(el, doHide) {
  if (!el) return;
  const gen = (_dismissGen.get(el) || 0) + 1;
  _dismissGen.set(el, gen);
  let timer;
  const finish = () => {
    el.removeEventListener('animationend', onEnd);
    clearTimeout(timer);
    if (_dismissGen.get(el) !== gen) return; // annulé par un ré-affichage entre-temps
    el.classList.remove('closing');
    doHide();
  };
  const onEnd = (e) => { if (e.target === el) finish(); };
  el.addEventListener('animationend', onEnd);
  timer = setTimeout(finish, 260); // filet : reduced-motion sans .closing dédié / absence totale d'anim
  el.classList.add('closing');
}
// À appeler côté « ré-affichage » d'un élément togglable (panel/popover/bar)
// pour invalider un dismiss encore en vol et repartir propre.
function cancelDismiss(el) {
  if (!el) return;
  _dismissGen.set(el, (_dismissGen.get(el) || 0) + 1);
  el.classList.remove('closing');
}
// Ferme un <dialog> en laissant sa sortie animée se jouer avant le vrai close()
// natif — remplace tous les `dialog.close()` directs (import/édition/réglages/
// setlist/picker/Pupitre). [open] reste vrai pendant .closing : le CSS peut
// cibler .dialog[open].closing pour l'animation de sortie.
function closeDialog(dlg) {
  if (!dlg) return;
  dismissEl(dlg, () => dlg.close());
}

// C2 : toast minimal avec action (undo) — un seul toast à la fois, role=status
// (équivaut à aria-live="polite"), auto-fermeture ~6 s. Pas de lib externe.
let _toastEl = null;
let _toastTimer = null;
function showToast(message, actionLabel, onAction, ms = 10000, variant = '') {
  // Remplacement immédiat d'un toast déjà affiché : pas une fermeture perçue
  // par l'utilisateur, inutile de jouer une sortie animée ici.
  if (_toastTimer) { clearTimeout(_toastTimer); _toastTimer = null; }
  if (_toastEl) { _toastEl.remove(); _toastEl = null; }
  const el = document.createElement('div');
  el.className = variant ? `toast ${variant}` : 'toast';
  el.setAttribute('role', 'status');
  const txt = document.createElement('span');
  txt.textContent = message;
  el.appendChild(txt);
  if (actionLabel && onAction) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => { hideToast(); onAction(); });
    el.appendChild(btn);
  }
  document.body.appendChild(el);
  _toastEl = el;
  // Issue 4 (WCAG 2.2.1) — délai à 10 s + pause au survol/focus pour laisser le
  // temps d'atteindre « Annuler » au clavier ou en contexte scène/stress.
  const arm = () => { _toastTimer = setTimeout(hideToast, ms); };
  const disarm = () => { if (_toastTimer) { clearTimeout(_toastTimer); _toastTimer = null; } };
  el.addEventListener('mouseenter', disarm);
  el.addEventListener('focusin', disarm);
  el.addEventListener('mouseleave', arm);
  el.addEventListener('focusout', arm);
  arm();
}
function hideToast() {
  if (_toastTimer) { clearTimeout(_toastTimer); _toastTimer = null; }
  if (!_toastEl) return;
  const el = _toastEl;
  _toastEl = null;
  dismissEl(el, () => el.remove()); // D (audit) : sortie animée (miroir de floatUp)
}

// Rend un div/span cliquable accessible au clavier (rôle bouton + focusable).
function makeA11yButton(el, label) {
  if (!el) return;
  el.setAttribute('role', 'button');
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
  if (label && !el.getAttribute('aria-label')) el.setAttribute('aria-label', label);
}

function formatRelativeDate(iso) {
  if (!iso) return 'jamais';
  const d = new Date(iso);
  const now = new Date();
  const diff = now - d;
  if (diff < 60000)   return "à l'instant";
  if (diff < 3600000) return `il y a ${Math.floor(diff / 60000)} min`;
  if (diff < 86400000) return `il y a ${Math.floor(diff / 3600000)} h`;
  const days = Math.floor(diff / 86400000);
  if (days === 1) return 'hier';
  if (days < 30)  return `il y a ${days} j`;
  return d.toLocaleDateString('fr-CH', { day: 'numeric', month: 'short' });
}

// ============================================================
// SERVICE WORKER
// ============================================================
function registerServiceWorker() {
  // Pas de service worker sur localhost : évite de servir des assets en cache
  // pendant le développement (le SW cache-first masque les modifications).
  const isLocalDev = ['localhost', '127.0.0.1'].includes(location.hostname);
  if ('serviceWorker' in navigator && !isLocalDev) {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      // Échec de l'enregistrement du Service Worker.
      // L'application continuera de fonctionner, mais les fonctionnalités hors-ligne et PWA ne seront pas disponibles.
      console.warn('Erreur d\'enregistrement du Service Worker:', err);
    });
  }
}

// ============================================================
// DÉMARRAGE
// ============================================================
// Filets globaux : on ne veut aucune erreur muette en prod.
window.addEventListener('unhandledrejection', (e) => {
  console.error('MuseDesk — promesse non gérée:', e.reason);
});
window.addEventListener('error', (e) => {
  console.error('MuseDesk — erreur non gérée:', e.error || e.message);
});

boot().catch(showFatalError);
