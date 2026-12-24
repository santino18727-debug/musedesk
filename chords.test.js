import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CHORD_DICT, barreSpan } from './chords.js';

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLATS = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };
const OPEN = ['E', 'A', 'D', 'G', 'B', 'E'].map((n) => NOTES.indexOf(n)); // du mi grave au mi aigu
const INTERVALS = {
  '': [0, 4, 7], m: [0, 3, 7], 7: [0, 4, 7, 10], m7: [0, 3, 7, 10],
  sus4: [0, 5, 7], add9: [0, 2, 4, 7],
};

describe('chords.js', () => {
  for (const [name, { frets, barre }] of Object.entries(CHORD_DICT)) {
    test(`${name} joue les bonnes notes`, () => {
      const [, letter, quality] = name.match(/^([A-G][#b]?)(.*)$/);
      const root = NOTES.indexOf(FLATS[letter] || letter);
      assert.ok(INTERVALS[quality], `qualite inconnue du test : ${quality}`);
      const played = new Set(frets.flatMap((f, i) => (f < 0 ? [] : [(OPEN[i] + f - root + 24) % 12])));
      const wrong = [...played].filter((n) => !INTERVALS[quality].includes(n));
      // Seule la quinte (7) peut manquer : usage courant, ex. C7 ouvert.
      const missing = INTERVALS[quality].filter((n) => n !== 7 && !played.has(n));
      assert.deepStrictEqual({ wrong, missing }, { wrong: [], missing: [] });
      assert.strictEqual(frets.length, 6);
      if (barre) {
        const [from, to] = barreSpan(CHORD_DICT[name]);
        assert.ok(from >= 0 && to > from, 'barre sans corde');
        assert.ok(frets.slice(from, to + 1).every((f) => f >= barre), 'corde sous le barre');
      }
    });
  }
});
