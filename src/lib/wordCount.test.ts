import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { countableText, countWords } from './wordCount';

const CASES = 'parity/cases';
const GOLDENS = 'parity/goldens';

type Step = { do: string; what?: string; name?: string; path?: string };

function wordProbes() {
  const probes: { label: string; doc: string; expected: { words: number; characters: number } }[] = [];
  for (const id of readdirSync(CASES)) {
    const golden = join(GOLDENS, id, 'observations.json');
    if (!existsSync(golden)) continue;
    const steps: Step[] = JSON.parse(readFileSync(join(CASES, id, 'steps.json'), 'utf8'));
    const observed = JSON.parse(readFileSync(golden, 'utf8'));
    for (const s of steps) {
      if (s.do !== 'observe' || s.what !== 'words') continue;
      probes.push({
        label: `${id} ${s.name}`,
        doc: readFileSync(join(CASES, id, 'vault', s.path as string), 'utf8'),
        expected: observed[s.name as string],
      });
    }
  }
  return probes;
}

describe('recorded counts', () => {
  const probes = wordProbes();

  it('finds the recorded probes', () => {
    expect(probes.length).toBeGreaterThanOrEqual(91);
  });

  it.each(probes.map((p) => [p.label, p] as const))('%s', (_label, p) => {
    const text = countableText(p.doc);
    expect({ words: countWords(text), characters: text.length }).toEqual(p.expected);
  });
});

describe('countWords', () => {
  it.each([
    ['', 0],
    ['   \n\t', 0],
    ['one two', 2],
    ['foo - bar', 3],
    ['well-known', 1],
    ['foo--bar', 1],
    ["don't", 1],
    ['don’t', 2],
    ['snake_case', 2],
    ['a/b', 2],
    ['3.14', 1],
    ['1,000', 1],
    ['e.g.', 2],
    ['foo—bar', 2],
    ['a…b', 2],
    ['a1b2', 1],
    ['#tag', 1],
    ['你好', 2],
    ['ひら', 2],
    ['カタ', 2],
    ['한국어', 1],
    ['Hello你好world', 4],
    ['。、', 0],
    ['ＡＢＣ１２３', 1],
    ['\u{1F600}', 0],
    ['word\u{1F600}word', 2],
    ['\u{1D4B3}', 0],
  ])('%j counts %i', (text, words) => {
    expect(countWords(text)).toBe(words);
  });
});

describe('countableText', () => {
  it.each([
    ['removes a block', '---\na: 1\n---\nbody\n', 'body\n'],
    ['removes a CRLF block', '---\r\na: 1\r\n---\r\nbody', 'body'],
    ['removes an empty block', '---\n---\nbody', 'body'],
    ['removes a block after a byte order mark', '﻿---\na: 1\n---\nbody\n', 'body\n'],
    ['removes a block closed at the end of the file', '---\na: 1\n---', ''],
    ['removes invalid YAML', '---\n: : :\n---\nbody', 'body'],
    ['leaves a second block', '---\na\n---\n---\nb\n---\n', '---\nb\n---\n'],
    ['keeps a note with no closing fence', '---\na: 1\n', '---\na: 1\n'],
    ['keeps a note with a blank first line', '\n---\na\n---\n', '\n---\na\n---\n'],
    ['keeps a note with a space before the fence', ' ---\na\n---\n', ' ---\na\n---\n'],
    ['keeps a note with a trailing space on the fence', '--- \na\n---\n', '--- \na\n---\n'],
    ['keeps a note with four dashes', '----\na\n---\n', '----\na\n---\n'],
    ['keeps a note with text after the closing fence', '---\na\n---body\n', '---\na\n---body\n'],
    ['keeps a note closed with dots', '---\na\n...\n', '---\na\n...\n'],
  ])('%s', (_name, doc, expected) => {
    expect(countableText(doc)).toBe(expected);
  });
});
