import { describe, expect, it } from 'vitest';
import {
  findBrokenPatches,
  findMisrouted,
  readStatuses,
  readUnsupportedList,
} from './everyPatch.mjs';

const patches = [
  { id: 'themes', name: 'Themes' },
  { id: 'shimmer', name: 'Shimmer style' },
  { id: 'dream', name: 'Dream mode' },
];
const readme =
  "<details>\n<summary>1 patches don't work on X yet</summary>\n\n`shimmer`\n\n</details>\n\n`dream`";
const problemsFor = log =>
  findBrokenPatches({
    patches,
    statuses: readStatuses(log, patches),
    unsupported: readUnsupportedList(readme),
  });

describe('findBrokenPatches', () => {
  it('accepts working patches and the ones the README lists', () => {
    expect(
      problemsFor(
        '    ✓ Themes: 3 colors\n    ⊘ Shimmer style: not yet\n    ✓ Dream mode — flag'
      )
    ).toEqual(['dream: missing from the report']);
    expect(
      problemsFor(
        '    ✓ Themes: 3 colors\n    ⊘ Shimmer style: not yet\n    ✓ Dream mode: flag'
      )
    ).toEqual([]);
  });

  it('reports a patch that stopped working or is not mentioned at all', () => {
    expect(
      problemsFor('    ⊘ Themes: gone\n    ⊘ Shimmer style: not yet')
    ).toEqual([
      'themes: does not work: Themes: gone',
      'dream: missing from the report',
    ]);
  });

  it('reports a README entry that is out of date', () => {
    expect(
      problemsFor(
        '    ✓ Themes: a\n    ✓ Shimmer style: a\n    ✓ Dream mode: a'
      )
    ).toEqual([
      "shimmer: the README says it doesn't work, but: Shimmer style: a",
    ]);
  });

  it('reports a supported patch that is off, failed or only partly applied', () => {
    for (const mark of ['○', '✗', '⚠']) {
      expect(
        problemsFor(
          `    ${mark} Themes: x\n    ⊘ Shimmer style: a\n    ✓ Dream mode: a`
        )
      ).toEqual(['themes: does not work: Themes: x']);
    }
  });
});

describe('findMisrouted', () => {
  const request = (kind, text) => ({
    kind,
    body: { model: 'main', tools: [{}], system: [{ text }] },
  });
  const check = marker =>
    findMisrouted({
      requests: [
        request('explore', 'You search files.'),
        request('all-tools', 'You write code.'),
      ],
      edits: [['You search files.', 'You write code. Search.']],
      transform: body => ({
        ...body,
        model: body.system[0].text.includes(marker) ? 'small' : body.model,
      }),
      models: { explore: 'small' },
    });

  it('sends edited requests through the real routing', () => {
    expect(check('Search.')).toEqual([]);
    expect(check('You write code.')).toEqual([
      { kind: 'all-tools', model: 'small', wanted: 'main' },
    ]);
    expect(check('nothing')).toEqual([
      { kind: 'explore', model: 'main', wanted: 'small' },
    ]);
  });

  it('does not edit text that another edit wrote', () => {
    const [found] = findMisrouted({
      requests: [request('all-tools', 'First text. Second text.')],
      edits: [
        ['First text.', 'Second text.'],
        ['Second text.', 'Third text.'],
      ],
      transform: body => ({ ...body, model: body.system[0].text }),
      models: {},
    });
    expect(found.model).toBe('Second text. Third text.');
  });
});
