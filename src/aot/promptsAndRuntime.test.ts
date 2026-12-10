import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

import { buildAnthropicProxyRedirectPatch } from './codePatches';
import {
  AOT_ARCHITECTURE,
  AOT_IMAGE_FORM,
  AOT_IMAGE_MAGIC,
  AOT_IMAGE_SECTION,
  AOT_STRING_FLAG,
  AotImageView,
} from './image';
import {
  computeWtfRapidHash24FromBytes,
  encodeAotStringBytes,
} from './rapidhash';
import {
  generateAotPreloadSource,
  type AotPreloadRuntimeConfig,
} from './preloadRuntime';
import {
  applyAotSystemPromptsAndReminders,
  splitByMustachePlaceholders,
  splitTemplateByInterpolations,
  unescapeJsTemplatePiece,
  validateAotSystemPrompts,
} from './prompts';
import type { ParsedAotGraph } from './bunGraph';
import type { StringsFile } from '../systemPromptSync';
import {
  decodeDataWordStringConstant,
  encodeDataWordStringConstant,
  patchAotMaxEffortDefault,
  patchAotVersionIndication,
} from './dataTable';

const buildSyntheticCodePatchImage = (opts: {
  architecture: number;
  strings: string[];
  code: Buffer;
  fn0Start: number;
  fn0End: number;
  programTables?: Buffer;
}): Buffer => {
  const pageAlign = 16384;
  const headerSize = 576;
  const textChunks: Buffer[] = [Buffer.from([0])];
  let textLen = 1;
  const longWords: number[] = [];
  const scBuf = Buffer.alloc(opts.strings.length * 4);

  for (let i = 0; i < opts.strings.length; i++) {
    const enc = encodeAotStringBytes(opts.strings[i]);
    if (enc.is16Bit && textLen % 2 !== 0) {
      textChunks.push(Buffer.from([0]));
      textLen += 1;
    }
    const off = textLen;
    textChunks.push(enc.bytes);
    textLen += enc.bytes.length;
    const hash = computeWtfRapidHash24FromBytes(enc.bytes);
    const lsIdx = longWords.length;
    if (enc.length > 0 && enc.length <= 0xff && off >>> 24 === 0) {
      longWords.push(((off << 8) | enc.length) >>> 0, hash >>> 0);
    } else {
      longWords.push(0, off >>> 0, enc.length >>> 0, hash >>> 0);
    }
    const word =
      (AOT_STRING_FLAG.HAS_TEXT |
        AOT_STRING_FLAG.HAS_NO_HEADER |
        AOT_STRING_FLAG.HAS_LISTED_HASH |
        (enc.is16Bit ? AOT_STRING_FLAG.IS_16BIT : 0) |
        lsIdx) >>>
      0;
    scBuf.writeUInt32LE(word, i * 4);
  }

  const lsBuf = Buffer.alloc(longWords.length * 4);
  for (let i = 0; i < longWords.length; i++) {
    lsBuf.writeUInt32LE(longWords[i], i * 4);
  }
  const textBuf = Buffer.concat(textChunks, textLen);

  const unit = opts.architecture === AOT_ARCHITECTURE.ARM64 ? 4 : 1;
  const fsBuf = Buffer.alloc(16);
  fsBuf.writeUInt16LE(opts.fn0Start / unit, 0);
  fsBuf.writeUInt16LE(opts.fn0End / unit, 2);
  fsBuf.writeUInt32LE(0, 4);

  const secData: Buffer[] = Array.from({ length: 27 }, () => Buffer.alloc(0));
  secData[AOT_IMAGE_SECTION.FunctionStarts] = fsBuf;
  secData[AOT_IMAGE_SECTION.LongStrings] = lsBuf;
  secData[AOT_IMAGE_SECTION.Text] = textBuf;
  secData[AOT_IMAGE_SECTION.StringConstants] = scBuf;
  if (opts.programTables) {
    secData[AOT_IMAGE_SECTION.ProgramTables] = opts.programTables;
  }

  let cursor = Math.ceil(headerSize / 16) * 16;
  const ranges: Array<{ offset: number; size: number }> = [];
  for (let i = 0; i < 27; i++) {
    cursor = Math.ceil(cursor / 16) * 16;
    ranges.push({ offset: cursor, size: secData[i].length });
    cursor += secData[i].length;
  }

  const codeOffset = Math.ceil(cursor / pageAlign) * pageAlign;
  const execSize = Math.ceil(opts.code.length / pageAlign) * pageAlign;
  const totalSize = codeOffset + execSize;
  const out = Buffer.alloc(totalSize);

  AOT_IMAGE_MAGIC.copy(out, 0);
  out.writeBigUInt64LE(BigInt(totalSize), 32);
  out.writeBigUInt64LE(BigInt(codeOffset), 40);
  out.writeBigUInt64LE(BigInt(execSize), 48);
  out.writeBigUInt64LE(BigInt(execSize), 64);
  out.writeUInt32LE(5, 72);
  out[90] = opts.architecture;
  out[91] = 1;
  out[93] = AOT_IMAGE_FORM.PositionIndependent;

  const countsOffset = 112 + 27 * 8;
  out.writeUInt32LE(2, countsOffset);
  for (let i = 0; i < 27; i++) {
    out.writeUInt32LE(ranges[i].offset, 112 + i * 8);
    out.writeUInt32LE(ranges[i].size, 112 + i * 8 + 4);
    secData[i].copy(out, ranges[i].offset);
  }
  opts.code.copy(out, codeOffset);
  return out;
};

describe('AOT prompt template helpers', () => {
  it('unescapes JS template literal escape sequences', () => {
    expect(
      unescapeJsTemplatePiece('line1\\nline2\\t\\`tick\\`\\${var}\\\\end')
    ).toBe('line1\nline2\t`tick`${var}\\end');
    expect(unescapeJsTemplatePiece('\\u2014\\u{2605}\\x41')).toBe('—★A');
  });

  it('splits balanced template interpolations including nested braces and quotes', () => {
    const res = splitTemplateByInterpolations(
      'prefix ${FOO ? {a: 1} : bar} middle ${BAZ} suffix'
    );
    expect(res).toEqual({
      chunks: ['prefix ', ' middle ', ' suffix'],
      slots: ['FOO ? {a: 1} : bar', 'BAZ'],
    });
    const nested = splitTemplateByInterpolations(
      'head ${COND ? "unbalanced } brace" : `nested ${INNER} with { brace`} tail'
    );
    expect(nested).toEqual({
      chunks: ['head ', ' tail'],
      slots: ['COND ? "unbalanced } brace" : `nested ${INNER} with { brace`'],
    });
    expect(splitTemplateByInterpolations('broken ${UNCLOSED')).toBeNull();

    const escaped = splitTemplateByInterpolations(
      'regex \\$ -> $ and \\${LITERAL} and \\\\${REAL_SLOT} with \\`tick\\`'
    );
    expect(escaped).toEqual({
      chunks: ['regex \\$ -> $ and ${LITERAL} and \\\\', ' with `tick`'],
      slots: ['REAL_SLOT'],
    });
  });

  it('splits mustache reminder placeholders', () => {
    expect(
      splitByMustachePlaceholders('File {{filename}} has {{count}} lines.')
    ).toEqual({
      chunks: ['File ', ' has ', ' lines.'],
      slots: ['filename', 'count'],
    });
  });
});

describe('DataTable DataWord & version indication', () => {
  it('round-trips StringConstant cids with 1-based << 3 shift', () => {
    for (const cid of [0, 1, 175150, 193876]) {
      const w = encodeDataWordStringConstant(cid);
      expect(w & 7n).toBe(0n);
      expect(decodeDataWordStringConstant(w)).toBe(cid);
    }
    expect(decodeDataWordStringConstant(0n)).toBeNull();
    expect(decodeDataWordStringConstant(0x12345n)).toBeNull();
  });

  it('patches version display StringConstant with (tweakcc-fixed) suffix', () => {
    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings: ['2.1.340 (Claude Code)', 'other'],
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
    });
    const view = new AotImageView(raw);
    const res = patchAotVersionIndication(view, '2.9.45', '2.1.340');
    expect(res.applied).toBe(true);
    expect(res.stringConstantReplacements.get(0)).toBe(
      '2.1.340 (Claude Code)\n2.9.45 (tweakcc-fixed)'
    );
  });

  it('patches Opus default_effort slots in ProgramTables via child pointers without touching Sonnet', () => {
    const strings = [
      'effort',
      'effort_and_mode',
      'medium',
      'xhigh',
      'high',
      'max',
      'opus',
      'sonnet',
      'claude-opus-5-5',
      'claude-opus-4-7',
      'claude-sonnet-5-5',
      'auto',
    ];
    const cid = (s: string) => strings.indexOf(s);
    const wStr = (s: string) => encodeDataWordStringConstant(cid(s));
    const pt = Buffer.alloc(640);
    const base = 64;

    pt.writeBigUInt64LE(wStr('effort'), 8);

    const writePair = (
      off: number,
      kind: string,
      level: string,
      model: string
    ) => {
      pt.writeBigUInt64LE(0xd8e400000004n, off);
      pt.writeBigUInt64LE(wStr(kind), off + 16);
      pt.writeBigUInt64LE(wStr(level), off + 24);
      if (kind === 'effort_and_mode') {
        pt.writeBigUInt64LE(wStr('auto'), off + 32);
      }
      const parentOff = off + 40;
      pt.writeBigUInt64LE(0xdc5c00000004n, parentOff);
      pt.writeBigUInt64LE(wStr(model), parentOff + 16);
      pt.writeBigUInt64LE(BigInt((off - base) | 4), parentOff + 24);
    };

    writePair(80, 'effort', 'medium', 'claude-opus-5-5');
    writePair(160, 'effort', 'medium', 'claude-sonnet-5-5');
    writePair(240, 'effort_and_mode', 'xhigh', 'claude-opus-4-7');

    const capOff = 360;
    pt.writeBigUInt64LE(0xd47c00000008n, capOff);
    pt.writeBigUInt64LE(0xfffe0000000f4240n, capOff + 16);
    pt.writeBigUInt64LE(0xfffe00000001f400n, capOff + 24);
    pt.writeBigUInt64LE(wStr('opus'), capOff + 48);
    pt.writeBigUInt64LE(wStr('medium'), capOff + 64);

    const parentCapOff = capOff + 144;
    pt.writeBigUInt64LE(0xe2dc0000000en, parentCapOff);
    pt.writeBigUInt64LE(wStr('claude-opus-5-5'), parentCapOff + 16);
    pt.writeBigUInt64LE(BigInt((capOff - base) | 4), parentCapOff + 64);

    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings,
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
      programTables: pt,
    });
    const view = new AotImageView(raw);
    const res = patchAotMaxEffortDefault(view);
    expect(res.applied).toBe(true);
    const patchedOffsets = res.programTablesPatches
      .map(p => p.offset)
      .sort((a, b) => a - b);
    expect(patchedOffsets).toEqual([104, 264, 424]);
    for (const p of res.programTablesPatches) {
      expect(decodeDataWordStringConstant(p.data.readBigUInt64LE(0))).toBe(
        cid('max')
      );
    }
  });
});

describe('AOT preload runtime generation & safety invariants', () => {
  const sampleConfig: AotPreloadRuntimeConfig = {
    tweakccVersion: '2.9.44',
    proxyEnabled: true,
    proxyEnvKey: 'APIConnectionTimeoutError',
    growthBookFlags: { tengu_quiet_ember: true, tengu_onyx_plover: true },
    modelCapabilities: ['fable_5_mitigations', 'finishing_work_guidance'],
    apiTransforms: {
      noGlobalCacheScope: true,
      stripEmptySystemReminders: true,
      emptyEnvironment: true,
      claudemdContextOncePerConversation: true,
      suppressDeferredTools: true,
      suppressLineNumbers: true,
      outputStyleTurnReminder: true,
      compactionHighEffort: true,
      compactionNeedles: ['Custom overridden compaction lead-in'],
      maxEffortDefault: false,
      disableAgentSummaries: true,
      autoModeClassifierModel: null,
      subagentModels: {
        plan: 'claude-opus-5-5',
        explore: 'claude-haiku-4-5',
        generalPurpose: 'claude-sonnet-4-6',
        exploreNeedles: ['Custom overridden explore persona'],
      },
      refusalFallback: {
        enabled: true,
        routes: { opus: ['claude-sonnet-4-6'] },
      },
      fffInstructionHygiene: {
        bashGuidance: "Use fff files '<query>' for fuzzy discovery.",
        ownedToolSuffixes: {
          Bash: ['\n\nLegacy Bash suffix'],
          Grep: ['\n\nLegacy Grep suffix'],
        },
        ownedProjectGuidance: ['Legacy project guidance'],
        injectBashGuidance: true,
      },
      proxyReminderRules: [
        {
          id: 'opened-file-in-ide',
          chunks: ['The user opened the file ', ' in the IDE.'],
          slots: ['filename'],
          state: 'suppressed',
          replacement: '',
        },
        {
          id: 'edited-text-file',
          chunks: ['Note: ', ' changed on disk since you last read it.'],
          slots: ['filename'],
          state: 'override',
          replacement: '{{filename}} changed externally.',
        },
        {
          id: 'agent-listing',
          chunks: [],
          slots: [],
          state: 'override',
          replacement: '{{heading}}\n{{listing}}',
        },
      ],
    },
    webFetchUserAgent: 'CustomUA/1.0',
    processHooks: {
      rgFffWrapperPath: '/bin/echo',
      fffViewerDirectory: '/tmp/fake-fff-viewers',
      fffViewerSetupSnippet:
        'export RG_FFF_VIEWER_DIR=/tmp/fake-fff-viewers/7; export PATH="/tmp/fake-fff-viewers/7:$PATH"',
      claudeMdAltNames: ['AGENTS.md'],
    },
    ttyHooks: {
      tmuxGraphicsPassthrough: true,
      filterScrollEscapeSequences: true,
      disableCtrlZ: true,
    },
  };

  it('generates syntactically valid ESM with per-process random token auth and strict reminder provenance', () => {
    const src = generateAotPreloadSource(sampleConfig);
    const parsed = transformSync(src, { loader: 'js', format: 'esm' });
    expect(parsed.code.length).toBeGreaterThan(1000);
    expect(src).toContain('crypto.randomBytes(32)');
    expect(src).toContain('status: 403');
    expect(src).toContain('isStandaloneSystemReminderBlock');
    expect(src).toContain('sentAnyVisibleDelta');
    expect(src).toContain('inspectSseFrame');
    expect(src).toContain('ORIG_ANTHROPIC_BASE_URL');
    expect(src).toContain('TWEAKCC_PRELOAD_SELFTEST');
    expect(src).not.toContain("Object.defineProperty(Bun, 'spawn'");
    expect(src).toContain('Bun.spawn = function tweakccBunSpawn');
  });

  it('enforces proxy auth, scrubs child env via Bun.spawnSync, preserves standalone user reminder prompts, and transforms role=system/tools under live Bun', async () => {
    let hasBun = false;
    try {
      execFileSync('bun', ['--version'], { stdio: 'ignore' });
      hasBun = true;
    } catch {
      hasBun = false;
    }
    if (!hasBun) return;

    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'aot-preload-live-')
    );
    const upstreamRequests: Array<Record<string, unknown>> = [];
    const mockUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        upstreamRequests.push(body);
        if (
          body.stream === true &&
          body.metadata?.sseMode === 'refusal-after-heartbeats'
        ) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (body.model === 'claude-opus-5-5') {
            for (let i = 0; i < 20; i++) {
              res.write(': heartbeat ' + i + '\n\n');
            }
            res.write(
              'event: message_start\ndata: {\ndata:   "type": "message_start",\ndata:   "message": { "id": "m1", "model": "claude-opus-5-5" }\ndata: }\n\n'
            );
            res.write(
              'event: message_delta\ndata: {\ndata:   "type": "message_delta",\ndata:   "delta": { "stop_reason": "refusal" }\ndata: }\n\n'
            );
            res.write(
              'event: message_stop\ndata: {"type": "message_stop"}\n\n'
            );
            res.end();
            return;
          }
          res.write(
            'event: content_block_delta\ndata: {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "FALLBACK_OK"}}\n\n'
          );
          res.write('event: message_stop\ndata: {"type": "message_stop"}\n\n');
          res.end();
          return;
        }
        if (
          body.stream === true &&
          body.metadata?.sseMode === 'refusal-after-delta'
        ) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'event: content_block_delta\ndata: {\ndata:   "type": "content_block_delta",\ndata:   "delta": { "type": "text_delta", "text": "PARTIAL_OK" }\ndata: }\n\n'
          );
          res.write(
            'event: message_delta\ndata: {\ndata:   "type": "message_delta",\ndata:   "delta": { "stop_reason": "refusal" }\ndata: }\n\n'
          );
          res.write('event: message_stop\ndata: {"type": "message_stop"}\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ received: body }));
      });
    });
    await new Promise<void>(resolve =>
      mockUpstream.listen(0, '127.0.0.1', resolve)
    );
    const upstreamPort = (mockUpstream.address() as { port: number }).port;
    const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;
    try {
      const stylesDir = path.join(tmpDir, '.claude', 'output-styles');
      await fs.mkdir(stylesDir, { recursive: true });
      await fs.writeFile(
        path.join(stylesDir, 'custom-terse.md'),
        `---
name: Custom Terse
turn-reminder: >
  Reply in 3 bullets max.
  Skip preamble.
---
Body.
`,
        'utf8'
      );
      await fs.writeFile(
        path.join(stylesDir, 'plain-style.md'),
        `---
name: Plain Style
---
Body.
`,
        'utf8'
      );
      const preloadFile = path.join(tmpDir, 'preload.mjs');
      await fs.writeFile(
        preloadFile,
        generateAotPreloadSource(sampleConfig),
        'utf8'
      );
      const runnerFile = path.join(tmpDir, 'runner.mjs');
      await fs.writeFile(
        runnerFile,
        `
const proxyUrl = process.env.APIConnectionTimeoutError;
if (!proxyUrl || !proxyUrl.startsWith('http://127.0.0.1:')) throw new Error('proxy not bound');
const parsed = new URL(proxyUrl);
const tokenHex = parsed.pathname.slice(1);
if (!/^[0-9a-f]{64}$/.test(tokenHex)) throw new Error('expected 256-bit hex token, got len=' + tokenHex.length);
const unauth = await fetch(parsed.origin + '/v1/messages', { method: 'POST', body: '{}' });
if (unauth.status !== 403) throw new Error('expected 403 unauth, got ' + unauth.status);
if (!process.env.CLAUDE_CODE_MODEL_CAPABILITIES?.includes('fable_5_mitigations')) {
  throw new Error('model capabilities not injected');
}

const child = Bun.spawnSync(['node', '-e', 'console.log(JSON.stringify({p:process.env.APIConnectionTimeoutError||null,b:process.env.ANTHROPIC_BASE_URL||null,c:process.env.CLAUDE_CODE_MODEL_CAPABILITIES||null}))']);
const childEnv = JSON.parse(child.stdout.toString('utf8'));
if (childEnv.p !== null || childEnv.b !== ${JSON.stringify(upstreamUrl)} || childEnv.c !== null) {
  throw new Error('child env leaked or base url not restored: ' + JSON.stringify(childEnv));
}
const customEnvChild = Bun.spawnSync(
  ['node', '-e', 'console.log(JSON.stringify({b:process.env.ANTHROPIC_BASE_URL||null}))'],
  { env: { PATH: process.env.PATH, ANTHROPIC_BASE_URL: 'https://caller-custom.example' } }
);
const customEnvOut = JSON.parse(customEnvChild.stdout.toString('utf8'));
if (customEnvOut.b !== 'https://caller-custom.example') {
  throw new Error('caller-supplied ANTHROPIC_BASE_URL was overwritten: ' + JSON.stringify(customEnvOut));
}
const omittedEnvChild = Bun.spawnSync(
  ['node', '-e', 'console.log(JSON.stringify({b:process.env.ANTHROPIC_BASE_URL||null}))'],
  { env: { PATH: process.env.PATH } }
);
const omittedEnvOut = JSON.parse(omittedEnvChild.stdout.toString('utf8'));
if (omittedEnvOut.b !== null) {
  throw new Error('explicitly omitted ANTHROPIC_BASE_URL was injected from parent: ' + JSON.stringify(omittedEnvOut));
}
const bashChild = Bun.spawnSync(['/bin/sh', '-c', "export PATH=/usr/bin:/bin && eval 'type fff && echo VIEWER=$RG_FFF_VIEWER_DIR && echo PATH=$PATH' && pwd -P >| /dev/null"]);
const bashOut = bashChild.stdout.toString('utf8');
if (!bashOut.includes('VIEWER=/tmp/fake-fff-viewers/7') || !bashOut.includes('PATH=/tmp/fake-fff-viewers/7:') || !/fff/.test(bashOut)) {
  throw new Error('fff bash shell injection failed: ' + bashOut + ' stderr: ' + bashChild.stderr.toString('utf8'));
}

const proxyResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    system: [{ type: 'text', text: 'Core prompt Legacy project guidance', cache_control: { type: 'ephemeral', scope: 'global' } }],
    tools: [{ name: 'Bash', description: 'Run bash\\n\\nLegacy Bash suffix' }],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>\\nThe user opened the file foo.ts in the IDE.\\n</system-reminder>' },
          { type: 'text', text: '<system-reminder></system-reminder>' },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: 'a.ts' } }],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_read', content: '     1→const x = 1;\\n     2→const y = 2;' },
          { type: 'text', text: '<system-reminder>   </system-reminder>' },
          { type: 'text', text: '<system-reminder>\\nNote: bar.ts changed on disk since you last read it.\\n</system-reminder>' },
          { type: 'text', text: '<system-reminder>\\nCustom Terse output style is active. Follow the guidelines for this style.\\n</system-reminder>' },
          { type: 'text', text: '<system-reminder>\\nPlain Style output style is active. Follow the guidelines for this style.\\n</system-reminder>' },
        ],
      },
      {
        role: 'system',
        content: [
          {
            type: 'text',
            text: '# Environment\\n\\nYou are powered by Opus.\\n\\nThe following deferred tools are now available via ToolSearch.\\nFooTool\\n\\nAvailable agent types for the Agent tool:\\n- Explore\\n\\nWhen you launch multiple agents for independent work, send them in a single message.',
          },
        ],
      },
    ],
  }),
});
const { received } = await proxyResp.json();
if (received.system[0].cache_control.scope !== undefined) throw new Error('global scope not stripped');
if (received.system[0].text.includes('Legacy project guidance')) throw new Error('stale project guidance not stripped');
if (!received.tools[0].description.includes('Use fff files') || received.tools[0].description.includes('Legacy Bash suffix')) {
  throw new Error('fff bash guidance transform failed: ' + received.tools[0].description);
}
if (received.messages[0].content.length !== 1 || received.messages[0].content[0].text !== '<system-reminder></system-reminder>') {
  throw new Error('standalone user reminder prompt was not preserved or IDE reminder not suppressed: ' + JSON.stringify(received.messages[0].content));
}
if (received.messages[2].content[0].content !== 'const x = 1;\\nconst y = 2;') {
  throw new Error('Read line numbers not stripped: ' + JSON.stringify(received.messages[2].content[0]));
}
if (received.messages[2].content.length !== 4 || !received.messages[2].content[1].text.includes('bar.ts changed externally.')) {
  throw new Error('empty reminder not stripped or edited-text-file rule failed: ' + JSON.stringify(received.messages[2].content));
}
if (!received.messages[2].content[2].text.includes('Custom Terse output style is active. Reply in 3 bullets max. Skip preamble.')) {
  throw new Error('custom output style turn-reminder not threaded: ' + JSON.stringify(received.messages[2].content[2]));
}
if (!received.messages[2].content[3].text.includes('Plain Style output style is active. Follow the guidelines for this style.')) {
  throw new Error('plain output style reminder was unexpectedly altered: ' + JSON.stringify(received.messages[2].content[3]));
}
const sysMsgText = received.messages[3].content[0].text;
if (sysMsgText.includes('# Environment') || sysMsgText.includes('deferred tools') || sysMsgText.includes('launch multiple agents')) {
  throw new Error('role=system transforms failed: ' + sysMsgText);
}
if (!sysMsgText.includes('You are powered by Opus.')) {
  throw new Error('role=system stripped model identity: ' + sysMsgText);
}

const compactResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    output_config: { effort: 'medium' },
    system: [{ type: 'text', text: 'Main session system prompt' }],
    messages: [
      { role: 'user', content: 'Build the feature' },
      { role: 'assistant', content: 'Done' },
      { role: 'user', content: 'This conversation is being compacted. Your summary replaces everything above:' },
    ],
  }),
});
const { received: compactReceived } = await compactResp.json();
if (compactReceived.output_config?.effort !== 'high') {
  throw new Error('compaction fork did not upgrade medium->high: ' + JSON.stringify(compactReceived.output_config));
}

const customCompactResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    output_config: { effort: 'low' },
    system: [{ type: 'text', text: 'Main session system prompt' }],
    messages: [{ role: 'user', content: 'Custom overridden compaction lead-in with extra instructions' }],
  }),
});
const { received: customCompactReceived } = await customCompactResp.json();
if (customCompactReceived.output_config?.effort !== 'high') {
  throw new Error('custom compaction needle did not upgrade low->high: ' + JSON.stringify(customCompactReceived.output_config));
}

const agentSummaryResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    stream: true,
    system: [{ type: 'text', text: 'Main session system prompt' }],
    messages: [{ role: 'user', content: 'Describe the agent most recent action in 3-5 words using present tense (-ing). Name the file or function, not the branch.' }],
  }),
});
const agentSummaryCt = agentSummaryResp.headers.get('content-type') || '';
const agentSummaryText = await agentSummaryResp.text();
if (agentSummaryResp.status !== 200 || !agentSummaryCt.includes('text/event-stream') || !agentSummaryText.includes('event: message_stop')) {
  throw new Error('forked Opus agent summary SSE short-circuit failed: ' + agentSummaryResp.status + ' ' + agentSummaryCt + ' ' + agentSummaryText);
}

const exploreResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    system: [{ type: 'text', text: 'Custom overridden explore persona for fast searches' }],
    messages: [{ role: 'user', content: 'Find foo' }],
  }),
});
const { received: exploreReceived } = await exploreResp.json();
if (exploreReceived.model !== 'claude-haiku-4-5') {
  throw new Error('explore subagent override failed: ' + exploreReceived.model);
}

const gpResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    system: [{ type: 'text', text: 'You are a general-purpose agent for researching complex questions.' }],
    messages: [{ role: 'user', content: 'Research bar' }],
  }),
});
const { received: gpReceived } = await gpResp.json();
if (gpReceived.model !== 'claude-sonnet-4-6') {
  throw new Error('generalPurpose subagent override failed: ' + gpReceived.model);
}

const claudeMdHistory = {
  model: 'claude-opus-5-5',
  system: [{ type: 'text', text: 'Main prompt' }],
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: '<system-reminder>\\nAs you answer the user\\'s questions, you can use the following context:\\n# Project Rules\\n</system-reminder>' },
        { type: 'text', text: 'First turn' },
      ],
    },
    { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
    {
      role: 'user',
      content: [
        { type: 'text', text: '<system-reminder>\\nAs you answer the user\\'s questions, you can use the following context:\\n# Project Rules\\n</system-reminder>' },
        { type: 'text', text: 'Second turn' },
      ],
    },
  ],
};
for (const turn of [1, 2]) {
  const mdResp = await fetch(proxyUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(claudeMdHistory),
  });
  const { received: mdRec } = await mdResp.json();
  const hasFirst = mdRec.messages[0].content.some((b) => b.text && b.text.includes('# Project Rules'));
  const hasDup = mdRec.messages[2].content.some((b) => b.text && b.text.includes('# Project Rules'));
  if (!hasFirst || hasDup) {
    throw new Error('claudemd per-request dedup failed on request ' + turn + ': ' + JSON.stringify({ hasFirst, hasDup }));
  }
}

const sseRefusalResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    stream: true,
    metadata: { sseMode: 'refusal-after-heartbeats' },
    messages: [{ role: 'user', content: 'test refusal' }],
  }),
});
const sseRefusalText = await sseRefusalResp.text();
if (!sseRefusalText.includes('FALLBACK_OK')) {
  throw new Error('SSE refusal fallback after heartbeats + formatted JSON failed: ' + sseRefusalText);
}

const ssePartialResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    stream: true,
    metadata: { sseMode: 'refusal-after-delta' },
    messages: [{ role: 'user', content: 'test post-delta refusal' }],
  }),
});
const ssePartialText = await ssePartialResp.text();
if (!ssePartialText.includes('PARTIAL_OK') || ssePartialText.includes('FALLBACK_OK')) {
  throw new Error('SSE refusal after visible delta unexpectedly triggered fallback: ' + ssePartialText);
}

console.log('LIVE_PRELOAD_TEST_OK');
`,
        'utf8'
      );

      const execFileAsync = promisify(execFile);
      const { stdout: out } = await execFileAsync(
        'bun',
        ['--preload', preloadFile, runnerFile],
        {
          cwd: tmpDir,
          encoding: 'utf8',
          timeout: 10000,
          env: {
            ...process.env,
            ANTHROPIC_BASE_URL: upstreamUrl,
            CLAUDE_CODE_MODEL_CAPABILITIES: undefined,
          },
        }
      );
      expect(out).toContain('LIVE_PRELOAD_TEST_OK');
      expect(upstreamRequests).toHaveLength(10);
    } finally {
      mockUpstream.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not touch ANTHROPIC_BASE_URL in child processes when proxy is disabled', async () => {
    let hasBun = false;
    try {
      execFileSync('bun', ['--version'], { stdio: 'ignore' });
      hasBun = true;
    } catch {
      hasBun = false;
    }
    if (!hasBun) return;

    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'aot-preload-noproxy-')
    );
    try {
      const preloadFile = path.join(tmpDir, 'preload.mjs');
      await fs.writeFile(
        preloadFile,
        generateAotPreloadSource({
          ...sampleConfig,
          proxyEnabled: false,
          proxyEnvKey: null,
        }),
        'utf8'
      );
      const runnerFile = path.join(tmpDir, 'runner.mjs');
      await fs.writeFile(
        runnerFile,
        `
const child = Bun.spawnSync(
  ['node', '-e', 'console.log(JSON.stringify({b:process.env.ANTHROPIC_BASE_URL||null}))'],
  { env: { PATH: process.env.PATH, ANTHROPIC_BASE_URL: 'https://untouched.example' } }
);
const out = JSON.parse(child.stdout.toString('utf8'));
if (out.b !== 'https://untouched.example') throw new Error('proxy-disabled touched base url: ' + JSON.stringify(out));
console.log('NOPROXY_OK');
`,
        'utf8'
      );
      const execFileAsync = promisify(execFile);
      const { stdout } = await execFileAsync(
        'bun',
        ['--preload', preloadFile, runnerFile],
        {
          encoding: 'utf8',
          timeout: 10000,
          env: { ...process.env, ANTHROPIC_BASE_URL: undefined },
        }
      );
      expect(stdout).toContain('NOPROXY_OK');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('AOT prompt claim sets, targetPlatform, and strict validation', () => {
  const emptyGraph: ParsedAotGraph = {
    payloadLength: 0,
    modules: [],
    entryPointId: 0,
    compileExecArgv: '',
    flags: 0,
    hasSourceHashes: false,
    builtinBytecode: [],
    hasBuiltinBytecode: false,
    bytecodeStringTable: null,
    startupModuleCount: null,
    moduleInfoStringTable: null,
    prelinkedModuleGraph: null,
    runtimeOptions: null,
    linkedBytecodePayload: null,
    compiledProgram: {
      imageOffsetInPayload: 0,
      imageLength: 0,
      imageBytes: Buffer.alloc(0),
      flags: 0,
      entryPoints: [],
      sourcePathOrder: [],
      trailingMetadata: Buffer.alloc(0),
    },
  };

  it('prevents two template prompts sharing a decoded chunk from clobbering each other and commits only on consensus', async () => {
    const sharedTail =
      ' Shared truncation suffix exceeding sixteen characters.';
    const leadA = 'Memory prompt alpha lead text: ';
    const leadB = 'Memory prompt beta lead text: ';
    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings: [leadA, leadB, sharedTail],
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
    });
    const view = new AotImageView(raw);
    const stringsFileOverride: StringsFile = {
      version: '2.1.340',
      prompts: [
        {
          id: 'prompt-a',
          name: 'Prompt A',
          description: 'Alpha',
          version: '2.1.340',
          pieces: [`${leadA}\${`, `}${sharedTail}`],
          identifiers: [0],
          identifierMap: { '0': 'VAR_A' },
        },
        {
          id: 'prompt-b',
          name: 'Prompt B',
          description: 'Beta',
          version: '2.1.340',
          pieces: [`${leadB}\${`, `}${sharedTail}`],
          identifiers: [0],
          identifierMap: { '0': 'VAR_B' },
        },
      ],
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aot-claims-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'prompt-a.md'),
        `<!--\nname: Prompt A\n-->\n${leadA}\${VAR_A} Short suffix.\n`,
        'utf8'
      );
      const single = await applyAotSystemPromptsAndReminders({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        promptsDir: tmpDir,
        stringsFileOverride,
        skipReminders: true,
      });
      expect(single.stringConstantReplacements.size).toBe(0);
      expect(single.results[0].applied).toBe(false);
      expect(single.results[0].details).toContain(
        'shared AOT string-pool entry'
      );

      await fs.writeFile(
        path.join(tmpDir, 'prompt-b.md'),
        `<!--\nname: Prompt B\n-->\n${leadB}\${VAR_B} Different suffix.\n`,
        'utf8'
      );
      const conflict = await applyAotSystemPromptsAndReminders({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        promptsDir: tmpDir,
        stringsFileOverride,
        skipReminders: true,
      });
      expect(conflict.stringConstantReplacements.size).toBe(0);
      expect(conflict.results.every(r => !r.applied)).toBe(true);

      await fs.writeFile(
        path.join(tmpDir, 'prompt-b.md'),
        `<!--\nname: Prompt B\n-->\n${leadB}\${VAR_B} Short suffix.\n`,
        'utf8'
      );
      const consensus = await applyAotSystemPromptsAndReminders({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        promptsDir: tmpDir,
        stringsFileOverride,
        skipReminders: true,
      });
      expect(consensus.stringConstantReplacements.get(2)).toBe(
        ' Short suffix.'
      );
      expect(consensus.results.every(r => r.applied)).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('respects targetPlatform eligibility and fails strict validation on missing catalogue or drifted override', async () => {
    const linuxPrompt =
      'Linux-only prompt string exceeding sixteen characters.';
    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings: [linuxPrompt],
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
    });
    const view = new AotImageView(raw);
    const stringsFileOverride: StringsFile = {
      version: '2.1.340',
      prompts: [
        {
          id: 'linux-only',
          name: 'Linux Only',
          description: 'Linux prompt',
          version: '2.1.340',
          pieces: [linuxPrompt],
          identifiers: [],
          identifierMap: {},
          platforms: ['linux'],
        },
        {
          id: 'drifted-prompt',
          name: 'Drifted',
          description: 'Missing in image',
          version: '2.1.340',
          pieces: ['String absent from binary image completely.'],
          identifiers: [],
          identifierMap: {},
        },
      ],
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aot-platform-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'linux-only.md'),
        '<!--\nname: Linux Only\n-->\nUpdated linux prompt.\n',
        'utf8'
      );
      await fs.writeFile(
        path.join(tmpDir, 'drifted-prompt.md'),
        '<!--\nname: Drifted\n-->\nUpdated drifted prompt.\n',
        'utf8'
      );

      const asDarwin = await validateAotSystemPrompts({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        targetPlatform: 'darwin',
        promptsDir: tmpDir,
        stringsFileOverride,
      });
      expect(asDarwin.checked).toBe(1);
      expect(asDarwin.matched).toBe(0);
      expect(asDarwin.findings[0].promptId).toBe('drifted-prompt');
      expect(asDarwin.findings[0].severity).toBe('error');

      const asLinux = await validateAotSystemPrompts({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        targetPlatform: 'linux',
        promptsDir: tmpDir,
        stringsFileOverride,
      });
      expect(asLinux.checked).toBe(2);
      expect(asLinux.matched).toBe(1);

      const missingCat = await validateAotSystemPrompts({
        view,
        graph: emptyGraph,
        ccVersion: '',
        strictCatalogue: true,
        promptsDir: tmpDir,
      });
      expect(missingCat.catalogCount).toBe(0);
      expect(missingCat.findings.some(f => f.severity === 'error')).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('buildAnthropicProxyRedirectPatch', () => {
  it('patches x86_64 mov edi, imm32; call stub in new Anthropic()', () => {
    const code = Buffer.alloc(512);
    const stubOff = 0x20;
    const fnStart = 0x100;
    const fnEnd = 0x140;

    let pc = fnStart;
    code[pc++] = 0xbf;
    const baseImmOff = pc;
    code.writeUInt32LE(0, pc);
    pc += 4;
    code[pc++] = 0xe8;
    code.writeInt32LE(stubOff - (pc + 4), pc);
    pc += 4;

    code[pc++] = 0xbf;
    code.writeUInt32LE(1, pc);
    pc += 4;
    code[pc++] = 0xe8;
    code.writeInt32LE(stubOff - (pc + 4), pc);

    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.X86_64,
      strings: [
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_WEBHOOK_SIGNING_KEY',
        'APIConnectionTimeoutError',
      ],
      code,
      fn0Start: fnStart,
      fn0End: fnEnd,
    });

    const view = new AotImageView(raw);
    const res = buildAnthropicProxyRedirectPatch(view);
    expect(res.proxyEnvKey).toBe('APIConnectionTimeoutError');
    expect(res.proxyEnvCid).toBe(2);
    expect(res.baseUrlCid).toBe(0);
    expect(res.functionIndex).toBe(0);
    expect(res.codePatches).toHaveLength(1);
    expect(res.codePatches[0].offset).toBe(baseImmOff);
    expect(res.codePatches[0].data.readUInt32LE(0)).toBe(2);
  });

  it('refuses unknown architectures loudly', () => {
    const raw = buildSyntheticCodePatchImage({
      architecture: 99,
      strings: [
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_WEBHOOK_SIGNING_KEY',
        'APIConnectionTimeoutError',
      ],
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
    });

    const view = new AotImageView(raw);
    expect(() => buildAnthropicProxyRedirectPatch(view)).toThrow(
      /ARM64 and x86_64 only/
    );
  });
});
