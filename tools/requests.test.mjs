import { describe, expect, it } from 'vitest';
import { editText, editsBetween } from './lib/requests.mjs';

const program = texts => new Map(texts.map((text, cid) => [cid, text]));

describe('editText', () => {
  const FIRST = 'The first long line of text.';
  const SECOND = 'The second long line of text.';
  const edit = (text, stock, patched) =>
    editText(text, editsBetween(program(stock), program(patched)));

  it('replaces the texts that were edited', () => {
    expect(
      edit(`${FIRST} ${SECOND}`, [FIRST, SECOND], ['A changed first.', SECOND])
    ).toBe(`A changed first. ${SECOND}`);
  });

  it('does not edit text that another edit wrote', () => {
    expect(
      edit(`${FIRST} ${SECOND}`, [FIRST, SECOND], [SECOND, 'A third line.'])
    ).toBe(`${SECOND} A third line.`);
  });

  it('leaves a longer text alone when only its part was edited elsewhere', () => {
    const whole = `Rules: ${FIRST} And more.`;
    expect(edit(`${whole} ${FIRST}`, [FIRST, whole], ['', whole])).toBe(
      `${whole} `
    );
  });
});
