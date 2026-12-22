const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AOT_INVENTORY_FORMAT = 'bunaot01-inventory-v1';
const FLAG_ATOM = 1;
const FLAG_IDENTIFIER = 2;
const FLAG_PLACED = 4;
const MIN_TEMPLATE_CHUNK_LENGTH = 16;

const MACHO_MAGIC_64_LE = 0xfeedfacf;
const LC_SEGMENT_64 = 0x19;
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const BUN_TRAILER = Buffer.from('\n---- Bun! ----\n', 'latin1');
const AOT_IMAGE_MAGIC = Buffer.from('BUNAOT01', 'latin1');
const GRAPH_FLAG_HAS_COMPILED_PROGRAM = 1 << 14;

const normalizeLineEndings = s => String(s ?? '').replace(/\r\n/g, '\n');

const unescapeJsTemplatePiece = raw => {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c !== '\\' || i + 1 >= raw.length) {
      out += c;
      continue;
    }
    const next = raw[++i];
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'v':
        out += '\v';
        break;
      case '0':
        out += '\0';
        break;
      case '\\':
        out += '\\';
        break;
      case '`':
        out += '`';
        break;
      case '$':
        out += '$';
        break;
      case "'":
        out += "'";
        break;
      case '"':
        out += '"';
        break;
      case '\n':
        break;
      case '\r':
        if (i + 1 < raw.length && raw[i + 1] === '\n') i++;
        break;
      case 'x': {
        const hex = raw.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 2;
        } else {
          out += '\\x';
        }
        break;
      }
      case 'u': {
        if (raw[i + 1] === '{') {
          const close = raw.indexOf('}', i + 2);
          if (close > i + 2) {
            const hex = raw.slice(i + 2, close);
            if (/^[0-9a-fA-F]+$/.test(hex)) {
              out += String.fromCodePoint(parseInt(hex, 16));
              i = close;
              break;
            }
          }
          out += '\\u';
        } else {
          const hex = raw.slice(i + 1, i + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            out += '\\u';
          }
        }
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
};

const reconstructContentFromPieces = (pieces, identifiers, identifierMap) => {
  let result = '';
  const pcs = pieces || [];
  const ids = identifiers || [];
  const map = identifierMap || {};
  for (let i = 0; i < pcs.length; i++) {
    result += pcs[i];
    if (i < ids.length) {
      const labelIndex = ids[i];
      result += map[String(labelIndex)] || `UNKNOWN_${labelIndex}`;
    }
  }
  return result;
};

const splitTemplateByInterpolations = text => {
  const chunks = [];
  const slots = [];
  let cur = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === '\\') {
        cur += '\\\\';
        i += 2;
        continue;
      }
      if (next === '`' || (next === '$' && text[i + 2] === '{')) {
        cur += next;
        i += 2;
        continue;
      }
    }
    if (text[i] === '$' && i + 1 < text.length && text[i + 1] === '{') {
      chunks.push(cur);
      cur = '';
      let depth = 1;
      let quote = null;
      const tplStack = [];
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const cj = text[j];
        if (quote !== null) {
          if (cj === '\\' && j + 1 < text.length) {
            j += 2;
            continue;
          }
          if (quote === '`' && cj === '$' && text[j + 1] === '{') {
            tplStack.push(depth);
            depth = 1;
            quote = null;
            j += 2;
            continue;
          }
          if (cj === quote) {
            quote = null;
          }
          j++;
          continue;
        }
        if (cj === '"' || cj === "'" || cj === '`') {
          quote = cj;
          j++;
          continue;
        }
        if (cj === '{') {
          depth++;
        } else if (cj === '}') {
          depth--;
          if (depth === 0 && tplStack.length > 0) {
            depth = tplStack.pop();
            quote = '`';
          }
        }
        j++;
      }
      if (depth !== 0) return null;
      slots.push(text.slice(i + 2, j - 1));
      i = j;
      continue;
    }
    cur += text[i];
    i++;
  }
  chunks.push(cur);
  return { chunks, slots };
};

const normalizeAssetStem = assetPath =>
  path.posix
    .basename(String(assetPath || ''))
    .replace(/\.zst$/, '')
    .replace(/-[0-9a-zA-Z]{6,10}(?=\.)/, '');

const withReadFd = (filePath, minSize, fn) => {
  if (!filePath) return false;
  let fd;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < minSize) return false;
    fd = fs.openSync(filePath, 'r');
    return fn(fd, st.size);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
};

const isAotInventoryFile = filePath =>
  withReadFd(filePath, 32, (fd, size) => {
    const buf = Buffer.alloc(Math.min(512, size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8').includes(AOT_INVENTORY_FORMAT);
  });

const locateBunSectionFast = (fd, fileSize) => {
  const hdr = Buffer.alloc(64);
  if (fs.readSync(fd, hdr, 0, 64, 0) < 64) return null;
  if (hdr.readUInt32LE(0) === MACHO_MAGIC_64_LE) {
    const ncmds = hdr.readUInt32LE(16);
    const sizeofcmds = hdr.readUInt32LE(20);
    if (32 + sizeofcmds > fileSize) return null;
    const cmds = Buffer.alloc(sizeofcmds);
    if (fs.readSync(fd, cmds, 0, sizeofcmds, 32) < sizeofcmds) return null;
    const readName = at =>
      cmds
        .subarray(at, at + 16)
        .toString('latin1')
        .replace(/\0+$/, '');
    const segments = [];
    let pos = 0;
    for (let i = 0; i < ncmds && pos + 8 <= sizeofcmds; i++) {
      const cmd = cmds.readUInt32LE(pos);
      const cmdsize = cmds.readUInt32LE(pos + 4);
      if (cmdsize < 8 || pos + cmdsize > sizeofcmds) break;
      if (cmd === LC_SEGMENT_64 && cmdsize >= 72) {
        const nsects = cmds.readUInt32LE(pos + 64);
        const sections = [];
        for (let s = 0; s < nsects; s++) {
          const sp = pos + 72 + s * 80;
          if (sp + 80 > pos + cmdsize) break;
          sections.push({
            name: readName(sp),
            size: Number(cmds.readBigUInt64LE(sp + 40)),
            offset: cmds.readUInt32LE(sp + 48),
            alignPow: cmds.readUInt32LE(sp + 52),
          });
        }
        segments.push({
          name: readName(pos + 8),
          fileoff: Number(cmds.readBigUInt64LE(pos + 40)),
          filesize: Number(cmds.readBigUInt64LE(pos + 48)),
          sections,
        });
      }
      pos += cmdsize;
    }
    const bunSeg = segments.find(s => s.name === '__BUN');
    if (!bunSeg) return null;
    const single = bunSeg.sections.find(s => s.name === '__bun');
    if (single) {
      return {
        offset: single.offset,
        size: single.size,
        pageAlign: Math.max(16384, 1 << single.alignPow),
      };
    }
    const pieces = [];
    for (const [segName, sectName] of [
      ['__BUN', '__bun_data'],
      ['__BUN_CODE', '__bun_code'],
      ['__BUN_DATA', '__bun_data'],
    ]) {
      const seg = segments.find(s => s.name === segName);
      if (!seg || seg.sections.length !== 1) return null;
      const sec = seg.sections[0];
      if (
        sec.name !== sectName ||
        sec.offset !== seg.fileoff ||
        sec.size > seg.filesize
      ) {
        return null;
      }
      const prev = pieces[pieces.length - 1];
      if (
        prev &&
        (prev.sec.size !== prev.seg.filesize ||
          seg.fileoff !== prev.seg.fileoff + prev.seg.filesize)
      ) {
        return null;
      }
      pieces.push({ seg, sec });
    }
    const first = pieces[0].sec;
    const last = pieces[2].sec;
    return {
      offset: first.offset,
      size: last.offset + last.size - first.offset,
      pageAlign: Math.max(16384, 1 << first.alignPow),
    };
  }

  if (hdr.subarray(0, 4).equals(ELF_MAGIC) && hdr[4] === 2 && hdr[5] === 1) {
    const shoff = Number(hdr.readBigUInt64LE(40));
    const shentsize = hdr.readUInt16LE(58);
    const shnum = hdr.readUInt16LE(60);
    const shstrndx = hdr.readUInt16LE(62);
    if (
      shentsize < 64 ||
      shnum === 0 ||
      shstrndx >= shnum ||
      shoff + shnum * shentsize > fileSize
    ) {
      return null;
    }
    const shBuf = Buffer.alloc(shnum * shentsize);
    fs.readSync(fd, shBuf, 0, shBuf.length, shoff);
    const strOff = Number(shBuf.readBigUInt64LE(shstrndx * shentsize + 24));
    const strSize = Number(shBuf.readBigUInt64LE(shstrndx * shentsize + 32));
    if (strOff + strSize > fileSize) return null;
    const shstrtab = Buffer.alloc(strSize);
    fs.readSync(fd, shstrtab, 0, strSize, strOff);
    for (let i = 0; i < shnum; i++) {
      const o = i * shentsize;
      const nameOff = shBuf.readUInt32LE(o);
      const end = shstrtab.indexOf(0, nameOff);
      const name = shstrtab
        .subarray(nameOff, end >= 0 ? end : shstrtab.length)
        .toString('latin1');
      if (name === '.bun') {
        const offset = Number(shBuf.readBigUInt64LE(o + 24));
        const size = Number(shBuf.readBigUInt64LE(o + 32));
        return { offset, size, pageAlign: 65536 };
      }
    }
  }
  return null;
};

const isAotNativeBinarySync = binaryPath =>
  withReadFd(binaryPath, 64, (fd, size) => {
    const loc = locateBunSectionFast(fd, size);
    if (!loc || loc.size < 64) return false;
    const headLen = Math.min(loc.size, Math.max(loc.pageAlign + 80, 131072));
    const head = Buffer.alloc(headLen);
    if (fs.readSync(fd, head, 0, headLen, loc.offset) < 64) return false;
    const payloadLen = Number(head.readBigUInt64LE(0));
    if (payloadLen < 48 || 8 + payloadLen > loc.size) return false;
    const tail = Buffer.alloc(48);
    if (fs.readSync(fd, tail, 0, 48, loc.offset + 8 + payloadLen - 48) < 48) {
      return false;
    }
    if (!tail.subarray(32, 48).equals(BUN_TRAILER)) return false;
    const flags = tail.readUInt32LE(28);
    if ((flags & GRAPH_FLAG_HAS_COMPILED_PROGRAM) === 0) return false;
    return head.indexOf(AOT_IMAGE_MAGIC) >= 0;
  });

const isAotSourceFile = filePath =>
  isAotInventoryFile(filePath) || isAotNativeBinarySync(filePath);

const normalizeInventory = raw => {
  const entries = [];
  const rawList = Array.isArray(raw.strings)
    ? raw.strings
    : Array.isArray(raw.stringConstants)
      ? raw.stringConstants
      : [];
  for (const item of rawList) {
    if (Array.isArray(item)) {
      const [cid, text, flags = 0] = item;
      entries.push({
        cid,
        text,
        flags,
        isAtom: (flags & FLAG_ATOM) !== 0,
        hasIdentifierNumber: (flags & FLAG_IDENTIFIER) !== 0,
        isPlaced: (flags & FLAG_PLACED) !== 0,
      });
    } else if (item && typeof item.text === 'string') {
      const flags =
        (item.isAtom ? FLAG_ATOM : 0) |
        (item.hasIdentifierNumber ? FLAG_IDENTIFIER : 0) |
        (item.isPlaced ? FLAG_PLACED : 0);
      entries.push({
        cid: item.cid,
        text: item.text,
        flags,
        isAtom: Boolean(item.isAtom),
        hasIdentifierNumber: Boolean(item.hasIdentifierNumber),
        isPlaced: Boolean(item.isPlaced),
      });
    }
  }

  const assets = (raw.assets || []).map(a => ({
    name: a.name,
    isZst: Boolean(a.isZst || String(a.name || '').endsWith('.zst')),
    text: String(a.text ?? ''),
  }));

  return {
    format: raw.format || AOT_INVENTORY_FORMAT,
    version: raw.version ?? null,
    platform: raw.platform ?? 'unknown',
    arch: raw.arch ?? 'unknown',
    patched: Boolean(raw.patched),
    header: raw.header ?? {},
    entries,
    assets,
  };
};

const extractAotInventoryToFile = (binaryPath, outPath) => {
  const cli = path.join(__dirname, 'aotInventory.mjs');
  execFileSync(process.execPath, [cli, binaryPath, outPath], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return outPath;
};

const loadAotInventory = filePath => {
  if (isAotInventoryFile(filePath)) {
    return normalizeInventory(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  }
  if (isAotNativeBinarySync(filePath)) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakcc-aot-inv-'));
    const outPath = path.join(tmpDir, 'inventory.json');
    try {
      extractAotInventoryToFile(filePath, outPath);
      return normalizeInventory(JSON.parse(fs.readFileSync(outPath, 'utf8')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  throw new Error(`Not a Bun AOT binary or inventory file: ${filePath}`);
};

const pushMap = (map, key, val) => {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(val);
};

const buildAotInventoryIndex = inventory => {
  const allStrings = new Map();
  const allStringsTrim = new Map();
  const nonAtomStrings = new Map();
  const nonAtomEntries = [];
  const byCid = new Map();

  for (const e of inventory.entries) {
    byCid.set(e.cid, e);
    pushMap(allStrings, e.text, e.cid);
    const tr = e.text.trim();
    if (tr.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
      pushMap(allStringsTrim, tr, e.cid);
    }
    if (!e.isAtom && !e.hasIdentifierNumber) {
      nonAtomEntries.push(e);
      pushMap(nonAtomStrings, e.text, e.cid);
    }
  }

  const assets = [];
  const assetsByNormText = new Map();
  const assetsByStem = new Map();
  for (const a of inventory.assets) {
    const normText = normalizeLineEndings(a.text).trim();
    const stem = normalizeAssetStem(a.name);
    const rec = { ...a, normText, stem };
    assets.push(rec);
    if (normText) pushMap(assetsByNormText, normText, rec);
    if (stem) pushMap(assetsByStem, stem, rec);
  }

  return {
    inventory,
    allStrings,
    allStringsTrim,
    nonAtomStrings,
    nonAtomEntries,
    byCid,
    assets,
    assetsByNormText,
    assetsByStem,
  };
};

const lookupCids = (text, index, nonAtomOnly = false) => {
  const map = nonAtomOnly ? index.nonAtomStrings : index.allStrings;
  const direct = map.get(text);
  if (direct && direct.length > 0) return direct;
  const unesc = unescapeJsTemplatePiece(text);
  if (unesc !== text) {
    const hit = map.get(unesc);
    if (hit && hit.length > 0) return hit;
  }
  return null;
};

const matchPromptInAotIndex = (prompt, index) => {
  if (prompt.asset) {
    const raw = (prompt.pieces || []).join('');
    const unesc = unescapeJsTemplatePiece(raw);
    const normRaw = normalizeLineEndings(raw).trim();
    const normUnesc = normalizeLineEndings(unesc).trim();
    const byAsset =
      index.assetsByNormText.get(normUnesc) ||
      index.assetsByNormText.get(normRaw);
    if (byAsset && byAsset.length > 0) {
      return {
        matched: true,
        kind: 'asset-exact',
        cids: [],
        assetName: byAsset[0].name,
      };
    }
    const sc =
      lookupCids(unesc, index, false) ||
      lookupCids(normUnesc, index, false) ||
      lookupCids(raw, index, false);
    if (sc) {
      return { matched: true, kind: 'asset-sc', cids: sc };
    }
    const stem = normalizeAssetStem(prompt.asset);
    const byStem = index.assetsByStem.get(stem);
    if (byStem && byStem.length === 1) {
      return {
        matched: true,
        kind: 'asset-stem',
        cids: [],
        assetName: byStem[0].name,
      };
    }
    return { matched: false, kind: 'none', cids: [] };
  }

  if (!prompt.identifiers || prompt.identifiers.length === 0) {
    const raw = (prompt.pieces || []).join('');
    const full = unescapeJsTemplatePiece(raw);
    const exact =
      lookupCids(raw, index, false) || lookupCids(full, index, false);
    if (exact) return { matched: true, kind: 'plain-exact', cids: exact };
    const trimmed = full.trim();
    if (trimmed.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
      const trimHit =
        lookupCids(trimmed, index, false) ||
        index.allStringsTrim.get(trimmed) ||
        index.allStringsTrim.get(raw.trim());
      if (trimHit && trimHit.length > 0) {
        return { matched: true, kind: 'plain-trim', cids: trimHit };
      }
    }
    return { matched: false, kind: 'none', cids: [] };
  }

  const baseline = reconstructContentFromPieces(
    prompt.pieces,
    prompt.identifiers,
    prompt.identifierMap
  );
  const sp = splitTemplateByInterpolations(baseline);
  if (!sp) return { matched: false, kind: 'none', cids: [] };

  const chunks = sp.chunks.map(c => unescapeJsTemplatePiece(c));
  const nonEmpty = chunks.filter(c => c.length > 0);
  if (nonEmpty.length === 0) return { matched: false, kind: 'none', cids: [] };

  const cids = [];
  let matchedChunks = 0;
  let longTotal = 0;
  let longMatched = 0;
  for (const ch of nonEmpty) {
    const isLong = ch.length >= MIN_TEMPLATE_CHUNK_LENGTH;
    if (isLong) longTotal++;
    let hit = lookupCids(ch, index, false);
    if (!hit && ch.trim().length >= MIN_TEMPLATE_CHUNK_LENGTH) {
      hit =
        lookupCids(ch.trim(), index, false) ||
        index.allStringsTrim.get(ch.trim()) ||
        null;
    }
    if (hit && hit.length > 0) {
      matchedChunks++;
      if (isLong) longMatched++;
      if (isLong) cids.push(...hit);
    }
  }
  if (matchedChunks === nonEmpty.length) {
    return {
      matched: true,
      kind: 'template-all',
      cids,
      matchedChunks,
      totalChunks: nonEmpty.length,
    };
  }
  if (longTotal > 0 && longMatched === longTotal) {
    return {
      matched: true,
      kind: 'template-all-long',
      cids,
      matchedChunks,
      totalChunks: nonEmpty.length,
    };
  }
  if (longMatched > 0 || matchedChunks > 0) {
    return {
      matched: false,
      kind: 'template-partial',
      cids,
      matchedChunks,
      totalChunks: nonEmpty.length,
    };
  }
  return {
    matched: false,
    kind: 'none',
    cids: [],
    matchedChunks: 0,
    totalChunks: nonEmpty.length,
  };
};

module.exports = {
  AOT_INVENTORY_FORMAT,
  MIN_TEMPLATE_CHUNK_LENGTH,
  normalizeLineEndings,
  unescapeJsTemplatePiece,
  reconstructContentFromPieces,
  splitTemplateByInterpolations,
  normalizeAssetStem,
  isAotInventoryFile,
  isAotNativeBinarySync,
  isAotSourceFile,
  extractAotInventoryToFile,
  loadAotInventory,
  buildAotInventoryIndex,
  matchPromptInAotIndex,
};
