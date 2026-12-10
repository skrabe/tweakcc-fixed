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

const findUniqueStringConstantCid = (
  view: AotImageView,
  target: string
): number | null => {
  const hits = view.getStringConstantsByText().get(target);
  return hits && hits.length === 1 ? hits[0] : null;
};

const scanArm64MovzMovkInRange = (
  code: Buffer,
  startOff: number,
  endOff: number,
  wantedValues: Set<number>
): Arm64ImmLoadSite[] => {
  const sites: Arm64ImmLoadSite[] = [];
  const pending = new Map<
    number,
    { lowVal: number; movzOff: number; is64Bit: boolean; highFirst: boolean }
  >();

  for (let pc = startOff; pc + 4 <= endOff; pc += 4) {
    const ins = code.readUInt32LE(pc);
    const op = (ins & 0x7f800000) >>> 0;
    if (op === 0x52800000) {
      const is64Bit = (ins & 0x80000000) !== 0;
      const hw = (ins >>> 21) & 3;
      const imm16 = (ins >>> 5) & 0xffff;
      const rd = ins & 31;
      if (hw === 0 || hw === 1) {
        const val = (imm16 << (hw * 16)) >>> 0;
        pending.set(rd, {
          lowVal: val,
          movzOff: pc,
          is64Bit,
          highFirst: hw === 1,
        });
      } else {
        pending.delete(rd);
      }
      continue;
    }
    if (op === 0x72800000) {
      const is64Bit = (ins & 0x80000000) !== 0;
      const hw = (ins >>> 21) & 3;
      const imm16 = (ins >>> 5) & 0xffff;
      const rd = ins & 31;
      const prev = pending.get(rd);
      if (
        prev &&
        prev.is64Bit === is64Bit &&
        pc - prev.movzOff <= 16 &&
        ((prev.highFirst && hw === 0) || (!prev.highFirst && hw === 1))
      ) {
        const combined = (prev.lowVal | (imm16 << (hw * 16))) >>> 0;
        if (wantedValues.has(combined)) {
          sites.push({
            movzByteOffset: prev.movzOff,
            movkByteOffset: pc,
            rd,
            is64Bit,
            value: combined,
          });
        }
        pending.delete(rd);
      }
      continue;
    }
    const rd = ins & 31;
    if (pending.has(rd) && pc - pending.get(rd)!.movzOff > 16) {
      pending.delete(rd);
    }
  }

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

const buildArm64ProxyRedirect = (
  view: AotImageView,
  baseUrlCid: number,
  webhookCid: number,
  proxyEnvKey: string,
  proxyEnvCid: number
): ProxyRedirectPatch => {
  const code = view.codeBytes();
  const webhookSites = scanArm64MovzMovkInRange(
    code,
    0,
    code.length,
    new Set([webhookCid])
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
  const seenFuncs = new Set<number>();

  for (const whSite of webhookSites) {
    const fn = view.findFunctionContaining(whSite.movzByteOffset);
    if (seenFuncs.has(fn)) continue;
    seenFuncs.add(fn);
    const { start, end } = view.getFunctionRange(fn);
    const baseSites = scanArm64MovzMovkInRange(
      code,
      start,
      end,
      new Set([baseUrlCid])
    );
    if (baseSites.length === 1) {
      matchedFuncs.push({ fn, baseSite: baseSites[0] });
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
  const seenFuncs = new Set<number>();

  for (const whSite of webhookSites) {
    const fn = view.findFunctionContaining(whSite.immByteOffset);
    if (seenFuncs.has(fn)) continue;
    seenFuncs.add(fn);
    const { start, end } = view.getFunctionRange(fn);
    const baseSites = scanX86MovImmCallInRange(
      code,
      start,
      end,
      baseUrlCid,
      stubLimit
    ).filter(s => s.callTarget === whSite.callTarget);
    if (baseSites.length === 1) {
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
