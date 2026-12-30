// programme.js — calculs du programme de concert (vue Setlists).
// Fonctions pures : aucun DOM, aucune base, aucun effet de bord à l'import.
import { normalizeBpm } from './drums.js?v=48';

// En dessous de trois tempos connus, un trait ne raconte rien : la courbe se cache.
export const MIN_TEMPOS = 3;
// Écart minimal couvert par la hauteur du tracé. Sans lui, un concert qui va de 90
// à 94 dessinerait les mêmes montagnes qu'un concert qui va de 60 à 150.
const MIN_SPAN = 40;

// Courbe des tempos, un point par morceau, en pourcentages du cadre (y = 0 en haut).
// Un morceau sans tempo (`bpm: null`) se pose sur le trait, entre ses voisins connus.
// Rend null s'il y a moins de MIN_TEMPOS tempos.
export function tempoCurve(values) {
  const bpms = values.map(normalizeBpm);
  const known = bpms.flatMap((bpm, i) => (bpm === null ? [] : [i]));
  if (known.length < MIN_TEMPOS) return null;

  const min = Math.min(...known.map((i) => bpms[i]));
  const max = Math.max(...known.map((i) => bpms[i]));
  const span = Math.max(max - min, MIN_SPAN);
  const base = (min + max - span) / 2;
  const heightOf = (i) => 100 - ((bpms[i] - base) / span) * 100;
  const between = (i) => {
    const prev = known.filter((k) => k < i).pop();
    const next = known.find((k) => k > i);
    if (prev === undefined) return heightOf(next);
    if (next === undefined) return heightOf(prev);
    return heightOf(prev) + ((heightOf(next) - heightOf(prev)) * (i - prev)) / (next - prev);
  };

  const highest = bpms.indexOf(max);
  const low = bpms.indexOf(min);
  // Sur un téléphone, deux extrêmes voisins et presque égaux écriraient « 100 bpm96 » :
  // seul le plus rapide garde alors son chiffre.
  const touching = max - min < 12 && Math.abs(highest - low) * 9 <= bpms.length;
  const lowest = min === max || touching ? -1 : low;
  const points = bpms.map((bpm, i) => ({
    x: ((i + 0.5) * 100) / bpms.length,
    y: bpm === null ? between(i) : heightOf(i),
    bpm,
    // Seuls les deux extrêmes portent leur chiffre : dix nombres ne se lisent pas.
    label: i === highest ? `${max} bpm` : i === lowest ? `${min}` : '',
  }));
  return { points, line: known.map((i) => `${points[i].x},${points[i].y}`).join(' ') };
}

// Durée approximative, à quatre minutes le morceau faute de durée connue.
export function durationLabel(count) {
  const min = count * 4;
  if (min < 60) return `${min} min`;
  return min % 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}` : `${min / 60} h`;
}

// Nouvelle place d'un morceau lâché avant ou après un autre, une fois retiré de la
// sienne. Rend `from` quand le geste ne change rien.
export function dropIndex(from, over, after) {
  const target = over + (after ? 1 : 0);
  return from < target ? target - 1 : target;
}

// Positions voisines du morceau joué. Une synchro peut raccourcir la liste pendant le
// concert : la position se relit sur le morceau, sinon « suivant » en sautait un. Si c'est
// lui qu'on a retiré, le suivant a pris sa place.
export function neighbours(ids, songId, index) {
  const at = ids.indexOf(songId);
  if (at >= 0) return { at, prev: at - 1, next: at + 1 };
  const gap = Math.min(index, ids.length);
  return { at: index, prev: gap - 1, next: gap };
}

// Ordre et réglages d'un programme, sauf ceux du morceau affiché : ils voyagent déjà avec
// l'état, les compter renverrait tout le programme à chaque appui sur ±½.
export function programmeKey(songIds, overrides, currentId) {
  return JSON.stringify(songIds.map((id) => {
    const { semitones = 0, capo = 0 } = (id !== currentId && overrides?.[id]) || {};
    return [id, semitones, capo];
  }));
}
