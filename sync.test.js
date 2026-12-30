import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameCopy } from './sync.js';

const at = (id, updatedAt) => ({ id, updatedAt });
const EMPTY = { songs: [], setlists: [] };
const HERE = { songs: [at('a', '2026-12-10'), at('b', '2026-12-11')], setlists: [at('s', '2026-12-12')] };

test('un fichier neuf ou vide n est jamais pris pour une copie a jour', () => {
  assert.equal(sameCopy(EMPTY, HERE), false);
  assert.equal(sameCopy(EMPTY, EMPTY), true);
});

test('memes elements aux memes dates : rien a renvoyer, quel que soit l ordre', () => {
  assert.equal(sameCopy({ songs: [...HERE.songs].reverse(), setlists: HERE.setlists }, HERE), true);
});

test('une date, une suppression ou une setlist de difference, et la copie repart', () => {
  assert.equal(sameCopy({ ...HERE, songs: [at('a', '2026-12-10'), at('b', '2026-12-01')] }, HERE), false);
  assert.equal(sameCopy({ ...HERE, songs: [HERE.songs[0]] }, HERE), false);
  assert.equal(sameCopy({ ...HERE, setlists: [] }, HERE), false);
});
