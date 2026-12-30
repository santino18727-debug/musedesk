import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempoCurve, durationLabel, dropIndex, neighbours, programmeKey } from './programme.js';

test('moins de trois tempos connus : pas de courbe', () => {
  assert.equal(tempoCurve([]), null);
  assert.equal(tempoCurve([90, null, 120, undefined, '']), null);
});

test('le plus rapide touche le haut, le plus lent le bas, les points sont centres', () => {
  const { points, line } = tempoCurve([60, 105, 150, 80]);
  assert.deepEqual(points.map((p) => p.x), [12.5, 37.5, 62.5, 87.5]);
  assert.deepEqual([points[0].y, points[1].y, points[2].y], [100, 50, 0]);
  assert.equal(line.split(' ').length, 4);
});

test('seuls les deux extremes portent leur chiffre, au premier morceau concerne', () => {
  const { points } = tempoCurve([60, 150, 60, 150, 100]);
  assert.deepEqual(points.map((p) => p.label), ['60', '150 bpm', '', '', '']);
});

test('deux extremes voisins et presque egaux ne superposent pas leurs chiffres', () => {
  const labels = (values) => tempoCurve(values).points.map((p) => p.label).filter(Boolean);
  const flat = Array(8).fill(98);
  assert.deepEqual(labels([...flat, 100, 96]), ['100 bpm']);
  assert.deepEqual(labels([...flat, 110, 96]), ['110 bpm', '96']);
  assert.deepEqual(labels([100, ...flat, 96]), ['100 bpm', '96']);
});

test('un concert au tempo egal reste une ligne plate au milieu', () => {
  const { points } = tempoCurve([90, 90, 90]);
  assert.deepEqual(points.map((p) => p.y), [50, 50, 50]);
  assert.deepEqual(points.map((p) => p.label), ['90 bpm', '', '']);
});

test('un petit ecart ne dessine pas de montagnes', () => {
  const ys = tempoCurve([90, 94, 90]).points.map((p) => p.y);
  assert.ok(Math.max(...ys) - Math.min(...ys) < 11);
});

test('un morceau sans tempo se pose sur le trait, sans le casser', () => {
  const { points, line } = tempoCurve([null, 60, null, 100, 80, null]);
  assert.equal(points[2].bpm, null);
  assert.equal(points[2].y, (points[1].y + points[3].y) / 2);
  assert.equal(points[0].y, points[1].y);
  assert.equal(points[5].y, points[4].y);
  assert.equal(line.split(' ').length, 3);
});

test('durationLabel : minutes puis heures', () => {
  assert.deepEqual([1, 10, 15, 16, 20].map(durationLabel), ['4 min', '40 min', '1 h', '1 h 04', '1 h 20']);
});

test('dropIndex : la place annoncee par le repere est celle obtenue', () => {
  const drop = (from, over, after) => {
    const list = ['a', 'b', 'c', 'd'];
    const [moved] = list.splice(from, 1);
    list.splice(dropIndex(from, over, after), 0, moved);
    return list.join('');
  };
  assert.equal(drop(0, 2, true), 'bcad');
  assert.equal(drop(0, 2, false), 'bacd');
  assert.equal(drop(3, 1, false), 'adbc');
  assert.equal(drop(3, 1, true), 'abdc');
  assert.equal(drop(1, 1, true), 'abcd');
  assert.equal(drop(1, 0, true), 'abcd');
});

test('neighbours : la position se relit sur le morceau joue, meme si la liste a change', () => {
  assert.deepEqual(neighbours(['a', 'b', 'c'], 'b', 1), { at: 1, prev: 0, next: 2 });
  assert.deepEqual(neighbours(['b', 'c'], 'b', 1), { at: 0, prev: -1, next: 1 }); // « a » retire
});

test('neighbours : le morceau joue est retire, le suivant a pris sa place', () => {
  assert.deepEqual(neighbours(['a', 'c'], 'b', 1), { at: 1, prev: 0, next: 1 });
  assert.deepEqual(neighbours(['a', 'b'], 'c', 2), { at: 2, prev: 1, next: 2 }); // c'etait le dernier
  assert.deepEqual(neighbours([], 'a', 3), { at: 3, prev: -1, next: 0 });
});

test('programmeKey : l ordre et les reglages comptent, sauf ceux du morceau affiche', () => {
  const key = (ids, overrides) => programmeKey(ids, overrides, 'a');
  const plain = key(['a', 'b'], {});
  assert.notEqual(key(['b', 'a'], {}), plain);
  assert.notEqual(key(['a', 'b'], { b: { semitones: 0, capo: 2 } }), plain);
  assert.equal(key(['a', 'b'], { a: { semitones: 3, capo: 1 } }), plain);
  assert.equal(key(['a', 'b'], { b: { semitones: 0, capo: 0 } }), plain);
  assert.equal(key(['a', 'b'], undefined), plain);
});
