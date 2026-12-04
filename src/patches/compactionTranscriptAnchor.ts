import { debug, escapeNonAscii } from '../utils';
import { showDiff } from './index';

const MODULE_MARK = '/*@@TWEAKCC_MODULE:';
const HELPER = '__tweakccTranscriptPathStart';
const T = '__tweakccTranscriptSummary';
const I = '__tweakccTranscriptAt';
const EMITTER =
  /if\(([$\w]+)\?\.transcriptPath&&![$\w]+\(\)\)[$\w]+\+=`\$\{([$\w]+)\}\$\{\1\.transcriptPath\}`/g;
const LOOKUP =
  /let ([$\w]+)=([$\w]+)\?\.lastIndexOf\(`(?:\\n|\n)\$\{([$\w]+)\}`\)\?\?-1;(if\(\2===null\|\|\1===-1\)return\{uuid:[$\w]+\.uuid,summary:\{transcriptPath:void 0\}\};let ([$\w]+)=)\1\+1\+\3\.length,/g;
const STRING_LITERAL = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/
  .source;
const SUBSTITUTION = /(?:^|[^\\])(?:\\\\)*\$\{/;

const escapeName = (name: string): string => name.replace(/\$/g, '\\$');

const moduleSpan = (file: string, at: number) => {
  const start = file.lastIndexOf(MODULE_MARK, at);
  const end = file.indexOf(MODULE_MARK, at);
  return { start: Math.max(0, start), end: end === -1 ? file.length : end };
};

const uniqueDeclaration = (
  file: string,
  name: string,
  at: number
): string | null => {
  const { start, end } = moduleSpan(file, at);
  const found = [
    ...file
      .slice(start, end)
      .matchAll(
        new RegExp(
          `(?:var |let |const |,)${escapeName(name)}=(${STRING_LITERAL})`,
          'g'
        )
      ),
  ];
  return found.length === 1 ? found[0][1] : null;
};

const literalValue = (literal: string): string | null => {
  if (literal.startsWith('`') && SUBSTITUTION.test(literal.slice(1, -1)))
    return null;
  try {
    const value: unknown = new Function(`return ${literal};`)();
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
};

const single = (file: string, re: RegExp): RegExpExecArray | null => {
  const all = [...file.matchAll(re)];
  return all.length === 1 ? all[0] : null;
};

export const writeCompactionTranscriptAnchor = (
  oldFile: string
): string | null => {
  if (oldFile.includes(HELPER)) {
    debug('patch: compactionTranscriptAnchor: already patched');
    return oldFile;
  }
  const emitter = single(oldFile, EMITTER);
  if (!emitter) {
    console.error(
      'patch: compactionTranscriptAnchor: failed to find unique transcript note emitter'
    );
    return null;
  }
  const lookup = single(oldFile, LOOKUP);
  if (!lookup) {
    console.error(
      'patch: compactionTranscriptAnchor: failed to find unique transcript path lookup'
    );
    return null;
  }

  const noteLiteral = uniqueDeclaration(oldFile, emitter[2], emitter.index);
  const note = noteLiteral === null ? null : literalValue(noteLiteral);
  if (note === null) {
    console.error(
      'patch: compactionTranscriptAnchor: failed to read the transcript note literal'
    );
    return null;
  }
  if (note.trim() === '') {
    console.log(
      'patch: compactionTranscriptAnchor: transcript note is empty - lookup left as is'
    );
    return oldFile;
  }

  const [whole, start, summary, stock, rest] = lookup;
  const stockLiteral = uniqueDeclaration(oldFile, stock, lookup.index);
  const stockText = stockLiteral === null ? null : literalValue(stockLiteral);
  if (stockText !== null && note.endsWith(`\n${stockText}`)) {
    debug('patch: compactionTranscriptAnchor: transcript note is stock');
    return oldFile;
  }

  const noteJs = escapeNonAscii(JSON.stringify(note));
  const replacement =
    `function ${HELPER}(${T}){if(${T}==null)return-1;let ${I}=${T}.lastIndexOf(${noteJs});` +
    `if(${I}!==-1)return ${I}+${note.length};${I}=${T}.lastIndexOf("\\n"+${stock});` +
    `return ${I}===-1?-1:${I}+1+${stock}.length}` +
    `let ${start}=${HELPER}(${summary});${rest}${start},`;
  const index = lookup.index;
  const newFile =
    oldFile.slice(0, index) + replacement + oldFile.slice(index + whole.length);
  showDiff(oldFile, newFile, replacement, index, index + whole.length);
  return newFile;
};
