// Tests de bibliotheque.js — cadran des tonalités, lettrines, planches de l'Index.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIFTHS, fifthOf, dialKey, dialSegments, ALPHABET, letterOf, sortByLetter, plates } from './bibliotheque.js';

const song = (title, artist = '') => ({ title, artist });

test('fifthOf : chaque tonalité du cadran retrouve sa case', () => {
  FIFTHS.forEach(([major, minor], i) => {
    assert.equal(fifthOf(major), i, major);
    assert.equal(fifthOf(minor), i, minor);
    assert.equal(dialKey(major), major);
    assert.equal(dialKey(minor), minor);
  });
});

test('dialKey : deux noms du même son tombent sur la même case', () => {
  const same = { Gb: 'F#', 'C#': 'Db', 'G#': 'Ab', 'D#': 'Eb', 'A#': 'Bb', Cb: 'B', 'B#': 'C', 'E#': 'F', Fb: 'E',
    Gbm: 'F#m', Dbm: 'C#m', Abm: 'G#m', Ebm: 'D#m', 'A#m': 'Bbm', Cbm: 'Bm', 'E#m': 'Fm' };
  for (const [key, name] of Object.entries(same)) assert.equal(dialKey(key), name, key);
});

test('fifthOf : sans tonalité reconnue, pas de case', () => {
  for (const key of ['', undefined, null, 'H', 'La', 'Cmaj7', 'c']) {
    assert.equal(fifthOf(key), null);
    assert.equal(dialKey(key), '');
  }
});

test('dialSegments : 24 cases, C en haut, G juste à droite, mineures à l’intérieur', () => {
  const segments = dialSegments();
  assert.equal(segments.length, 24);
  const of = (key) => segments.find((s) => s.key === key);
  assert.equal(of('C').x, 0);
  assert.ok(of('C').y < 0);
  assert.ok(of('G').x > 0 && of('F').x < 0);
  assert.ok(Math.hypot(of('Am').x, of('Am').y) < Math.hypot(of('C').x, of('C').y));
  assert.ok(segments.every((s) => !/NaN|undefined/.test(s.path)));
});

test('letterOf : accents, ligatures et ponctuation ne comptent pas', () => {
  const cases = { Élégie: 'E', 'Œuvre': 'O', "'Round Midnight": 'R', '(I Can’t Get No) Satisfaction': 'I',
    '« Ça ira »': 'C', '99 Luftballons': '#', '…': '#', '': '#', 'Калинка': '#' };
  for (const [title, letter] of Object.entries(cases)) assert.equal(letterOf(title), letter, title);
  assert.equal(letterOf(undefined), '#');
});

test('sortByLetter : une lettre ne se retrouve jamais à deux endroits', () => {
  const titles = ['Zombie', "'Round Midnight", 'Étoile', 'Riders', '99 Luftballons', 'Eleanor Rigby', '(Sittin’ On) The Dock', 'Angie'];
  const letters = sortByLetter(titles.map((t) => song(t)), 'title').map((s) => letterOf(s.title));
  assert.deepEqual(letters, ['A', 'E', 'E', 'R', 'R', 'S', 'Z', '#']);
  assert.deepEqual([...new Set(letters)], letters.filter((l, i) => l !== letters[i - 1]));
});

test('sortByLetter : par artiste, puis par titre ; sans artiste, à la fin', () => {
  const songs = [song('Yesterday', 'The Beatles'), song('Sans nom'), song('Hurt', 'Johnny Cash'), song('Blackbird', 'The Beatles')];
  assert.deepEqual(sortByLetter(songs, 'artist').map((s) => s.title), ['Hurt', 'Blackbird', 'Yesterday', 'Sans nom']);
  assert.equal(songs[0].title, 'Yesterday', 'la liste reçue reste intacte');
});

const library = (counts) => sortByLetter(
  Object.entries(counts).flatMap(([l, n]) => Array.from({ length: n }, (_, i) => song(`${l}${String(i).padStart(3, '0')}`))), 'title');
const flat = (pages) => pages.flat().flatMap((s) => s.songs);

test('plates : tous les morceaux, dans l’ordre, sans planche démesurée', () => {
  for (const counts of [{ a: 1 }, { a: 3, b: 70, c: 2 }, Object.fromEntries([...'abcdefghijklmnopqrstuvwxyz'].map((l, i) => [l, 1 + (i * 7) % 12]))]) {
    const songs = library(counts);
    const pages = plates(songs, 'title');
    assert.deepEqual(flat(pages), songs);
    for (const page of pages) {
      const rows = page.reduce((n, s) => n + s.songs.length + 1, 0);
      assert.ok(rows <= 30, `${rows} lignes`);
    }
  }
  assert.deepEqual(plates([], 'title'), []);
});

test('plates : une longue lettre se poursuit, sa suite est annoncée', () => {
  const sections = plates(library({ s: 70 }), 'title').flat();
  assert.deepEqual(sections.map((s) => s.more), [false, true, true]);
  assert.ok(sections.every((s) => s.letter === 'S'));
});

test('plates : rangés par date, les morceaux n’ont pas de lettrine', () => {
  const songs = [song('Zombie'), song('Angie')];
  const [[section]] = plates(songs, '');
  assert.equal(section.letter, '');
  assert.deepEqual(section.songs, songs);
});

test('ALPHABET : vingt-six lettres, puis le reste', () => {
  assert.equal(ALPHABET.length, 27);
  assert.equal(ALPHABET.at(-1), '#');
});
