import test, { describe } from 'node:test';
import assert from 'node:assert';
import {
  isChord,
  parseSong,
  transposeChord,
  detectKey,
  renderSongHTML,
  foldText,
  sheetSummary,
  sourceLines,
} from './parser.js';

describe('parser.js tests', () => {
  describe('isChord()', () => {
    test('valid simple chords', () => {
      assert.strictEqual(isChord('C'), true);
      assert.strictEqual(isChord('G'), true);
      assert.strictEqual(isChord('A#'), true);
      assert.strictEqual(isChord('Bb'), true);
    });

    test('valid complex chords', () => {
      assert.strictEqual(isChord('Am'), true);
      assert.strictEqual(isChord('Cmaj7'), true);
      assert.strictEqual(isChord('D/F#'), true);
      assert.strictEqual(isChord('Gsus4'), true);
      assert.strictEqual(isChord('F#m7b5'), true);
      assert.strictEqual(isChord('Cadd9'), true);
      assert.strictEqual(isChord('Bdim'), true);
      assert.strictEqual(isChord('C+'), true);
      assert.strictEqual(isChord('G(/B)'), false); // The parser does not match `(/B)` as a bass because the `/` must precede the base immediately.
    });

    test('invalid chords', () => {
      assert.strictEqual(isChord(''), false);
      assert.strictEqual(isChord(null), false);
      assert.strictEqual(isChord('Hello'), false);
      assert.strictEqual(isChord('[C]'), false);
      assert.strictEqual(isChord('H'), false);
      assert.strictEqual(isChord('C/H'), false); // Base note H is invalid
    });
  });

  describe('parseSong()', () => {
    test('empty or whitespace', () => {
      assert.deepStrictEqual(parseSong(''), [{ type: 'space' }]);
      assert.deepStrictEqual(parseSong('   '), [{ type: 'space' }]);
      assert.deepStrictEqual(parseSong('\n\n'), [
        { type: 'space' },
        { type: 'space' },
        { type: 'space' },
      ]);
    });

    test('sections', () => {
      assert.deepStrictEqual(parseSong('[Chorus]'), [{ type: 'section', label: 'Chorus' }]);
      assert.deepStrictEqual(parseSong('{title: My Song}'), [{ type: 'section', label: 'title: My Song' }]);
    });

    test('chordpro inline format', () => {
      const raw = '[C]Hello [G]world';
      const expected = [{
        type: 'line',
        segments: [
          { chord: 'C', text: 'Hello ' },
          { chord: 'G', text: 'world' }
        ]
      }];
      assert.deepStrictEqual(parseSong(raw), expected);
    });

    test('chordpro inline with no initial text', () => {
      const raw = 'Intro [C] [G]';
      const expected = [{
        type: 'line',
        segments: [
          { chord: '', text: 'Intro ' },
          { chord: 'C', text: ' ' },
          { chord: 'G', text: '' }
        ]
      }];
      assert.deepStrictEqual(parseSong(raw), expected);
    });

    test('ultimate guitar format (chords over lyrics)', () => {
      const raw = 'C     G\nHello world';
      const expected = [{
        type: 'line',
        segments: [
          { chord: 'C', text: 'Hello ' },
          { chord: 'G', text: 'world' }
        ]
      }];
      assert.deepStrictEqual(parseSong(raw), expected);
    });

    test('ultimate guitar format (chords over nothing)', () => {
      const raw = 'C G';
      const expected = [{
        type: 'line',
        segments: [
          { chord: 'C', text: '  ' }, // Needs to keep spacing
          { chord: 'G', text: '  ' }
        ]
      }];
      assert.deepStrictEqual(parseSong(raw), expected);
    });

    test('lyrics line without chords', () => {
      const raw = 'Just a normal line of text';
      const expected = [{
        type: 'line',
        segments: [
          { chord: '', text: 'Just a normal line of text' }
        ]
      }];
      assert.deepStrictEqual(parseSong(raw), expected);
    });
  });

  describe('transposeChord()', () => {
    test('positive transposition', () => {
      assert.strictEqual(transposeChord('C', 2), 'D');
      assert.strictEqual(transposeChord('C', 1), 'C#');
      assert.strictEqual(transposeChord('B', 1), 'C');
    });

    test('negative transposition', () => {
      assert.strictEqual(transposeChord('C', -1), 'B');
      assert.strictEqual(transposeChord('G', -2), 'F');
    });

    test('complex chords transposition', () => {
      assert.strictEqual(transposeChord('Am', 2), 'Bm');
      assert.strictEqual(transposeChord('Cmaj7', 2), 'Dmaj7');
      assert.strictEqual(transposeChord('D/F#', 2), 'E/G#');
      assert.strictEqual(transposeChord('Bb', 2), 'C');
    });

    test('zero or no transposition', () => {
      assert.strictEqual(transposeChord('C', 0), 'C');
      assert.strictEqual(transposeChord('C', undefined), 'C');
    });

    test('unknown chord part fallback', () => {
      assert.strictEqual(transposeChord('H', 2), 'H');
    });

    test('special no-chord cases', () => {
      assert.strictEqual(transposeChord('N.C.', 2), 'N.C.');
      assert.strictEqual(transposeChord('N.C.', -1), 'N.C.');
      assert.strictEqual(transposeChord('NC', 3), 'NC');
      assert.strictEqual(transposeChord('NC', -5), 'NC');
    });

    test('flat to sharp normalization', () => {
      assert.strictEqual(transposeChord('Db', 0), 'Db'); // Transposition with 0 returns original
      assert.strictEqual(transposeChord('Db', 1), 'D');
      assert.strictEqual(transposeChord('Eb', 1), 'E');
      assert.strictEqual(transposeChord('Gb', 1), 'G');
      assert.strictEqual(transposeChord('Ab', 1), 'A');
      assert.strictEqual(transposeChord('Bb', 1), 'B');

      assert.strictEqual(transposeChord('Db', -1), 'C');
      assert.strictEqual(transposeChord('Eb', -1), 'D');
    });

    test('large transposition intervals (modulo arithmetic)', () => {
      assert.strictEqual(transposeChord('C', 12), 'C');
      assert.strictEqual(transposeChord('C', 13), 'C#');
      assert.strictEqual(transposeChord('C', -12), 'C');
      assert.strictEqual(transposeChord('C', -13), 'B');
      assert.strictEqual(transposeChord('G', 24), 'G');
      assert.strictEqual(transposeChord('G', -24), 'G');
      assert.strictEqual(transposeChord('Am', 12), 'Am');
      assert.strictEqual(transposeChord('Am', -12), 'Am');
    });
  });

  describe('detectKey()', () => {
    test('simple key detection', () => {
      assert.strictEqual(detectKey('[C]Hello'), 'C');
      assert.strictEqual(detectKey('[Am]Hello'), 'Am');
    });

    test('skips non-chord elements', () => {
      assert.strictEqual(detectKey('Title\n[Chorus]\n[G]Hello'), 'G');
    });

    test('strips complex qualities', () => {
      assert.strictEqual(detectKey('[Cmaj7]Hello'), 'C');
      assert.strictEqual(detectKey('[F#m7b5]Hello'), 'F#m');
      assert.strictEqual(detectKey('[D/F#]Hello'), 'D');
    });

    test('detects key from complex chord qualities', () => {
      assert.strictEqual(detectKey('[A#m9]Hello'), 'A#m');
      assert.strictEqual(detectKey('[Dbmaj7]Hello'), 'Db');
      assert.strictEqual(detectKey('[Gsus4]Hello'), 'G');
    });

    test('skips invalid chords', () => {
      assert.strictEqual(detectKey('[H]Hello [C]World'), 'C');
      assert.strictEqual(detectKey('Not a chord\n[Am]World'), 'Am');
    });

    test('detects key from Ultimate Guitar format', () => {
      const raw = 'C     G\nHello world';
      assert.strictEqual(detectKey(raw), 'C');

      const rawComplex = 'Am7       D9\nSomething else';
      assert.strictEqual(detectKey(rawComplex), 'Am');
    });

    test('detects key from realistic ChordPro sheet', () => {
      const raw = `
{title: Let It Be}
[Verse 1]
When I [C]find myself in [G]times of trouble
Mother [Am]Mary [F]comes to me
Speaking [C]words of wisdom, [G]let it [F]be [C]
      `;
      assert.strictEqual(detectKey(raw), 'C');
    });

    test('returns empty string if no chords', () => {
      assert.strictEqual(detectKey('Just some text'), '');
    });

    // Harden — detectKey retournait le PREMIER accord et l'app l'affiche comme
    // « tonalité » : faux dès qu'un morceau n'attaque pas sur la tonique.
    // L'heuristique pondère désormais fréquence + ouverture + cadence finale.
    test('ne se laisse plus piéger par un démarrage sur le IV', () => {
      const raw = '[C]Debut sur le quatre [G]puis la tonique\n[G]encore [D]cinq [G]tonique\n[C]quatre [G]fin';
      assert.strictEqual(detectKey(raw), 'G');
    });

    test('à égalité parfaite, le premier accord reste la réponse', () => {
      // Garde-fou anti-régression : le bonus de cadence ne doit jamais
      // dépasser le bonus d'ouverture, sinon tout duo d'accords bascule.
      assert.strictEqual(detectKey('C     G\nHello world'), 'C');
      assert.strictEqual(detectKey('Am7       D9\nSomething else'), 'Am');
    });
  });

  describe('renderSongHTML()', () => {
    test('renders sections and lines', () => {
      const raw = '[Verse]\n[C]Hello';
      const html = renderSongHTML(raw);
      assert.ok(html.includes('<div class="section">Verse</div>'));
      assert.ok(html.includes('<span class="chord">C</span>'));
      assert.ok(html.includes('<span class="lyric">Hello</span>'));
    });

    test('renders with transposition', () => {
      const raw = '[C]Hello';
      const html = renderSongHTML(raw, { semitones: 2 });
      assert.ok(html.includes('<span class="chord">D</span>')); // Transposed C to D
    });

    const lyrics = (html) => [...html.matchAll(/<span class="lyric">([^<]*)/g)].map((m) => m[1]);

    test('un mot coupe par un accord reste d un seul tenant', () => {
      const html = renderSongHTML('[A]Warm smell ris[E]ing up');
      const word = html.slice(html.indexOf('<span class="word">'));
      assert.deepStrictEqual(lyrics(word), ['ris', 'ing ', 'up']);
      assert.ok(word.includes('<span class="chord">E</span><span class="lyric">ing </span>'));
    });

    test('un long passage sans accord peut passer a la ligne aux espaces', () => {
      const html = renderSongHTML('[G]On a dark desert');
      assert.deepStrictEqual(lyrics(html), ['On ', 'a ', 'dark ', 'desert']);
    });

    test('un accord plus long que sa syllabe ne creuse pas les paroles', () => {
      const html = renderSongHTML('[C#m7]a b c d e');
      assert.ok(html.includes('<span class="chord">C#m7</span><span class="lyric">a b </span>'));
    });

    test('une suite d accords seuls garde ses points de coupure', () => {
      assert.ok(!renderSongHTML('[C][G][Am]').includes('class="word"'));
    });

    test('escapes HTML', () => {
      const raw = '[C]1 < 2 & 3 > 1';
      const html = renderSongHTML(raw);
      assert.ok(html.includes('&lt;'));
      assert.ok(html.includes('&gt;'));
      assert.ok(html.includes('&amp;'));
    });

    test('escapes quotes in HTML', () => {
      const raw = '[C]Text with "double" and \'single\' quotes';
      const html = renderSongHTML(raw);
      assert.ok(html.includes('&quot;double&quot;'));
      assert.ok(html.includes('&#39;single&#39;'));
    });
  });

  describe('foldText()', () => {
    test('ignore les accents, la casse et les ligatures', () => {
      assert.strictEqual(foldText('La Bohème'), 'la boheme');
      assert.strictEqual(foldText('FRANÇAIS'), 'francais');
      assert.strictEqual(foldText('Cœur de pirate'), 'coeur de pirate');
    });

    test('rapproche les deux apostrophes', () => {
      assert.strictEqual(foldText('L’Aventurier'), foldText("l'aventurier"));
    });

    test('laisse les accords intacts et accepte une valeur absente', () => {
      assert.strictEqual(foldText('F#m7'), 'f#m7');
      assert.strictEqual(foldText(undefined), '');
    });
  });
});

test('sheetSummary compte les accords differents et les parties titrees', () => {
  const raw = '[Verse 1]\nAm   C   Am\nLa la la la\n\n[Chorus]\n[F]La [G]la [Am]la\nN.C.\n';
  assert.deepStrictEqual(sheetSummary(raw), { chords: 4, parts: 2, key: 'Am' });
});

test('sheetSummary : des paroles seules, ou rien, ne donnent aucun accord', () => {
  assert.deepStrictEqual(sheetSummary('Il etait une fois\nune chanson'), { chords: 0, parts: 0, key: '' });
  assert.deepStrictEqual(sheetSummary(''), { chords: 0, parts: 0, key: '' });
});

test('sourceLines : un depart par item, une ligne d accords et ses paroles n en font qu un', () => {
  const raw = '[Verse]\nAm   C\nLa la la\n\nG   F\nD   A\n[F]La [G]la\nla la';
  assert.deepStrictEqual(sourceLines(raw), [0, 1, 3, 4, 5, 6, 7]);
  assert.strictEqual(sourceLines(raw).length, parseSong(raw).length);
});
