// parser.js — Parser de grilles d'accords ChordPro + Ultimate Guitar
// ---------------------------------------------------------------------------
// Deux formats d'entrée supportés :
//   1) ChordPro inline    : "[C]Hello [G]world"
//   2) Ultimate Guitar     : ligne d'accords AU-DESSUS de la ligne de paroles
//
// API publique :
//   parseSong(raw)                      -> modèle interne (array d'items)
//   renderSongHTML(raw, opts)           -> string HTML prête à injecter
//   transposeChord(chord, semitones)    -> accord transposé
//   detectKey(raw)                      -> premier accord rencontré, '' si aucun
// ---------------------------------------------------------------------------

// --- Détection d'accord -----------------------------------------------------
// Un accord = fondamentale [A-G] + altération (#/b) + qualité + basse /X
export function isChord(token) {
  if (!token) return false;
  const m = token.match(/^([A-G][#b]?)([^/]*)(?:\/([A-G][#b]?))?$/);
  if (!m) return false;
  const quality = m[2];
  return /^(m|maj|min|dim|aug|sus|add|M|°|ø|\+|\d|#|b|\(|\))*$/.test(quality);
}

// Retourne true si TOUS les tokens non-vides sont des accords
function isChordLine(line) {
  const trimmed = line.trim();
  if (trimmed === '') return false;
  const tokens = trimmed.split(/\s+/);
  return tokens.every(isChord);
}

// --- Echappement HTML -------------------------------------------------------
function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// --- Parsing ChordPro inline ------------------------------------------------
// "[C]Hello [G]world" -> [{chord:'C', text:'Hello '}, {chord:'G', text:'world'}]
function parseChordPro(line) {
  const segs = [];
  const re = /\[([^\]]+)\]/g;
  let last = 0;
  let pendingChord = '';
  let m;
  while ((m = re.exec(line)) !== null) {
    const text = line.slice(last, m.index);
    if (segs.length === 0 && pendingChord === '') {
      if (text) segs.push({ chord: '', text });
    } else {
      segs.push({ chord: pendingChord, text });
    }
    pendingChord = m[1];
    last = re.lastIndex;
  }
  segs.push({ chord: pendingChord, text: line.slice(last) });
  return segs;
}

// --- Parsing Ultimate Guitar (accord au-dessus des paroles) -----------------
function parseChordOverLyric(chordLine, lyricLine) {
  const chords = [];
  const re = /(\S+)/g;
  let m;
  while ((m = re.exec(chordLine)) !== null) {
    chords.push({ chord: m[1], col: m.index });
  }
  if (chords.length === 0) return [{ chord: '', text: lyricLine }];

  const segs = [];
  if (chords[0].col > 0) {
    segs.push({ chord: '', text: lyricLine.slice(0, chords[0].col) });
  }
  for (let k = 0; k < chords.length; k++) {
    const start = chords[k].col;
    const end = k + 1 < chords.length
      ? chords[k + 1].col
      : Math.max(lyricLine.length, chordLine.length);
    let text = lyricLine.slice(start, end);
    // Pas de parole sous cet accord (ligne instrumentale, ou parole plus courte
    // que la ligne d'accords) : on conserve l'espacement de la ligne d'accords
    // pour ne pas coller les accords entre eux. Largeur >= accord + 1 espace.
    if (text.trim() === '') {
      text = ' '.repeat(Math.max(end - start, chords[k].chord.length + 1));
    }
    segs.push({ chord: chords[k].chord, text });
  }
  return segs;
}

// --- Parsing complet d'un morceau ------------------------------------------
// Retourne une liste d'items : { type:'section'|'line'|'space', ... }
export function parseSong(raw) { return readSheet(raw).items; }

// Pour chaque item de parseSong, la ligne de la grille où il commence.
export function sourceLines(raw) { return readSheet(raw).starts; }

function readSheet(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const out = [];
  const starts = [];

  for (let i = 0; i < lines.length; i++) { // un tour = un item, jamais zéro ni deux
    starts.push(i);
    const line = lines[i];
    const trimmed = line.trim();

    // Ligne vide → espacement
    if (trimmed === '') {
      out.push({ type: 'space' });
      continue;
    }

    // En-tête de section [Verse], [Chorus]… (mais PAS un accord seul comme [Em])
    const sec = trimmed.match(/^\[([^\]]+)\]$/);
    if (sec && !isChord(sec[1])) {
      out.push({ type: 'section', label: sec[1] });
      continue;
    }

    // Directive ChordPro {title: ...}
    const dir = trimmed.match(/^\{(.+)\}$/);
    if (dir) {
      out.push({ type: 'section', label: dir[1] });
      continue;
    }

    // ChordPro inline (contient au moins un [xxx])
    if (/\[[^\]]+\]/.test(line)) {
      out.push({ type: 'line', segments: parseChordPro(line) });
      continue;
    }

    // Ultimate Guitar : ligne d'accords suivie de paroles
    if (isChordLine(line)) {
      const next = lines[i + 1];
      const nextIsLyric =
        next !== undefined &&
        next.trim() !== '' &&
        !isChordLine(next) &&
        !/\[[^\]]+\]/.test(next);
      if (nextIsLyric) {
        out.push({ type: 'line', segments: parseChordOverLyric(line, next) });
        i++;
      } else {
        out.push({ type: 'line', segments: parseChordOverLyric(line, '') });
      }
      continue;
    }

    // Ligne de paroles simple (sans accord)
    out.push({ type: 'line', segments: [{ chord: '', text: line }] });
  }

  return { items: out, starts };
}

// --- Transposition ----------------------------------------------------------
const SCALE = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_TO_SHARP = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };

export function transposeChord(chord, semitones) {
  if (!semitones) return chord;
  if (chord === 'N.C.' || chord === 'NC') return chord;
  return chord.replace(/([A-G][#b]?)/g, (root) => {
    const norm = FLAT_TO_SHARP[root] || root;
    const idx = SCALE.indexOf(norm);
    if (idx === -1) return root;
    return SCALE[(idx + semitones + 1200) % 12];
  });
}

// --- Détection de la tonalité (premier accord rencontré) --------------------
export function detectKey(raw) {
  const items = parseSong(raw);
  // Fondamentales (+ qualité mineure) dans l'ordre d'apparition.
  const roots = [];
  for (const item of items) {
    if (item.type !== 'line') continue;
    for (const seg of item.segments) {
      if (seg.chord && isChord(seg.chord)) {
        const m = seg.chord.match(/^([A-G][#b]?)(m(?!aj|in))?/);
        roots.push(m ? m[1] + (m[2] || '') : seg.chord);
      }
    }
  }
  if (!roots.length) return '';

  // Harden (critique) — cette fonction retournait le PREMIER accord rencontré
  // et l'app l'affiche comme « tonalité », sur la carte et dans le Lecteur.
  // C'est faux pour tout morceau qui n'attaque pas sur la tonique (démarrage
  // sur le IV ou le vi : très courant). Pour un produit dont le domaine EST la
  // tonalité, afficher faux est pire que ne rien afficher.
  //
  // Heuristique : fréquence, plus un bonus d'ouverture et un bonus de cadence
  // finale (le dernier accord d'une grille est très souvent la tonique). Les
  // deux bonus sont ÉGAUX et le départage se fait sur l'ordre d'apparition,
  // pour que deux accords à égalité parfaite retombent sur le premier — le
  // comportement historique reste donc vrai partout où rien ne le contredit.
  //
  // Ça reste une heuristique, pas une analyse harmonique : une grille modale
  // ou un emprunt prolongé peuvent encore la tromper.
  const score = new Map();
  const firstSeen = new Map();
  roots.forEach((r, i) => {
    score.set(r, (score.get(r) || 0) + 1);
    if (!firstSeen.has(r)) firstSeen.set(r, i);
  });
  const BONUS = 1;
  score.set(roots[0], score.get(roots[0]) + BONUS);
  score.set(roots[roots.length - 1], score.get(roots[roots.length - 1]) + BONUS);

  let best = roots[0];
  for (const [root, s] of score) {
    const bestScore = score.get(best);
    if (s > bestScore || (s === bestScore && firstSeen.get(root) < firstSeen.get(best))) {
      best = root;
    }
  }
  return best;
}

// Ce que l'app a compris d'une grille : accords différents, parties titrées, tonalité.
export function sheetSummary(raw) {
  const chords = new Set();
  let parts = 0;
  for (const item of parseSong(raw)) {
    if (item.type === 'section') parts += 1;
    if (item.type !== 'line') continue;
    for (const { chord } of item.segments) if (chord && isChord(chord) && !/^N\.?C/.test(chord)) chords.add(chord);
  }
  return { chords: chords.size, parts, key: detectKey(raw) };
}

// --- Rendu d'une liste de segments ------------------------------------------
// Un segment = un accord + tout le texte jusqu'à l'accord suivant. Rendu tel
// quel (un seul bloc insécable), le retour à la ligne tombait SUR l'accord, donc
// souvent au milieu d'un mot (« risin | g »), et un long passage sans accord
// débordait de l'écran. On découpe donc aux espaces, avec deux garde-fous :
//   - le premier morceau reste au moins aussi long que son accord : sinon
//     l'accord élargirait le bloc et creuserait un trou dans les paroles ;
//   - les morceaux d'un même mot coupé par un accord sont réunis dans un .word,
//     qui passe à la ligne d'un seul tenant.
function splitAtSpaces(text, minLength) {
  const parts = [];
  for (const token of text.match(/\s*\S+\s*|\s+/g) || ['']) {
    if (parts.length === 1 && parts[0].length < minLength) parts[0] += token;
    else parts.push(token);
  }
  return parts;
}

function renderSegments(segs, semitones) {
  const words = [[]]; // blocs regroupés par mot
  for (const s of segs) {
    const chord = (semitones && s.chord ? transposeChord(s.chord, semitones) : s.chord) || '';
    splitAtSpaces(s.text || '', chord.length).forEach((text, i) => {
      words[words.length - 1].push(
        `<span class="unit"><span class="chord">${i ? '' : esc(chord)}</span>` +
        `<span class="lyric">${text ? esc(text) : ' '}</span></span>`,
      );
      // Texte vide = accord seul : la coupure reste permise juste après.
      if (!text || /\s$/.test(text)) words.push([]);
    });
  }
  return words
    .map((units) => (units.length > 1 ? `<span class="word">${units.join('')}</span>` : units.join('')))
    .join('');
}

// --- Rendu HTML complet du morceau ------------------------------------------
// opts = { semitones: 0 }  (transposition appliquée pendant le rendu)
export function renderSongHTML(raw, opts = {}) {
  const semitones = opts.semitones || 0;
  return parseSong(raw)
    .map((item) => {
      if (item.type === 'space') return `<div class="line-space"></div>`;
      if (item.type === 'section') return `<div class="section">${esc(item.label)}</div>`;
      return `<div class="line">${renderSegments(item.segments, semitones)}</div>`;
    })
    .join('');
}

// Texte comparable pour la recherche : sans accents ni casse, ligatures et
// apostrophes ramenées à ce que l'on tape (« boheme » trouve « La Bohème »).
export function foldText(text) {
  return String(text ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/œ/g, 'oe').replace(/æ/g, 'ae').replace(/[’ʼ]/g, "'");
}
