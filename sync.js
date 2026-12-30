// sync.js — Synchro Google Drive pour MuseDesk
// ---------------------------------------------------------------------------
// Stratégie : UN fichier 'musedesk-library.json' dans le Drive de l'utilisateur.
// Auth via Google Identity Services (GIS), chargé dynamiquement à la demande.
// Le token OAuth est gardé EN MÉMOIRE uniquement — jamais persisté en localStorage.
// ---------------------------------------------------------------------------

import { exportAll, importAll, exportAllSetlists, importSetlists, readRecord, clearDemosFor } from './db.js?v=48';

// ============================================================
// CONTRAT PROVIDER
// ============================================================
export class SyncProvider {
  async isAuthenticated() { return false; }
  async signIn()  { throw new Error('non implémenté'); }
  async signOut() {}
  async pull()    { return { songs: [], setlists: [] }; }
  async push(/* data */) {}
}

// Provider local par défaut (no-op)
class NoopProvider extends SyncProvider {}

let _provider = new NoopProvider();

export function initSync(provider) {
  if (provider) _provider = provider;
}

export function isSyncEnabled() {
  return !(_provider instanceof NoopProvider);
}

export function getProvider() { return _provider; }

// Le navigateur nomme ses erreurs de fichier et de réseau en anglais.
export function syncErrorText(err) {
  if (err?.name === 'NotFoundError') return 'le fichier a été déplacé ou supprimé.';
  if (err?.name === 'NotAllowedError') return "l'accès au fichier a été refusé.";
  if (err?.name === 'QuotaExceededError') return "il n'y a plus assez de place pour l'enregistrer.";
  if (err instanceof TypeError && /fetch|network|load failed/i.test(err.message)) return "le réseau n'a pas répondu.";
  if (err instanceof DOMException || !err?.message) return 'le fichier est occupé ou illisible.';
  return err.message;
}

// ============================================================
// BOUCLE DE SYNCHRO (last-write-wins sur updatedAt)
// ============================================================
// Mutex applicatif : débounce, timer périodique (3 min) et bouton manuel
// peuvent déclencher syncNow simultanément. Sans verrou, deux exécutions
// entrelacées (PULL→merge→PUSH) peuvent s'écraser et perdre des données.
// On coalesce : tout appel concurrent récupère la promesse en cours.
let _syncing = null;
export function syncNow() {
  if (_syncing) return _syncing;
  _syncing = _syncNowImpl().finally(() => { _syncing = null; });
  return _syncing;
}

async function _syncNowImpl() {
  if (!isSyncEnabled()) return { skipped: true, reason: 'no-provider' };
  if (!(await _provider.isAuthenticated())) return { skipped: true, reason: 'not-authenticated' };

  // --- PULL ---
  const remote = await _provider.pull();
  const remoteSongs    = readable(remote?.songs, 'song');
  const remoteSetlists = readable(remote?.setlists, 'setlist');
  await clearDemosFor(remoteSongs, remoteSetlists); // appareil neuf : ses exemples cèdent la place

  // Last-write-wins, élément par élément : seul ce que la copie apporte de neuf est écrit.
  // S2 : exportAll* inclut les suppressions locales, sinon une version distante ancienne
  // ressusciterait l'élément.
  const newSongs = newerThan(await exportAll(), remoteSongs);
  if (newSongs.length) await importAll(newSongs);
  const newSetlists = newerThan(await exportAllSetlists(), remoteSetlists);
  if (newSetlists.length) await importSetlists(newSetlists);

  // --- PUSH ---
  // (tombstones inclus pour propager les suppressions, cf. db.exportAll*)
  const localSongs    = await exportAll();
  const localSetlists = await exportAllSetlists();

  // S3 : ne ré-uploader que ce que la destination n'a pas déjà. On compare à ce qui
  // vient d'y être LU, pas au dernier envoi : un fichier changé, vidé ou recréé entre
  // deux copies resterait sinon vide sous un statut « À jour ».
  if (sameCopy({ songs: remoteSongs, setlists: remoteSetlists }, { songs: localSongs, setlists: localSetlists })) {
    return { ok: true, pulled: remoteSongs.length, pushed: 0, skippedPush: true };
  }
  await _provider.push({ songs: localSongs, setlists: localSetlists });

  return {
    ok: true,
    pulled: remoteSongs.length,
    pushed: localSongs.length,
  };
}

// Ce qui vient d'un fichier passe par le même filtre qu'une restauration : un titre en
// nombre, écrit tel quel, empêchait l'application de démarrer. Un identifiant en double
// garde sa version la plus récente.
export function readable(list, type) {
  const byId = new Map();
  for (const raw of Array.isArray(list) ? list : []) {
    const record = readRecord(raw, type);
    if (record && !(byId.get(record.id)?.updatedAt >= record.updatedAt)) byId.set(record.id, record);
  }
  return [...byId.values()];
}

// Ce que la copie apporte de neuf : absent ici, ou plus récent.
export function newerThan(local, remote) {
  const byId = new Map(local.map((r) => [r.id, r]));
  return remote.filter((r) => !byId.has(r.id) || (r.updatedAt || '') > (byId.get(r.id).updatedAt || ''));
}

// Le fichier d'une copie, le même pour tous les fournisseurs : fsprovider.js refuse de lire,
// donc d'écraser, un fichier sans date ou sans les deux listes.
export const libraryFile = ({ songs, setlists }) => ({
  version: 1, songs: songs || [], setlists: setlists || [], exportedAt: new Date().toISOString(),
});

// S3 : deux copies sont les mêmes si elles portent les mêmes éléments aux mêmes dates.
export function sameCopy(a, b) {
  const sign = (list) => list.map((r) => `${r.id}:${r.updatedAt || ''}`).sort().join('|');
  return sign(a.songs) === sign(b.songs) && sign(a.setlists) === sign(b.setlists);
}

// ============================================================
// GOOGLE DRIVE PROVIDER
// ============================================================

const DRIVE_FILE_NAME = 'musedesk-library.json';
const DRIVE_SCOPE     = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_UPLOAD    = 'https://www.googleapis.com/upload/drive/v3/files';
const DRIVE_LIST      = 'https://www.googleapis.com/drive/v3/files';

export class GoogleDriveProvider extends SyncProvider {
  constructor({ clientId }) {
    super();
    this.clientId = clientId;
    // ⚠️ SÉCURITÉ : le token est gardé EN MÉMOIRE de session uniquement.
    // Il ne sera JAMAIS écrit dans localStorage ou sessionStorage.
    this._token = null;
    this._tokenClient = null;
    this._gisLoaded   = false;
  }

  // --- Chargement dynamique du SDK GIS (uniquement à la demande) ---
  async _loadGIS() {
    if (this._gisLoaded) return;
    if (typeof window === 'undefined') throw new Error('GIS : environnement navigateur requis');

    await new Promise((resolve, reject) => {
      if (document.querySelector('script[src*="accounts.google.com/gsi/client"]')) {
        resolve(); return;
      }
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload  = resolve;
      script.onerror = () => reject(new Error('Google ne répond pas.'));
      document.head.appendChild(script);
    });

    this._gisLoaded = true;
  }

  // --- Initialise le TokenClient GIS ---
  async _initTokenClient() {
    if (this._tokenClient) return;
    await this._loadGIS();

    this._tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: this.clientId,
      scope:     DRIVE_SCOPE,
      // callback défini lors du signIn
    });
  }

  // --- Demande un token OAuth ---
  // silent=false → popup de consentement (1ère fois).
  // silent=true  → prompt:'' : nouveau token SANS UI si l'utilisateur a déjà
  //                consenti et a une session Google active (reconnexion auto).
  async signIn({ silent = false } = {}) {
    await this._initTokenClient();
    return new Promise((resolve, reject) => {
      this._tokenClient.callback = (response) => {
        if (response.error) {
          reject(new Error(`Google a refusé (${response.error}).`));
          return;
        }
        // ⚠️ Token gardé EN MÉMOIRE uniquement
        this._token = response.access_token;
        // On mémorise UNIQUEMENT le fait d'avoir été lié (pas le token).
        try { localStorage.setItem('musedesk.driveLinked', '1'); } catch (_) {}
        resolve(this._token);
      };
      this._tokenClient.requestAccessToken({ prompt: silent ? '' : 'consent' });
    });
  }

  // Reconnexion silencieuse au démarrage. Ne rejette jamais : renvoie un booléen.
  // Garde-fou temporel : si GIS attend une interaction, on abandonne (pas de popup
  // surprise au boot).
  async reconnectSilently() {
    if (localStorage.getItem('musedesk.driveLinked') !== '1') return false;
    try {
      await Promise.race([
        this.signIn({ silent: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
      ]);
      return true;
    } catch (_) {
      return false;
    }
  }

  // --- Révoque le token et l'efface de la mémoire ---
  async signOut() {
    if (this._token) {
      // Révocation propre via GIS
      try {
        await this._loadGIS();
        window.google.accounts.oauth2.revoke(this._token, () => {});
      } catch (_) {
        // Silencieux si GIS pas chargé
      }
      this._token = null;
    }
    try { localStorage.removeItem('musedesk.driveLinked'); } catch (_) {}
  }

  async isAuthenticated() {
    return !!this._token;
  }

  // --- Requête Drive avec le token en mémoire ---
  async _request(url, opts = {}) {
    if (!this._token) throw new Error('Non authentifié');
    const headers = {
      Authorization: `Bearer ${this._token}`,
      ...(opts.headers || {}),
    };
    const res = await fetch(url, { ...opts, headers });
    if (res.status === 401) {
      // Token expiré — on efface (l'utilisateur devra se reconnecter)
      this._token = null;
      throw new Error('la connexion à Google a expiré. Reconnecte-toi.');
    }
    // Une lecture ratée ne doit pas passer pour un Drive vide : la copie l'écraserait.
    if (!res.ok) throw new Error(`Google n'a pas répondu (erreur ${res.status}). Réessaie plus tard.`);
    return res;
  }

  // --- Cherche l'ID du fichier library sur Drive ---
  async _findFileId() {
    const q   = encodeURIComponent(`name='${DRIVE_FILE_NAME}' and trashed=false`);
    const res = await this._request(`${DRIVE_LIST}?q=${q}&fields=files(id,name,modifiedTime)&spaces=drive`);
    const json = await res.json();
    const files = json.files || [];
    return files.length > 0 ? files[0].id : null;
  }

  // --- Lit le contenu du fichier library ---
  async pull() {
    const fileId = await this._findFileId();
    if (!fileId) return { songs: [], setlists: [] };

    const res = await this._request(`${DRIVE_LIST}/${fileId}?alt=media`);
    const text = await res.text();
    if (!text.trim()) return { songs: [], setlists: [] }; // création interrompue : rien à perdre
    let data = null;
    try { data = JSON.parse(text); } catch (_) { /* dit juste dessous */ }
    // Copie abîmée : la croire vide la ferait écraser par ce seul appareil, et ce que les
    // autres y avaient mis serait perdu.
    if (!Array.isArray(data?.songs)) {
      throw new Error(`la copie sur Google Drive est abîmée. Restaure une version précédente de « ${DRIVE_FILE_NAME} » dans Drive.`);
    }
    return { songs: data.songs, setlists: Array.isArray(data.setlists) ? data.setlists : [] };
  }

  // --- Écrit (crée ou met à jour) le fichier library ---
  async push(data) {
    const blob     = new Blob([JSON.stringify(libraryFile(data))], { type: 'application/json' });
    const fileId   = await this._findFileId();
    const metadata = { name: DRIVE_FILE_NAME, mimeType: 'application/json' };

    if (fileId) {
      // Mise à jour multipart
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      form.append('file', blob);
      await this._request(`${DRIVE_UPLOAD}/${fileId}?uploadType=multipart`, {
        method: 'PATCH',
        body:   form,
      });
    } else {
      // Création multipart
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      form.append('file', blob);
      await this._request(`${DRIVE_UPLOAD}?uploadType=multipart`, {
        method: 'POST',
        body:   form,
      });
    }
  }
}
