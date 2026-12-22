import { describe, expect, it } from 'vitest';
import { unseenRules } from './proxyReach.mjs';

const rule = (id, anchor) => ({ id, chunks: [anchor, 'tail'], anchorIndex: 0 });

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
      unseenRules(
        [
          rule('system', 'Text in the system prompt.'),
          rule('tool', 'Text in a tool description.'),
          rule('param', 'Text in a parameter.'),
          rule('context', 'Text in context.'),
        ],
        [request]
      )
    ).toEqual([]);
  });

  it('reports text that only appears where the proxy never looks', () => {
    expect(
      unseenRules(
        [rule('result', 'Text in a result.'), rule('none', 'Text nowhere.')],
        [request]
      )
    ).toEqual(['result', 'none']);
  });
});
