import { describe, expect, it } from 'vitest';
import { generateAotPreloadSource } from '../src/aot/preloadRuntime';
import { createRequestTransformer } from './lib/editsLand.mjs';
import { unseenRules } from './proxyReach.mjs';

const rule = (id, chunks) => ({
  id,
  chunks,
  anchorIndex: 0,
  outChunks: [`Shorter ${id}.`],
  outSlotIndices: [],
  trimBulletOnEmpty: false,
});

const source = generateAotPreloadSource({ apiTransforms: {} });
const transformerFor = apiTransforms =>
  createRequestTransformer(source, { apiTransforms });

const unseen = (rules, requests) =>
  unseenRules({ rules, transformerFor }, requests);

describe('unseenRules', () => {
  const request = {
    system: [{ type: 'text', text: 'Text in the system prompt.' }],
    tools: [
      {
        name: 'T',
        description: 'Text in a tool description.',
        input_schema: {
          properties: { a: { description: 'Text in a parameter.' } },
        },
      },
    ],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Text in context.' }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', content: 'Text in a result.' }],
      },
    ],
  };

  it('accepts text the proxy can reach', () => {
    expect(
      unseen(
        [
          rule('system', ['Text in the system ', '.']),
          rule('tool', ['Text in a tool ', '.']),
          rule('param', ['Text in a parameter.']),
          rule('context', ['Text in context.']),
        ],
        [request]
      )
    ).toEqual([]);
  });

  it('reports text that only appears where the proxy never looks', () => {
    expect(
      unseen(
        [
          rule('result', ['Text in a result.']),
          rule('none', ['Text nowhere.']),
        ],
        [request]
      )
    ).toEqual(['result', 'none']);
  });

  it('reports a rule whose opening is there but whose end is not', () => {
    expect(
      unseen([rule('half', ['Text in the ', ' that ends here.'])], [request])
    ).toEqual(['half']);
  });

  it('runs the rules one after another, like the program does', () => {
    const first = rule('first', ['Text in the system ', '.']);
    const second = rule('second', ['Text in the system prompt.']);
    expect(unseen([first, second], [request])).toEqual(['second']);
  });

  it('notices when the program stops running the rules', () => {
    const rules = [rule('system', ['Text in the system prompt.'])];
    expect(
      unseenRules({ rules, transformerFor: () => body => body }, [request])
    ).toEqual(['system']);
  });
});
