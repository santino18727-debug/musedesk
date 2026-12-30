/**
 * S7 — Garde-fou contre le footgun `?v=N` : tous les modules ES sont versionnés
 * manuellement (`./x.js?v=N`) et dupliqués dans plusieurs fichiers. Si l'un
 * diverge, le navigateur peut charger deux instances d'un même module (ex. deux
 * connexions IndexedDB). Ce test échoue en CI (`node --test`) si les `?v=` ne
 * sont pas tous identiques — il bloque le déploiement Pages avant la casse.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
// Relevée dans le dossier, pas tenue à la main : reccobeats.js y manquait et chargeait
// tout seul une ancienne version.
const FILES = readdirSync(HERE).filter((f) => f === 'index.html' || (f.endsWith('.js') && !f.endsWith('.test.js')));

test('tous les ?v= sont cohérents entre les fichiers', () => {
  const versions = new Set();
  const occurrences = [];
  for (const f of FILES) {
    const content = readFileSync(join(HERE, f), 'utf8');
    for (const m of content.matchAll(/\?v=(\d+)/g)) {
      versions.add(m[1]);
      occurrences.push(`${f}=v${m[1]}`);
    }
  }
  assert.equal(
    versions.size, 1,
    `?v= divergents (${[...versions].join(', ')}) — ${occurrences.join(', ')}`
  );
});
