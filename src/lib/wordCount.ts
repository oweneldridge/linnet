import { EACH_CHARS, RUN_CHARS } from './wordChars';

// A dot or comma joins digits into one word: 3.14, 1,000.
const WORD = new RegExp(`[${EACH_CHARS}]|(?:[${RUN_CHARS}]|(?<=[0-9])[.,](?=[0-9]))+`, 'g');

const FRONTMATTER = /^﻿?---\r?\n(?:[^\n]*\n)*?---(?:\r?\n|$)/;

export function countWords(text: string): number {
  return text.match(WORD)?.length ?? 0;
}

export function countableText(doc: string): string {
  return doc.replace(FRONTMATTER, '');
}
