// bibliotheque.js — calculs de la vue Bibliothèque : cadran des tonalités,
// lettrines, planches de l'Index. Fonctions pures : aucun DOM, aucune base,
// aucun effet de bord à l'import. Les couleurs des tonalités vivent dans
// styles.css ([data-fifth]) : ici, on ne connaît que leur place dans le cycle.
import { foldText } from './parser.js?v=48';
import { rootPitch } from './chords.js?v=48';

// ---- Tonalités --------------------------------------------------------------

// Le cycle des quintes, chaque majeure avec sa relative mineure : même armure,
// donc même case et même couleur.
export const FIFTHS = [
  ['C', 'Am'], ['G', 'Em'], ['D', 'Bm'], ['A', 'F#m'], ['E', 'C#m'], ['B', 'G#m'],
  ['F#', 'D#m'], ['Db', 'Bbm'], ['Ab', 'Fm'], ['Eb', 'Cm'], ['Bb', 'Gm'], ['F', 'Dm'],
];

// Place d'une tonalité dans le cycle, ou null sans tonalité reconnue. Calculée sur
// la hauteur du son : Gb et F#, ou Dbm et C#m, tombent sur la même case.
function slotOf(key) {
  const m = /^([A-G])([#b]?)(m?)$/.exec(key || '');
  if (!m) return null;
  const minor = m[3] === 'm';
  const major = rootPitch(m[1], m[2]) + (minor ? 3 : 0) + 12;
  return { fifth: (major * 7) % 12, minor };
}

export const fifthOf = (key) => slotOf(key)?.fifth ?? null;

// Nom de la case du cadran où se range une tonalité (« Gbm » se lit « F#m »).
export function dialKey(key) {
  const slot = slotOf(key);
  return slot ? FIFTHS[slot.fifth][slot.minor ? 1 : 0] : '';
}

// Les 24 cases du cadran : majeures sur l'anneau extérieur, mineures dedans. C est
// en haut, on tourne dans le sens des quintes. Coordonnées pour un viewBox centré en 0.
const RINGS = [[74, 106], [42, 71]]; // [rayon intérieur, rayon extérieur]
const GAP = 0.018;                   // filet entre deux cases, en radians
export function dialSegments() {
  const at = (r, a) => `${(r * Math.sin(a)).toFixed(2)} ${(-r * Math.cos(a)).toFixed(2)}`;
  return FIFTHS.flatMap((pair, fifth) => pair.map((key, ring) => {
    const [r0, r1] = RINGS[ring];
    const mid = (fifth * Math.PI) / 6;
    const from = mid - Math.PI / 12 + GAP;
    const to = mid + Math.PI / 12 - GAP;
    const r = (r0 + r1) / 2;
    return {
      key, fifth, minor: ring === 1,
      path: `M${at(r1, from)}A${r1} ${r1} 0 0 1 ${at(r1, to)}L${at(r0, to)}A${r0} ${r0} 0 0 0 ${at(r0, from)}Z`,
      x: Number((r * Math.sin(mid)).toFixed(2)),
      y: Number((-r * Math.cos(mid)).toFixed(2)),
    };
  }));
}

// ---- Ordre alphabétique -----------------------------------------------------

export const ALPHABET = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '#'];

// Lettrine d'un titre ou d'un artiste : sa première lettre, sans accent ni
// ponctuation (« 'Round Midnight » va à R, « Œuvre » à O). Tout le reste va à #.
export function letterOf(text) {
  const first = foldText(text).match(/[\p{L}\p{N}]/u)?.[0] ?? '';
  return /[a-z]/.test(first) ? first.toUpperCase() : '#';
}

// Un seul comparateur : localeCompare avec des options en refait un à chaque appel, et la
// liste se trie à chaque lettre tapée.
export const compareFr = new Intl.Collator('fr', { sensitivity: 'base' }).compare;

// Trie par lettrine d'abord : sinon la ponctuation et les accents éparpillent une
// même lettre en plusieurs endroits, et l'alphabet mène au mauvais. # ferme la marche.
export function sortByLetter(songs, field) {
  return songs
    .map((song) => ({ song, rank: ALPHABET.indexOf(letterOf(song[field])) }))
    .sort((a, b) => a.rank - b.rank
      || compareFr(a.song[field] || '', b.song[field] || '')
      || compareFr(a.song.title || '', b.song.title || ''))
    .map(({ song }) => song);
}

// ---- Planches de l'Index ----------------------------------------------------

// L'Index se lit sur deux colonnes. Sur toute la longueur du répertoire, il faudrait
// descendre jusqu'à M puis remonter chercher N : il est donc découpé en planches, qui
// tiennent chacune à peu près dans un écran et se lisent l'une après l'autre.
// `songs` est déjà trié ; sans `field` (tri par date), il n'y a pas de lettrine.
const PLATE = 30; // lignes par planche, toutes colonnes confondues ; une lettrine en vaut une
export function plates(songs, field) {
  const sections = [];
  for (const song of songs) {
    const letter = field ? letterOf(song[field]) : '';
    const last = sections[sections.length - 1];
    if (last && last.letter === letter && last.songs.length < PLATE - 2) last.songs.push(song);
    else sections.push({ letter, more: last?.letter === letter, songs: [song] });
  }
  const out = [];
  let room = 0;
  for (const section of sections) {
    const cost = section.songs.length + (section.letter ? 1 : 0);
    if (cost > room) { out.push([]); room = PLATE; } // la première section ouvre toujours une planche
    out[out.length - 1].push(section);
    room -= cost;
  }
  return out;
}
