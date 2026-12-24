// ============================================================
// chords.js — dictionnaire des doigtés de guitare
//
// Données pures, sans DOM : chords.test.js recalcule les NOTES de chaque doigté
// et les compare à la théorie. Module à part pour ça : tant que ce tableau
// vivait dans app.js, des doigtés faux (F#, G#, F#m, F#m7) sont passés inaperçus.
//
// frets : une valeur par corde, du mi GRAVE (index 0) au mi aigu (index 5).
//         -1 = corde étouffée (×), 0 = à vide (○), n = frette n.
// barre : frette du barré ; les cordes couvertes se déduisent de frets.
// ============================================================

export const CHORD_DICT = {
  'C':    { frets: [-1, 3, 2, 0, 1, 0] },
  'D':    { frets: [-1,-1, 0, 2, 3, 2] },
  'E':    { frets: [ 0, 2, 2, 1, 0, 0] },
  'G':    { frets: [ 3, 2, 0, 0, 0, 3] },
  'A':    { frets: [-1, 0, 2, 2, 2, 0] },
  'Am':   { frets: [-1, 0, 2, 2, 1, 0] },
  'Em':   { frets: [ 0, 2, 2, 0, 0, 0] },
  'Dm':   { frets: [-1,-1, 0, 2, 3, 1] },
  'F':    { frets: [-1,-1, 3, 2, 1, 1], barre: 1 },
  'C7':   { frets: [-1, 3, 2, 3, 1, 0] },
  'D7':   { frets: [-1,-1, 0, 2, 1, 2] },
  'E7':   { frets: [ 0, 2, 0, 1, 0, 0] },
  'G7':   { frets: [ 3, 2, 0, 0, 0, 1] },
  'A7':   { frets: [-1, 0, 2, 0, 2, 0] },
  'B7':   { frets: [-1, 2, 1, 2, 0, 2] },
  'Em7':  { frets: [ 0, 2, 0, 0, 0, 0] },
  'Am7':  { frets: [-1, 0, 2, 0, 1, 0] },
  'Dm7':  { frets: [-1,-1, 0, 2, 1, 1] },
  'Cadd9':{ frets: [-1, 3, 2, 0, 3, 3] },
  'Dsus4':{ frets: [-1,-1, 0, 2, 3, 3] },
  'Asus4':{ frets: [-1, 0, 2, 2, 3, 0] },
  'Esus4':{ frets: [ 0, 2, 2, 2, 0, 0] },
  'Bm':   { frets: [-1, 2, 4, 4, 3, 2], barre: 2 },
  'F#m':  { frets: [ 2, 4, 4, 2, 2, 2], barre: 2 },
  // Variantes orthographiques (transpositions fréquentes)
  'A#':   { frets: [-1, 1, 3, 3, 3, 1], barre: 1 },
  'Bb':   { frets: [-1, 1, 3, 3, 3, 1], barre: 1 },
  'C#':   { frets: [-1, 4, 6, 6, 6, 4], barre: 4 },
  'Db':   { frets: [-1, 4, 6, 6, 6, 4], barre: 4 },
  'D#':   { frets: [-1, 6, 8, 8, 8, 6], barre: 6 },
  'Eb':   { frets: [-1, 6, 8, 8, 8, 6], barre: 6 },
  'F#':   { frets: [ 2, 4, 4, 3, 2, 2], barre: 2 },
  'Gb':   { frets: [ 2, 4, 4, 3, 2, 2], barre: 2 },
  'G#':   { frets: [ 4, 6, 6, 5, 4, 4], barre: 4 },
  'Ab':   { frets: [ 4, 6, 6, 5, 4, 4], barre: 4 },
  'B':    { frets: [-1, 2, 4, 4, 4, 2], barre: 2 },
  'C#m':  { frets: [-1, 4, 6, 6, 5, 4], barre: 4 },
  'Dbm':  { frets: [-1, 4, 6, 6, 5, 4], barre: 4 },
  'D#m':  { frets: [-1, 6, 8, 8, 7, 6], barre: 6 },
  'Ebm':  { frets: [-1, 6, 8, 8, 7, 6], barre: 6 },
  'F#m7': { frets: [ 2, 4, 2, 2, 2, 2], barre: 2 },
  'Bm7':  { frets: [-1, 2, 4, 2, 3, 2], barre: 2 },
};

// Cordes extrêmes du barré : [première, dernière], ou null sans barré.
export function barreSpan({ frets, barre }) {
  if (!barre) return null;
  return [frets.indexOf(barre), frets.lastIndexOf(barre)];
}
