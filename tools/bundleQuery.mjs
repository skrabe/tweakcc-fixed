#!/usr/bin/env node
// Answer MANY bundle lookups in one call (one bundle load, one agent turn).
//
//   node tools/bundleQuery.mjs --cli /tmp/cli-X.Y.Z.js [--catalogue prompts.json] \
//     [--classification data/prompt-classification.json] [--cache-dir D] [--in queries.json] <<'Q'
//   [{"slice":4221262},{"callers":4225521,"depth":2},{"prop":"replaceInstalledCopy"}]
//   Q
//
// Queries (a JSON array; any number per call):
//   {"slice":N,"before":400,"after":400}  minified code around offset N
//   {"fn":N,"max":2500}                   enclosing function of N: name, range, guards, source
//   {"callers":N,"depth":1..3}            call sites of the function enclosing N (with their guards),
//                                         then of their callers, through imports/re-exports
//   {"refs":"name","at":N}                every reference of the binding `name` visible at N,
//                                         in its module and in every module importing it
//   {"prop":"name"}                       where an object property / option is SET vs READ
//   {"guards":N}                          the if/ternary/&&/switch arms N sits behind
//   {"text":"literal","max":15}           every occurrence (raw, JSON- and \u-escaped) with its
//                                         literal, cached facing and enclosing function
//   {"regex":"src","flags":"i","max":15}  regex hits with enclosing function
//   {"trace":N}                           emission route of the literal at N
//   {"siblings":N}                        every literal emitted by the family function around N,
//                                         with its cached facing (classification cache)
//   {"catalogue":"text"}                  catalogued prompts whose body or id contains the text
//   {"aliases":N}                         destructured props of the functions around N
//                                         ({setError:k,setResult:v} -> k=setError, v=setResult) and
//                                         which prop the call at N invokes
//
// Answers come from the bundle plus the per-bundle route cache that
// buildClassifyEvidence writes (/tmp/tweakcc-route-cache/route-<sha16>.json);
// without one the tracer runs cold (slower, no literal index). Output is plain
// text: one "## q<N> <query>" block per query, each capped at --cap chars.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { RouteProgram } from './lib/emissionRoute.mjs';
import {
  cachePathFor,
  CACHE_FORMAT,
  TRACER_SHA,
} from './lib/classifyRoutes.mjs';
import { BundleIndex, pieceText, renderAnswer } from './lib/bundleQuery.mjs';

const require = createRequire(import.meta.url);
const { isAotSourceFile, loadAotInventory } = require('./lib/aotInventory.cjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ');
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const sha1Hex = s => crypto.createHash('sha1').update(String(s)).digest('hex');

class AotBundleIndex {
  constructor({ inv, classification = null, catalogue = null }) {
    this.inv = inv;
    this.byCid = new Map(inv.entries.map(e => [e.cid, e]));
    this.classification = classification || {};
    this.catalogue = catalogue || [];
  }

  facingOf(text) {
    const c = this.classification[sha1Hex(text)];
    if (!c) return null;
    return c.id ? `${c.facing} ${c.id}` : c.facing;
  }

  neighbors(cid, radius = 3) {
    const out = [];
    for (let d = -radius; d <= radius; d++) {
      if (d === 0) continue;
      const nb = this.byCid.get(cid + d);
      if (nb && nb.text && nb.text.length >= 2) {
        out.push({ cid: cid + d, text: clip(oneLine(nb.text), 140) });
      }
    }
    return out;
  }

  textSearch(needle, max = 15) {
    const hits = [];
    let total = 0;
    for (const e of this.inv.entries) {
      const idx = e.text.indexOf(needle);
      if (idx < 0) continue;
      total++;
      if (hits.length < max) {
        const from = Math.max(0, idx - 80);
        hits.push({
          source: 'string',
          cid: e.cid,
          len: e.text.length,
          facing: this.facingOf(e.text),
          excerpt: clip(
            oneLine(e.text.slice(from, idx + needle.length + 120)),
            260
          ),
        });
      }
    }
    for (const a of this.inv.assets) {
      const idx = a.text.indexOf(needle);
      if (idx < 0) continue;
      total++;
      if (hits.length < max) {
        const from = Math.max(0, idx - 80);
        hits.push({
          source: 'asset',
          asset: a.name,
          len: a.text.length,
          facing: this.facingOf(a.text),
          excerpt: clip(
            oneLine(a.text.slice(from, idx + needle.length + 120)),
            260
          ),
        });
      }
    }
    return { total, hits };
  }

  regexSearch(src, flags = '', max = 15) {
    const cleanFlags = String(flags || '').replace(/[gy]/g, '');
    const re = new RegExp(src, cleanFlags);
    const hits = [];
    let total = 0;
    for (const e of this.inv.entries) {
      const m = re.exec(e.text);
      if (!m) continue;
      total++;
      if (hits.length < max) {
        const from = Math.max(0, m.index - 80);
        hits.push({
          source: 'string',
          cid: e.cid,
          len: e.text.length,
          facing: this.facingOf(e.text),
          excerpt: clip(
            oneLine(e.text.slice(from, m.index + m[0].length + 120)),
            260
          ),
        });
      }
    }
    for (const a of this.inv.assets) {
      const m = re.exec(a.text);
      if (!m) continue;
      total++;
      if (hits.length < max) {
        const from = Math.max(0, m.index - 80);
        hits.push({
          source: 'asset',
          asset: a.name,
          len: a.text.length,
          facing: this.facingOf(a.text),
          excerpt: clip(
            oneLine(a.text.slice(from, m.index + m[0].length + 120)),
            260
          ),
        });
      }
    }
    return { total, hits };
  }

  cidLookup(cid, radius = 3) {
    const e = this.byCid.get(cid);
    if (!e) return { found: false, cid };
    return {
      found: true,
      cid,
      len: e.text.length,
      isAtom: e.isAtom,
      facing: this.facingOf(e.text),
      text: e.text,
      neighbors: this.neighbors(cid, radius),
    };
  }

  assetSearch(query, max = 10) {
    const q = String(query || '').toLowerCase();
    const hits = [];
    let total = 0;
    for (const a of this.inv.assets) {
      if (q && !a.name.toLowerCase().includes(q)) continue;
      total++;
      if (hits.length < max) {
        hits.push({
          name: a.name,
          len: a.text.length,
          facing: this.facingOf(a.text),
          excerpt: clip(a.text, 600),
        });
      }
    }
    return { total, hits };
  }

  catalogueSearch(t, max = 12) {
    const q = t.toLowerCase();
    const out = [];
    const seen = new Set();
    for (const p of this.catalogue) {
      if (!p.id) continue;
      const body = pieceText(p);
      const i = body.toLowerCase().indexOf(q);
      const inId = p.id.includes(q);
      if (i < 0 && !inId) continue;
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      const a = Math.max(0, i - 80);
      out.push({
        id: p.id,
        excerpt: clip(
          oneLine(
            i >= 0 ? body.slice(a, i + q.length + 120) : body.slice(0, 200)
          ),
          260
        ),
      });
      if (out.length >= max) break;
    }
    return out;
  }

  run(q) {
    if (typeof q !== 'object' || !q) {
      throw new Error('a query is an object, e.g. {"text":"literal"}');
    }
    if (q.text != null)
      return {
        kind: 'aot-text',
        ...this.textSearch(String(q.text), q.max ?? 15),
      };
    if (q.regex != null) {
      return {
        kind: 'aot-regex',
        ...this.regexSearch(String(q.regex), q.flags || '', q.max ?? 15),
      };
    }
    if (q.cid != null)
      return {
        kind: 'aot-cid',
        ...this.cidLookup(Number(q.cid), q.context ?? 3),
      };
    if (q.asset != null)
      return {
        kind: 'aot-asset',
        ...this.assetSearch(String(q.asset), q.max ?? 10),
      };
    if (q.catalogue != null) {
      return {
        kind: 'catalogue',
        hits: this.catalogueSearch(String(q.catalogue), q.max ?? 12),
      };
    }
    for (const jsOnly of [
      'slice',
      'fn',
      'callers',
      'refs',
      'prop',
      'trace',
      'siblings',
      'guards',
      'aliases',
    ]) {
      if (q[jsOnly] != null) {
        return { kind: 'aot-unsupported', queryKind: jsOnly };
      }
    }
    throw new Error(
      `unknown AOT query ${JSON.stringify(q).slice(0, 80)} — kinds: text, regex, cid, asset, catalogue`
    );
  }
}

export function renderQueryAnswer(a) {
  if (a.kind === 'aot-text' || a.kind === 'aot-regex') {
    const L = [`${a.total} hit(s) (AOT inventory)`];
    for (const h of a.hits) {
      const loc = h.source === 'asset' ? `asset ${h.asset}` : `cid ${h.cid}`;
      L.push(
        `- ${loc} (${h.len} ch${h.facing ? `; cached: ${h.facing}` : ''})`
      );
      L.push(`  ${h.excerpt}`);
    }
    if (a.total > a.hits.length)
      L.push(`… ${a.total - a.hits.length} more (raise "max")`);
    return L.join('\n');
  }
  if (a.kind === 'aot-cid') {
    if (!a.found) return `cid ${a.cid}: not found in AOT inventory`;
    const L = [
      `cid ${a.cid} (${a.len} ch${a.isAtom ? ', atom' : ''}${a.facing ? `; cached: ${a.facing}` : ''})`,
      a.text,
    ];
    if (a.neighbors.length) {
      L.push(
        'nearby constant-pool strings (pool proximity only, not proof of emission):'
      );
      for (const nb of a.neighbors) L.push(`- cid ${nb.cid}: ${nb.text}`);
    }
    return L.join('\n');
  }
  if (a.kind === 'aot-asset') {
    const L = [`${a.total} asset hit(s)`];
    for (const h of a.hits) {
      L.push(
        `- ${h.name} (${h.len} ch${h.facing ? `; cached: ${h.facing}` : ''})`
      );
      L.push(`  ${oneLine(h.excerpt)}`);
    }
    if (a.total > a.hits.length)
      L.push(`… ${a.total - a.hits.length} more (raise "max")`);
    return L.join('\n');
  }
  if (a.kind === 'aot-unsupported') {
    return `query "${a.queryKind}" requires JS AST and is unavailable on Bun AOT inventories; use {"text":…}, {"regex":…}, {"cid":N}, {"asset":…}, or {"catalogue":…}`;
  }
  return renderAnswer(a);
}

function parseArgs(argv) {
  const opt = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!m) rest.push(argv[i]);
    else opt[m[1]] = m[2] !== undefined ? m[2] : argv[++i];
  }
  return { opt, rest };
}

export function loadIndex({ cli, cacheDir, cache, catalogue, classification }) {
  const readJson = f =>
    f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  const cat = readJson(catalogue);
  if (isAotSourceFile(cli)) {
    const raw = fs.readFileSync(cli);
    const sha = crypto.createHash('sha256').update(raw).digest('hex');
    const inv = loadAotInventory(cli);
    return {
      index: new AotBundleIndex({
        inv,
        classification: readJson(classification),
        catalogue: cat ? cat.prompts || [] : [],
      }),
      note: `AOT inventory mode (${inv.entries.length} strings, ${inv.assets.length} assets; JS AST queries unavailable)`,
      sha,
    };
  }
  const code = fs.readFileSync(cli, 'utf8');
  const sha = crypto.createHash('sha256').update(code).digest('hex');
  const cp = cache || cachePathFor(cacheDir, sha);
  let c = null;
  let note = null;
  if (fs.existsSync(cp)) {
    try {
      c = JSON.parse(fs.readFileSync(cp, 'utf8'));
      if (
        c.format !== CACHE_FORMAT ||
        c.bundleSha !== sha ||
        c.tracer !== TRACER_SHA
      ) {
        note = `route cache ${cp} is for another bundle or tracer; answering cold`;
        c = null;
      }
    } catch {
      c = null;
    }
  } else note = `no route cache at ${cp}; answering cold (no literal index)`;
  const program = c
    ? RouteProgram.fromJSON(c.program, code)
    : new RouteProgram(code);
  return {
    index: new BundleIndex({
      code,
      program,
      sites: c ? new Map(c.sites) : null,
      classification: readJson(classification),
      catalogue: cat ? cat.prompts || [] : [],
    }),
    note,
    sha,
  };
}

function main() {
  const { opt, rest } = parseArgs(process.argv.slice(2));
  if (!opt.cli) {
    console.error(
      "usage: bundleQuery.mjs --cli <cli.js> [--catalogue prompts.json] [--classification f.json] [--cache-dir D] [--in queries.json | '<json>' | stdin]"
    );
    process.exit(2);
  }
  let raw;
  if (opt.in) raw = fs.readFileSync(opt.in === '-' ? 0 : opt.in, 'utf8');
  else if (rest.length) raw = rest.join(' ');
  else raw = fs.readFileSync(0, 'utf8');
  let queries;
  try {
    queries = JSON.parse(raw);
  } catch (e) {
    console.error(`bundleQuery: the queries are not JSON (${e.message})`);
    process.exit(2);
  }
  if (!Array.isArray(queries))
    queries =
      queries && Array.isArray(queries.queries) ? queries.queries : [queries];
  const classification =
    opt.classification ||
    path.join(HERE, '..', 'data', 'prompt-classification.json');
  const { index, note } = loadIndex({
    cli: opt.cli,
    cacheDir: opt['cache-dir'],
    cache: opt.cache,
    catalogue: opt.catalogue,
    classification,
  });
  if (note) console.log(`(${note})`);
  const cap = Number(opt.cap || 6000);
  queries.forEach((q, i) => {
    console.log(`## q${i + 1} ${JSON.stringify(q)}`);
    let text;
    try {
      text = renderQueryAnswer(index.run(q));
    } catch (e) {
      text = `error: ${e.message}`;
    }
    console.log(
      text.length > cap
        ? `${text.slice(0, cap)}\n… [answer cut at ${cap} chars; narrow the query or pass --cap]`
        : text
    );
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
