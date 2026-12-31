// ============================================================
// chords.js — doigtés de guitare
//
// API : findChord('F#m7') -> { frets, barre? } ou null si l'accord est inconnu.
//
// Deux sources, dans cet ordre :
//   1. OPEN   : positions ouvertes, écrites à la main (celles qu'on joue vraiment) ;
//   2. SHAPES : formes déplaçables le long du manche, posées sur la fondamentale.
//      Une forme écrite une fois couvre les 12 tonalités : c'est ce qui évite
//      les trous après transposition, et les fautes de recopie.
//
// Données et calcul purs, sans DOM : chords.test.js recalcule les NOTES de
// chaque doigté et les compare à la théorie.
//
// frets : une valeur par corde, du mi GRAVE (index 0) au mi aigu (index 5).
//         -1 = corde étouffée (×), 0 = à vide (○), n = frette n.
// barre : frette du barré ; les cordes couvertes se déduisent de frets.
// ============================================================

const SEMITONE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
// Hauteur d'une fondamentale, en demi-tons depuis do : ('G', 'b') -> 6.
export const rootPitch = (letter, accidental) =>
  SEMITONE[letter] + (accidental === '#' ? 1 : accidental === 'b' ? -1 : 0);
const STRINGS = [SEMITONE.E, SEMITONE.A, SEMITONE.D]; // cordes portant la fondamentale

// Écritures équivalentes -> qualité canonique (les clés de SHAPES).
const ALIASES = {
  maj: '', M: '', min: 'm', M7: 'maj7', min7: 'm7', M9: 'maj9', min9: 'm9', min6: 'm6',
  sus: 'sus4', '7sus': '7sus4', '4': 'sus4', '2': 'sus2', '+': 'aug', '°': 'dim', '°7': 'dim7',
  'ø': 'm7b5', 'ø7': 'm7b5', 'm7(b5)': 'm7b5', '(add9)': 'add9',
};

const OPEN = {
  'C':    [-1, 3, 2, 0, 1, 0],
  'D':    [-1,-1, 0, 2, 3, 2],
  'G':    [ 3, 2, 0, 0, 0, 3],
  'Dm':   [-1,-1, 0, 2, 3, 1],
  'C7':   [-1, 3, 2, 3, 1, 0],
  'D7':   [-1,-1, 0, 2, 1, 2],
  'G7':   [ 3, 2, 0, 0, 0, 1],
  'B7':   [-1, 2, 1, 2, 0, 2],
  'Dm7':  [-1,-1, 0, 2, 1, 1],
  'Cmaj7':[-1, 3, 2, 0, 0, 0],
  'Dmaj7':[-1,-1, 0, 2, 2, 2],
  'Fmaj7':[-1,-1, 3, 2, 1, 0],
  'Gmaj7':[ 3, 2, 0, 0, 0, 2],
  'Cadd9':[-1, 3, 2, 0, 3, 3],
  'Eadd9':[ 0, 2, 2, 1, 0, 2],
  'Gadd9':[ 3, 0, 0, 2, 0, 3],
  'Aadd9':[-1, 0, 2, 4, 2, 0],
  'Dsus4':[-1,-1, 0, 2, 3, 3],
  'Dsus2':[-1,-1, 0, 2, 3, 0],
  'D7sus4':[-1,-1, 0, 2, 1, 3],
  'C6':   [-1, 3, 2, 2, 1, 0],
  'D6':   [-1,-1, 0, 2, 0, 2],
  'E6':   [ 0, 2, 2, 1, 2, 0],
  'G6':   [ 3, 2, 0, 0, 0, 0],
  'Dm6':  [-1,-1, 0, 2, 0, 1],
  'Em6':  [ 0, 2, 2, 0, 2, 0],
  'A9':   [-1, 0, 2, 4, 2, 3],
  'Aaug': [-1, 0, 3, 2, 2, 1],
};
const OPEN_BARRE = { 'F': { frets: [-1,-1, 3, 2, 1, 1], barre: 1 } };

// Formes déplaçables : frettes relatives à la fondamentale (r = 0), jouée sur la
// corde `on` (0 = mi grave, 1 = la, 2 = ré). null = corde étouffée. barre : tenue d'un
// seul doigt sur la frette de la fondamentale. min : première frette jouable.
const _ = null;
const E = (barre, ...f) => ({ on: 0, barre, min: 0, f });
const A = (barre, ...f) => ({ on: 1, barre, min: 0, f });
const D = (...f) => ({ on: 2, barre: false, min: 0, f: [_, _, ...f] });
const from = (min, shape) => ({ ...shape, min });
const SHAPES = {
  '':     [E(true, 0, 2, 2, 1, 0, 0), A(true, _, 0, 2, 2, 2, 0)],
  m:      [E(true, 0, 2, 2, 0, 0, 0), A(true, _, 0, 2, 2, 1, 0)],
  7:      [E(true, 0, 2, 0, 1, 0, 0), A(true, _, 0, 2, 0, 2, 0)],
  m7:     [E(true, 0, 2, 0, 0, 0, 0), A(true, _, 0, 2, 0, 1, 0)],
  maj7:   [E(true, 0, 2, 1, 1, 0, 0), A(true, _, 0, 2, 1, 2, 0)],
  sus4:   [E(true, 0, 2, 2, 2, 0, 0), A(true, _, 0, 2, 2, 3, 0)],
  '7sus4':[E(true, 0, 2, 0, 2, 0, 0), A(true, _, 0, 2, 0, 3, 0)],
  sus2:   [A(true, _, 0, 2, 2, 0, 0), D(0, 2, 3, 0)],
  5:      [E(false, 0, 2, 2, _, _, _), A(false, _, 0, 2, 2, _, _)],
  6:      [A(false, _, 0, 2, 2, 2, 2), D(0, 2, 0, 2)],
  m6:     [A(false, _, 0, 2, 2, 1, 2), D(0, 2, 0, 1)],
  add9:   [from(3, A(false, _, 0, -1, -3, 0, _)), E(true, 0, 2, 2, 1, 0, 2)],
  9:      [from(1, A(false, _, 0, -1, 0, 0, 0)), E(true, 0, 2, 0, 1, 0, 2)],
  m9:     [from(2, A(false, _, 0, -2, 0, 0, _)), E(true, 0, 2, 0, 0, 0, 2)],
  maj9:   [from(1, A(false, _, 0, -1, 1, 0, _)), E(true, 0, 2, 1, 1, 0, 2)],
  dim:    [A(false, _, 0, 1, 2, 1, _), D(0, 1, 3, 1)],
  dim7:   [from(1, A(false, _, 0, 1, -1, 1, _)), A(false, _, 0, 1, 2, 1, 2), D(0, 1, 0, 1)],
  m7b5:   [A(false, _, 0, 1, 0, 1, _), D(0, 1, 1, 1)],
  aug:    [from(2, A(false, _, 0, -1, -2, -2, _)), D(0, 3, 3, 2)],
};
export const QUALITIES = Object.keys(SHAPES);

const cache = new Map();

export function findChord(name) {
  if (!cache.has(name)) cache.set(name, lookup(name));
  return cache.get(name);
}

function lookup(name) {
  const m = /^([A-G])([#b]?)(.*)$/.exec(name);
  if (!m) return null;
  const quality = Object.hasOwn(ALIASES, m[3]) ? ALIASES[m[3]] : m[3];
  if (!Object.hasOwn(SHAPES, quality)) return null;
  const canonical = m[1] + m[2] + quality;
  if (Object.hasOwn(OPEN, canonical)) return { frets: OPEN[canonical] };
  if (Object.hasOwn(OPEN_BARRE, canonical)) return OPEN_BARRE[canonical];

  const root = rootPitch(m[1], m[2]);
  // Parmi les formes possibles, la plus proche du sillet.
  let best = null;
  for (const shape of SHAPES[quality]) {
    let pos = (root - STRINGS[shape.on] + 24) % 12;
    if (pos < shape.min) pos += 12;
    if (!best || pos < best.pos) best = { pos, shape };
  }
  const { pos, shape } = best;
  const frets = shape.f.map((f) => (f === null ? -1 : f + pos));
  return shape.barre && pos > 0 ? { frets, barre: pos } : { frets };
}

// Cordes extrêmes du barré : [première, dernière], ou null sans barré.
export function barreSpan({ frets, barre }) {
  if (!barre) return null;
  return [frets.indexOf(barre), frets.lastIndexOf(barre)];
}
