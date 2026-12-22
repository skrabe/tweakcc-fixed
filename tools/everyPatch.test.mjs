import { describe, expect, it } from 'vitest';
import {
  checkRequests,
  findBrokenPatches,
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

describe('checkRequests', () => {
  const request = (folder, text, extra = {}) => ({
    folder,
    body: {
      model: 'main',
      tools: [{}],
      system: [{ text }],
      messages: [],
      ...extra,
    },
  });
  const LISTS =
    'Available agent types for the Agent tool:\n\n# MCP Server Instructions\n\nThe following skills are available for use with the Skill tool:';
  const requests = [
    request('explore', 'You search files.'),
    request('explore', 'You name a session.', { tools: [] }),
    request('all-tools', 'You write code.', {
      messages: [{ role: 'system', content: LISTS }],
    }),
  ];
  const check = ({ marker = 'Search.', keepsLists = false, ...rest } = {}) =>
    checkRequests({
      requests,
      edits: {
        edits: [['You search files.', 'You write code. Search.']],
        uneditedTextsWith: () => [],
      },
      transform: body => ({
        ...body,
        model: body.system[0].text.includes(marker) ? 'small' : body.model,
        messages: keepsLists ? body.messages : [],
      }),
      models: { explore: 'small' },
      ...rest,
    });

  it('sends edited requests through the real routing', () => {
    expect(check()).toEqual([]);
    expect(check({ marker: 'You write code.' })).toEqual([
      'a other request (all-tools) goes to small, not main',
    ]);
    expect(check({ marker: 'nothing' })).toEqual([
      'a explore request (explore) goes to main, not small',
    ]);
  });

  it('also checks requests without tools', () => {
    expect(check({ marker: 'You name' })).toContain(
      'a other request (explore) goes to small, not main'
    );
  });

  it('reports lists that are still sent and kinds it never saw', () => {
    expect(check({ keepsLists: true })).toHaveLength(3);
    expect(
      check({ models: { explore: 'small', classifier: 'small' } })
    ).toEqual(['no captured request has: classifier']);
  });
});
