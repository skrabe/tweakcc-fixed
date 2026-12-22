import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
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
    expect(run({})).toEqual({ checked: 1, problems: [] });
  });

  it('catches an edit that never reached the program', () => {
    expect(problemOf({ after: [STOCK] })).toContain('not in the program');
  });

  it('catches missing lines however short they are', () => {
    expect(problemOf({ body: `${STOCK}\nStop.`, after: [STOCK] })).toBe(
      'not in the program: "Stop."'
    );
    expect(problemOf({ body: `Stop.\n${EDIT}` })).toBe(
      'not in the program: "Stop."'
    );
  });

  it('does not accept text that belongs to a different edit', () => {
    expect(
      problemOf({
        before: [STOCK, 'Unrelated original.'],
        after: [STOCK, EDIT],
      })
    ).toContain('not in the program');
  });

  it('catches an emptied prompt whose original is still there', () => {
    expect(problemOf({ body: '', after: [STOCK] })).toContain(
      'the original text is still in use'
    );
    expect(run({ body: '', after: [''] }).problems).toEqual([]);
  });

  it('leaves a fragment alone when another prompt still needs it', () => {
    const claims = [{ text: STOCK, owners: [{ id: 'other' }] }];
    expect(run({ body: '', after: [STOCK], claims }).problems).toEqual([]);
  });

  it('reports an original it cannot find instead of passing it', () => {
    expect(
      problemOf({ before: ['Something else entirely.'], after: [''] })
    ).toBe('its original text was not found');
  });

  it('catches escape characters that leaked into the program', () => {
    const body = 'Run \\`git status\\` first, then report what you found.';
    expect(run({ body, after: [body] }).problems.map(p => p.problem)).toContain(
      'escape characters reached the program'
    );
    expect(
      run({ body, after: [body.replaceAll('\\`', '`')] }).problems
    ).toEqual([]);
  });

  it('catches backslashes that were doubled on the way', () => {
    const stock = `Match files with '\\.(ts|js)$' and nothing else.`;
    const body = stock.replace('nothing else', 'skip the rest');
    expect(
      run({ body, before: [stock], after: [body], pieces: [stock] }).problems
    ).toEqual([]);
    const doubled = body.replaceAll('\\', '\\\\');
    expect(
      run({
        body: doubled,
        before: [stock],
        after: [doubled],
        pieces: [stock],
      }).problems.map(p => p.problem)
    ).toContain('escape characters reached the program');
  });

  it('catches a backslash that got lost on the way', () => {
    const body = `{"command": "grep -E '\\\\.(ts|js)$'"}`;
    expect(problemOf({ body, after: [body] })).toBeUndefined();
    expect(
      problemOf({ body, after: [body.replaceAll('\\\\', '\\')] })
    ).toContain('not in the program');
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
      ).toContain('not produced by its proxy rule');
    });

    it('reports an edit that needs a rule but has none', () => {
      expect(problemOf(templated)).toContain('not in the program');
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
