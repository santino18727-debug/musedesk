// db.js — Couche de persistance locale (IndexedDB, sans librairie externe)
// ---------------------------------------------------------------------------
// Modèle morceau :
//   { id, title, artist, content, tags:[], favorite:bool,
//     createdAt, updatedAt, syncState }
//
// Modèle setlist :
//   { id, name, songIds:[], overrides:{ [songId]: {semitones:0, capo:0} },
//     createdAt, updatedAt }
// ---------------------------------------------------------------------------

const DB_NAME = 'musedesk';
const DB_VERSION = 3; // v3 : store 'meta' (handles File System Access, prefs sync)
const STORE = 'songs';
const STORE_SL = 'setlists';
const STORE_META = 'meta';

// Un seul comparateur : localeCompare avec des options en refait un à chaque appel.
const compareTitles = new Intl.Collator('fr', { sensitivity: 'base' }).compare;

let _db = null;

// --- UUID -------------------------------------------------------------------
function uuid() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// --- Initialisation ---------------------------------------------------------
export function initDB() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (e) => {
      const db = e.target.result;

      // Store songs (créé si absent — migration propre)
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('title',     'title',     { unique: false });
        store.createIndex('artist',    'artist',    { unique: false });
        store.createIndex('syncState', 'syncState', { unique: false });
        store.createIndex('favorite',  'favorite',  { unique: false });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }

      // Store setlists (nouveau en v2)
      if (!db.objectStoreNames.contains(STORE_SL)) {
        db.createObjectStore(STORE_SL, { keyPath: 'id' });
      }

      // Store meta clé/valeur (nouveau en v3) — handles File System Access
      // (structured-cloneable), préférences de synchro, etc.
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META); // clé hors-ligne passée à put/get
      }
    };

    req.onsuccess = (e) => { _db = e.target.result; resolve(_db); };
    req.onerror   = (e) => reject(e.target.error);
  });
}

// --- Helper transaction générique -------------------------------------------
// Permet transactions sur un ou deux stores.
function tx(stores, mode, fn) {
  const storeList = Array.isArray(stores) ? stores : [stores];
  return initDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const transaction = db.transaction(storeList, mode);
        const storeMap = {};
        storeList.forEach((s) => { storeMap[s] = transaction.objectStore(s); });
        let result;
        try {
          result = fn(storeList.length === 1 ? storeMap[storeList[0]] : storeMap);
        } catch (err) {
          // Sans abandon explicite, les écritures déjà en file seraient validées.
          transaction.abort();
          reject(err);
          return;
        }
        transaction.oncomplete = () => resolve(result.value);
        // L'échec d'une demande remonte ici AVANT que la transaction ne porte l'erreur.
        transaction.onerror   = (e) => reject(e.target.error || transaction.error);
        transaction.onabort   = () => reject(transaction.error);
      })
  );
}

// S2 : une suppression garde une trace en base (tombstone), au lieu d'effacer : sinon la sync
// last-write-wins ressusciterait l'élément depuis un autre appareil qui l'a encore. L'UI ne la
// voit jamais ; exportAll* la propage, pour que la suppression voyage.
const tombstone = (id, now) => ({ id, deleted: true, deletedAt: now, updatedAt: now });
const alive = (record) => (record && !record.deleted ? record : null);

// ============================================================
// CRUD SONGS
// ============================================================

export function addSong(data) {
  const now = new Date().toISOString();
  const song = {
    id:        uuid(),
    title:     data.title   || 'Sans titre',
    artist:    data.artist  || '',
    content:   data.content || '',
    tags:      Array.isArray(data.tags) ? data.tags : [],
    favorite:  !!data.favorite,
    createdAt: now,
    updatedAt: now,
    syncState: 'local',
    ...(data.demo && { demo: true }),
  };
  return tx(STORE, 'readwrite', (store) => {
    store.add(song);
    return { value: song };
  });
}

export function getAllSongs() {
  return tx(STORE, 'readonly', (store) => {
    const result = { value: [] };
    store.getAll().onsuccess = (e) => {
      result.value = e.target.result
        .filter((s) => !s.deleted) // S2 : masque les tombstones côté UI
        .sort((a, b) => compareTitles(a.title || '', b.title || ''));
    };
    return result;
  });
}

export function getSong(id) {
  return tx(STORE, 'readonly', (store) => {
    const result = { value: null };
    store.get(id).onsuccess = (e) => { result.value = alive(e.target.result); };
    return result;
  });
}

export function updateSong(song) {
  song.updatedAt = new Date().toISOString();
  song.syncState = 'dirty';
  return tx(STORE, 'readwrite', (store) => {
    store.put(song);
    return { value: song };
  });
}

export function deleteSong(id) {
  const now = new Date().toISOString();
  return tx(STORE, 'readwrite', (store) => {
    store.put(tombstone(id, now));
    return { value: id };
  });
}

// Toggle favori — charge, inverse, sauvegarde
export async function toggleFavorite(id) {
  const song = await getSong(id);
  if (!song) return null;
  song.favorite = !song.favorite;
  return updateSong(song);
}

// C (audit) : pose lastOpenedAt SANS passer par updateSong — délibérément.
// updateSong() touche toujours updatedAt + syncState:'dirty' (marqueurs de
// CONTENU/synchro) ; lastOpenedAt est un champ purement local de tri
// (« Récents » = dernière ouverture réelle) qui ne doit PAS déclencher de
// synchro ni fausser le last-write-wins basé sur updatedAt. Écriture minimale
// get+put dans la même transaction, champ optionnel (aucune migration requise).
export function touchLastOpened(id) {
  return tx(STORE, 'readwrite', (store) => {
    const result = { value: null };
    const req = store.get(id);
    req.onsuccess = () => {
      const song = req.result;
      if (!song) return;
      song.lastOpenedAt = new Date().toISOString();
      store.put(song);
      result.value = song;
    };
    return result;
  });
}

// exportAll : TOUTES les lignes (tombstones inclus) pour la sync — la
// suppression doit voyager. L'UI passe par getAllSongs() (filtré).
export function exportAll() {
  return tx(STORE, 'readonly', (store) => {
    const result = { value: [] };
    store.getAll().onsuccess = (e) => { result.value = e.target.result; };
    return result;
  });
}

export function importAll(songs) {
  return tx(STORE, 'readwrite', (store) => {
    (songs || []).forEach((s) => store.put(s));
    return { value: songs.length };
  });
}

// ============================================================
// RESTAURATION D'UNE COPIE
// ============================================================

const asText = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const asTexts = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
const asDate = (v) => (typeof v === 'string' ? v : '');

// Remet UN enregistrement de la copie aux types que l'application attend, ou rend
// null s'il n'a pas d'identifiant. Un titre en nombre ou une setlist sans liste de
// morceaux, écrits tels quels, empêcheraient l'application de démarrer.
export function readRecord(raw, type) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null;
  if (raw.deleted) {
    return { id: raw.id, deleted: true, deletedAt: asDate(raw.deletedAt), updatedAt: asDate(raw.updatedAt) };
  }
  const dates = { createdAt: asDate(raw.createdAt), updatedAt: asDate(raw.updatedAt) };
  if (type === 'setlist') {
    const overrides = raw.overrides && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides) ? raw.overrides : {};
    return { ...raw, ...dates, name: asText(raw.name) || 'Setlist sans nom', songIds: asTexts(raw.songIds), overrides };
  }
  return {
    ...raw, ...dates,
    title: asText(raw.title) || 'Sans titre', artist: asText(raw.artist),
    content: asText(raw.content), tags: asTexts(raw.tags), lastOpenedAt: asDate(raw.lastOpenedAt),
  };
}

// Décide ce que devient UN enregistrement de la copie face à celui de l'appareil.
// Rend l'enregistrement à écrire, ou null pour garder l'appareil tel quel.
//   - Restaurer ne supprime jamais : une suppression notée dans la copie n'efface
//     pas un morceau présent ici.
//   - Un morceau supprimé ici mais présent dans la copie revient. Il est redaté,
//     sinon la prochaine synchro le ré-effacerait (suppression plus récente).
//   - Présent des deux côtés : la version la plus récente gagne.
export function pickRestored(local, incoming, now) {
  if (!local) return incoming;
  if (incoming.deleted) {
    return local.deleted && (incoming.updatedAt || '') > (local.updatedAt || '') ? incoming : null;
  }
  if (local.deleted) return { ...incoming, updatedAt: now, syncState: 'dirty' };
  return (incoming.updatedAt || '') > (local.updatedAt || '') ? incoming : null;
}

// Supprimer un morceau le retire aussi de ses setlists. S'il revient par la copie,
// il doit y reprendre sa place, sa transposition et son capo. Rend la setlist de
// l'appareil complétée, ou null si aucun morceau revenu n'y manque.
export function putBackSongs(local, incoming, revived, now) {
  if (!local || local.deleted || incoming.deleted) return null;
  const songIds = [...(local.songIds || [])];
  const overrides = { ...local.overrides };
  let changed = false;
  incoming.songIds.forEach((id, i) => {
    if (!revived.has(id) || songIds.includes(id)) return;
    // Juste après le plus proche prédécesseur encore présent, sinon en tête.
    const previous = incoming.songIds.slice(0, i).reverse().find((p) => songIds.includes(p));
    songIds.splice(previous === undefined ? 0 : songIds.indexOf(previous) + 1, 0, id);
    if (incoming.overrides[id]) overrides[id] = incoming.overrides[id];
    changed = true;
  });
  return changed ? { ...local, songIds, overrides, updatedAt: now } : null;
}

// Un appareil neuf n'a que les exemples du premier lancement, jamais touchés. Ils
// s'effacent devant une copie : chaque appareil a tiré ses propres identifiants, les
// exemples de l'autre seraient venus en double. Dès qu'un seul élément est à toi, rien
// ne part. Une partie de batterie jointe (metaKeys, « drum-midi:<id> ») ne change pas la
// date du morceau, mais c'est déjà du travail.
export function hasOnlyDemos(songs, setlists, metaKeys = []) {
  const joined = new Set(metaKeys.map((key) => String(key).replace(/^[^:]*:/, '')));
  const untouched = (r) => r.demo && r.createdAt === r.updatedAt && !joined.has(r.id);
  return [...songs, ...setlists].every((r) => r.deleted || untouched(r));
}

// Efface les exemples d'un appareil neuf que la copie n'apporte pas, puis appelle next.
// Chacun laisse une trace de suppression, comme deleteSong : sans elle, la copie
// automatique le ramènerait dans l'instant.
function clearDemos(stores, songs, setlists, now, next = () => {}) {
  const living = (list) => new Set(list.filter(alive).map((r) => r.id));
  const erase = (store, locals, brought) => locals
    .filter((r) => r.demo && !brought.has(r.id))
    .forEach(({ id }) => store.put(tombstone(id, now)));
  const clear = () => {
    let localSongs = [], metaKeys = [];
    stores[STORE_META].getAllKeys().onsuccess = (e) => { metaKeys = e.target.result; };
    stores[STORE].getAll().onsuccess = (e) => { localSongs = e.target.result; };
    stores[STORE_SL].getAll().onsuccess = (e) => {
      const localSetlists = e.target.result;
      const brought = living(songs);
      if (brought.size && hasOnlyDemos(localSongs, localSetlists, metaKeys)) {
        erase(stores[STORE], localSongs, brought);
        erase(stores[STORE_SL], localSetlists, living(setlists));
      }
      next();
    };
  };
  // Un seul morceau à soi suffit à écarter la règle : inutile alors de relire toute la base.
  stores[STORE].openCursor().onsuccess = (e) => {
    const cursor = e.target.result;
    if (!cursor) clear();
    else if (hasOnlyDemos([cursor.value], [])) cursor.continue();
    else next();
  };
}

// La même règle pour la synchro, avant de fusionner ce qu'elle vient de lire.
export function clearDemosFor(songs, setlists) {
  return tx([STORE, STORE_SL, STORE_META], 'readwrite', (stores) => {
    clearDemos(stores, songs, setlists, new Date().toISOString());
    return { value: undefined };
  });
}

// Fusionne une copie dans la base, en une seule transaction : tout passe ou rien.
// Rend le nombre d'éléments (hors suppressions) écrits et gardés, par type, et le
// nombre d'enregistrements illisibles laissés de côté.
export function restoreBackup({ songs, setlists }) {
  const now = new Date().toISOString();
  let skipped = 0;
  const readable = (list, type) => (Array.isArray(list) ? list : []).flatMap((raw) => {
    const record = readRecord(raw, type);
    if (!record) skipped += 1;
    return record ? [record] : [];
  });
  const newSongs = readable(songs, 'song');
  const newSetlists = readable(setlists, 'setlist');
  if (skipped && !newSongs.length && !newSetlists.length) {
    return Promise.reject(new Error('aucun enregistrement lisible'));
  }
  const revived = new Set();
  const result = { value: { songs: { written: 0, kept: 0 }, setlists: { written: 0, kept: 0 }, skipped } };
  return tx([STORE, STORE_SL, STORE_META], 'readwrite', (stores) => {
    const merge = (store, list, count, decide) => {
      for (const incoming of list) {
        store.get(incoming.id).onsuccess = (e) => {
          const record = decide(e.target.result, incoming);
          if (record) store.put(record);
          if (!incoming.deleted) count[record ? 'written' : 'kept'] += 1;
        };
      }
    };
    clearDemos(stores, newSongs, newSetlists, now, () => {
      // Les réponses d'une transaction arrivent dans l'ordre des demandes : tous les
      // morceaux sont tranchés avant la première setlist.
      merge(stores[STORE], newSongs, result.value.songs, (local, incoming) => {
        if (local && local.deleted && !incoming.deleted) revived.add(incoming.id);
        return pickRestored(local, incoming, now);
      });
      merge(stores[STORE_SL], newSetlists, result.value.setlists, (local, incoming) =>
        pickRestored(local, incoming, now) || putBackSongs(local, incoming, revived, now));
    });
    return result;
  });
}

// ============================================================
// CRUD SETLISTS
// ============================================================

export function addSetlist(data) {
  const now = new Date().toISOString();
  const sl = {
    id:        uuid(),
    name:      data.name || 'Nouvelle setlist',
    songIds:   Array.isArray(data.songIds) ? [...data.songIds] : [],
    overrides: data.overrides || {},
    createdAt: now,
    updatedAt: now,
    ...(data.demo && { demo: true }),
  };
  return tx(STORE_SL, 'readwrite', (store) => {
    store.add(sl);
    return { value: sl };
  });
}

export function getAllSetlists() {
  return tx(STORE_SL, 'readonly', (store) => {
    const result = { value: [] };
    store.getAll().onsuccess = (e) => {
      result.value = e.target.result
        .filter((s) => !s.deleted) // S2 : masque les tombstones côté UI
        .sort((a, b) =>
          (b.updatedAt || '').localeCompare(a.updatedAt || '')
        );
    };
    return result;
  });
}

// exportAllSetlists : tombstones inclus, pour la sync (cf. exportAll).
export function exportAllSetlists() {
  return tx(STORE_SL, 'readonly', (store) => {
    const result = { value: [] };
    store.getAll().onsuccess = (e) => { result.value = e.target.result; };
    return result;
  });
}

export function getSetlist(id) {
  return tx(STORE_SL, 'readonly', (store) => {
    const result = { value: null };
    store.get(id).onsuccess = (e) => { result.value = alive(e.target.result); };
    return result;
  });
}

export function updateSetlist(sl) {
  sl.updatedAt = new Date().toISOString();
  return tx(STORE_SL, 'readwrite', (store) => {
    store.put(sl);
    return { value: sl };
  });
}

// Modifie une setlist telle qu'elle est en base, d'un seul trait : l'exemplaire affiché peut
// dater d'avant une synchro ou une autre fenêtre, et le réécrire effaçait leur travail.
// `change` rend false pour ne rien écrire.
export function changeSetlist(id, change) {
  return tx(STORE_SL, 'readwrite', (store) => {
    const result = { value: null };
    store.get(id).onsuccess = (e) => {
      const sl = alive(e.target.result);
      if (!sl || !change(sl)) return;
      sl.updatedAt = new Date().toISOString();
      store.put(sl);
      result.value = sl;
    };
    return result;
  });
}

export function deleteSetlist(id) {
  const now = new Date().toISOString();
  return tx(STORE_SL, 'readwrite', (store) => {
    store.put(tombstone(id, now));
    return { value: id };
  });
}

// Importe/fusionne un tableau de setlists (utilisé par la synchro Drive)
export function importSetlists(setlists) {
  return tx(STORE_SL, 'readwrite', (store) => {
    (setlists || []).forEach((sl) => store.put(sl));
    return { value: setlists.length };
  });
}

// ============================================================
// META (clé/valeur) — handles File System Access, prefs sync
// ============================================================
export function getMeta(key) {
  return tx(STORE_META, 'readonly', (store) => {
    const result = { value: null };
    store.get(key).onsuccess = (e) => { result.value = e.target.result ?? null; };
    return result;
  });
}

export function setMeta(key, value) {
  return tx(STORE_META, 'readwrite', (store) => {
    store.put(value, key);
    return { value };
  });
}

export function delMeta(key) {
  return tx(STORE_META, 'readwrite', (store) => {
    store.delete(key);
    return { value: key };
  });
}
