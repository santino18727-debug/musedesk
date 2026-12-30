import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameCopy, readable, newerThan, syncErrorText } from './sync.js';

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

test('ce qui vient d un fichier est remis aux types attendus, les illisibles ecartes', () => {
  const [song, ...others] = readable([{ id: 'a', title: 2112, tags: 'rock' }, null, { title: 'sans id' }], 'song');
  assert.equal(song.title, '2112');
  assert.deepEqual(song.tags, []);
  assert.equal(others.length, 0);
  assert.deepEqual(readable(undefined, 'setlist'), []);
});

test('un identifiant en double garde sa version la plus recente, dans les deux ordres', () => {
  const old = { id: 'a', title: 'Ancienne', updatedAt: '2026-12-01' };
  const recent = { id: 'a', title: 'Recente', updatedAt: '2026-12-20' };
  assert.deepEqual(readable([recent, old], 'song').map((s) => s.title), ['Recente']);
  assert.deepEqual(readable([old, recent], 'song').map((s) => s.title), ['Recente']);
});

test('la copie n apporte que ce qui manque ici ou est plus recent, suppressions comprises', () => {
  const local = [at('a', '2026-12-10'), { ...at('b', '2026-12-10'), deleted: true }, at('c', '2026-12-10'), at('d')];
  const remote = [at('a', '2026-12-10'), at('b', '2026-12-01'), { ...at('c', '2026-12-11'), deleted: true }, at('d', '2026-12-01'), at('e')];
  assert.deepEqual(newerThan(local, remote).map((r) => r.id), ['c', 'd', 'e']);
  assert.deepEqual(newerThan(local, []), []);
});

test('les erreurs du navigateur sont dites en francais, les notres passent telles quelles', () => {
  const said = (name) => syncErrorText(new DOMException('in english', name));
  assert.match(said('NotFoundError'), /supprim/);
  assert.match(said('NotAllowedError'), /refus/);
  assert.match(said('QuotaExceededError'), /place/);
  assert.match(said('InvalidStateError'), /illisible/);
  assert.match(syncErrorText(new TypeError('Failed to fetch')), /seau/);
  assert.match(syncErrorText(undefined), /illisible/);
  assert.equal(syncErrorText(new Error('ce fichier est abîmé.')), 'ce fichier est abîmé.');
});
