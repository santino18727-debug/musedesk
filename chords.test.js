import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { findChord, barreSpan, QUALITIES } from './chords.js';

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLATS = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };
const OPEN = ['E', 'A', 'D', 'G', 'B', 'E'].map((n) => NOTES.indexOf(n)); // du mi grave au mi aigu
// Écrit ici indépendamment des formes de chords.js : c'est la référence.
const INTERVALS = {
  '': [0, 4, 7], m: [0, 3, 7], 5: [0, 7], 6: [0, 4, 7, 9], m6: [0, 3, 7, 9],
  7: [0, 4, 7, 10], m7: [0, 3, 7, 10], maj7: [0, 4, 7, 11], m7b5: [0, 3, 6, 10],
  9: [0, 2, 4, 7, 10], m9: [0, 2, 3, 7, 10], maj9: [0, 2, 4, 7, 11], add9: [0, 2, 4, 7],
  sus2: [0, 2, 7], sus4: [0, 5, 7], '7sus4': [0, 5, 7, 10],
  dim: [0, 3, 6], dim7: [0, 3, 6, 9], aug: [0, 4, 8],
};

describe('findChord()', () => {
  for (const quality of QUALITIES) {
    test(`toutes les fondamentales en « ${quality || 'majeur'} » jouent les bonnes notes`, () => {
      const want = INTERVALS[quality];
      assert.ok(want, 'qualite absente de la reference du test');
      for (const letter of [...NOTES, ...Object.keys(FLATS)]) {
        const name = letter + quality;
        const chord = findChord(name);
        assert.ok(chord, `${name} introuvable`);
        const { frets, barre } = chord;
        const root = NOTES.indexOf(FLATS[letter] || letter);
        const sounding = frets.flatMap((f, i) => (f < 0 ? [] : [(OPEN[i] + f - root + 24) % 12]));
        const wrong = sounding.filter((n) => !want.includes(n));
        // Seule la quinte (7) peut manquer : usage courant, ex. C7 ouvert.
        const missing = want.filter((n) => n !== 7 && !sounding.includes(n));
        assert.deepStrictEqual({ name, wrong, missing }, { name, wrong: [], missing: [] });
        assert.strictEqual(sounding[0], 0, `${name} : la basse n'est pas la fondamentale`);

        assert.ok(frets.length === 6 && frets.every((f) => f >= -1 && f <= 12), `${name} : hors du manche`);
        const fretted = frets.filter((f) => f > 0);
        assert.ok(Math.max(...fretted) - Math.min(...fretted) <= 3, `${name} : ecart injouable`);
        if (!barre) {
          assert.ok(frets.includes(0) || new Set(fretted).size <= 4, `${name} : trop de doigts`);
        } else {
          const [from, to] = barreSpan(chord);
          assert.ok(from >= 0 && to > from, `${name} : barre sans corde`);
          assert.ok(frets.slice(from, to + 1).every((f) => f >= barre), `${name} : corde sous le barre`);
        }
      }
    });
  }

  test('enharmonies et ecritures equivalentes donnent le meme doigte', () => {
    for (const [a, b] of [['Bb', 'A#'], ['Gbm7', 'F#m7'], ['Cmin', 'Cm'], ['CM7', 'Cmaj7'], ['Dsus', 'Dsus4'], ['B°', 'Bdim'], ['Fø', 'Fm7b5'], ['G+', 'Gaug']]) {
      assert.deepStrictEqual(findChord(a), findChord(b), `${a} / ${b}`);
    }
  });

  test('un accord inconnu renvoie null, jamais un doigte approximatif', () => {
    for (const name of ['C13', 'Cm11', 'H', '', 'Cconstructor']) assert.strictEqual(findChord(name), null, name);
  });
});
