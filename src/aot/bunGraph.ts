import * as zlib from 'node:zlib';

import { alignUp, AOT_IMAGE_MAGIC, AOT_MIN_PAGE_SIZE } from './image';
import { computeWtfRapidHash24 } from './rapidhash';

export const BUN_TRAILER = Buffer.from('\n---- Bun! ----\n', 'latin1');
export const MODULE_STRUCT_SIZE = 52;
export const TWEAKCC_PRELOAD_MODULE_PATH = '/$bunfs/root/__tweakcc_preload.js';

export const GRAPH_FLAG = {
  SOURCE_TEXT_CONTIGUOUS: 1 << 4,
  HAS_SOURCE_HASHES: 1 << 5,
  HAS_BUILTIN_BYTECODE: 1 << 6,
  HAS_BYTECODE_STRING_TABLE: 1 << 7,
  HAS_STARTUP_MODULE_COUNT: 1 << 8,
  HAS_MODULE_INFO_STRING_TABLE: 1 << 9,
  HAS_PRELINKED_MODULE_GRAPH: 1 << 11,
  HAS_RUNTIME_OPTIONS: 1 << 12,
  HAS_LINKED_BYTECODE_PAYLOAD: 1 << 13,
  HAS_COMPILED_PROGRAM: 1 << 14,
} as const;

export const COMPILED_PROGRAM_FLAG = {
  PRESERVES_SOURCE_PATHS: 1 << 0,
  ALLOWS_CODE_FROM_DISK: 1 << 3,
} as const;

export interface StringPtr {
  offset: number;
  length: number;
}

export interface GraphModuleEntry {
  name: string;
  contents: Buffer;
  sourcemap: Buffer;
  bytecode: Buffer;
  moduleInfo: Buffer;
  bytecodeOriginPath: Buffer;
  encoding: number;
  loader: number;
  moduleFormat: number;
  side: number;
  sourceHash: number;
}

export interface CompiledEntryPoint {
  fileIndex: number;
  moduleId: number;
  sourcePath: Buffer;
  modulePath: Buffer;
}

export interface CompiledProgramData {
  imageOffsetInPayload: number;
  imageLength: number;
  imageBytes: Buffer;
  flags: number;
  entryPoints: CompiledEntryPoint[];
  sourcePathOrder: number[];
  trailingMetadata: Buffer;
}

export interface ParsedAotGraph {
  payloadLength: number;
  entryPointId: number;
  flags: number;
  compileExecArgv: string;
  modules: GraphModuleEntry[];
  hasSourceHashes: boolean;
  builtinBytecode: Array<{ id: number; bytes: Buffer }>;
  hasBuiltinBytecode: boolean;
  bytecodeStringTable: Buffer | null;
  startupModuleCount: number | null;
  moduleInfoStringTable: Buffer | null;
  prelinkedModuleGraph: { bytes: Buffer; fileIndices: number[] } | null;
  runtimeOptions: { flags: number; value: number } | null;
  linkedBytecodePayload: { bytes: Buffer; regionEnds: number[] } | null;
  compiledProgram: CompiledProgramData;
}

export interface AotGraphMutations {
  newImageBytes?: Buffer;
  newImageChunks?: { chunks: readonly Buffer[]; totalSize: number };
  assetReplacements?: Map<string, Buffer>;
  preloadSource?: string;
  allowCodeFromDisk?: boolean;
  pageAlign: number;
}

interface ZlibZstdApi {
  zstdDecompressSync?: (input: Buffer) => Buffer;
  zstdCompressSync?: (input: Buffer) => Buffer;
}

const getZstdApi = (): ZlibZstdApi => zlib as unknown as ZlibZstdApi;

export const hasZstdSupport = (): boolean => {
  const api = getZstdApi();
  return (
    typeof api.zstdDecompressSync === 'function' &&
    typeof api.zstdCompressSync === 'function'
  );
};

export const decompressZstd = (data: Buffer): Buffer => {
  const fn = getZstdApi().zstdDecompressSync;
  if (typeof fn !== 'function') {
    throw new Error(
      'Node.js zlib.zstdDecompressSync is unavailable (requires Node 22.15+)'
    );
  }
  return Buffer.from(fn(data));
};

export const compressZstd = (data: Buffer): Buffer => {
  const fn = getZstdApi().zstdCompressSync;
  if (typeof fn !== 'function') {
    throw new Error(
      'Node.js zlib.zstdCompressSync is unavailable (requires Node 22.15+)'
    );
  }
  return Buffer.from(fn(data));
};

const readPtr = (buf: Buffer, at: number): StringPtr => ({
  offset: buf.readUInt32LE(at),
  length: buf.readUInt32LE(at + 4),
});

const slicePtr = (buf: Buffer, ptr: StringPtr): Buffer => {
  if (ptr.length === 0) return Buffer.alloc(0);
  if (ptr.offset + ptr.length > buf.length) {
    throw new Error(
      `StandaloneModuleGraph pointer out of bounds: offset=${ptr.offset} length=${ptr.length} total=${buf.length}`
    );
  }
  return buf.subarray(ptr.offset, ptr.offset + ptr.length);
};

const skipCompiledProgramTail = (
  payload: Buffer,
  startOffset: number,
  cpFlags: number
): number => {
  let end = startOffset;
  const skipNames = () => {
    const bodySize = payload.readUInt32LE(end + 4);
    end += 8 + bodySize;
  };
  const skipPathAliases = () => {
    const count = payload.readUInt32LE(end);
    end += 4;
    for (let i = 0; i < count; i++) {
      const folderLen = payload.readUInt32LE(end);
      const keyLen = payload.readUInt32LE(end + 4);
      const targetLen = payload.readUInt32LE(end + 8);
      end += 16 + folderLen + keyLen + targetLen;
    }
  };
  const skipLenPrefixed = () => {
    const len = payload.readUInt32LE(end);
    end += 4 + len;
  };

  skipNames();
  skipPathAliases();
  if ((cpFlags & (1 << 2)) !== 0) skipLenPrefixed();
  if ((cpFlags & (1 << 4)) !== 0) skipLenPrefixed();
  if ((cpFlags & (1 << 5)) !== 0) skipLenPrefixed();
  if ((cpFlags & (1 << 7)) !== 0) skipLenPrefixed();
  if ((cpFlags & (1 << 8)) !== 0) skipLenPrefixed();
  if ((cpFlags & (1 << 10)) !== 0) end += 4;
  if ((cpFlags & (1 << 6)) !== 0) skipNames();
  if ((cpFlags & (1 << 11)) !== 0) skipLenPrefixed();
  if ((cpFlags & (1 << 12)) !== 0) skipLenPrefixed();
  if ((cpFlags & (1 << 13)) !== 0) skipLenPrefixed();
  return end;
};

export const parseAotGraphFromSection = (
  sectionData: Buffer
): ParsedAotGraph => {
  if (sectionData.length < 64) {
    throw new Error('Bun section too small for AOT StandaloneModuleGraph');
  }
  const payloadLength = Number(sectionData.readBigUInt64LE(0));
  if (payloadLength < 48 || 8 + payloadLength > sectionData.length) {
    throw new Error(
      `Invalid Bun section payload length ${payloadLength} (section size ${sectionData.length})`
    );
  }
  const payload = sectionData.subarray(8, 8 + payloadLength);
  const trailer = payload.subarray(payload.length - 16);
  if (!trailer.equals(BUN_TRAILER)) {
    throw new Error('Missing Bun standalone graph trailer');
  }

  const offBase = payload.length - 48;
  const byteCount = Number(payload.readBigUInt64LE(offBase));
  const modulesPtr = readPtr(payload, offBase + 8);
  const entryPointId = payload.readUInt32LE(offBase + 16);
  const execArgvPtr = readPtr(payload, offBase + 20);
  const flags = payload.readUInt32LE(offBase + 28);

  if ((flags & GRAPH_FLAG.HAS_COMPILED_PROGRAM) === 0) {
    throw new Error('StandaloneModuleGraph does not contain a CompiledProgram');
  }
  if (modulesPtr.length % MODULE_STRUCT_SIZE !== 0) {
    throw new Error(
      `Unexpected AOT module table size ${modulesPtr.length} (expected multiple of ${MODULE_STRUCT_SIZE})`
    );
  }
  const modCount = modulesPtr.length / MODULE_STRUCT_SIZE;

  const rawData = payload.subarray(0, byteCount);
  let recordAt = modulesPtr.offset + modulesPtr.length;

  const hasSourceHashes = (flags & GRAPH_FLAG.HAS_SOURCE_HASHES) !== 0;
  const sourceHashes: number[] = new Array<number>(modCount).fill(0);
  if (hasSourceHashes) {
    for (let i = 0; i < modCount; i++) {
      sourceHashes[i] = rawData.readUInt32LE(recordAt + i * 4);
    }
    recordAt += modCount * 4;
  }

  const modules: GraphModuleEntry[] = [];
  for (let i = 0; i < modCount; i++) {
    const o = modulesPtr.offset + i * MODULE_STRUCT_SIZE;
    const namePtr = readPtr(rawData, o);
    const contentsPtr = readPtr(rawData, o + 8);
    const sourcemapPtr = readPtr(rawData, o + 16);
    const bytecodePtr = readPtr(rawData, o + 24);
    const moduleInfoPtr = readPtr(rawData, o + 32);
    const originPtr = readPtr(rawData, o + 40);
    modules.push({
      name: slicePtr(rawData, namePtr).toString('utf8'),
      contents: slicePtr(rawData, contentsPtr),
      sourcemap: slicePtr(rawData, sourcemapPtr),
      bytecode: slicePtr(rawData, bytecodePtr),
      moduleInfo: slicePtr(rawData, moduleInfoPtr),
      bytecodeOriginPath: slicePtr(rawData, originPtr),
      encoding: rawData[o + 48],
      loader: rawData[o + 49],
      moduleFormat: rawData[o + 50],
      side: rawData[o + 51],
      sourceHash: sourceHashes[i],
    });
  }

  const hasBuiltinBytecode = (flags & GRAPH_FLAG.HAS_BUILTIN_BYTECODE) !== 0;
  const builtinBytecode: Array<{ id: number; bytes: Buffer }> = [];
  if (hasBuiltinBytecode) {
    const count = rawData.readUInt32LE(recordAt);
    recordAt += 4;
    for (let i = 0; i < count; i++) {
      const id = rawData.readUInt32LE(recordAt);
      const ptr = readPtr(rawData, recordAt + 4);
      recordAt += 12;
      builtinBytecode.push({ id, bytes: slicePtr(rawData, ptr) });
    }
  }

  let bytecodeStringTable: Buffer | null = null;
  if ((flags & GRAPH_FLAG.HAS_BYTECODE_STRING_TABLE) !== 0) {
    const ptr = readPtr(rawData, recordAt);
    recordAt += 8;
    bytecodeStringTable = slicePtr(rawData, ptr);
  }

  let startupModuleCount: number | null = null;
  if ((flags & GRAPH_FLAG.HAS_STARTUP_MODULE_COUNT) !== 0) {
    startupModuleCount = rawData.readUInt32LE(recordAt);
    recordAt += 4;
  }

  let moduleInfoStringTable: Buffer | null = null;
  if ((flags & GRAPH_FLAG.HAS_MODULE_INFO_STRING_TABLE) !== 0) {
    const ptr = readPtr(rawData, recordAt);
    recordAt += 8;
    moduleInfoStringTable = slicePtr(rawData, ptr);
  }

  let prelinkedModuleGraph: { bytes: Buffer; fileIndices: number[] } | null =
    null;
  if ((flags & GRAPH_FLAG.HAS_PRELINKED_MODULE_GRAPH) !== 0) {
    const ptr = readPtr(rawData, recordAt);
    const count = rawData.readUInt32LE(recordAt + 8);
    recordAt += 12;
    const fileIndices: number[] = [];
    for (let i = 0; i < count; i++) {
      fileIndices.push(rawData.readUInt32LE(recordAt + i * 4));
    }
    recordAt += count * 4;
    prelinkedModuleGraph = {
      bytes: slicePtr(rawData, ptr),
      fileIndices,
    };
  }

  let runtimeOptions: { flags: number; value: number } | null = null;
  if ((flags & GRAPH_FLAG.HAS_RUNTIME_OPTIONS) !== 0) {
    runtimeOptions = {
      flags: rawData.readUInt32LE(recordAt),
      value: rawData.readUInt32LE(recordAt + 4),
    };
    recordAt += 8;
  }

  let linkedBytecodePayload: { bytes: Buffer; regionEnds: number[] } | null =
    null;
  if ((flags & GRAPH_FLAG.HAS_LINKED_BYTECODE_PAYLOAD) !== 0) {
    const ptr = readPtr(rawData, recordAt);
    const regionEnds: number[] = [];
    for (let i = 0; i < 4; i++) {
      regionEnds.push(rawData.readUInt32LE(recordAt + 8 + i * 4));
    }
    recordAt += 24;
    linkedBytecodePayload = {
      bytes: slicePtr(rawData, ptr),
      regionEnds,
    };
  }

  const imagePtr = readPtr(rawData, recordAt);
  const entryPointCount = rawData.readUInt32LE(recordAt + 8);
  const cpFlags = rawData.readUInt32LE(recordAt + 12);
  const imageBytes = rawData.subarray(
    imagePtr.offset,
    imagePtr.offset + imagePtr.length
  );
  if (
    imageBytes.length < 8 ||
    !imageBytes.subarray(0, 8).equals(AOT_IMAGE_MAGIC)
  ) {
    throw new Error(
      `CompiledProgram image at offset ${imagePtr.offset} does not start with BUNAOT01`
    );
  }

  const entriesAt = recordAt + 16;
  const orderAt = entriesAt + entryPointCount * 16;
  const modPathsAt = orderAt + entryPointCount * 4;
  const tailStart = modPathsAt + entryPointCount * 8;
  const tailEnd = skipCompiledProgramTail(rawData, tailStart, cpFlags);

  const entryPoints: CompiledEntryPoint[] = [];
  for (let i = 0; i < entryPointCount; i++) {
    const eo = entriesAt + i * 16;
    const fileIndex = rawData.readUInt32LE(eo);
    const moduleId = rawData.readUInt32LE(eo + 4);
    const sourcePathPtr = readPtr(rawData, eo + 8);
    const modulePathPtr = readPtr(rawData, modPathsAt + i * 8);
    entryPoints.push({
      fileIndex,
      moduleId,
      sourcePath: slicePtr(rawData, sourcePathPtr),
      modulePath: slicePtr(rawData, modulePathPtr),
    });
  }

  const sourcePathOrder: number[] = [];
  for (let i = 0; i < entryPointCount; i++) {
    sourcePathOrder.push(rawData.readUInt32LE(orderAt + i * 4));
  }

  const trailingMetadata = Buffer.from(rawData.subarray(tailStart, tailEnd));
  const compileExecArgv = slicePtr(rawData, execArgvPtr).toString('utf8');

  return {
    payloadLength,
    entryPointId,
    flags,
    compileExecArgv,
    modules,
    hasSourceHashes,
    builtinBytecode,
    hasBuiltinBytecode,
    bytecodeStringTable,
    startupModuleCount,
    moduleInfoStringTable,
    prelinkedModuleGraph,
    runtimeOptions,
    linkedBytecodePayload,
    compiledProgram: {
      imageOffsetInPayload: imagePtr.offset,
      imageLength: imagePtr.length,
      imageBytes,
      flags: cpFlags,
      entryPoints,
      sourcePathOrder,
      trailingMetadata,
    },
  };
};

export const isGraphPatchedByTweakcc = (graph: ParsedAotGraph): boolean =>
  graph.modules.some(m => m.name === TWEAKCC_PRELOAD_MODULE_PATH) ||
  graph.compileExecArgv.includes(TWEAKCC_PRELOAD_MODULE_PATH);

const NUL_BYTE = Buffer.from([0]);

export const buildAotSectionChunksFromGraph = (
  graph: ParsedAotGraph,
  mutations: AotGraphMutations
): { chunks: Buffer[]; totalLength: number; aotOffsetInSection: number } => {
  const pageAlign = mutations.pageAlign;
  if (pageAlign < AOT_MIN_PAGE_SIZE || pageAlign % AOT_MIN_PAGE_SIZE !== 0) {
    throw new Error(`Invalid AOT graph pageAlign: ${pageAlign}`);
  }

  const assetReplacements = mutations.assetReplacements ?? new Map();

  const modules: GraphModuleEntry[] = graph.modules
    .filter(m => m.name !== TWEAKCC_PRELOAD_MODULE_PATH)
    .map(m => {
      const replacement = assetReplacements.get(m.name);
      if (!replacement) return m;
      return {
        ...m,
        contents: replacement,
        sourceHash: 0,
      };
    });

  let compileExecArgv = graph.compileExecArgv
    .replace(
      new RegExp(
        `\\s*--preload\\s+${TWEAKCC_PRELOAD_MODULE_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        'g'
      ),
      ''
    )
    .trim();

  let cpFlags = graph.compiledProgram.flags;
  if (mutations.preloadSource !== undefined) {
    const preloadBuf = Buffer.from(mutations.preloadSource, 'utf8');
    modules.push({
      name: TWEAKCC_PRELOAD_MODULE_PATH,
      contents: preloadBuf,
      sourcemap: Buffer.alloc(0),
      bytecode: Buffer.alloc(0),
      moduleInfo: Buffer.alloc(0),
      bytecodeOriginPath: Buffer.alloc(0),
      encoding: 1,
      loader: 1,
      moduleFormat: 1,
      side: 0,
      sourceHash: computeWtfRapidHash24(mutations.preloadSource),
    });
    compileExecArgv = compileExecArgv
      ? `${compileExecArgv} --preload ${TWEAKCC_PRELOAD_MODULE_PATH}`
      : `--preload ${TWEAKCC_PRELOAD_MODULE_PATH}`;
    cpFlags |= COMPILED_PROGRAM_FLAG.ALLOWS_CODE_FROM_DISK;
  } else if (mutations.allowCodeFromDisk) {
    cpFlags |= COMPILED_PROGRAM_FLAG.ALLOWS_CODE_FROM_DISK;
  }

  const chunks: Buffer[] = [];
  let payloadCursor = 0;

  const pushBytes = (buf: Buffer): StringPtr => {
    if (buf.length === 0) return { offset: 0, length: 0 };
    const offset = payloadCursor;
    chunks.push(buf);
    payloadCursor += buf.length;
    return { offset, length: buf.length };
  };

  const pushBytesWithNul = (buf: Buffer): StringPtr => {
    if (buf.length === 0) return { offset: 0, length: 0 };
    const offset = payloadCursor;
    chunks.push(buf, NUL_BYTE);
    payloadCursor += buf.length + 1;
    return { offset, length: buf.length };
  };

  const padTo = (target: number) => {
    if (target > payloadCursor) {
      chunks.push(Buffer.alloc(target - payloadCursor));
      payloadCursor = target;
    }
  };

  const aotOffsetInSection = pageAlign;
  const aotOffsetInPayload = aotOffsetInSection - 8;
  padTo(aotOffsetInPayload);

  let imagePtr: StringPtr;
  if (mutations.newImageChunks) {
    const offset = payloadCursor;
    for (const c of mutations.newImageChunks.chunks) {
      if (c.length > 0) chunks.push(c);
    }
    payloadCursor += mutations.newImageChunks.totalSize;
    imagePtr = { offset, length: mutations.newImageChunks.totalSize };
  } else {
    const imageBytes =
      mutations.newImageBytes ?? graph.compiledProgram.imageBytes;
    imagePtr = pushBytes(imageBytes);
  }

  const contentsPtrs = modules.map(mod => pushBytesWithNul(mod.contents));

  const namePtrs: StringPtr[] = [];
  const sourcemapPtrs: StringPtr[] = [];
  const bytecodePtrs: StringPtr[] = [];
  const moduleInfoPtrs: StringPtr[] = [];
  const originPtrs: StringPtr[] = [];

  for (const mod of modules) {
    namePtrs.push(pushBytesWithNul(Buffer.from(mod.name, 'utf8')));
    sourcemapPtrs.push(pushBytes(mod.sourcemap));
    if (mod.bytecode.length > 0) {
      padTo(alignUp(payloadCursor, 8));
    }
    bytecodePtrs.push(pushBytes(mod.bytecode));
    moduleInfoPtrs.push(pushBytes(mod.moduleInfo));
    originPtrs.push(pushBytesWithNul(mod.bytecodeOriginPath));
  }

  const builtinPtrs: Array<{ id: number; ptr: StringPtr }> = [];
  for (const b of graph.builtinBytecode) {
    if (b.bytes.length > 0) padTo(alignUp(payloadCursor, 8));
    builtinPtrs.push({ id: b.id, ptr: pushBytes(b.bytes) });
  }

  const bytecodeStrPtr = graph.bytecodeStringTable
    ? pushBytes(graph.bytecodeStringTable)
    : null;
  const moduleInfoStrPtr = graph.moduleInfoStringTable
    ? pushBytes(graph.moduleInfoStringTable)
    : null;
  const prelinkedPtr = graph.prelinkedModuleGraph
    ? pushBytes(graph.prelinkedModuleGraph.bytes)
    : null;
  const linkedBytecodePtr = graph.linkedBytecodePayload
    ? pushBytes(graph.linkedBytecodePayload.bytes)
    : null;

  const epSourcePtrs: StringPtr[] = [];
  const epModulePtrs: StringPtr[] = [];
  for (const ep of graph.compiledProgram.entryPoints) {
    epSourcePtrs.push(pushBytesWithNul(ep.sourcePath));
    epModulePtrs.push(pushBytesWithNul(ep.modulePath));
  }

  const modTableBuf = Buffer.alloc(modules.length * MODULE_STRUCT_SIZE);
  for (let i = 0; i < modules.length; i++) {
    const o = i * MODULE_STRUCT_SIZE;
    modTableBuf.writeUInt32LE(namePtrs[i].offset, o);
    modTableBuf.writeUInt32LE(namePtrs[i].length, o + 4);
    modTableBuf.writeUInt32LE(contentsPtrs[i].offset, o + 8);
    modTableBuf.writeUInt32LE(contentsPtrs[i].length, o + 12);
    modTableBuf.writeUInt32LE(sourcemapPtrs[i].offset, o + 16);
    modTableBuf.writeUInt32LE(sourcemapPtrs[i].length, o + 20);
    modTableBuf.writeUInt32LE(bytecodePtrs[i].offset, o + 24);
    modTableBuf.writeUInt32LE(bytecodePtrs[i].length, o + 28);
    modTableBuf.writeUInt32LE(moduleInfoPtrs[i].offset, o + 32);
    modTableBuf.writeUInt32LE(moduleInfoPtrs[i].length, o + 36);
    modTableBuf.writeUInt32LE(originPtrs[i].offset, o + 40);
    modTableBuf.writeUInt32LE(originPtrs[i].length, o + 44);
    modTableBuf[o + 48] = modules[i].encoding;
    modTableBuf[o + 49] = modules[i].loader;
    modTableBuf[o + 50] = modules[i].moduleFormat;
    modTableBuf[o + 51] = modules[i].side;
  }
  const modulesPtr = pushBytes(modTableBuf);

  if (graph.hasSourceHashes) {
    const hashBuf = Buffer.alloc(modules.length * 4);
    for (let i = 0; i < modules.length; i++) {
      hashBuf.writeUInt32LE(modules[i].sourceHash >>> 0, i * 4);
    }
    pushBytes(hashBuf);
  }

  if (graph.hasBuiltinBytecode) {
    const bBuf = Buffer.alloc(4 + builtinPtrs.length * 12);
    bBuf.writeUInt32LE(builtinPtrs.length, 0);
    for (let i = 0; i < builtinPtrs.length; i++) {
      bBuf.writeUInt32LE(builtinPtrs[i].id, 4 + i * 12);
      bBuf.writeUInt32LE(builtinPtrs[i].ptr.offset, 4 + i * 12 + 4);
      bBuf.writeUInt32LE(builtinPtrs[i].ptr.length, 4 + i * 12 + 8);
    }
    pushBytes(bBuf);
  }

  if (bytecodeStrPtr) {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(bytecodeStrPtr.offset, 0);
    b.writeUInt32LE(bytecodeStrPtr.length, 4);
    pushBytes(b);
  }

  if (graph.startupModuleCount !== null) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(graph.startupModuleCount, 0);
    pushBytes(b);
  }

  if (moduleInfoStrPtr) {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(moduleInfoStrPtr.offset, 0);
    b.writeUInt32LE(moduleInfoStrPtr.length, 4);
    pushBytes(b);
  }

  if (prelinkedPtr && graph.prelinkedModuleGraph) {
    const fi = graph.prelinkedModuleGraph.fileIndices;
    const b = Buffer.alloc(12 + fi.length * 4);
    b.writeUInt32LE(prelinkedPtr.offset, 0);
    b.writeUInt32LE(prelinkedPtr.length, 4);
    b.writeUInt32LE(fi.length, 8);
    for (let i = 0; i < fi.length; i++) {
      b.writeUInt32LE(fi[i], 12 + i * 4);
    }
    pushBytes(b);
  }

  if (graph.runtimeOptions) {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(graph.runtimeOptions.flags, 0);
    b.writeUInt32LE(graph.runtimeOptions.value, 4);
    pushBytes(b);
  }

  if (linkedBytecodePtr && graph.linkedBytecodePayload) {
    const b = Buffer.alloc(24);
    b.writeUInt32LE(linkedBytecodePtr.offset, 0);
    b.writeUInt32LE(linkedBytecodePtr.length, 4);
    for (let i = 0; i < 4; i++) {
      b.writeUInt32LE(
        graph.linkedBytecodePayload.regionEnds[i] ?? 0,
        8 + i * 4
      );
    }
    pushBytes(b);
  }

  const epCount = graph.compiledProgram.entryPoints.length;
  const cpHeader = Buffer.alloc(16 + epCount * 28);
  cpHeader.writeUInt32LE(imagePtr.offset, 0);
  cpHeader.writeUInt32LE(imagePtr.length, 4);
  cpHeader.writeUInt32LE(epCount, 8);
  cpHeader.writeUInt32LE(cpFlags >>> 0, 12);
  const entriesOff = 16;
  const orderOff = entriesOff + epCount * 16;
  const modPathsOff = orderOff + epCount * 4;
  for (let i = 0; i < epCount; i++) {
    const ep = graph.compiledProgram.entryPoints[i];
    const eo = entriesOff + i * 16;
    cpHeader.writeUInt32LE(ep.fileIndex, eo);
    cpHeader.writeUInt32LE(ep.moduleId, eo + 4);
    cpHeader.writeUInt32LE(epSourcePtrs[i].offset, eo + 8);
    cpHeader.writeUInt32LE(epSourcePtrs[i].length, eo + 12);
    cpHeader.writeUInt32LE(
      graph.compiledProgram.sourcePathOrder[i],
      orderOff + i * 4
    );
    cpHeader.writeUInt32LE(epModulePtrs[i].offset, modPathsOff + i * 8);
    cpHeader.writeUInt32LE(epModulePtrs[i].length, modPathsOff + i * 8 + 4);
  }
  pushBytes(cpHeader);
  pushBytes(graph.compiledProgram.trailingMetadata);

  const execArgvPtr = pushBytesWithNul(Buffer.from(compileExecArgv, 'utf8'));
  const byteCount = payloadCursor;

  const offsetsBuf = Buffer.alloc(32);
  offsetsBuf.writeBigUInt64LE(BigInt(byteCount), 0);
  offsetsBuf.writeUInt32LE(modulesPtr.offset, 8);
  offsetsBuf.writeUInt32LE(modulesPtr.length, 12);
  offsetsBuf.writeUInt32LE(graph.entryPointId, 16);
  offsetsBuf.writeUInt32LE(execArgvPtr.offset, 20);
  offsetsBuf.writeUInt32LE(execArgvPtr.length, 24);
  offsetsBuf.writeUInt32LE(graph.flags >>> 0, 28);
  pushBytes(offsetsBuf);
  pushBytes(BUN_TRAILER);

  const payloadLenBuf = Buffer.alloc(8);
  payloadLenBuf.writeBigUInt64LE(BigInt(payloadCursor), 0);

  return {
    chunks: [payloadLenBuf, ...chunks],
    totalLength: 8 + payloadCursor,
    aotOffsetInSection,
  };
};

export const buildAotSectionFromGraph = (
  graph: ParsedAotGraph,
  mutations: AotGraphMutations
): { sectionData: Buffer; aotOffsetInSection: number } => {
  const { chunks, totalLength, aotOffsetInSection } =
    buildAotSectionChunksFromGraph(graph, mutations);
  return {
    sectionData: Buffer.concat(chunks, totalLength),
    aotOffsetInSection,
  };
};
