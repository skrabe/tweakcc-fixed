import { showDiff } from './index';

export const writeStripEmptySystemReminders = (
  oldFile: string
): string | null => {
  // CC >= 2.1.268 hoists both tags into consts: `return`${iI}\n${e}\n${Uue}``.
  // A `${a}\n${x}\n${b}` wrapper is only trusted when `a` and `b` are assigned
  // the two reminder tags, since that template shape is otherwise generic.
  const constPattern =
    /function ([$\w]+)\(([$\w]+)\)\{return`\$\{([$\w]+)\}\n\$\{\2\}\n\$\{([$\w]+)\}`\}/g;
  const assignedTo = (name: string, value: string): boolean =>
    new RegExp(
      `[,;{(\\s]${name.replace(/\$/g, '\\$')}=${JSON.stringify(value)}[,;]`
    ).test(oldFile);
  let constMatch: RegExpExecArray | null = null;
  for (const m of oldFile.matchAll(constPattern)) {
    if (
      assignedTo(m[3], '<system-reminder>') &&
      assignedTo(m[4], '</system-reminder>')
    ) {
      constMatch = m as RegExpExecArray;
      break;
    }
  }
  const pattern =
    /function ([$\w]+)\(([$\w]+)\)\{return`<system-reminder>\n\$\{\2\}\n<\/system-reminder>`\}/;
  const match = constMatch ?? oldFile.match(pattern);

  if (!match || match.index === undefined) {
    if (
      /function [$\w]+\(([$\w]+)\)\{if\(!\1\|\|!\1\.trim\(\)\|\|\1==="\(no content\)"\)return"\(no content\)";return`(?:<system-reminder>|\$\{[$\w]+\}\n)/.test(
        oldFile
      )
    ) {
      return oldFile;
    }
    console.error(
      'patch: strip-empty-system-reminders: failed to find LW(H) wrapper'
    );
    return null;
  }

  const [fullMatch, fnName, argName] = match;
  const open = constMatch ? `\${${constMatch[3]}}` : '<system-reminder>';
  const close = constMatch ? `\${${constMatch[4]}}` : '</system-reminder>';
  // Return the unwrapped "(no content)" placeholder for empty/placeholder input.
  // Returning "" would make text blocks empty, which Anthropic's API rejects when
  // cache_control is attached: `cache_control cannot be set for empty text blocks`.
  const replacement =
    `function ${fnName}(${argName}){` +
    `if(!${argName}||!${argName}.trim()||${argName}==="(no content)")return"(no content)";` +
    `return\`${open}\n\${${argName}}\n${close}\`}`;

  const startIndex = match.index;
  const endIndex = startIndex + fullMatch.length;
  const newFile =
    oldFile.slice(0, startIndex) + replacement + oldFile.slice(endIndex);
  showDiff(oldFile, newFile, replacement, startIndex, endIndex);
  return newFile;
};

const DEFERRED_TOOLS_ANCHOR =
  'The following deferred tools are now available via';

export const writeSuppressDeferredTools = (oldFile: string): string | null => {
  if (!oldFile.includes(DEFERRED_TOOLS_ANCHOR)) {
    console.log(
      'patch: suppress-deferred-tools: anchor not present in this CC build — no-op'
    );
    return oldFile;
  }

  const caseHeader = `case"deferred_tools_delta":{`;
  const earlyReturn = `case"deferred_tools_delta":{return [];`;

  if (oldFile.includes(earlyReturn)) {
    return oldFile;
  }

  const headerIdx = oldFile.indexOf(caseHeader);
  if (headerIdx < 0) {
    console.error('patch: suppress-deferred-tools: failed to find case header');
    return null;
  }
  // CC 2.1.257+ hoists the reminder text into a shared top-level string
  // constant (referenced by variable inside the case body), tens of KB away
  // from the case header — a fixed-distance "is the anchor nearby" check no
  // longer holds. The case's registry key string is already a unique,
  // minifier-stable anchor on its own (string literals aren't renamed), so
  // require only that it appears exactly once in the file.
  if (oldFile.indexOf(caseHeader, headerIdx + 1) >= 0) {
    console.error(
      'patch: suppress-deferred-tools: case header is ambiguous (multiple matches)'
    );
    return null;
  }

  const insertAt = headerIdx + caseHeader.length;
  const insertion = 'return [];';
  const newFile =
    oldFile.slice(0, insertAt) + insertion + oldFile.slice(insertAt);
  showDiff(oldFile, newFile, insertion, insertAt, insertAt);
  return newFile;
};
