import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickRestored, putBackSongs, readRecord, hasOnlyDemos } from './db.js';

const NOW = '2026-12-30T12:00:00.000Z';
const song = (updatedAt, extra = {}) => ({ id: 'a', title: 'Creep', updatedAt, ...extra });
const gone = (updatedAt) => ({ id: 'a', deleted: true, deletedAt: updatedAt, updatedAt });

test('une copie plus ancienne n ecrase pas la version de l appareil', () => {
  assert.equal(pickRestored(song('2026-12-29'), song('2026-12-10'), NOW), null);
});

test('a date egale, l appareil garde sa version', () => {
  assert.equal(pickRestored(song('2026-12-10'), song('2026-12-10'), NOW), null);
});

test('une copie plus recente remplace la version de l appareil', () => {
  const incoming = song('2026-12-29');
  assert.equal(pickRestored(song('2026-12-10'), incoming, NOW), incoming);
});

test('un morceau absent de l appareil est ajoute', () => {
  const incoming = song('2026-12-10');
  assert.equal(pickRestored(undefined, incoming, NOW), incoming);
});

test('une suppression notee dans la copie n efface jamais un morceau present', () => {
  assert.equal(pickRestored(song('2026-12-10'), gone('2026-12-29'), NOW), null);
});

test('un morceau supprime ici revient, redate pour survivre a la synchro', () => {
  const back = pickRestored(gone('2026-12-29'), song('2026-12-10'), NOW);
  assert.equal(back.title, 'Creep');
  assert.equal(back.deleted, undefined);
  assert.equal(back.updatedAt, NOW);
});

test('deux suppressions : la plus recente est gardee', () => {
  const later = gone('2026-12-29');
  assert.equal(pickRestored(gone('2026-12-10'), later, NOW), later);
  assert.equal(pickRestored(later, gone('2026-12-10'), NOW), null);
});

const list = (songIds, extra = {}) => ({ id: 's', name: 'Cafe', songIds, overrides: {}, updatedAt: '2026-12-29', ...extra });

test('un morceau revenu reprend sa place et sa transposition dans la setlist', () => {
  const copy = list(['a', 'b', 'c'], { overrides: { b: { semitones: -2, capo: 0 } } });
  const back = putBackSongs(list(['a', 'c']), copy, new Set(['b']), NOW);
  assert.deepEqual(back.songIds, ['a', 'b', 'c']);
  assert.deepEqual(back.overrides, { b: { semitones: -2, capo: 0 } });
  assert.equal(back.updatedAt, NOW);
});

test('il se cale sur l ordre actuel de la setlist, et en tete s il ouvrait le concert', () => {
  const copy = list(['a', 'b', 'c']);
  assert.deepEqual(putBackSongs(list(['c', 'a', 'd']), copy, new Set(['b']), NOW).songIds, ['c', 'a', 'b', 'd']);
  assert.deepEqual(putBackSongs(list(['b', 'c']), copy, new Set(['a']), NOW).songIds, ['a', 'b', 'c']);
});

test('un morceau retire de la setlist sans etre supprime n y revient pas', () => {
  assert.equal(putBackSongs(list(['a']), list(['a', 'b']), new Set(), NOW), null);
});

test('une setlist supprimee, ici ou dans la copie, n est pas completee', () => {
  assert.equal(putBackSongs(undefined, list(['a']), new Set(['a']), NOW), null);
  assert.equal(putBackSongs({ ...list([]), deleted: true }, list(['a']), new Set(['a']), NOW), null);
  assert.equal(putBackSongs(list([]), { id: 's', deleted: true }, new Set(['a']), NOW), null);
});

test('un enregistrement sans identifiant est ecarte', () => {
  for (const raw of [null, 'x', {}, { id: '' }, { id: 7 }, { id: { a: 1 } }]) assert.equal(readRecord(raw, 'song'), null);
});

test('un morceau aux champs mal types est remis en etat', () => {
  const r = readRecord({ id: 'a', title: 1999, artist: null, tags: 'rock', updatedAt: 5, favorite: true }, 'song');
  assert.deepEqual([r.title, r.artist, r.content, r.tags, r.updatedAt, r.favorite], ['1999', '', '', [], '', true]);
});

test('une setlist sans liste de morceaux est remise en etat', () => {
  const r = readRecord({ id: 's', name: 'Jam', updatedAt: 5 }, 'setlist');
  assert.deepEqual([r.name, r.songIds, r.overrides, r.updatedAt], ['Jam', [], {}, '']);
});

const demo = (id, more = {}) => ({ id, demo: true, createdAt: NOW, updatedAt: NOW, ...more });

test('un appareil neuf n a que des exemples intacts, suppressions comprises', () => {
  assert.equal(hasOnlyDemos([demo('a'), demo('b')], [demo('s')]), true);
  assert.equal(hasOnlyDemos([], []), true);
  assert.equal(hasOnlyDemos([demo('a'), { id: 'b', deleted: true, updatedAt: NOW }], []), true);
});

test('un exemple modifie, un morceau ou une setlist a soi, et l appareil n est plus neuf', () => {
  assert.equal(hasOnlyDemos([demo('a', { updatedAt: '2027-01-01T00:00:00Z' })], []), false);
  assert.equal(hasOnlyDemos([demo('a'), { id: 'b', createdAt: NOW, updatedAt: NOW }], []), false);
  assert.equal(hasOnlyDemos([demo('a')], [{ id: 's', createdAt: NOW, updatedAt: NOW }]), false);
});

test('une partie de batterie jointe a un exemple compte deja comme du travail', () => {
  assert.equal(hasOnlyDemos([demo('a'), demo('b')], [], ['fs-handle', 'drum-midi:zzz']), true);
  assert.equal(hasOnlyDemos([demo('a'), demo('b')], [], ['drum-midi:b']), false);
});
