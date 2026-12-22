import { AOT_ARCHITECTURE, type AotImageView } from './image';

const PROXY_ENV_CANDIDATE_KEYS = [
  'APIConnectionTimeoutError',
  'APIConnectionError',
  'ANTHROPIC_WEBHOOK_SIGNING_KEY',
] as const;

interface Arm64ImmLoadSite {
  movzByteOffset: number;
  movkByteOffset: number;
  rd: number;
  is64Bit: boolean;
  value: number;
}

interface X86ImmLoadSite {
  immByteOffset: number;
  opcode: number;
  callTarget: number;
  value: number;
}

export interface ProxyRedirectPatch {
  codePatches: Array<{ offset: number; data: Buffer }>;
  proxyEnvKey: string;
  proxyEnvCid: number;
  baseUrlCid: number;
  functionIndex: number;
  movzOffset: number;
  movkOffset: number;
}

export interface SummarizeFromHerePatch {
  codePatches: Array<{ offset: number; data: Buffer }>;
  branchOffsets: number[];
  functionIndex: number;
}

const ARM64_NOP = Buffer.from([0x1f, 0x20, 0x03, 0xd5]);
const UP_TO_QWORD = Buffer.from('up_to\0\0\0', 'latin1');

const findUniqueStringConstantCid = (
  view: AotImageView,
  target: string
): number | null => {
  const hit = view.getStringConstantLookup().get(target);
  return typeof hit === 'number' ? hit : null;
};

const findIdentifierSid = (
  view: AotImageView,
  target: string
): number | null => {
  const limit = view.header.numbers.endOfIdentifiers;
  const targetLen = target.length;
  for (let sid = 1; sid < limit; sid++) {
    if (view.getStringHeaderLength(sid) !== targetLen) continue;
    if (view.decodeStringHeader(sid) === target) {
      return sid;
    }
  }
  return null;
};

const scanArm64MovzMovkInRange = (
  code: Buffer,
  startOff: number,
  endOff: number,
  wantedValues: Set<number>
): Arm64ImmLoadSite[] => {
  const sites: Arm64ImmLoadSite[] = [];
  const pendingOff = new Int32Array(32);
  pendingOff.fill(-1);
  const pendingVal = new Uint32Array(32);
  const pendingMeta = new Uint8Array(32);

  const aligned =
    code.byteOffset % 4 === 0 && startOff % 4 === 0 && endOff % 4 === 0;
  const words = aligned
    ? new Uint32Array(code.buffer, code.byteOffset, code.byteLength >>> 2)
    : null;

  const startIdx = startOff >>> 2;
  const endIdx = endOff >>> 2;
  const count = aligned ? endIdx - startIdx : (endOff - startOff) >>> 2;

  for (let i = 0; i < count; i++) {
    const ins = words
      ? words[startIdx + i]
      : code.readUInt32LE(startOff + i * 4);
    if ((ins & 0x5f800000) !== 0x52800000) continue;

    const pc = aligned ? (startIdx + i) * 4 : startOff + i * 4;
    const isMovk = (ins & 0x20000000) !== 0;
    const is64Bit = (ins & 0x80000000) !== 0;
    const hw = (ins >>> 21) & 3;
    const imm16 = (ins >>> 5) & 0xffff;
    const rd = ins & 31;

    if (!isMovk) {
      if (hw === 0 || hw === 1) {
        pendingOff[rd] = pc;
        pendingVal[rd] = (imm16 << (hw * 16)) >>> 0;
        pendingMeta[rd] = (is64Bit ? 1 : 0) | (hw << 1);
      } else {
        pendingOff[rd] = -1;
      }
      continue;
    }

    const prevOff = pendingOff[rd];
    if (prevOff >= 0 && pc - prevOff <= 16) {
      const meta = pendingMeta[rd];
      const prev64 = (meta & 1) !== 0;
      const highFirst = (meta & 2) !== 0;
      if (
        prev64 === is64Bit &&
        ((highFirst && hw === 0) || (!highFirst && hw === 1))
      ) {
        const combined = (pendingVal[rd] | (imm16 << (hw * 16))) >>> 0;
        if (wantedValues.has(combined)) {
          sites.push({
            movzByteOffset: prevOff,
            movkByteOffset: pc,
            rd,
            is64Bit,
            value: combined,
          });
        }
        pendingOff[rd] = -1;
      }
    }
  }

  return sites;
};

const scanArm64MovzMovkSingleValue = (
  code: Buffer,
  startOff: number,
  endOff: number,
  wantedValue: number
): Arm64ImmLoadSite[] => {
  if (endOff - startOff < 8) return [];
  const lo16 = wantedValue & 0xffff;
  const needle = Buffer.from([
    (lo16 >>> 3) & 0xff,
    0x80 | ((lo16 >>> 11) & 0x1f),
  ]);
  const wantedSet = new Set([wantedValue >>> 0]);
  const seenMovz = new Set<number>();
  const sites: Arm64ImmLoadSite[] = [];

  let pos = code.indexOf(needle, startOff + 1);
  while (pos >= startOff + 1 && pos + 3 <= endOff) {
    const pc = pos - 1;
    if (((pc - startOff) & 3) === 0) {
      const ins = code.readUInt32LE(pc);
      if (
        (ins & 0x5fe00000) === 0x52800000 &&
        ((ins >>> 5) & 0xffff) === lo16
      ) {
        const winStart = Math.max(startOff, pc - 16);
        const winEnd = Math.min(endOff, pc + 20);
        const found = scanArm64MovzMovkInRange(
          code,
          winStart,
          winEnd,
          wantedSet
        );
        for (const site of found) {
          if (!seenMovz.has(site.movzByteOffset)) {
            seenMovz.add(site.movzByteOffset);
            sites.push(site);
          }
        }
      }
    }
    pos = code.indexOf(needle, pos + 1);
  }
  sites.sort((a, b) => a.movzByteOffset - b.movzByteOffset);
  return sites;
};

const encodeArm64MovzMovk = (
  code: Buffer,
  site: Arm64ImmLoadSite,
  newValue: number
): Array<{ offset: number; data: Buffer }> => {
  const origMovz = code.readUInt32LE(site.movzByteOffset);
  const origMovk = code.readUInt32LE(site.movkByteOffset);
  const movzHw = (origMovz >>> 21) & 3;
  const movkHw = (origMovk >>> 21) & 3;
  const lo16 = newValue & 0xffff;
  const hi16 = (newValue >>> 16) & 0xffff;

  const newMovzImm = movzHw === 0 ? lo16 : hi16;
  const newMovkImm = movkHw === 1 ? hi16 : lo16;

  const sfBit = site.is64Bit ? 0x80000000 : 0;
  const newMovz =
    (sfBit | 0x52800000 | (movzHw << 21) | (newMovzImm << 5) | site.rd) >>> 0;
  const newMovk =
    (sfBit | 0x72800000 | (movkHw << 21) | (newMovkImm << 5) | site.rd) >>> 0;

  const b0 = Buffer.allocUnsafe(4);
  b0.writeUInt32LE(newMovz, 0);
  const b1 = Buffer.allocUnsafe(4);
  b1.writeUInt32LE(newMovk, 0);
  return [
    { offset: site.movzByteOffset, data: b0 },
    { offset: site.movkByteOffset, data: b1 },
  ];
};

const findNearbyX86CallTarget = (
  code: Buffer,
  afterImmOff: number,
  endOff: number,
  stubLimit: number
): number | null => {
  const maxGap = Math.min(8, endOff - afterImmOff - 5);
  for (let gap = 0; gap <= maxGap; gap++) {
    const callOff = afterImmOff + gap;
    if (code[callOff] !== 0xe8) continue;
    const rel = code.readInt32LE(callOff + 1);
    const target = callOff + 5 + rel;
    if (target >= 0 && target < stubLimit) {
      return target;
    }
  }
  return null;
};

const scanX86MovImmCallInRange = (
  code: Buffer,
  startOff: number,
  endOff: number,
  wantedValue: number,
  stubLimit: number
): X86ImmLoadSite[] => {
  const sites: X86ImmLoadSite[] = [];
  const needle = Buffer.allocUnsafe(4);
  needle.writeUInt32LE(wantedValue >>> 0, 0);
  const searchStart = Math.max(1, startOff);
  let pos = code.indexOf(needle, searchStart);
  while (pos >= 0 && pos + 4 <= endOff) {
    const op = code[pos - 1];
    if (op >= 0xb8 && op <= 0xbf) {
      const target = findNearbyX86CallTarget(code, pos + 4, endOff, stubLimit);
      if (target !== null) {
        sites.push({
          immByteOffset: pos,
          opcode: op,
          callTarget: target,
          value: wantedValue,
        });
      }
    }
    pos = code.indexOf(needle, pos + 1);
  }
  return sites;
};

const ARM64_RET = 0xd65f03c0;

const hasArm64RetBetween = (code: Buffer, a: number, b: number): boolean => {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  for (let pc = lo; pc + 4 <= hi; pc += 4) {
    if (code.readUInt32LE(pc) === ARM64_RET) return true;
  }
  return false;
};

const findArm64ConstructorBaseSites = (
  view: AotImageView,
  code: Buffer,
  whSite: Arm64ImmLoadSite,
  baseUrlCid: number
): Arm64ImmLoadSite[] => {
  const wanted = new Set([baseUrlCid]);
  const fn = view.findFunctionContaining(whSite.movzByteOffset);
  const own = view.getFunctionRange(fn);
  const ownSites = scanArm64MovzMovkInRange(code, own.start, own.end, wanted);
  if (ownSites.length > 0) return ownSites;
  const first = view.getFunctionRange(Math.max(0, fn - 1)).start;
  const last = view.getFunctionRange(
    Math.min(view.header.functionCount - 1, fn + 1)
  ).end;
  const neighborSites = scanArm64MovzMovkInRange(code, first, last, wanted);
  if (
    neighborSites.length === 1 &&
    hasArm64RetBetween(
      code,
      neighborSites[0].movzByteOffset,
      whSite.movzByteOffset
    )
  ) {
    return [];
  }
  return neighborSites;
};

const buildArm64ProxyRedirect = (
  view: AotImageView,
  baseUrlCid: number,
  webhookCid: number,
  proxyEnvKey: string,
  proxyEnvCid: number
): ProxyRedirectPatch => {
  const code = view.codeBytes();
  const webhookSites = scanArm64MovzMovkSingleValue(
    code,
    0,
    code.length,
    webhookCid
  );
  if (webhookSites.length === 0) {
    throw new Error(
      `No ARM64 xrefs found to ANTHROPIC_WEBHOOK_SIGNING_KEY (cid=${webhookCid})`
    );
  }

  const matchedFuncs: Array<{
    fn: number;
    baseSite: Arm64ImmLoadSite;
  }> = [];
  const seenBaseSites = new Set<number>();

  for (const whSite of webhookSites) {
    const baseSites = findArm64ConstructorBaseSites(
      view,
      code,
      whSite,
      baseUrlCid
    );
    if (
      baseSites.length === 1 &&
      !seenBaseSites.has(baseSites[0].movzByteOffset)
    ) {
      seenBaseSites.add(baseSites[0].movzByteOffset);
      matchedFuncs.push({
        fn: view.findFunctionContaining(baseSites[0].movzByteOffset),
        baseSite: baseSites[0],
      });
    }
  }

  if (matchedFuncs.length !== 1) {
    throw new Error(
      `Expected exactly 1 new Anthropic() constructor referencing both ANTHROPIC_BASE_URL and ANTHROPIC_WEBHOOK_SIGNING_KEY, found ${matchedFuncs.length}`
    );
  }

  const target = matchedFuncs[0];
  const codePatches = encodeArm64MovzMovk(code, target.baseSite, proxyEnvCid);

  return {
    codePatches,
    proxyEnvKey,
    proxyEnvCid,
    baseUrlCid,
    functionIndex: target.fn,
    movzOffset: target.baseSite.movzByteOffset,
    movkOffset: target.baseSite.movkByteOffset,
  };
};

const buildX86ProxyRedirect = (
  view: AotImageView,
  baseUrlCid: number,
  webhookCid: number,
  proxyEnvKey: string,
  proxyEnvCid: number
): ProxyRedirectPatch => {
  const code = view.codeBytes();
  const fn0Start = view.header.functionCount > 0 ? view.getFunctionStart(0) : 0;
  const stubLimit = fn0Start > 0 ? fn0Start : code.length;
  const scanStart = fn0Start > 0 ? fn0Start : 0;

  const webhookSites = scanX86MovImmCallInRange(
    code,
    scanStart,
    code.length,
    webhookCid,
    stubLimit
  );
  if (webhookSites.length === 0) {
    throw new Error(
      `No x86_64 xrefs found to ANTHROPIC_WEBHOOK_SIGNING_KEY (cid=${webhookCid})`
    );
  }

  const matchedFuncs: Array<{
    fn: number;
    baseSite: X86ImmLoadSite;
  }> = [];
  const seenScans = new Set<string>();
  const seenBaseSites = new Set<number>();

  for (const whSite of webhookSites) {
    const fn = view.findFunctionContaining(whSite.immByteOffset);
    const scanKey = `${fn}:${whSite.callTarget}`;
    if (seenScans.has(scanKey)) continue;
    seenScans.add(scanKey);
    const { start, end } = view.getFunctionRange(fn);
    const baseSites = scanX86MovImmCallInRange(
      code,
      start,
      end,
      baseUrlCid,
      stubLimit
    ).filter(s => s.callTarget === whSite.callTarget);
    if (
      baseSites.length === 1 &&
      !seenBaseSites.has(baseSites[0].immByteOffset)
    ) {
      seenBaseSites.add(baseSites[0].immByteOffset);
      matchedFuncs.push({ fn, baseSite: baseSites[0] });
    }
  }

  if (matchedFuncs.length !== 1) {
    throw new Error(
      `Expected exactly 1 x86_64 new Anthropic() constructor referencing both ANTHROPIC_BASE_URL and ANTHROPIC_WEBHOOK_SIGNING_KEY via the same string stub, found ${matchedFuncs.length}`
    );
  }

  const target = matchedFuncs[0];
  const patchedImm = Buffer.allocUnsafe(4);
  patchedImm.writeUInt32LE(proxyEnvCid >>> 0, 0);

  return {
    codePatches: [{ offset: target.baseSite.immByteOffset, data: patchedImm }],
    proxyEnvKey,
    proxyEnvCid,
    baseUrlCid,
    functionIndex: target.fn,
    movzOffset: target.baseSite.immByteOffset,
    movkOffset: target.baseSite.immByteOffset,
  };
};

export const buildAnthropicProxyRedirectPatch = (
  view: AotImageView
): ProxyRedirectPatch => {
  const arch = view.header.architecture;
  if (arch !== AOT_ARCHITECTURE.ARM64 && arch !== AOT_ARCHITECTURE.X86_64) {
    throw new Error(
      `AOT proxy redirect code patch supports ARM64 and x86_64 only (found arch=${arch})`
    );
  }
  if (view.header.referenceWidth !== 1) {
    throw new Error(
      `AOT proxy redirect expects wide references (found refWidth=${view.header.referenceWidth})`
    );
  }

  const baseUrlCid = findUniqueStringConstantCid(view, 'ANTHROPIC_BASE_URL');
  const webhookCid = findUniqueStringConstantCid(
    view,
    'ANTHROPIC_WEBHOOK_SIGNING_KEY'
  );
  if (baseUrlCid === null || webhookCid === null) {
    throw new Error(
      `Could not find ANTHROPIC_BASE_URL (${baseUrlCid}) or ANTHROPIC_WEBHOOK_SIGNING_KEY (${webhookCid}) in AOT StringConstants`
    );
  }

  let proxyEnvKey: string | null = null;
  let proxyEnvCid: number | null = null;
  for (const key of PROXY_ENV_CANDIDATE_KEYS) {
    const cid = findUniqueStringConstantCid(view, key);
    if (cid !== null && (arch === AOT_ARCHITECTURE.X86_64 || cid > 0xffff)) {
      proxyEnvKey = key;
      proxyEnvCid = cid;
      break;
    }
  }
  if (proxyEnvKey === null || proxyEnvCid === null) {
    throw new Error(
      'Could not find a safe StringConstant candidate for the AOT proxy environment key'
    );
  }

  if (arch === AOT_ARCHITECTURE.ARM64) {
    return buildArm64ProxyRedirect(
      view,
      baseUrlCid,
      webhookCid,
      proxyEnvKey,
      proxyEnvCid
    );
  }

  return buildX86ProxyRedirect(
    view,
    baseUrlCid,
    webhookCid,
    proxyEnvKey,
    proxyEnvCid
  );
};

interface Arm64StackAccess {
  kind: 'load' | 'store';
  baseReg: number;
  offset: number;
  rt: number;
  byteWidth: 1 | 4;
}

const decodeArm64StackAccess = (ins: number): Arm64StackAccess | null => {
  const unscaledOp = (ins & 0xffe00c00) >>> 0;
  if (
    unscaledOp === 0xb8000000 ||
    unscaledOp === 0xb8400000 ||
    unscaledOp === 0x38000000 ||
    unscaledOp === 0x38400000
  ) {
    const baseReg = (ins >>> 5) & 31;
    if (baseReg !== 31 && baseReg !== 29) return null;
    const imm9 = (ins >>> 12) & 0x1ff;
    const offset = imm9 >= 256 ? imm9 - 512 : imm9;
    return {
      kind: (unscaledOp & 0x00400000) !== 0 ? 'load' : 'store',
      baseReg,
      offset,
      rt: ins & 31,
      byteWidth: (unscaledOp & 0x80000000) !== 0 ? 4 : 1,
    };
  }

  const scaledOp = (ins & 0xffc00000) >>> 0;
  if (
    scaledOp === 0xb9000000 ||
    scaledOp === 0xb9400000 ||
    scaledOp === 0x39000000 ||
    scaledOp === 0x39400000
  ) {
    const baseReg = (ins >>> 5) & 31;
    if (baseReg !== 31 && baseReg !== 29) return null;
    const byteWidth: 1 | 4 = (scaledOp & 0x80000000) !== 0 ? 4 : 1;
    const uimm12 = (ins >>> 10) & 0xfff;
    return {
      kind: (scaledOp & 0x00400000) !== 0 ? 'load' : 'store',
      baseReg,
      offset: uimm12 * byteWidth,
      rt: ins & 31,
      byteWidth,
    };
  }

  return null;
};

const isArm64UnconditionalForwardBranch = (ins: number): boolean => {
  if ((ins & 0xfc000000) >>> 0 !== 0x14000000) return false;
  const imm26 = ins & 0x03ffffff;
  const simm26 = imm26 >= 0x02000000 ? imm26 - 0x04000000 : imm26;
  return simm26 > 0;
};

type Arm64SelectOperand =
  | { kind: 'stack'; baseReg: number; offset: number; rd: number }
  | { kind: 'reg'; srcReg: number; rd: number };

const decodeArm64SelectOperand = (ins: number): Arm64SelectOperand | null => {
  const unscaledOp = (ins & 0xffe00c00) >>> 0;
  if (unscaledOp === 0xf8400000) {
    const baseReg = (ins >>> 5) & 31;
    if (baseReg !== 31 && baseReg !== 29) return null;
    const imm9 = (ins >>> 12) & 0x1ff;
    return {
      kind: 'stack',
      baseReg,
      offset: imm9 >= 256 ? imm9 - 512 : imm9,
      rd: ins & 31,
    };
  }
  const scaledOp = (ins & 0xffc00000) >>> 0;
  if (scaledOp === 0xf9400000) {
    const baseReg = (ins >>> 5) & 31;
    if (baseReg !== 31 && baseReg !== 29) return null;
    return {
      kind: 'stack',
      baseReg,
      offset: ((ins >>> 10) & 0xfff) * 8,
      rd: ins & 31,
    };
  }
  if ((ins & 0xffe0ffe0) >>> 0 === 0xaa0003e0) {
    return {
      kind: 'reg',
      srcReg: (ins >>> 16) & 31,
      rd: ins & 31,
    };
  }
  return null;
};

const sameArm64SelectSource = (
  a: Arm64SelectOperand,
  b: Arm64SelectOperand
): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'stack' && b.kind === 'stack') {
    return a.baseReg === b.baseReg && a.offset === b.offset;
  }
  return a.kind === 'reg' && b.kind === 'reg' && a.srcReg === b.srcReg;
};

const decodeArm64SelectPair = (
  code: Buffer,
  cbzPc: number,
  targetPc: number
): { thenOp: Arm64SelectOperand; elseOp: Arm64SelectOperand } | null => {
  if (targetPc - cbzPc !== 12 || targetPc + 4 > code.length) return null;
  const bIns = code.readUInt32LE(cbzPc + 8);
  if ((bIns & 0xfc000000) >>> 0 !== 0x14000000) return null;
  const imm26 = bIns & 0x03ffffff;
  const simm26 = imm26 >= 0x02000000 ? imm26 - 0x04000000 : imm26;
  if (simm26 !== 2) return null;
  const thenOp = decodeArm64SelectOperand(code.readUInt32LE(cbzPc + 4));
  const elseOp = decodeArm64SelectOperand(code.readUInt32LE(targetPc));
  if (!thenOp || !elseOp || thenOp.rd !== elseOp.rd) return null;
  if (sameArm64SelectSource(thenOp, elseOp)) return null;
  return { thenOp, elseOp };
};

const decodeArm64ExpandedSelect = (
  code: Buffer,
  pc: number,
  targetPc: number,
  limit: number
) => {
  if (targetPc - pc !== 60 || targetPc + 8 > limit) return null;
  const word = (offset: number) => code.readUInt32LE(pc + offset);
  const callTarget = (offset: number) => {
    const ins = word(offset);
    if (ins >>> 26 !== 0x25) return null;
    const dest = pc + offset + ((ins << 6) >> 4);
    return dest >= 0 && dest + 4 <= code.length ? dest : null;
  };

  const allocate = callTarget(12);
  const appendSlice = callTarget(28);
  const transform = callTarget(44);
  const appendResult = callTarget(52);
  const thenOp = decodeArm64SelectOperand(word(24));
  const helperArg = decodeArm64SelectOperand(word(32));
  const elseOp = decodeArm64SelectOperand(word(64));
  if (
    (word(4) & 0xffc003ff) >>> 0 !== 0xd1400349 ||
    (word(8) & 0xffc003ff) >>> 0 !== 0x91000129 ||
    allocate === null ||
    code.readUInt32LE(allocate) !== 0xb8400130 ||
    word(16) !== 0xaa0103e3 ||
    word(20) !== 0xaa0003e1 ||
    thenOp?.kind !== 'stack' ||
    thenOp.rd !== 2 ||
    appendResult === null ||
    appendSlice !== appendResult + 4 ||
    code.readUInt32LE(appendResult) !== 0xaa0003e2 ||
    code.readUInt32LE(appendSlice) !== 0xea1c005f ||
    helperArg?.kind !== 'stack' ||
    helperArg.rd !== 0 ||
    sameArm64SelectSource(helperArg, thenOp) ||
    word(36) !== 0xaa0103f5 ||
    word(40) !== 0xaa0303f6 ||
    transform === null ||
    code.readUInt32LE(transform) !== 0xa9bf7bfd ||
    word(48) !== 0xaa1503e1 ||
    word(56) !== 0x14000003 ||
    word(60) !== 0xaa0103f6 ||
    elseOp?.kind !== 'stack' ||
    elseOp.rd !== 21 ||
    sameArm64SelectSource(helperArg, elseOp)
  ) {
    return null;
  }
  return { thenOp, elseOp };
};

const hasArm64CallInRange = (
  code: Buffer,
  startOff: number,
  endOff: number
): boolean => {
  for (let pc = startOff; pc + 4 <= endOff; pc += 4) {
    const ins = code.readUInt32LE(pc);
    if (
      (ins & 0xfc000000) >>> 0 === 0x94000000 ||
      (ins & 0xfffffc1f) >>> 0 === 0xd63f0000
    ) {
      return true;
    }
  }
  return false;
};

const scanArm64Uint32LoadOffsets = (
  code: Buffer,
  startOff: number,
  endOff: number,
  wantedValue: number
): number[] => {
  const offsets = new Set<number>();
  for (const site of scanArm64MovzMovkSingleValue(
    code,
    startOff,
    endOff,
    wantedValue
  )) {
    offsets.add(site.movzByteOffset);
  }
  if (wantedValue <= 0xffff && endOff - startOff >= 4) {
    const lo16 = wantedValue & 0xffff;
    const needle = Buffer.from([
      (lo16 >>> 3) & 0xff,
      0x80 | ((lo16 >>> 11) & 0x1f),
    ]);
    let pos = code.indexOf(needle, startOff + 1);
    while (pos >= startOff + 1 && pos + 3 <= endOff) {
      const pc = pos - 1;
      if (((pc - startOff) & 3) === 0) {
        const ins = code.readUInt32LE(pc);
        if (
          (ins & 0x7fe00000) >>> 0 === 0x52800000 &&
          ((ins >>> 5) & 0xffff) === lo16
        ) {
          const rd = ins & 31;
          const is64Bit = (ins & 0x80000000) !== 0;
          let hasMovk = false;
          for (
            let next = pc + 4;
            next + 4 <= Math.min(endOff, pc + 20);
            next += 4
          ) {
            const nextIns = code.readUInt32LE(next);
            if (
              (nextIns & 0x7f800000) >>> 0 === 0x72800000 &&
              (nextIns & 31) === rd &&
              ((nextIns & 0x80000000) !== 0) === is64Bit
            ) {
              hasMovk = true;
              break;
            }
          }
          if (!hasMovk) offsets.add(pc);
        }
      }
      pos = code.indexOf(needle, pos + 1);
    }
  }
  return Array.from(offsets).sort((a, b) => a - b);
};

const ARM64_MOVZ_UP_NEEDLE = Buffer.from([0x0e, 0x8e, 0xd2]);

const findArm64InlineUpToSites = (
  code: Buffer
): Array<{ startPc: number; endPc: number }> => {
  const sites: Array<{ startPc: number; endPc: number }> = [];
  let pos = code.indexOf(ARM64_MOVZ_UP_NEEDLE, 1);
  while (pos >= 1 && pos + 11 <= code.length) {
    const pc = pos - 1;
    if ((pc & 3) === 0) {
      const i0 = code.readUInt32LE(pc);
      if (
        (i0 & 0xffe00000) >>> 0 === 0xd2800000 &&
        ((i0 >>> 5) & 0xffff) === 0x7075
      ) {
        const rd = i0 & 31;
        let foundMid = false;
        const limit = Math.min(code.length, pc + 24);
        for (let next = pc + 4; next + 4 <= limit; next += 4) {
          const ins = code.readUInt32LE(next);
          if ((ins & 31) !== rd) continue;
          if (
            !foundMid &&
            (ins & 0xffe00000) >>> 0 === 0xf2a00000 &&
            ((ins >>> 5) & 0xffff) === 0x745f
          ) {
            foundMid = true;
          } else if (
            foundMid &&
            (ins & 0xffe00000) >>> 0 === 0xf2c00000 &&
            ((ins >>> 5) & 0xffff) === 0x006f
          ) {
            sites.push({ startPc: pc, endPc: next + 4 });
            break;
          }
        }
      }
    }
    pos = code.indexOf(ARM64_MOVZ_UP_NEEDLE, pos + 1);
  }
  return sites;
};

const isArm64BoolImmAssign = (ins: number): number | null => {
  if ((ins & 0xffe00000) >>> 0 === 0x52800000 && ((ins >>> 5) & 0xffff) <= 1) {
    return ins & 31;
  }
  if ((ins & 0xffffffe0) >>> 0 === 0x320003e0) {
    return ins & 31;
  }
  return null;
};

const findArm64UpToSpillSlot = (
  code: Buffer,
  upEndPc: number,
  compactStartPc: number
): Arm64StackAccess | null => {
  const blLimit = Math.min(compactStartPc, upEndPc + 24);
  let blPc = -1;
  for (let pc = upEndPc; pc + 4 <= blLimit; pc += 4) {
    if ((code.readUInt32LE(pc) & 0xfc000000) >>> 0 === 0x94000000) {
      blPc = pc;
      break;
    }
  }
  if (blPc < 0) return null;

  const searchLimit = Math.min(compactStartPc, blPc + 64);
  let boolReg = -1;
  let afterBoolPc = -1;

  for (let pc = blPc + 4; pc + 4 <= searchLimit; pc += 4) {
    const ins = code.readUInt32LE(pc);
    if ((ins & 0xffe0fc00) >>> 0 === 0x1a9f07e0) {
      boolReg = ins & 31;
      afterBoolPc = pc + 4;
      break;
    }
    if ((ins & 0xff00001e) >>> 0 === 0x54000000) {
      const diamondEnd = Math.min(searchLimit, pc + 28);
      for (let q = pc + 4; q + 4 <= diamondEnd; q += 4) {
        const assigned = isArm64BoolImmAssign(code.readUInt32LE(q));
        if (assigned !== null) {
          if (boolReg === -1 || boolReg === assigned) {
            boolReg = assigned;
            afterBoolPc = q + 4;
          }
        }
      }
      if (boolReg !== -1) break;
    }
  }

  if (boolReg < 0 || afterBoolPc < 0) return null;

  const storeLimit = Math.min(compactStartPc, afterBoolPc + 16);
  for (let pc = afterBoolPc; pc + 4 <= storeLimit; pc += 4) {
    const acc = decodeArm64StackAccess(code.readUInt32LE(pc));
    if (acc && acc.kind === 'store' && acc.rt === boolReg) {
      return acc;
    }
  }
  return null;
};

const buildArm64SummarizeFromHere = (
  view: AotImageView,
  compactStartCid: number,
  failedCid: number,
  noSummaryCid: number,
  forkSid: number
): SummarizeFromHerePatch => {
  const code = view.codeBytes();
  const upSites = findArm64InlineUpToSites(code);

  const candidates: Array<{
    upStartPc: number;
    upEndPc: number;
    compactStartPc: number;
    failedPc: number;
    noSummaryPc: number;
  }> = [];

  for (const site of upSites) {
    const winEnd = Math.min(code.length, site.startPc + 12288);
    const startHits = scanArm64Uint32LoadOffsets(
      code,
      site.endPc,
      winEnd,
      compactStartCid
    );
    if (startHits.length === 0) continue;
    const compactStartPc = startHits[0];

    const failedHits = scanArm64Uint32LoadOffsets(
      code,
      compactStartPc + 4,
      winEnd,
      failedCid
    );
    if (failedHits.length === 0) continue;
    const failedPc = failedHits[0];

    const noSumHits = scanArm64Uint32LoadOffsets(
      code,
      failedPc + 4,
      winEnd,
      noSummaryCid
    );
    if (noSumHits.length === 0) continue;

    candidates.push({
      upStartPc: site.startPc,
      upEndPc: site.endPc,
      compactStartPc,
      failedPc,
      noSummaryPc: noSumHits[0],
    });
  }

  if (candidates.length !== 1) {
    throw new Error(
      `Expected exactly 1 ARM64 partialCompactConversation site, found ${candidates.length}`
    );
  }

  const target = candidates[0];
  const spillSlot = findArm64UpToSpillSlot(
    code,
    target.upEndPc,
    target.compactStartPc
  );
  if (!spillSlot) {
    throw new Error(
      'Could not trace ARM64 "up_to" comparison result to an isUpTo stack spill'
    );
  }

  const branches: Array<{ cbzPc: number; targetPc: number }> = [];
  let unmatchedSpillLoads = 0;
  for (let pc = target.compactStartPc; pc + 4 <= target.failedPc; pc += 4) {
    const acc = decodeArm64StackAccess(code.readUInt32LE(pc));
    if (
      !acc ||
      acc.kind !== 'load' ||
      acc.baseReg !== spillSlot.baseReg ||
      acc.offset !== spillSlot.offset ||
      acc.byteWidth !== spillSlot.byteWidth
    ) {
      continue;
    }
    const cbzPc = pc + 4;
    if (cbzPc + 4 > target.failedPc) {
      unmatchedSpillLoads++;
      continue;
    }
    const cbzIns = code.readUInt32LE(cbzPc);
    const cbzOp = (cbzIns & 0x7f000000) >>> 0;
    if (cbzOp !== 0x34000000 || (cbzIns & 31) !== acc.rt) {
      unmatchedSpillLoads++;
      continue;
    }
    const imm19 = (cbzIns >>> 5) & 0x7ffff;
    const simm19 = imm19 >= 0x40000 ? imm19 - 0x80000 : imm19;
    const targetPc = cbzPc + simm19 * 4;
    if (targetPc > cbzPc + 4 && targetPc <= target.failedPc) {
      branches.push({ cbzPc, targetPc });
    } else {
      unmatchedSpillLoads++;
    }
  }

  if (unmatchedSpillLoads > 0) {
    throw new Error(
      `Found ${unmatchedSpillLoads} unmatched ARM64 isUpTo spill load(s) between compact_start and tengu_partial_compact_failed`
    );
  }

  if (branches.length !== 2 && branches.length !== 3) {
    throw new Error(
      `Expected 2 or 3 ARM64 isUpTo cbz branches between compact_start and tengu_partial_compact_failed, found ${branches.length}`
    );
  }

  const selectBranches = branches.slice(0, -1);
  const forkBranch = branches[branches.length - 1];
  const upFn = view.findFunctionContaining(target.upStartPc);
  const startFn = view.findFunctionContaining(target.compactStartPc);
  const bFn = view.findFunctionContaining(branches[0].cbzPc);
  const lastBranchFn = view.findFunctionContaining(
    branches[branches.length - 1].cbzPc
  );
  const failedFn = view.findFunctionContaining(target.failedPc);
  const noSumFn = view.findFunctionContaining(target.noSummaryPc);
  if (
    upFn > startFn ||
    startFn > bFn ||
    lastBranchFn > failedFn ||
    failedFn > noSumFn ||
    noSumFn - upFn > 6
  ) {
    const branchFns = branches
      .map(b => view.findFunctionContaining(b.cbzPc))
      .join(',');
    throw new Error(
      `ARM64 summarize-from-here anchors span unexpected functions (${upFn},${startFn},[${branchFns}],${failedFn},${noSumFn})`
    );
  }

  const pairs = selectBranches.map((sb, i) => {
    const span = sb.targetPc - sb.cbzPc;
    const expanded =
      i === 1
        ? decodeArm64ExpandedSelect(
            code,
            sb.cbzPc,
            sb.targetPc,
            forkBranch.cbzPc
          )
        : null;
    if (
      (!expanded &&
        (span < 8 ||
          span > 48 ||
          hasArm64CallInRange(code, sb.cbzPc + 4, sb.targetPc - 4))) ||
      !isArm64UnconditionalForwardBranch(code.readUInt32LE(sb.targetPc - 4)) ||
      scanArm64Uint32LoadOffsets(code, sb.cbzPc + 4, sb.targetPc, forkSid)
        .length > 0
    ) {
      throw new Error(
        `Unexpected ARM64 summarize-from-here select branch #${i + 1} shape (span=${span})`
      );
    }
    return expanded ?? decodeArm64SelectPair(code, sb.cbzPc, sb.targetPc);
  });

  if (pairs.length === 2) {
    const [p0, p1] = pairs;
    if (
      !p0 ||
      !p1 ||
      !sameArm64SelectSource(p0.thenOp, p1.thenOp) ||
      !sameArm64SelectSource(p0.elseOp, p1.elseOp)
    ) {
      throw new Error(
        'ARM64 summarize-from-here select branches do not select matching (j, H) operands in order'
      );
    }
  }

  if (
    !isArm64UnconditionalForwardBranch(
      code.readUInt32LE(forkBranch.targetPc - 4)
    ) ||
    scanArm64Uint32LoadOffsets(
      code,
      forkBranch.cbzPc + 4,
      forkBranch.targetPc,
      forkSid
    ).length === 0
  ) {
    throw new Error(
      'ARM64 final summarize-from-here branch did not reference forkContextMessages'
    );
  }

  return {
    codePatches: branches.map(b => ({
      offset: b.cbzPc,
      data: Buffer.from(ARM64_NOP),
    })),
    branchOffsets: branches.map(b => b.cbzPc),
    functionIndex: bFn,
  };
};

interface X86StackSlot {
  base: 'rbp' | 'rsp';
  disp: number;
}

type X86StackMovResult =
  | { kind: 'match'; slot: X86StackSlot; reg: number; endPc: number }
  | { kind: 'rex-other'; endPc: number };

const decodeX86StackMov = (
  code: Buffer,
  pc: number,
  end: number,
  expectedOpcode: 0x89 | 0x8b
): X86StackMovResult | null => {
  if (pc + 3 > end) return null;
  let opPc = pc;
  let regHi = 0;
  let nonStackRex = false;
  const maybeRex = code[pc];
  if (maybeRex >= 0x40 && maybeRex <= 0x4f) {
    const isPrevRspDisp8 =
      pc >= 3 && code[pc - 1] === 0x24 && (code[pc - 2] & 0xc7) === 0x44;
    if (!isPrevRspDisp8) {
      nonStackRex = (maybeRex & 0x0b) !== 0;
      regHi = (maybeRex & 0x04) !== 0 ? 8 : 0;
      opPc = pc + 1;
    }
  }
  if (opPc + 3 > end || code[opPc] !== expectedOpcode) return null;
  const modrm = code[opPc + 1];
  const mod = (modrm >>> 6) & 3;
  const rm = modrm & 7;
  const reg = ((modrm >>> 3) & 7) | regHi;

  if (rm === 5 && mod === 1) {
    const endPc = opPc + 3;
    if (nonStackRex) return { kind: 'rex-other', endPc };
    return {
      kind: 'match',
      slot: { base: 'rbp', disp: code.readInt8(opPc + 2) },
      reg,
      endPc,
    };
  }
  if (rm === 5 && mod === 2 && opPc + 6 <= end) {
    const endPc = opPc + 6;
    if (nonStackRex) return { kind: 'rex-other', endPc };
    return {
      kind: 'match',
      slot: { base: 'rbp', disp: code.readInt32LE(opPc + 2) },
      reg,
      endPc,
    };
  }
  if (rm === 4 && opPc + 4 <= end && code[opPc + 2] === 0x24) {
    if (mod === 1) {
      const endPc = opPc + 4;
      if (nonStackRex) return { kind: 'rex-other', endPc };
      return {
        kind: 'match',
        slot: { base: 'rsp', disp: code.readInt8(opPc + 3) },
        reg,
        endPc,
      };
    }
    if (mod === 2 && opPc + 7 <= end) {
      const endPc = opPc + 7;
      if (nonStackRex) return { kind: 'rex-other', endPc };
      return {
        kind: 'match',
        slot: { base: 'rsp', disp: code.readInt32LE(opPc + 3) },
        reg,
        endPc,
      };
    }
  }
  return null;
};

const hasX86MovImm32 = (
  code: Buffer,
  startOff: number,
  endOff: number,
  wantedValue: number
): boolean => {
  const needle = Buffer.allocUnsafe(4);
  needle.writeUInt32LE(wantedValue >>> 0, 0);
  let pos = code.indexOf(needle, Math.max(startOff + 1, 1));
  while (pos >= 0 && pos + 4 <= endOff) {
    const op = code[pos - 1];
    if (op >= 0xb8 && op <= 0xbf) {
      const prev = pos >= 2 ? code[pos - 2] : 0;
      const isRexW = prev >= 0x48 && prev <= 0x4f;
      if (!isRexW) return true;
    }
    pos = code.indexOf(needle, pos + 1);
  }
  return false;
};

const findX86UpToSpillSlot = (
  code: Buffer,
  upEndPc: number,
  compactStartPc: number,
  stubLimit: number
): X86StackSlot | null => {
  const callLimit = Math.min(compactStartPc - 5, upEndPc + 16);
  let afterCall = -1;
  for (let pc = upEndPc; pc <= callLimit; pc++) {
    if (code[pc] !== 0xe8) continue;
    const target = pc + 5 + code.readInt32LE(pc + 1);
    if (target >= 0 && target < stubLimit) {
      afterCall = pc + 5;
      break;
    }
  }
  if (afterCall < 0) return null;

  const condLimit = Math.min(compactStartPc, afterCall + 8);
  let condEnd = -1;
  const boolRegs = new Set<number>();
  for (let pc = afterCall; pc + 2 <= condLimit; pc++) {
    const b0 = code[pc];
    const b1 = code[pc + 1];
    if (b0 === 0x74 || b0 === 0x75) {
      condEnd = pc + 2;
      break;
    }
    if (b0 === 0x0f && (b1 === 0x84 || b1 === 0x85) && pc + 6 <= condLimit) {
      condEnd = pc + 6;
      break;
    }
    if (b0 === 0x0f && (b1 === 0x94 || b1 === 0x95) && pc + 3 <= condLimit) {
      boolRegs.add(code[pc + 2] & 7);
      condEnd = pc + 3;
      break;
    }
  }
  if (condEnd < 0) return null;

  const spillLimit = Math.min(compactStartPc, condEnd + 48);
  for (let pc = condEnd; pc < spillLimit; pc++) {
    const mov = decodeX86StackMov(code, pc, spillLimit, 0x89);
    if (mov) {
      if (mov.kind === 'match' && boolRegs.has(mov.reg)) {
        return mov.slot;
      }
      pc = mov.endPc - 1;
      continue;
    }
    if (
      pc + 2 <= spillLimit &&
      code[pc] === 0x31 &&
      (code[pc + 1] & 0xc0) === 0xc0 &&
      ((code[pc + 1] >>> 3) & 7) === (code[pc + 1] & 7)
    ) {
      boolRegs.add(code[pc + 1] & 7);
      pc += 1;
      continue;
    }
    if (
      pc + 3 <= spillLimit &&
      code[pc] === 0x45 &&
      code[pc + 1] === 0x31 &&
      (code[pc + 2] & 0xc0) === 0xc0 &&
      ((code[pc + 2] >>> 3) & 7) === (code[pc + 2] & 7)
    ) {
      boolRegs.add((code[pc + 2] & 7) + 8);
      pc += 2;
      continue;
    }
    if (
      pc + 5 <= spillLimit &&
      code[pc] >= 0xb8 &&
      code[pc] <= 0xbf &&
      code.readUInt32LE(pc + 1) <= 1
    ) {
      boolRegs.add(code[pc] - 0xb8);
      pc += 4;
      continue;
    }
    if (
      pc + 6 <= spillLimit &&
      code[pc] === 0x41 &&
      code[pc + 1] >= 0xb8 &&
      code[pc + 1] <= 0xbf &&
      code.readUInt32LE(pc + 2) <= 1
    ) {
      boolRegs.add(code[pc + 1] - 0xb8 + 8);
      pc += 5;
      continue;
    }
    if (
      pc + 4 <= spillLimit &&
      (code[pc] === 0x41 || code[pc] === 0x45) &&
      code[pc + 1] === 0x8d &&
      (code[pc + 2] & 0xc0) === 0x40 &&
      code[pc + 3] === 1
    ) {
      boolRegs.add(((code[pc + 2] >>> 3) & 7) | (code[pc] === 0x45 ? 8 : 0));
      pc += 3;
      continue;
    }
  }
  return null;
};

const matchX86TestSelfAndJe = (
  code: Buffer,
  pc: number,
  end: number,
  reg: number
): { jePc: number; jeLen: number; targetPc: number } | null => {
  let afterTest: number;
  if (reg < 8) {
    if (pc + 2 > end) return null;
    const expectedModrm = 0xc0 | (reg << 3) | reg;
    if (code[pc] !== 0x85 || code[pc + 1] !== expectedModrm) return null;
    afterTest = pc + 2;
  } else {
    if (pc + 3 > end) return null;
    const r = reg - 8;
    const expectedModrm = 0xc0 | (r << 3) | r;
    if (
      code[pc] !== 0x45 ||
      code[pc + 1] !== 0x85 ||
      code[pc + 2] !== expectedModrm
    ) {
      return null;
    }
    afterTest = pc + 3;
  }

  if (afterTest + 2 <= end && code[afterTest] === 0x74) {
    const rel8 = code.readInt8(afterTest + 1);
    if (rel8 > 0) {
      return { jePc: afterTest, jeLen: 2, targetPc: afterTest + 2 + rel8 };
    }
  }
  if (
    afterTest + 6 <= end &&
    code[afterTest] === 0x0f &&
    code[afterTest + 1] === 0x84
  ) {
    const rel32 = code.readInt32LE(afterTest + 2);
    if (rel32 > 0) {
      return { jePc: afterTest, jeLen: 6, targetPc: afterTest + 6 + rel32 };
    }
  }
  return null;
};

type X86SelectOperand =
  | {
      kind: 'stack';
      base: 'rbp' | 'rsp';
      disp: number;
      dstReg: number;
      endPc: number;
    }
  | { kind: 'reg'; srcReg: number; dstReg: number; endPc: number };

const decodeX86SelectMov64 = (
  code: Buffer,
  pc: number,
  end: number
): X86SelectOperand | null => {
  if (pc + 3 > end) return null;
  const rex = code[pc];
  if (rex < 0x48 || rex > 0x4f) return null;
  if ((rex & 0x02) !== 0) return null;
  const rexR = (rex & 0x04) !== 0 ? 8 : 0;
  const rexB = (rex & 0x01) !== 0 ? 8 : 0;
  const op = code[pc + 1];
  const modrm = code[pc + 2];
  const mod = (modrm >>> 6) & 3;
  const reg = ((modrm >>> 3) & 7) | rexR;
  const rm = modrm & 7;

  if (mod === 3) {
    const rmReg = rm | rexB;
    if (op === 0x89) {
      return { kind: 'reg', srcReg: reg, dstReg: rmReg, endPc: pc + 3 };
    }
    if (op === 0x8b) {
      return { kind: 'reg', srcReg: rmReg, dstReg: reg, endPc: pc + 3 };
    }
    return null;
  }

  if (op !== 0x8b || rexB !== 0) return null;
  if (rm === 5 && mod === 1 && pc + 4 <= end) {
    return {
      kind: 'stack',
      base: 'rbp',
      disp: code.readInt8(pc + 3),
      dstReg: reg,
      endPc: pc + 4,
    };
  }
  if (rm === 5 && mod === 2 && pc + 7 <= end) {
    return {
      kind: 'stack',
      base: 'rbp',
      disp: code.readInt32LE(pc + 3),
      dstReg: reg,
      endPc: pc + 7,
    };
  }
  if (rm === 4 && pc + 4 <= end && code[pc + 3] === 0x24) {
    if (mod === 1 && pc + 5 <= end) {
      return {
        kind: 'stack',
        base: 'rsp',
        disp: code.readInt8(pc + 4),
        dstReg: reg,
        endPc: pc + 5,
      };
    }
    if (mod === 2 && pc + 8 <= end) {
      return {
        kind: 'stack',
        base: 'rsp',
        disp: code.readInt32LE(pc + 4),
        dstReg: reg,
        endPc: pc + 8,
      };
    }
  }
  return null;
};

const sameX86SelectSource = (
  a: X86SelectOperand,
  b: X86SelectOperand
): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'stack' && b.kind === 'stack') {
    return a.base === b.base && a.disp === b.disp;
  }
  return a.kind === 'reg' && b.kind === 'reg' && a.srcReg === b.srcReg;
};

const decodeX86SelectPair = (
  code: Buffer,
  jeEnd: number,
  targetPc: number,
  limit: number
): { thenOp: X86SelectOperand; elseOp: X86SelectOperand } | null => {
  const thenOp = decodeX86SelectMov64(code, jeEnd, targetPc);
  if (!thenOp) return null;
  let jmpTarget = -1;
  if (thenOp.endPc + 2 === targetPc && code[thenOp.endPc] === 0xeb) {
    const rel8 = code.readInt8(thenOp.endPc + 1);
    if (rel8 > 0) jmpTarget = targetPc + rel8;
  } else if (thenOp.endPc + 5 === targetPc && code[thenOp.endPc] === 0xe9) {
    const rel32 = code.readInt32LE(thenOp.endPc + 1);
    if (rel32 > 0) jmpTarget = targetPc + rel32;
  }
  if (jmpTarget <= targetPc || jmpTarget > limit) return null;
  const elseOp = decodeX86SelectMov64(code, targetPc, jmpTarget);
  if (!elseOp || elseOp.endPc !== jmpTarget) return null;
  if (thenOp.dstReg !== elseOp.dstReg) return null;
  if (sameX86SelectSource(thenOp, elseOp)) return null;
  return { thenOp, elseOp };
};

const decodeX86ExpandedSelect = (
  code: Buffer,
  pc: number,
  targetPc: number,
  limit: number
) => {
  if (targetPc - pc !== 50 || targetPc + 8 > limit) return null;
  const matches = (offset: number, ...bytes: number[]) =>
    bytes.every((byte, i) => code[pc + offset + i] === byte);
  const callTarget = (offset: number) => {
    if (code[pc + offset] !== 0xe8) return null;
    const dest = pc + offset + 5 + code.readInt32LE(pc + offset + 1);
    return dest >= 0 && dest + 3 <= code.length ? dest : null;
  };

  const allocate = callTarget(7);
  const appendSlice = callTarget(24);
  const transform = callTarget(33);
  const appendResult = callTarget(43);
  const thenOp = decodeX86SelectMov64(code, pc + 20, pc + 24);
  const helperArg = decodeX86SelectMov64(code, pc + 29, pc + 33);
  const elseOp = decodeX86SelectMov64(code, targetPc, targetPc + 3);
  if (
    !matches(0, 0x4d, 0x8d, 0x95) ||
    allocate === null ||
    !matches(allocate - pc, 0x41, 0x81, 0x02, 0, 0, 0xff, 0xff) ||
    !matches(12, 0x48, 0x89, 0x44, 0x24, 0x48) ||
    !matches(17, 0x48, 0x89, 0xc6) ||
    thenOp?.kind !== 'stack' ||
    thenOp.dstReg !== 2 ||
    appendResult === null ||
    appendSlice !== appendResult + 3 ||
    !matches(appendResult - pc, 0x48, 0x89, 0xc2) ||
    !matches(appendSlice - pc, 0x49, 0x85, 0x55, 0x68) ||
    helperArg?.kind !== 'stack' ||
    helperArg.dstReg !== 7 ||
    sameX86SelectSource(helperArg, thenOp) ||
    transform === null ||
    !matches(transform - pc, 0x55, 0xbe) ||
    !matches(38, 0x48, 0x8b, 0x74, 0x24, 0x48) ||
    !matches(48, 0xeb, 0x03) ||
    elseOp?.kind !== 'reg' ||
    elseOp.dstReg !== 6 ||
    !matches(53, 0x48, 0x89, 0x74, 0x24, 0x48)
  ) {
    return null;
  }
  return { thenOp, elseOp };
};

const isX86ForwardJmpBefore = (
  code: Buffer,
  regionStart: number,
  targetPc: number
): boolean => {
  if (
    targetPc - 2 >= regionStart &&
    code[targetPc - 2] === 0xeb &&
    code[targetPc - 1] > 0 &&
    code[targetPc - 1] < 0x80
  ) {
    return true;
  }
  if (
    targetPc - 5 >= regionStart &&
    code[targetPc - 5] === 0xe9 &&
    code.readInt32LE(targetPc - 4) > 0
  ) {
    return true;
  }
  return false;
};

const findX86UpToLoadEnd = (
  view: AotImageView,
  code: Buffer,
  startOff: number,
  endOff: number
): number | null => {
  const codeOffset = Number(view.header.codeOffset);
  const hits: number[] = [];
  for (let pc = startOff; pc + 7 <= endOff; pc++) {
    const b0 = code[pc];
    if (
      (b0 === 0x48 || b0 === 0x4c) &&
      code[pc + 1] === 0x8b &&
      (code[pc + 2] & 0xc7) === 0x05
    ) {
      const disp32 = code.readInt32LE(pc + 3);
      const rawTarget = codeOffset + pc + 7 + disp32;
      if (
        rawTarget >= 0 &&
        rawTarget + 8 <= view.raw.length &&
        view.raw.subarray(rawTarget, rawTarget + 8).equals(UP_TO_QWORD)
      ) {
        hits.push(pc + 7);
      }
      continue;
    }
    if (
      pc + 10 <= endOff &&
      (b0 === 0x48 || b0 === 0x49) &&
      code[pc + 1] >= 0xb8 &&
      code[pc + 1] <= 0xbf &&
      code.subarray(pc + 2, pc + 10).equals(UP_TO_QWORD)
    ) {
      hits.push(pc + 10);
    }
  }
  return hits.length === 1 ? hits[0] : null;
};

const buildX86SummarizeFromHere = (
  view: AotImageView,
  compactStartCid: number,
  failedCid: number,
  noSummaryCid: number,
  forkSid: number
): SummarizeFromHerePatch => {
  const code = view.codeBytes();
  const fn0Start = view.header.functionCount > 0 ? view.getFunctionStart(0) : 0;
  const stubLimit = fn0Start > 0 ? fn0Start : code.length;
  const scanStart = fn0Start > 0 ? fn0Start : 0;

  const noSumSites = scanX86MovImmCallInRange(
    code,
    scanStart,
    code.length,
    noSummaryCid,
    stubLimit
  );

  const candidates: Array<{
    upEndPc: number;
    compactStartPc: number;
    failedPc: number;
    noSummaryPc: number;
  }> = [];

  for (const noSumSite of noSumSites) {
    const winStart = Math.max(scanStart, noSumSite.immByteOffset - 12288);
    const startSites = scanX86MovImmCallInRange(
      code,
      winStart,
      noSumSite.immByteOffset,
      compactStartCid,
      stubLimit
    );
    if (startSites.length === 0) continue;

    const failedSites = scanX86MovImmCallInRange(
      code,
      startSites[0].immByteOffset + 4,
      noSumSite.immByteOffset,
      failedCid,
      stubLimit
    );
    if (failedSites.length === 0) continue;

    const compactStartPc = startSites[0].immByteOffset;
    const failedPc = failedSites[0].immByteOffset;
    const upEndPc = findX86UpToLoadEnd(
      view,
      code,
      Math.max(scanStart, compactStartPc - 4096),
      compactStartPc
    );
    if (upEndPc === null) continue;

    candidates.push({
      upEndPc,
      compactStartPc,
      failedPc,
      noSummaryPc: noSumSite.immByteOffset,
    });
  }

  if (candidates.length !== 1) {
    throw new Error(
      `Expected exactly 1 x86_64 partialCompactConversation site, found ${candidates.length}`
    );
  }

  const target = candidates[0];
  const spillSlot = findX86UpToSpillSlot(
    code,
    target.upEndPc,
    target.compactStartPc,
    stubLimit
  );
  if (!spillSlot) {
    throw new Error(
      'Could not trace x86_64 "up_to" comparison result to an isUpTo stack spill'
    );
  }

  const branches: Array<{ jePc: number; jeLen: number; targetPc: number }> = [];
  let unmatchedSpillLoads = 0;
  for (let pc = target.compactStartPc; pc < target.failedPc; pc++) {
    const load = decodeX86StackMov(code, pc, target.failedPc, 0x8b);
    if (!load) continue;
    if (load.kind === 'rex-other') {
      pc = load.endPc - 1;
      continue;
    }
    if (
      load.slot.base !== spillSlot.base ||
      load.slot.disp !== spillSlot.disp
    ) {
      continue;
    }
    const branch = matchX86TestSelfAndJe(
      code,
      load.endPc,
      target.failedPc,
      load.reg
    );
    if (branch && branch.targetPc <= target.failedPc) {
      branches.push(branch);
      pc = branch.jePc + branch.jeLen - 1;
    } else {
      unmatchedSpillLoads++;
      pc = load.endPc - 1;
    }
  }

  if (unmatchedSpillLoads > 0) {
    throw new Error(
      `Found ${unmatchedSpillLoads} unmatched x86_64 isUpTo spill load(s) between compact_start and tengu_partial_compact_failed`
    );
  }

  if (branches.length !== 2 && branches.length !== 3) {
    throw new Error(
      `Expected 2 or 3 x86_64 isUpTo je branches between compact_start and tengu_partial_compact_failed, found ${branches.length}`
    );
  }

  const selectBranches = branches.slice(0, -1);
  const forkBranch = branches[branches.length - 1];
  const upFn = view.findFunctionContaining(target.upEndPc);
  const startFn = view.findFunctionContaining(target.compactStartPc);
  const bFn = view.findFunctionContaining(branches[0].jePc);
  const lastBranchFn = view.findFunctionContaining(
    branches[branches.length - 1].jePc
  );
  const failedFn = view.findFunctionContaining(target.failedPc);
  const noSumFn = view.findFunctionContaining(target.noSummaryPc);
  if (
    upFn > startFn ||
    startFn > bFn ||
    lastBranchFn > failedFn ||
    failedFn > noSumFn ||
    noSumFn - upFn > 6
  ) {
    const branchFns = branches
      .map(b => view.findFunctionContaining(b.jePc))
      .join(',');
    throw new Error(
      `x86_64 summarize-from-here anchors span unexpected functions (${upFn},${startFn},[${branchFns}],${failedFn},${noSumFn})`
    );
  }

  const pairs = selectBranches.map((sb, i) => {
    const sbJeEnd = sb.jePc + sb.jeLen;
    const span = sb.targetPc - sbJeEnd;
    const expanded =
      i === 1
        ? decodeX86ExpandedSelect(code, sbJeEnd, sb.targetPc, forkBranch.jePc)
        : null;
    if (
      (!expanded && (span < 4 || span > 40)) ||
      !isX86ForwardJmpBefore(code, sbJeEnd, sb.targetPc) ||
      hasX86MovImm32(code, sbJeEnd, sb.targetPc, forkSid)
    ) {
      throw new Error(
        `Unexpected x86_64 summarize-from-here select branch #${i + 1} shape (span=${span})`
      );
    }
    return (
      expanded ??
      decodeX86SelectPair(code, sbJeEnd, sb.targetPc, target.failedPc)
    );
  });

  if (pairs.length === 2) {
    const [p0, p1] = pairs;
    if (
      !p0 ||
      !p1 ||
      !sameX86SelectSource(p0.thenOp, p1.thenOp) ||
      !sameX86SelectSource(p0.elseOp, p1.elseOp)
    ) {
      throw new Error(
        'x86_64 summarize-from-here select branches do not select matching (j, H) operands in order'
      );
    }
  }

  const forkJeEnd = forkBranch.jePc + forkBranch.jeLen;
  if (
    !isX86ForwardJmpBefore(code, forkJeEnd, forkBranch.targetPc) ||
    !hasX86MovImm32(code, forkJeEnd, forkBranch.targetPc, forkSid)
  ) {
    throw new Error(
      'x86_64 final summarize-from-here branch did not reference forkContextMessages'
    );
  }

  return {
    codePatches: branches.map(b => ({
      offset: b.jePc,
      data: Buffer.alloc(b.jeLen, 0x90),
    })),
    branchOffsets: branches.map(b => b.jePc),
    functionIndex: bFn,
  };
};

export const buildSummarizeFromHerePatch = (
  view: AotImageView
): SummarizeFromHerePatch => {
  const arch = view.header.architecture;
  if (arch !== AOT_ARCHITECTURE.ARM64 && arch !== AOT_ARCHITECTURE.X86_64) {
    throw new Error(
      `AOT fix-summarize-from-here supports ARM64 and x86_64 only (found arch=${arch})`
    );
  }
  if (view.header.referenceWidth !== 1) {
    throw new Error(
      `AOT fix-summarize-from-here expects wide references (found refWidth=${view.header.referenceWidth})`
    );
  }

  const compactStartCid = findUniqueStringConstantCid(view, 'compact_start');
  const failedCid = findUniqueStringConstantCid(
    view,
    'tengu_partial_compact_failed'
  );
  const noSummaryCid = findUniqueStringConstantCid(
    view,
    'compact_partial_no_summary'
  );
  const forkSid = findIdentifierSid(view, 'forkContextMessages');

  if (
    compactStartCid === null ||
    failedCid === null ||
    noSummaryCid === null ||
    forkSid === null
  ) {
    throw new Error(
      `Missing partialCompactConversation anchors in AOT image (compact_start=${compactStartCid}, failed=${failedCid}, no_summary=${noSummaryCid}, forkContextMessages=${forkSid})`
    );
  }

  if (arch === AOT_ARCHITECTURE.ARM64) {
    return buildArm64SummarizeFromHere(
      view,
      compactStartCid,
      failedCid,
      noSummaryCid,
      forkSid
    );
  }

  return buildX86SummarizeFromHere(
    view,
    compactStartCid,
    failedCid,
    noSummaryCid,
    forkSid
  );
};
