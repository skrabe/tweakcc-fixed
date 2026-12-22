import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { applyProxyPromptRule } from '../src/aot/preloadRuntime';
import { splitTemplateByInterpolations } from '../src/aot/prompts';
import {
  findEditsThatDidNotLand,
  readEmbeddedProxy,
} from './lib/editsLand.mjs';

const splitInTools = createRequire(import.meta.url)(
  './lib/aotInventory.cjs'
).splitTemplateByInterpolations;

const STOCK = 'Always double-check every single thing that you do here.';
const EDIT = 'Check the result once, against the goal of the task.';

const replaceRule = (text, rule) => {
  const [head, tail] = rule.chunks;
  const at = text.indexOf(head);
  const end = text.indexOf(tail, at + head.length);
  if (at === -1 || end === -1) return text;
  return text.slice(0, at) + rule.outChunks[0] + text.slice(end + tail.length);
};

const run = ({
  body = EDIT,
  before = [STOCK],
  after = [EDIT],
  pieces = [STOCK],
  identifiers = [],
  identifierMap = {},
  claims = [],
  proxy,
  extra = {},
  platform = 'darwin',
}) =>
  findEditsThatDidNotLand({
    bodies: new Map([['p', body]]),
    baselines: {
      prompts: [{ id: 'p', pieces, identifiers, identifierMap, ...extra }],
      unmodifiedClaims: claims,
    },
    pristine: { entries: before.map((text, cid) => ({ cid, text })) },
    patched: { entries: after.map((text, cid) => ({ cid, text })) },
    proxy,
    platform,
  });

const problemOf = options => run(options).problems[0]?.problem;

describe('findEditsThatDidNotLand', () => {
  it('accepts an edit whose text replaced the original', () => {
    expect(run({})).toEqual({ checked: 1, problems: [], unexplained: [] });
  });

  it('catches an edit that never reached the program', () => {
    expect(problemOf({ after: [STOCK] })).toContain('still in use');
    expect(problemOf({ after: [''] })).toContain('not in the program');
  });

  it('catches missing lines however short they are', () => {
    expect(problemOf({ body: `${EDIT}\nStop.` })).toContain('Stop.');
    expect(problemOf({ body: `Stop.\n${EDIT}` })).toContain('Stop.');
  });

  it('catches text that was added to an edit', () => {
    expect(problemOf({ after: [`${STOCK}\n${EDIT}`] })).toContain(
      'something else'
    );
    expect(problemOf({ after: [`${EDIT}\n${STOCK}`] })).toContain(
      'something else'
    );
  });

  it('checks the text around a fragment inside a longer string', () => {
    const host = text => `Before it. ${text} After it.`;
    const inHost = after =>
      problemOf({ before: [host(STOCK)], after: [after] });
    expect(inHost(host(EDIT))).toBeUndefined();
    expect(inHost(EDIT)).toContain('something else');
    expect(inHost(host(STOCK))).toContain('something else');
  });

  it('follows slots, dropped fixed texts and texts inside slots', () => {
    const pieces = [
      'Use ${',
      '} to look. ${"An old remark to drop."} Then go. ${',
      '}',
    ];
    const map = { 0: 'TOOL', 1: 'DONE?"Stop when it is done.":""' };
    const before = [
      'Use ',
      ' to look. ',
      'An old remark to drop.',
      ' Then go. ',
      'Stop when it is done.',
    ];
    const options = {
      pieces,
      identifiers: [0, 1],
      identifierMap: map,
      before,
      body: 'Use ${TOOL} to search. Then go. ${DONE?"Finish then.":""}',
    };
    expect(
      problemOf({
        ...options,
        after: ['Use ', ' to search. Then go. ', '', '', 'Finish then.'],
      })
    ).toBeUndefined();
    expect(
      problemOf({
        ...options,
        after: [
          'Use ',
          ' to search. Then go. ',
          '',
          '',
          'Stop when it is done.',
        ],
      })
    ).toContain('still in use');
    expect(
      problemOf({
        ...options,
        after: [
          'Use ',
          ' to search. Then go. ',
          'An old remark to drop.',
          '',
          'Finish then.',
        ],
      })
    ).toContain('something else');
  });

  it('does not accept text that belongs to a different edit', () => {
    expect(
      problemOf({
        before: [STOCK, 'Unrelated original.'],
        after: [STOCK, EDIT],
      })
    ).toContain('still in use');
  });

  it('catches an emptied prompt whose original is still there', () => {
    expect(problemOf({ body: '', after: [STOCK] })).toContain(
      'the original text is still in use'
    );
    expect(run({ body: '', after: [''] }).problems).toEqual([]);
  });

  it('reports a deletion that a shared fragment made impossible', () => {
    const claims = [{ text: STOCK, owners: [{ id: 'other' }] }];
    expect(problemOf({ body: '', after: [STOCK], claims })).toContain(
      'still in use'
    );
  });

  it('notices text that disappears without an edit', () => {
    const kept = 'A second paragraph that the edit leaves as it is.';
    const options = {
      pieces: [`${STOCK}\${`, `}${kept}`].map(p => p.replace('\\', '')),
      identifiers: [0],
      identifierMap: { 0: 'NAME' },
      before: [STOCK, kept, 'Text of another prompt.'],
      body: `${EDIT}\${NAME}${kept}`.replace('\\', ''),
    };
    expect(
      run({ ...options, after: [EDIT, kept, 'Text of another prompt.'] })
    ).toEqual({ checked: 1, problems: [], unexplained: [] });
    expect(
      problemOf({ ...options, after: [EDIT, '', 'Text of another prompt.'] })
    ).toContain('text it keeps is gone');
    expect(
      run({ ...options, after: [EDIT, kept, ''] }).unexplained
    ).toHaveLength(1);
  });

  it('does not take an escaped slot for a real one', () => {
    const chunks = ['A long original sentence with ', ' as the value.'];
    const options = {
      pieces: ['A long original sentence with ${', '} as the value.'],
      identifiers: [0],
      identifierMap: { 0: 'NAME' },
      before: chunks,
      body: 'Use \\${NAME} literally then ${NAME} as the value.',
    };
    expect(
      problemOf({
        ...options,
        after: ['Use ${NAME} literally then ', chunks[1]],
      })
    ).toBeUndefined();
    expect(problemOf({ ...options, after: ['Use ', chunks[1]] })).toContain(
      'something else'
    );
  });

  describe('reminders', () => {
    const check = after =>
      findEditsThatDidNotLand({
        bodies: new Map(),
        reminders: new Map([
          ['plan', 'Plan over.{{suffix}}'],
          ['auto', 'Auto mode over.'],
          ['skills', ''],
        ]),
        reminderOriginals: new Map([
          ['plan', 'You have left the plan mode.{{suffix}}'],
          ['auto', 'You have left the auto mode.'],
          ['skills', 'Skills: {{list}}'],
        ]),
        removedSections: ['skills'],
        baselines: { prompts: [], unmodifiedClaims: [] },
        pristine: {
          entries: [
            { cid: 1, text: 'You have left the plan mode.' },
            { cid: 2, text: 'You have left the auto mode.' },
          ],
        },
        patched: { entries: after.map((text, i) => ({ cid: i + 1, text })) },
      });

    it('accepts reminders that replaced their own original', () => {
      expect(check(['Plan over.', 'Auto mode over.'])).toEqual({
        checked: 3,
        problems: [],
        unexplained: [],
      });
    });

    it('catches reminders that ended up in the wrong place or nowhere', () => {
      expect(check(['Auto mode over.', 'Plan over.']).problems).toHaveLength(2);
      expect(
        check(['You have left the plan mode.', 'Auto mode over.']).problems
      ).toHaveLength(1);
    });
  });

  it('ties each bundled file to its own original', () => {
    const files = { 'a.md': 'Original A.', 'b.md': 'Original B.' };
    const assets = texts =>
      Object.keys(files).map((name, i) => ({ name, text: texts[i] }));
    const check = after =>
      findEditsThatDidNotLand({
        bodies: new Map([
          ['a', 'New A.'],
          ['b', 'New B.'],
        ]),
        baselines: {
          prompts: Object.values(files).map((text, i) => ({
            id: 'ab'[i],
            asset: 'x',
            pieces: [text],
            identifiers: [],
            identifierMap: {},
          })),
          unmodifiedClaims: [],
        },
        pristine: { entries: [], assets: assets(Object.values(files)) },
        patched: { entries: [], assets: assets(after) },
      });
    expect(check(['New A.', 'New B.'])).toEqual({
      checked: 2,
      problems: [],
      unexplained: [],
    });
    expect(check(['New B.', 'New A.']).problems).toHaveLength(2);
    expect(check(['New A.', 'Original B.']).problems).toHaveLength(1);
  });

  it('reports an original it cannot find instead of passing it', () => {
    expect(
      problemOf({ before: ['Something else entirely.'], after: [''] })
    ).toContain('its original text was not found');
  });

  it('catches escape characters that leaked into the program', () => {
    const body = 'Run `git status` first, then report what you found.';
    expect(problemOf({ body, after: [body] })).toBeUndefined();
    expect(problemOf({ body, after: [body.replaceAll('`', '\\`')] })).toContain(
      'something else'
    );
  });

  it('catches a backslash that got lost on the way', () => {
    const body = `{"command": "grep -E '\\\\.(ts|js)$'"}`;
    expect(problemOf({ body, after: [body] })).toBeUndefined();
    expect(
      problemOf({ body, after: [body.replaceAll('\\\\', '\\')] })
    ).toContain('something else');
  });

  it('skips edits that belong to another platform', () => {
    expect(
      run({ after: [STOCK], extra: { platforms: ['linux'] } }).checked
    ).toBe(0);
  });

  describe('proxy rules', () => {
    const templated = {
      pieces: ['Long original text about ${', '} that goes on.'],
      identifiers: [1],
      identifierMap: { 1: 'NAME' },
      before: ['Long original text about ', ' that goes on.'],
      after: ['Long original text about ', ' that goes on.'],
      body: 'Short text.',
    };
    const rule = {
      id: 'p',
      chunks: ['Long original text about ', ' that goes on.'],
      outChunks: ['Short text.'],
    };

    it('runs the rule instead of trusting its id', () => {
      const proxy = rules => ({ rules, applyRule: replaceRule });
      expect(run({ ...templated, proxy: proxy([rule]) }).problems).toEqual([]);
      expect(problemOf({ ...templated, proxy: proxy([{ id: 'p' }]) })).toBe(
        'its proxy rule cannot run'
      );
      expect(
        problemOf({
          ...templated,
          proxy: { rules: [rule], applyRule: text => text },
        })
      ).toBe('its proxy rule changes nothing');
      expect(
        problemOf({
          ...templated,
          proxy: proxy([{ ...rule, outChunks: ['Something else.'] }]),
        })
      ).toContain('writes something else');
    });

    it('reports an edit that needs a rule but has none', () => {
      expect(problemOf(templated)).toContain('slots do not match');
    });

    describe('with the real rule engine', () => {
      const pieces = [
        'Read with ${',
        '} and never write with ${',
        '} in this mode.',
      ];
      const chunks = ['Read with ', ' and never write with ', ' in this mode.'];
      const edit = {
        pieces,
        identifiers: [0, 1],
        identifierMap: { 0: 'READ_TOOL', 1: 'WRITE_TOOL' },
        before: chunks,
        after: chunks,
        body: 'Only ${READ_TOOL}, not ${WRITE_TOOL}.',
      };
      const real = {
        id: 'p',
        chunks,
        anchorIndex: 1,
        outChunks: ['Only ', ', not ', '.'],
        outSlotIndices: [0, 1],
        trimBulletOnEmpty: false,
      };
      const problemWith = (change, options = {}) =>
        problemOf({
          ...edit,
          ...options,
          proxy: {
            rules: [{ ...real, ...change }],
            applyRule: applyProxyPromptRule,
          },
        });

      it('accepts a rule that writes exactly the edit', () => {
        expect(problemWith({})).toBeUndefined();
      });

      it('catches values that end up in the wrong place', () => {
        expect(problemWith({ outSlotIndices: [1, 0] })).toContain(
          'writes something else'
        );
      });

      it('catches a rule that no longer matches because of another edit', () => {
        expect(
          problemWith({}, { after: [chunks[0], ' but never use ', chunks[2]] })
        ).toContain('another edit changes the text');
      });
    });
  });
});

describe('splitTemplateByInterpolations', () => {
  it('splits a template the same way as the patcher', () => {
    for (const text of [
      'plain',
      'a ${B} c',
      'a \\${B} \\`c\\`',
      'C:\\\\${DIR}\\\\x',
      '\\$ → $ and \\\\$ too',
      '${A?`x \\`y\\` ${B}`:""} z',
      'broken ${A',
    ]) {
      expect(splitInTools(text), text).toEqual(
        splitTemplateByInterpolations(text)
      );
    }
  });
});

describe('readEmbeddedProxy', () => {
  it('reads the rules and the function out of a patched program', () => {
    const config = JSON.stringify({
      apiTransforms: {
        proxyPromptRules: [{ id: 'a', chunks: ['} "x" \\ {'] }],
      },
    });
    const { rules, applyRule } = readEmbeddedProxy(
      Buffer.from(
        `junk const CFG = ${config};\nconst MAX_PROMPT_SLOT_LEN = 4096;\nconst applyLinearPromptRule = t => t + MAX_PROMPT_SLOT_LEN;\nconst applyProxyPromptRulesToText = 1;`
      )
    );
    expect(rules).toEqual([{ id: 'a', chunks: ['} "x" \\ {'] }]);
    expect(applyRule('n')).toBe('n4096');
    expect(readEmbeddedProxy(Buffer.from('nothing'))).toEqual({
      rules: [],
      applyRule: null,
    });
  });
});
