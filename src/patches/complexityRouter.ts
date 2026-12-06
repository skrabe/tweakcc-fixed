// Please see the note about writing patches in ./index
//
// [EXPERIMENTAL] Complexity effort router.
//
// Classifies each user message and adjusts reasoning effort only while the
// user selects Opus 5.5 + Effort Router or Fable 5.1 + Effort Router in /model.
// Ordinary model selections retain native effort behavior and stop side calls.
// COST NOTE: verified on CC 2.1.282, both supported models reuse the same cached
// prefix across effort changes as same-effort control turns. Native per-message
// effort markers preserve prior turns. Historical full-cache-rebuild results
// from CC 2.1.191 do not apply to these selectable modes. Routing still adds
// Jev API usage and Haiku summary usage; lower effort does not guarantee lower
// total cost for every workload. Experimental; model entries are off by default.
//
// -- Classifiers --
// Jev receives the current message, latest completed concise summary, recent
// unsummarized events, and configured effort rubric. Haiku updates the summary
// asynchronously. The legacy Haiku provider classifies and summarizes in one
// side call. Switching away aborts pending work and clears routed effort while
// retaining reusable conversation context.
//
// -- Mechanism (illustrated with CC 2.1.186 darwin names; minified names churn
// per version/platform, so every anchor CAPTURES them from the binary at apply
// time - never hardcode a name.) --
//
// CC resolves a turn's effort through a single resolver:
//
//   function XQ(e,t){if(!FR(e))return;let n=fUe(e),r=Tbn(e),o=mUe();
//     if(o===null)return n?r:void 0;let s=o??(n?r:void 0)??t??r;
//     if(s==="max"&&!dUe(e))return"high";if(s==="xhigh"&&!GRe(e))return"high";return s}
//
// where e=model, FR=supports-effort, mUe=CLAUDE_CODE_EFFORT_LEVEL env (env-only:
// it reads process.env, NOT settings), dUe=supports-max, GRe=supports-xhigh, and
// t=the app-state effort FALLBACK - which carries BOTH the persisted
// settings.effortLevel baseline (loaded at launch) AND an in-session /effort
// (they share one app-state slot). The outgoing request's effort lands in
// output_config.effort as nO(model,effortValue) -> XQ, so XQ is the wire
// chokepoint.
//
// We wrap XQ to return the router's effort, OVERRIDING the persisted baseline (so
// the router actually routes for the common case of a user who set a global
// effortLevel - deferring to it would make the router silently inert) while still
// yielding to a deliberate pin:
//   - the CLAUDE_CODE_EFFORT_LEVEL env var (`o` != null), and
//   - an in-session /effort, detected as the fallback `t` diverging from the
//     launch baseline we capture on first resolve. Equal-to-baseline (or unset)
//     means the user has not touched effort this session, so the router drives;
//     once they /effort to a different value the router yields for the rest of
//     the session (until set back, or /clear).
// The support guards (dUe/GRe) are re-applied so an unsupported level still
// downgrades to "high".
//
// Five splices:
//   1. wrap XQ (effort resolver) + prepend the runtime.
//   2. call the classify entry from the submit handler (anchor: the stable
//      "requires a string input." throw), where the finalized user text `E`, the
//      submit mode, and the in-use model (r.options.mainLoopModel) are in scope.
//   3. (optional) capture the previous assistant reply text for the next turn's
//      summary, at CC's tool-use-summary site where the last assistant text is
//      already extracted. This site is gated on emitToolUseSummaries && toolUses
//      > 0, so it fires on tool-using turns (the majority) - a pure-text turn just
//      leaves the prior captured text in place. If the anchor is absent the
//      router still works, only without prior-assistant context.
//   4. (optional) capture CC's conversation-compaction summary (the summaryText
//      in the compaction result) so the next routed turn resets + reseeds its
//      TL;DR from it. Absent anchor only costs the reseed.
//   5. (optional) capture the rewind TARGET's timestamp at CC's rewind dialog
//      (onRestoreMessage), so the next routed turn cuts the snapshot log back to
//      that point. Absent anchor only costs the precise cut on plain Restore.
//
// -- Persistence (survives session leave/resume) --
// The rolling summary, last level, AND the per-turn rewind-snapshot log are cached
// on globalThis and mirrored to a per-session sidecar ~/.tweakcc/router-state/
// <sessionId>.json, keyed by CC's session id (discovered via the
// getSessionId(){return X()} accessor). The write is async fire-and-forget (never
// blocks the submit path); on the first routed turn of a (resumed) session we
// reload all three, so resume->rewind cuts precisely. We never touch CC's own
// transcript jsonl. Best-effort: any fs error degrades to in-memory only, and if
// the session-id accessor is absent persistence is simply disabled.
//
// -- Scope note --
// XQ is CC's shared effort resolver. The wrapper applies only while a router
// alias is selected and the request uses its exact concrete model. Subagents
// use native effort even when they inherit that concrete model; request options
// isolate their resolution from the parent router state.
//
// -- Interaction: ultracode --
// Since CC 2.1.284 "ultracode" is a session setting (`/effort ultracode on|off`,
// the `ultracode` settings key), independent of effort, so routed effort levels
// no longer switch it off. Earlier builds (checked on 2.1.283) gate it on the
// RESOLVED effort being exactly "xhigh"; there, map a tier's effort to "xhigh".
//
// -- Behavior --
// pinPerTask (default true): a monotonic floor - the routed level never drops
// below the highest seen this session (a session that revealed hard work keeps
// thinking hard). Turn it off to let effort track each message up AND down (now
// safe, because the summary gives the down-routing real context). Reset on /clear.
// Over-cap message/assistant context is middle-truncated (head + an omitted-size
// marker + tail) so the actual ask/result survives; a large prior turn is judged
// from that + the marker per the prompt, not a mechanical floor. On a Haiku
// error/timeout we keep the last level if we have one, else default HIGH
// (asymmetric cost: never silently low). TWEAKCC_ROUTER_DEBUG=1 logs each decision.
//
// -- Observability (automatic, no extra patch) --
// Because the wrap rides on the effort resolver eZ, CC surfaces the routed effort
// for free: its working indicator renders ` with ${fet(e,t)} effort` (fet -> eZ),
// so the spinner reads e.g. "thinking with max effort" for EVERY user, no setup.

import { debug, escapeNonAscii } from '../utils';
import { showDiff, getRequireFuncName } from './index';
import { ComplexityRouterConfig } from '../types';
import { DEFAULT_ROUTER_SYSTEM_PROMPT } from '../defaultSettings';
import {
  bindRouterModules,
  isSplitRouterBundle,
} from './complexityRouterBridge';
import { buildHybridRuntime } from './complexityRouterHybrid';
import { writeComplexityRouterTurnStatus } from './complexityRouterTurnStatus';

const ROUTER_MARKER = '__tweakccRouterClassify';

// Fallback caps when a config field is absent (all are UI-editable and
// range-normalized in config.ts). The classifier input is a small fraction of
// the model's context window. The rolling summary has NO char cap - it is a
// terse TL;DR whose growth is bounded by the compaction cycle (on a real
// conversation compaction the router resets and reseeds it from CC's own
// compaction summary), not by truncation.
const DEFAULT_MESSAGE_CAP = 100000;
const DEFAULT_ASSISTANT_CAP = 100000;
const DEFAULT_TIMEOUT_MS = 15000;
// Cap on the per-turn rewind-snapshot log (oldest evicted). Bounds both the
// in-memory array AND the persisted sidecar; rewinding past it cold-resets. Each
// entry is {ts,summary,level} (~a TL;DR), so the worst-case file stays well under
// ~1MB and is pruned by the 14-day TTL.
const MAX_LOG_ENTRIES = 1000;

// CC helpers captured from the binary: gB (Haiku-pinned json-schema side-call) +
// km (agent-context builder). Both are required - gB throws without agentContext.
interface ClassifierHelpers {
  gB: string;
  km: string;
  gBIndex?: number;
  kmIndex?: number;
  gBSource: string;
  gBOptions: string;
  gBPatched: string;
}

// ---------------------------------------------------------------------------
// Injected runtime (lives inside cli.js). All ASCII - no escaping needed.
// ---------------------------------------------------------------------------

/**
 * Build the router runtime: per-session state + sidecar persistence, the Haiku
 * classifier (route + rolling-summary in one call), and the classify entry
 * point. Config is baked in as literals (JSON.stringify for the array - a value
 * can never break out of its literal). `helpers` is the captured gB/km pair
 * (required). `sidFn` is the discovered session-id accessor name, or null
 * (persistence disabled).
 */
const buildRuntime = (
  config: ComplexityRouterConfig,
  helpers: Pick<ClassifierHelpers, 'gB' | 'km'>,
  sidFn: string | null,
  requireFunc: string
): string => {
  const efforts = config.levels.map(l => l.effort);
  const efJson = JSON.stringify(efforts);
  const pin = config.pinPerTask ? 'true' : 'false';
  const messageCap = config.messageCap || DEFAULT_MESSAGE_CAP;
  const assistantCap = config.assistantCap || DEFAULT_ASSISTANT_CAP;
  const timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS;
  // Session-id accessor: call the discovered fn, else return null (no persist).
  const sidExpr = sidFn ? `${sidFn}()` : 'null';

  // The classifier system prompt, built from the CONFIGURED tiers so the rubric
  // always matches the user's levels. Emitted ASCII-safe via JSON.stringify so
  // tier help text can never break the JS string literal or introduce mojibake
  // (cli.js is stored Latin-1).
  const maxIdx = efforts.length - 1;
  const rubric = config.levels
    .map((l, i) => `Level ${i} (${l.label}): ${l.help}`)
    .join('\n');
  // The classifier system prompt is a user-editable template (config.systemPrompt);
  // {LEVELS} and {MAX} are substituted with the live rubric/top-index so the prose
  // is fully customizable while the tier list stays in sync with config.levels. An
  // empty/missing template falls back to the shipped default.
  const tmpl =
    typeof config.systemPrompt === 'string' && config.systemPrompt.trim()
      ? config.systemPrompt
      : DEFAULT_ROUTER_SYSTEM_PROMPT;
  const sysPrompt = tmpl
    .replace(/\{LEVELS\}/g, rubric)
    .replace(/\{MAX\}/g, String(maxIdx));
  // JSON.stringify gives a valid JS string literal; escapeNonAscii forces any
  // non-ASCII in the (user-edited) prompt to \uXXXX (mojibake-safe injection).
  const sysLit = escapeNonAscii(JSON.stringify(sysPrompt));
  // Per-tier labels, for the <context> block's "previous level (label)" line.
  const labelsJson = escapeNonAscii(
    JSON.stringify(config.levels.map(l => l.label))
  );

  return (
    // ----- per-session state -----
    `function __tweakccRouterState(){return globalThis.__tweakccRouter||(globalThis.__tweakccRouter={level:void 0,effort:void 0,baseline:void 0,summary:void 0,prevUser:void 0,prevAssistant:void 0,pendingCompaction:void 0,pendingRewindCut:void 0,log:void 0,model:void 0,loaded:!1})}` +
    `function __tweakccRouterSyncSelection(){var selected=null;try{selected=globalThis.__tweakccRouterSelectedModel?.()||null}catch(e){}var s=__tweakccRouterState();if(s.selectedModel!==selected){if(s.selectedModel!==void 0){s.generation=(s.generation||0)+1;s.routeAbort?.abort();s.level=void 0;s.effort=void 0;s.baseline=void 0;s.prevUser=void 0;s.prevAssistant=void 0;}s.selectedModel=selected;}return selected}` +
    `globalThis.__tweakccRouterSyncSelection=__tweakccRouterSyncSelection;` +
    // Middle-truncate: keep head + tail, drop the middle (where the bulk paste /
    // logs live), with a size marker. The intent/framing (head) and the actual
    // ask or result (tail) survive, and the omitted-size marker is itself a
    // complexity signal - both better for routing than head-only truncation.
    `function __tweakccRouterTrunc(__s,__cap){if(typeof __s!=="string")return"";if(__s.length<=__cap)return __s;var __mk="\\n...["+(__s.length-__cap)+" chars omitted from the middle]...\\n";var __b=__cap-__mk.length;if(__b<0)__b=0;var __h=Math.floor(__b/2);return __s.slice(0,__h)+__mk+__s.slice(__s.length-(__b-__h))}` +
    // ----- sidecar persistence (best-effort; any error -> in-memory only) -----
    `function __tweakccRouterSid(){try{var __s=${sidExpr};return typeof __s==="string"&&__s?__s:null}catch(__e){return null}}` +
    `function __tweakccRouterDir(){var __p=${requireFunc}("path"),__o=${requireFunc}("os");return __p.join(__o.homedir(),".tweakcc","router-state")}` +
    `function __tweakccRouterFile(__sid){return ${requireFunc}("path").join(__tweakccRouterDir(),__sid+".json")}` +
    `function __tweakccRouterLoad(__st){if(__st.loaded)return;__st.loaded=!0;try{var __sid=__tweakccRouterSid();if(!__sid)return;var __fs=${requireFunc}("fs"),__f=__tweakccRouterFile(__sid);if(__fs.existsSync(__f)){var __d=JSON.parse(__fs.readFileSync(__f,"utf8"));if(__d){if(typeof __d.summary==="string")__st.summary=__d.summary;if(Number.isInteger(__d.level))__st.level=__d.level;if(Array.isArray(__d.log))__st.log=__d.log}}__tweakccRouterPrune(__fs)}catch(__e){}}` +
    // Fire-and-forget async write: persistence is best-effort, so we never block
    // the submit hot path on fs (errors swallowed via no-op callbacks).
    `function __tweakccRouterSave(__st){try{var __sid=__tweakccRouterSid();if(!__sid)return;var __fs=${requireFunc}("fs"),__dir=__tweakccRouterDir(),__j=JSON.stringify({summary:__st.summary,level:__st.level,log:Array.isArray(__st.log)?__st.log:[],updatedAt:Date.now()});__fs.mkdir(__dir,{recursive:!0},function(){try{__fs.writeFile(__tweakccRouterFile(__sid),__j,function(){})}catch(__e){}})}catch(__e){}}` +
    `function __tweakccRouterDrop(__st){try{var __sid=__tweakccRouterSid();if(!__sid)return;var __fs=${requireFunc}("fs"),__f=__tweakccRouterFile(__sid);if(__fs.existsSync(__f))__fs.unlinkSync(__f)}catch(__e){}}` +
    // Prune sidecars older than 14 days so the dir can't grow unbounded.
    `function __tweakccRouterPrune(__fs){try{var __dir=__tweakccRouterDir(),__ns=__fs.readdirSync(__dir),__now=Date.now(),__ttl=12096e5;for(var __i=0;__i<__ns.length;__i++){try{var __ff=${requireFunc}("path").join(__dir,__ns[__i]);if(__now-__fs.statSync(__ff).mtimeMs>__ttl)__fs.unlinkSync(__ff)}catch(__e){}}}catch(__e){}}` +
    // ----- defensive parse of gB's result into {level, summary} -----
    // gB returns an assistant message {message:{content:[{type:"text",text}]}}.
    `function __tweakccRouterReadResult(__r){try{` +
    `if(__r==null)return null;` +
    `if(typeof __r==="object"&&typeof __r.level==="number")return{level:__r.level,summary:typeof __r.summary==="string"?__r.summary:void 0};` +
    `var __x;if(typeof __r==="string")__x=__r;else{var __c=(__r.message&&__r.message.content)||__r.content;__x=(Array.isArray(__c)&&__c[0]&&typeof __c[0].text==="string")?__c[0].text:(typeof __r.text==="string"?__r.text:"")}` +
    `if(!__x)return null;` +
    `try{var __o=JSON.parse(__x);if(__o&&typeof __o.level==="number")return{level:__o.level,summary:typeof __o.summary==="string"?__o.summary:void 0}}catch(__e){}` +
    `var __m=__x.match(/-?\\d+/);if(__m)return{level:parseInt(__m[0],10),summary:void 0};` +
    `return null}catch(__e){return null}}` +
    // ----- the Haiku classifier: route + rolling-summary in one call -----
    // gB pins model:HR() (small-fast Haiku) itself; the full options shape
    // (esp. agentContext:km()) is required or gB -> DWe -> Sql throws.
    `async function __tweakccRouterClassifyLlm(__input,__max){` +
    `var __schema={type:"object",properties:{level:{type:"integer",description:"effort level, 0 (least) to "+__max+" (most)"},summary:{type:"string",description:"the updated running TL;DR summary"}},required:["level","summary"],additionalProperties:false};` +
    `var __sys=${sysLit};` +
    `var __ac=new AbortController();__tweakccRouterState().routeAbort=__ac;var __to=setTimeout(function(){try{__ac.abort()}catch(__e){}},${timeoutMs});` +
    `try{var __res=await ${helpers.gB}({systemPrompt:[__sys],userPrompt:__input,outputFormat:{type:"json_schema",schema:__schema},signal:__ac.signal,options:{querySource:"route_complexity",agents:[],isNonInteractiveSession:!1,hasAppendSystemPrompt:!1,mcpTools:[],agentContext:${helpers.km}()}});` +
    `return __tweakccRouterReadResult(__res)}finally{clearTimeout(__to)}}` +
    // ----- classify entry: called from the submit handler -----
    `async function ${ROUTER_MARKER}(__text,__mode,__model){try{` +
    `var __selected=__tweakccRouterSyncSelection();if(!__selected)return;` +
    `var __ef=${efJson},__pin=${pin},__max=__ef.length-1,__labels=${labelsJson};` +
    `if(!__ef||!__ef.length)return;` +
    `var __st=__tweakccRouterState();` +
    `if(typeof __text!=="string")return;` +
    `var __tr=__text.replace(/^\\s+/,"");` +
    // /clear (NOT /clear-screen) is a clean slate: reset state + baseline + sidecar.
    `if(/^\\/clear(\\s|$)/.test(__tr)){__st.level=void 0;__st.effort=void 0;__st.baseline=void 0;__st.summary=void 0;__st.prevUser=void 0;__st.prevAssistant=void 0;__st.pendingCompaction=void 0;__st.pendingRewindCut=void 0;__st.log=void 0;__st.model=void 0;__tweakccRouterDrop(__st);return}` +
    `if(__tr.charAt(0)==="/")return;` +
    `if(__mode!==void 0&&__mode!=="prompt")return;` +
    `__tweakccRouterLoad(__st);` +
    // Rewind CUT. CC's /rewind "Restore conversation" forks with new uuids, so the
    // only stable link from the fork back to the rewound-TO message is its
    // TIMESTAMP - which splice 5 captured into pendingRewindCut. We keep a per-turn
    // snapshot log {ts,summary,level} (ts = Date.now() at submit, the same clock CC
    // stamps messages with). On a rewind we find the latest logged turn at or before
    // the target's time, restore its summary+level, and drop the rewound-away tail.
    // If the target predates the (in-memory) log - e.g. after resume - we cold-reset
    // (no stale carryover). Turns are seconds apart, so the match is unambiguous.
    `if(__st.pendingRewindCut!=null){var __rt=__st.pendingRewindCut;__st.pendingRewindCut=void 0;` +
    `var __rms=typeof __rt==="number"?__rt:Date.parse(__rt),__ci=-1;` +
    `if(__rms===__rms&&Array.isArray(__st.log))for(var __i=__st.log.length-1;__i>=0;__i--){if(__st.log[__i]&&__st.log[__i].ts<=__rms){__ci=__i;break}}` +
    `if(__ci>=0){var __pe=__st.log[__ci];__st.summary=__pe.summary;__st.level=__pe.level;__st.log=__st.log.slice(0,__ci)}else{__st.summary=void 0;__st.level=void 0}` +
    `__st.prevUser=void 0;__st.prevAssistant=void 0;__st.pendingCompaction=void 0;` +
    `if(process.env.TWEAKCC_ROUTER_DEBUG)try{process.stderr.write("[tweakcc-router] rewind cut to "+__rt+" ("+(__ci>=0?"restored":"reset")+")\\n")}catch(__e){}}` +
    // On a real conversation compaction (captured by splice 4) the history was
    // replaced by CC's compaction summary - reset and reseed the TL;DR from it,
    // dropping the now-stale exchange + pin floor (same session, fresh context).
    `if(typeof __st.pendingCompaction==="string"){__st.summary=__st.pendingCompaction;__st.prevUser=void 0;__st.prevAssistant=void 0;__st.level=void 0;__st.pendingCompaction=void 0}` +
    // RECORD: snapshot the pre-turn state (timestamped) so a later rewind to this
    // point can restore it. Persisted in the sidecar (alongside summary/level), so a
    // resume reloads it and resume->rewind cuts precisely too. Bounded to the most
    // recent MAX_LOG_ENTRIES turns; rewinding past that cold-resets.
    `if(!Array.isArray(__st.log))__st.log=[];` +
    `__st.log.push({ts:Date.now(),summary:typeof __st.summary==="string"?__st.summary:"",level:__st.level});` +
    `if(__st.log.length>${MAX_LOG_ENTRIES})__st.log.splice(0,__st.log.length-${MAX_LOG_ENTRIES});` +
    // CONTEXT block: give the classifier memory of (a) the model it is calibrating
    // effort FOR and whether it changed mid-session, and (b) the level it itself
    // assigned last turn - so a continuing thread holds effort instead of being
    // re-judged cold each turn. Captured AFTER the compaction reseed so a fresh
    // post-compaction turn correctly reports "no previous level".
    `var __plv=__st.level,__pmod=__st.model;` +
    `var __mch=__pmod&&__model&&__pmod!==__model;` +
    `var __ctx="model in use: "+(__model||"unknown")+(__mch?" (switched from "+__pmod+" this turn)":"")+"\\nlevel you assigned last turn: "+(__plv!==void 0?__plv+" ("+(__labels[__plv]||"?")+")":"none yet - this is the first routed turn");` +
    // assemble the (bounded) router input - middle-truncated at the caps
    `var __nm=__tweakccRouterTrunc(__text,${messageCap});` +
    `var __pu=__tweakccRouterTrunc(__st.prevUser,${messageCap});` +
    `var __pa=__tweakccRouterTrunc(typeof __st.prevAssistant==="string"?__st.prevAssistant:"",${assistantCap});` +
    `var __input="<summary>\\n"+(__st.summary||"(none - first turn of the session)")+"\\n</summary>\\n<context>\\n"+__ctx+"\\n</context>\\n<recent_exchange>\\nuser: "+(__pu||"(none)")+"\\nassistant: "+(__pa||"(none)")+"\\n</recent_exchange>\\n<new_message>\\n"+__nm+"\\n</new_message>";` +
    // classify (fail OPEN)
    `var __generation=__st.generation,__res=null;try{__res=await __tweakccRouterClassifyLlm(__input,__max)}catch(__e){__res=null}` +
    `if(__tweakccRouterSyncSelection()!==__selected||__st.generation!==__generation)return;__st.routeAbort=null;` +
    `var __hi=__ef.indexOf("high");if(__hi<0)__hi=Math.min(2,__max);` +
    `var __lv,__sm=__st.summary;` +
    // Take the summary whenever present, independent of the level field, so the
    // rolling memory survives even a malformed level.
    `if(__res&&typeof __res.summary==="string"&&__res.summary)__sm=__res.summary;` +
    // Any integer level is used (clamped below - an out-of-range "very hard" maps
    // to the top tier rather than falling back). Only a failed call / non-integer
    // falls open: sticky last level, else HIGH (never silently low).
    `if(__res&&Number.isInteger(__res.level))__lv=__res.level;else __lv=(__st.level!==void 0?__st.level:__hi);` +
    // pin keeps a session monotonic (a large prior turn is judged from its
    // head+tail + the omitted-size marker per the prompt, not a mechanical floor)
    `if(__pin&&__st.level!==void 0&&__lv<__st.level)__lv=__st.level;` +
    `if(__lv<0)__lv=0;if(__lv>__max)__lv=__max;` +
    `__st.level=__lv;__st.effort=__ef[__lv];__st.summary=__sm;__st.prevUser=__text;__st.model=__model;` +
    `__tweakccRouterSave(__st);` +
    `if(process.env.TWEAKCC_ROUTER_DEBUG)try{process.stderr.write("[tweakcc-router] level="+__lv+" effort="+__st.effort+" chars="+__text.length+"\\n")}catch(__e){}` +
    `}catch(__e){}}`
  );
};

// ---------------------------------------------------------------------------
// Splice 1: wrap the effort resolver XQ + prepend the runtime helpers.
// ---------------------------------------------------------------------------
const wrapEffortResolver = (
  file: string,
  config: ComplexityRouterConfig,
  helpers: Pick<ClassifierHelpers, 'gB' | 'km'>,
  sidFn: string | null
): string | null => {
  // Resolver shapes, tried newest-first. The two in-line shapes expose the
  // same capture groups: 1=prefix (through `=ENV();`), 2=MODEL, 3=FALLBACK,
  // 4=ENV result, 5=combined effort var, 6=maxGuard, 7=xhighGuard. Both split
  // shapes carry their guards in a separate normalizer function, resolved below.
  //
  // Method 0 — CC >= 2.1.251: the resolver gained a third options arg
  // `{honorLaunchPin:PIN=!0}={}` and the launch-pin binding became
  // `PIN&&LAUNCH(MODEL)` instead of a bare `LAUNCH(MODEL)` call. Still a
  // split shape: guards live in the tail-called normalizer; the wrap still
  // rides right after `=ENV();`. Same capture groups as patternSplit.
  //   function NAME(MODEL,FALLBACK,{honorLaunchPin:PIN=!0}={}){if(!dI(MODEL))return;
  //     let A=PIN&&SOe(MODEL),B=LKe(MODEL),ENV=Sft();
  //     if(ENV===null&&!A)return;return NORM(ENV??(A?B:void 0)??FALLBACK??B,MODEL)}
  const patternHonorPin =
    /(function [$\w]+\(([$\w]+),([$\w]+),\{honorLaunchPin:[$\w]+=!0\}=\{\}\)\{if\(![$\w]+\(\2\)\)return;let [$\w]+=[$\w]+&&[$\w]+\(\2\),[$\w]+=[$\w]+\(\2\),([$\w]+)=[$\w]+\(\);)if\(\4===null&&![$\w]+\)return;return ([$\w]+)\(\4\?\?\([$\w]+\?[$\w]+:void 0\)\?\?\3\?\?[$\w]+,\2\)\}/;
  //
  // CC 2.1.222+ (lQ/s_u shape): the normalization + both support guards moved
  // OUT of the resolver into a shared normalizer, so the resolver body ends at
  // a single tail call. The wrap still rides right after `=ENV();`; only the
  // guard names have to be read out of the normalizer.
  //   function NAME(MODEL,FALLBACK){if(!dI(MODEL))return;let A=SOe(MODEL),B=LKe(MODEL),ENV=Sft();
  //     if(ENV===null&&!A)return;return NORM(ENV??(A?B:void 0)??FALLBACK??B,MODEL)}
  //   function NORM(V,MODEL){let S=V;if(typeof S==="string"&&rge(S))S=bOe(S,MODEL);
  //     if(S==="max"&&!yOe(MODEL))S="high";if(S==="xhigh"&&!DEe(MODEL))S="high";return S}
  const patternSplit =
    /(function [$\w]+\(([$\w]+),([$\w]+)\)\{if\(![$\w]+\(\2\)\)return;let [$\w]+=[$\w]+\(\2\),[$\w]+=[$\w]+\(\2\),([$\w]+)=[$\w]+\(\);)if\(\4===null&&![$\w]+\)return;return ([$\w]+)\(\4\?\?\([$\w]+\?[$\w]+:void 0\)\?\?\3\?\?[$\w]+,\2\)\}/;
  //
  // CC 2.1.199+ (iQ shape): the two support guards became ASSIGNMENTS
  // (S="high") instead of an early `return"high"`, a string-normalization line
  // was inserted before them, and the env-null branch changed to
  // `if(ENV===null&&!A)return;`. The wrap still rides right after `=ENV();`, so
  // only the anchor changes; the injection is identical.
  //   function NAME(MODEL,FALLBACK){if(!FR(MODEL))return;let A=nWe(MODEL),B=W4t(MODEL),ENV=tWe();
  //     if(ENV===null&&!A)return;let S=ENV??(A?B:void 0)??FALLBACK??B;
  //     if(typeof S==="string"&&Ude(S))S=UPe(S,MODEL);
  //     if(S==="max"&&!FPe(MODEL))S="high";if(S==="xhigh"&&!Hoe(MODEL))S="high";return S}
  const patternNew =
    /(function [$\w]+\(([$\w]+),([$\w]+)\)\{if\(![$\w]+\(\2\)\)return;let [$\w]+=[$\w]+\(\2\),[$\w]+=[$\w]+\(\2\),([$\w]+)=[$\w]+\(\);)if\(\4===null&&![$\w]+\)return;let ([$\w]+)=\4\?\?\([$\w]+\?[$\w]+:void 0\)\?\?\3\?\?[$\w]+;(?:if\(typeof \5==="string"&&[$\w]+\(\5\)\)\5=[$\w]+\(\5,\2\);)?if\(\5==="max"&&!([$\w]+)\(\2\)\)\5="high";if\(\5==="xhigh"&&!([$\w]+)\(\2\)\)\5="high";return \5\}/;
  // Legacy (<=2.1.19x, XQ shape): early `return"high"`, no normalization line.
  //   function NAME(MODEL,FALLBACK){if(!FR(MODEL))return;let A=fUe(MODEL),B=Tbn(MODEL),ENV=mUe();
  //     if(ENV===null)return A?B:void 0;let S=ENV??(A?B:void 0)??FALLBACK??B;
  //     if(S==="max"&&!dUe(MODEL))return"high";if(S==="xhigh"&&!GRe(MODEL))return"high";return S}
  const patternLegacy =
    /(function [$\w]+\(([$\w]+),([$\w]+)\)\{if\(![$\w]+\(\2\)\)return;let [$\w]+=[$\w]+\(\2\),[$\w]+=[$\w]+\(\2\),([$\w]+)=[$\w]+\(\);)if\(\4===null\)return [$\w]+\?[$\w]+:void 0;let ([$\w]+)=\4\?\?\([$\w]+\?[$\w]+:void 0\)\?\?\3\?\?[$\w]+;if\(\5==="max"&&!([$\w]+)\(\2\)\)return"high";if\(\5==="xhigh"&&!([$\w]+)\(\2\)\)return"high";return \5\}/;

  //
  // CC 2.1.267: the options arg gained a per-turn `turnEffort:TURN`, a fourth
  // binding records whether the model takes a numeric effort, and TURN outranks
  // both the launch pin and the persisted FALLBACK:
  //   function NAME(MODEL,FALLBACK,{honorLaunchPin:PIN=!0,turnEffort:TURN}={}){if(!$h(MODEL))return;
  //     let A=PIN&&y1(MODEL),B=D(MODEL),ENV=G0(),NUM=U(MODEL)!==null;
  //     if(ENV===null&&!A&&!NUM)return;let S=ENV??(ENV===null?B:void 0)??TURN??(A?B:void 0)??FALLBACK??B;
  //     if(typeof S==="number"&&NUM)S=_1(S);return NORM(S,MODEL)}
  // A per-turn effort is an explicit pick for that turn, so the router yields
  // to it the same way it yields to ENV. Captures: 1=prefix, 2=MODEL,
  // 3=FALLBACK, 4=TURN, 5=ENV, 6=NORM.
  const patternTurnEffort =
    /(function [$\w]+\(([$\w]+),([$\w]+),\{honorLaunchPin:[$\w]+=!0,turnEffort:([$\w]+)\}=\{\}\)\{if\(![$\w]+\(\2\)\)return;let [$\w]+=[$\w]+&&[$\w]+\(\2\),[$\w]+=[$\w]+\(\2\),([$\w]+)=[$\w]+\(\),[$\w]+=[$\w]+\(\2\)!==null;)if\(\5===null&&![$\w]+&&![$\w]+\)return;let ([$\w]+)=\5\?\?\(\5===null\?[$\w]+:void 0\)\?\?\4\?\?\([$\w]+\?[$\w]+:void 0\)\?\?\3\?\?[$\w]+;if\(typeof \6==="number"&&[$\w]+\)\6=[$\w]+\(\6\);return ([$\w]+)\(\6,\2\)\}/;
  //
  // CC 2.1.269: the options arg gained `hookEffortValue:HOOK`. NUM is bound
  // first; a defined HOOK short-circuits (numeric HOOK is converted, then
  // NORM) before the ENV/TURN/FALLBACK chain. The wrap still rides right
  // after `=ENV();`, so a hook-set effort never reaches the router — the
  // early-return is the yield. Same capture groups as patternTurnEffort.
  //   function NAME(MODEL,FALLBACK,{honorLaunchPin:PIN=!0,turnEffort:TURN,hookEffortValue:HOOK}={}){
  //     if(!SUPPORT(MODEL))return;let NUM=NUMERIC(MODEL)!==null;
  //     if(HOOK!==void 0){let V=typeof HOOK==="number"&&NUM?CONVERT(HOOK):HOOK;return NORM(V,MODEL)}
  //     let A=PIN&&LAUNCH(MODEL),B=DEFAULT(MODEL),ENV=ENVFN();
  //     if(ENV===null&&!A&&!NUM)return;let S=ENV??(ENV===null?B:void 0)??TURN??(A?B:void 0)??FALLBACK??B;
  //     if(typeof S==="number"&&NUM)S=CONVERT(S);return NORM(S,MODEL)}
  const patternHookEffort =
    /(function [$\w]+\(([$\w]+),([$\w]+),\{honorLaunchPin:[$\w]+=!0,turnEffort:([$\w]+),hookEffortValue:[$\w]+\}=\{\}\)\{if\(![$\w]+\(\2\)\)return;let [$\w]+=[$\w]+\(\2\)!==null;if\([$\w]+!==void 0\)\{let [$\w]+=typeof [$\w]+==="number"&&[$\w]+\?[$\w]+\([$\w]+\):[$\w]+;return [$\w]+\([$\w]+,\2\)\}let [$\w]+=[$\w]+&&[$\w]+\(\2\),[$\w]+=[$\w]+\(\2\),([$\w]+)=[$\w]+\(\);)if\(\5===null&&![$\w]+&&![$\w]+\)return;let ([$\w]+)=\5\?\?\(\5===null\?[$\w]+:void 0\)\?\?\4\?\?\([$\w]+\?[$\w]+:void 0\)\?\?\3\?\?[$\w]+;if\(typeof \6==="number"&&[$\w]+\)\6=[$\w]+\(\6\);return ([$\w]+)\(\6,\2\)\}/;
  //
  // CC 2.1.280: the launch pin left the resolver entirely — `honorLaunchPin` is
  // 0 occurrences in the bundle — so the options arg is `{turnEffort:TURN,
  // hookEffortValue:HOOK}` and the `(PIN?DEFAULT:void 0)` term is gone from the
  // chain. The per-model DEFAULT is now bound AFTER the env check rather than
  // beside it. The wrap still rides right after `=ENV();`, and the inject never
  // referenced the pin, so only the anchor moves. Same capture groups as
  // patternTurnEffort.
  //   function NAME(MODEL,FALLBACK,{turnEffort:TURN,hookEffortValue:HOOK}={}){
  //     if(!SUPPORT(MODEL))return;let NUM=NUMERIC(MODEL)!==null;
  //     if(HOOK!==void 0){let V=typeof HOOK==="number"&&NUM?CONVERT(HOOK):HOOK;return NORM(V,MODEL)}
  //     let ENV=ENVFN();if(ENV===null&&!NUM)return;
  //     let DEF=DEFAULT(MODEL),S=ENV??(ENV===null?DEF:void 0)??TURN??FALLBACK??DEF;
  //     if(typeof S==="number"&&NUM)S=CONVERT(S);return NORM(S,MODEL)}
  const patternNoLaunchPin =
    /(function [$\w]+\(([$\w]+),([$\w]+),\{turnEffort:([$\w]+),hookEffortValue:[$\w]+\}=\{\}\)\{if\(![$\w]+\(\2\)\)return;let [$\w]+=[$\w]+\(\2\)!==null;if\([$\w]+!==void 0\)\{let [$\w]+=typeof [$\w]+==="number"&&[$\w]+\?[$\w]+\([$\w]+\):[$\w]+;return [$\w]+\([$\w]+,\2\)\}let ([$\w]+)=[$\w]+\(\);)if\(\5===null&&![$\w]+\)return;let [$\w]+=[$\w]+\(\2\),([$\w]+)=\5\?\?\(\5===null\?[$\w]+:void 0\)\?\?\4\?\?\3\?\?[$\w]+;if\(typeof \6==="number"&&[$\w]+\)\6=[$\w]+\(\6\);return ([$\w]+)\(\6,\2\)\}/;
  //
  // CC 2.1.288: the options arg gained `carriedEffort:CARRY=CARRIED(MODEL)`,
  // threaded into the per-model DEFAULT lookup as its second arg (it ranks
  // below the feature-flag defaults, above the model's static default). The
  // chain order is unchanged and the wrap still rides right after `=ENV();`,
  // so only the anchor moves. Same capture groups as patternTurnEffort.
  //   function NAME(MODEL,FALLBACK,{turnEffort:TURN,hookEffortValue:HOOK,carriedEffort:CARRY=k(MODEL)}={}){
  //     if(!SUPPORT(MODEL))return;let NUM=NUMERIC(MODEL)!==null;
  //     if(HOOK!==void 0){let V=typeof HOOK==="number"&&NUM?CONVERT(HOOK):HOOK;return NORM(V,MODEL)}
  //     let ENV=ENVFN();if(ENV===null&&!NUM)return;
  //     let DEF=DEFAULT(MODEL,CARRY),S=ENV??(ENV===null?DEF:void 0)??TURN??FALLBACK??DEF;
  //     if(typeof S==="number"&&NUM)S=CONVERT(S);return NORM(S,MODEL)}
  const patternCarriedEffort =
    /(function [$\w]+\(([$\w]+),([$\w]+),\{turnEffort:([$\w]+),hookEffortValue:[$\w]+,carriedEffort:[$\w]+=[$\w]+\(\2\)\}=\{\}\)\{if\(![$\w]+\(\2\)\)return;let [$\w]+=[$\w]+\(\2\)!==null;if\([$\w]+!==void 0\)\{let [$\w]+=typeof [$\w]+==="number"&&[$\w]+\?[$\w]+\([$\w]+\):[$\w]+;return [$\w]+\([$\w]+,\2\)\}let ([$\w]+)=[$\w]+\(\);)if\(\5===null&&![$\w]+\)return;let [$\w]+=[$\w]+\(\2,[$\w]+\),([$\w]+)=\5\?\?\(\5===null\?[$\w]+:void 0\)\?\?\4\?\?\3\?\?[$\w]+;if\(typeof \6==="number"&&[$\w]+\)\6=[$\w]+\(\6\);return ([$\w]+)\(\6,\2\)\}/;
  //
  // CC 2.1.325: the resolver accepts a model object as well as a name, so it
  // binds the name first (`MID=NAME_OF(MODEL)`) and every lookup, the DEFAULT
  // and NORM take MID. The carried-effort default reads NAME_OF(MODEL) too.
  // The bound name is in scope where the wrap rides, so it stands in for
  // MODEL. Captures: 1=prefix, 2=MODEL, 3=FALLBACK, 4=TURN, 5=MID, 6=ENV,
  // 7=S, 8=NORM; remapped below to patternTurnEffort's groups with MID as 2.
  //   function NAME(MODEL,FALLBACK,{turnEffort:TURN,hookEffortValue:HOOK,carriedEffort:CARRY=k(NAME_OF(MODEL))}={}){
  //     if(!SUPPORT(MODEL))return;let MID=NAME_OF(MODEL),NUM=NUMERIC(MID)!==null;
  //     if(HOOK!==void 0){let V=typeof HOOK==="number"&&NUM?CONVERT(HOOK):HOOK;return NORM(V,MID)}
  //     let ENV=ENVFN();if(ENV===null&&!NUM)return;
  //     let DEF=DEFAULT(MID,CARRY),S=ENV??(ENV===null?DEF:void 0)??TURN??FALLBACK??DEF;
  //     if(typeof S==="number"&&NUM)S=CONVERT(S);return NORM(S,MID)}
  const patternModelId =
    /(function [$\w]+\(([$\w]+),([$\w]+),\{turnEffort:([$\w]+),hookEffortValue:[$\w]+,carriedEffort:[$\w]+=[$\w]+\([$\w]+\(\2\)\)\}=\{\}\)\{if\(![$\w]+\(\2\)\)return;let ([$\w]+)=[$\w]+\(\2\),[$\w]+=[$\w]+\(\5\)!==null;if\([$\w]+!==void 0\)\{let [$\w]+=typeof [$\w]+==="number"&&[$\w]+\?[$\w]+\([$\w]+\):[$\w]+;return [$\w]+\([$\w]+,\5\)\}let ([$\w]+)=[$\w]+\(\);)if\(\6===null&&![$\w]+\)return;let [$\w]+=[$\w]+\(\5,[$\w]+\),([$\w]+)=\6\?\?\(\6===null\?[$\w]+:void 0\)\?\?\4\?\?\3\?\?[$\w]+;if\(typeof \7==="number"&&[$\w]+\)\7=[$\w]+\(\7\);return ([$\w]+)\(\7,\5\)\}/;
  //
  // CC 2.1.330: a forced-effort gate returns NORM("medium",MID) before ENV is
  // read, ENV gained a per-run override (`OVERRIDE()?.effort??ENVFN()`) that
  // the router must yield to like ENV, and DEFAULT takes MODEL instead of MID.
  // The wrap still rides right after the ENV binding. Same captures as
  // patternModelId.
  //   function NAME(MODEL,FALLBACK,{turnEffort:TURN,hookEffortValue:HOOK,carriedEffort:CARRY=k(NAME_OF(MODEL))}={}){
  //     if(!SUPPORT(MODEL))return;let MID=NAME_OF(MODEL),NUM=NUMERIC(MID)!==null;
  //     if(HOOK!==void 0){let V=typeof HOOK==="number"&&NUM?CONVERT(HOOK):HOOK;return NORM(V,MID)}
  //     if(FORCED(MID))return NORM("medium",MID);let ENV=OVERRIDE()?.effort??ENVFN();if(ENV===null&&!NUM)return;
  //     let DEF=DEFAULT(MODEL,CARRY),S=ENV??(ENV===null?DEF:void 0)??TURN??FALLBACK??DEF;
  //     if(typeof S==="number"&&NUM)S=CONVERT(S);return NORM(S,MID)}
  const patternForcedEffort =
    /(function [$\w]+\(([$\w]+),([$\w]+),\{turnEffort:([$\w]+),hookEffortValue:[$\w]+,carriedEffort:[$\w]+=[$\w]+\([$\w]+\(\2\)\)\}=\{\}\)\{if\(![$\w]+\(\2\)\)return;let ([$\w]+)=[$\w]+\(\2\),[$\w]+=[$\w]+\(\5\)!==null;if\([$\w]+!==void 0\)\{let [$\w]+=typeof [$\w]+==="number"&&[$\w]+\?[$\w]+\([$\w]+\):[$\w]+;return [$\w]+\([$\w]+,\5\)\}(?:if\([$\w]+\(\5\)\)return [$\w]+\("[a-z]+",\5\);)?let ([$\w]+)=[$\w]+\(\)\?\.effort\?\?[$\w]+\(\);)if\(\6===null&&![$\w]+\)return;let [$\w]+=[$\w]+\((?:\2|\5),[$\w]+\),([$\w]+)=\6\?\?\(\6===null\?[$\w]+:void 0\)\?\?\4\?\?\3\?\?[$\w]+;if\(typeof \7==="number"&&[$\w]+\)\7=[$\w]+\(\7\);return ([$\w]+)\(\7,\5\)\}/;
  const patternLockedEffort =
    /(function [$\w]+\(([$\w]+),([$\w]+),\{turnEffort:([$\w]+),hookEffortValue:[$\w]+,carriedEffort:[$\w]+=[$\w]+\([$\w]+\(\2\)\)\}=\{\}\)\{if\(![$\w]+\(\2\)\)return;let ([$\w]+)=[$\w]+\(\2\),[$\w]+=[$\w]+\(\5\)!==null;if\([$\w]+!==void 0\)\{let [$\w]+=typeof [$\w]+==="number"&&[$\w]+\?[$\w]+\([$\w]+\):[$\w]+;return [$\w]+\([$\w]+,\5\)\}let ([$\w]+)=[$\w]+\(\5\);if\(\6!==void 0\)return ([$\w]+)\(\6,\5\);let ([$\w]+)=[$\w]+\(\)\?\.effort\?\?[$\w]+\(\);)if\(\8===null&&![$\w]+\)return;let [$\w]+=[$\w]+\((?:\2|\5),[$\w]+\),([$\w]+)=\8\?\?\(\8===null\?[$\w]+:void 0\)\?\?\4\?\?\3\?\?[$\w]+;if\(typeof \9==="number"&&[$\w]+\)\9=[$\w]+\(\9\);return \7\(\9,\5\)\}/;
  const remap = (found: RegExpMatchArray, groups: number[]) =>
    Object.assign(
      groups.map(group => found[group]),
      { index: found.index, input: found.input }
    );
  const lockedMatch = file.match(patternLockedEffort);
  const modelIdMatch = lockedMatch
    ? null
    : file.match(patternForcedEffort) || file.match(patternModelId);
  const modelIdRemapped = lockedMatch
    ? remap(lockedMatch, [0, 1, 5, 3, 4, 8, 9, 7])
    : modelIdMatch
      ? remap(modelIdMatch, [0, 1, 5, 3, 4, 6, 7, 8])
      : null;
  const turnMatch =
    modelIdRemapped ||
    file.match(patternCarriedEffort) ||
    file.match(patternNoLaunchPin) ||
    file.match(patternHookEffort) ||
    file.match(patternTurnEffort);

  const splitMatch = turnMatch
    ? null
    : file.match(patternHonorPin) || file.match(patternSplit);
  const match =
    turnMatch ||
    splitMatch ||
    file.match(patternNew) ||
    file.match(patternLegacy);
  if (!match || match.index === undefined) {
    if (!file.includes('CLAUDE_CODE_EFFORT_LEVEL')) {
      debug(
        'patch: complexityRouter: effort resolver absent in this CC build - no-op'
      );
      return file;
    }
    console.error(
      'patch: complexityRouter: failed to find effort resolver (XQ shape)'
    );
    return null;
  }

  const prefix = match[1];
  const model = match[2];
  const fallback = match[3];
  const turn = turnMatch ? turnMatch[4] : null;
  const env = turnMatch ? turnMatch[5] : match[4];
  let maxGuard = match[6];
  let xhighGuard = match[7];

  // Split shapes: the guards live in the normalizer the resolver tail-calls.
  const normName = turnMatch ? turnMatch[7] : splitMatch?.[5];
  if (normName) {
    const norm = normName.replace(/[$]/g, '\\$');
    const normPattern = new RegExp(
      `function ${norm}\\(([$\\w]+),([$\\w]+)\\)\\{let ([$\\w]+)=\\1;` +
        `(?:if\\(typeof \\3==="string"&&[$\\w]+\\(\\3\\)\\)\\3=[$\\w]+\\(\\3,\\2\\);)?` +
        `if\\(\\3==="max"&&!([$\\w]+)\\(\\2\\)\\)\\3="high";` +
        `if\\(\\3==="xhigh"&&!([$\\w]+)\\(\\2\\)\\)\\3="high";return \\3\\}`
    );
    const normMatch = file.match(normPattern);
    if (!normMatch) {
      console.error(
        'patch: complexityRouter: failed to find effort normalizer (support guards)'
      );
      return null;
    }
    maxGuard = normMatch[4];
    xhighGuard = normMatch[5];
  }

  // Apply the router's effort, overriding the persisted baseline (settings.effortLevel
  // / per-model default arrive as the app-state FALLBACK) but yielding to a pin:
  //   - ENV (CLAUDE_CODE_EFFORT_LEVEL set) -> always defer.
  //   - in-session /effort: the FALLBACK diverging from the launch baseline we
  //     capture on first resolve. Equal-to-baseline (or unset) -> router drives.
  // Support guards re-applied so an unsupported level still downgrades to "high".
  const inject =
    `var __request=arguments[3];if(!__request||(!__request.agentId&&(__request.querySource?.startsWith("repl_main_thread")||__request.querySource==="sdk"))){` +
    `var __selected=__tweakccRouterSyncSelection();` +
    `var __st=__tweakccRouterState();` +
    `if(__selected===${model}&&__st.baseline===void 0)__st.baseline=(${fallback}==null?null:${fallback});` +
    `let __twkRE=__selected===${model}?__st.effort:void 0;` +
    `if(__twkRE&&${env}==null${turn ? `&&${turn}==null` : ''}&&(${fallback}==null||${fallback}===__st.baseline)){` +
    `if(__twkRE==="max"&&!${maxGuard}(${model}))__twkRE="high";` +
    `if(__twkRE==="xhigh"&&!${xhighGuard}(${model}))__twkRE="high";` +
    `globalThis.__tweakccRouterResolution={effort:__twkRE};return __twkRE}}`;

  // Resolve the require fn name for THIS build: Bun exposes `require` directly,
  // but esbuild (NPM installs) routes it through a createRequire-derived var, so
  // bare require() is undefined there - the sidecar fs/path/os calls would throw.
  let runtime = (config.provider === 'jev' ? buildHybridRuntime : buildRuntime)(
    config,
    helpers,
    sidFn,
    isSplitRouterBundle(file)
      ? 'process.getBuiltinModule'
      : getRequireFuncName(file)
  );
  if (isSplitRouterBundle(file) && config.provider !== 'jev') {
    runtime +=
      'globalThis.__tweakccRouterState=__tweakccRouterState;globalThis.__tweakccRouterClassify=__tweakccRouterClassify;';
  }
  const replacement = runtime + prefix + inject + match[0].slice(prefix.length);

  const start = match.index;
  const end = start + match[0].length;
  const newFile = file.slice(0, start) + replacement + file.slice(end);
  showDiff(file, newFile, replacement, start, end);
  return newFile;
};

// ---------------------------------------------------------------------------
// Splice 2: call the classify hook from the submit handler.
// ---------------------------------------------------------------------------
const injectSubmitHook = (file: string, hybrid: boolean): string | null => {
  // if(E===null&&t!=="prompt")throw Error(`Mode: ${t} requires a string input.`);
  // Captures: 1=text var (E), 2=mode var (t).
  const pattern =
    /if\(([$\w]+)===null&&([$\w]+)!=="prompt"\)throw Error\(`Mode: \$\{\2\} requires a string input\.`\);/;
  const match = file.match(pattern);
  if (!match || match.index === undefined) {
    if (!file.includes('requires a string input.')) {
      debug(
        'patch: complexityRouter: submit handler absent in this CC build - no-op'
      );
      return file;
    }
    console.error(
      'patch: complexityRouter: failed to find submit handler throw-guard'
    );
    return null;
  }

  const textVar = match[1];
  const modeVar = match[2];
  // Capture the in-use model id from the enclosing query fn's `<r>.options
  // .mainLoopModel` (assigned just above the throw, e.g. `k=Sg(r.options
  // .mainLoopModel)`), so the classifier knows what it is calibrating effort for.
  // Scan backward from the throw and take the NEAREST occurrence (the receiver in
  // scope at the throw), not the first - robust to an unrelated earlier match if a
  // future build reshapes the surrounding code. Optional: absent -> "unknown".
  const before = file.slice(Math.max(0, match.index - 4000), match.index);
  const modelMatches = [
    ...before.matchAll(/([$\w]+)\.options\.mainLoopModel/g),
  ];
  const last = modelMatches[modelMatches.length - 1];
  const modelExpr = last ? `${last[1]}.options.mainLoopModel` : 'void 0';
  const historyExpr = last ? `${last[1]}.messages` : 'void 0';
  const sessionExpr = last ? `${last[1]}.session?.id` : 'void 0';
  const target = isSplitRouterBundle(file)
    ? `globalThis.${ROUTER_MARKER}`
    : ROUTER_MARKER;
  const argumentsExpr = `${textVar},${modeVar},${modelExpr}${hybrid ? `,${historyExpr},${sessionExpr}` : ''}`;
  const invocation = `await ${target}(${argumentsExpr});`;
  const call = hybrid
    ? `try{${last ? `if(!${last[1]}.agentId)` : ''}{${last ? `${last[1]}.__tweakccRouterTurn=` : ''}${invocation}}}catch(__tweakccRouterError){}`
    : invocation;

  const insertAt = match.index + match[0].length;
  const newFile = file.slice(0, insertAt) + call + file.slice(insertAt);
  showDiff(file, newFile, call, insertAt, insertAt);
  return newFile;
};

// ---------------------------------------------------------------------------
// Splice 3 (optional): capture the previous assistant reply text for the next
// turn's summary, at CC's tool-use-summary site where the last assistant text is
// already extracted:
//   let Et=Te.at(-1),Ze;if(Et){let Un=Et.message.content.filter((Tt)=>Tt.type==="text");
//     if(Un.length>0){let Tt=Un.at(-1);if(Tt&&"text"in Tt)Ze=Tt.text}}
// We stash that text (group 3) onto the router global. Gated on
// emitToolUseSummaries && toolUses>0, so it fires on tool-using turns (the
// majority); a pure-text turn just leaves the prior captured text in place.
// ---------------------------------------------------------------------------
const injectPrevAssistantCapture = (file: string): string => {
  if (file.includes('function __tweakccRouterObserve(')) {
    const round =
      /let [$\w]+;if\(([$\w]+)\.gates\.emitToolUseSummaries&&[$\w]+\.length>0&&!([$\w]+)\.abortController\.signal\.aborted&&!\2\.agentId\)\{let [$\w]+=([$\w]+)\.at\(-1\)/;
    const match = file.match(round);
    if (match?.index !== undefined) {
      const tail = file.slice(match.index, match.index + 2000);
      const results = tail.match(
        /([$\w]+)\.find\(\([$\w]+\)=>[$\w]+\.type==="user"&&Array\.isArray/
      );
      const target = isSplitRouterBundle(file)
        ? 'globalThis.__tweakccRouterObserve'
        : '__tweakccRouterObserve';
      const capture = `try{if(!${match[2]}.agentId)${target}(${match[3]}${results ? `.concat(${results[1]})` : ''},${match[2]}.session?.id,${match[2]}.__tweakccRouterTurn);}catch(__tweakccRouterError){}`;
      return file.slice(0, match.index) + capture + file.slice(match.index);
    }
    debug(
      'patch: complexityRouter: round capture absent - transcript refresh occurs at submit'
    );
    return file;
  }
  const pattern =
    /([$\w]+)=([$\w]+)\.at\(-1\),([$\w]+);if\(\1\)\{let ([$\w]+)=\1\.message\.content\.filter\(\(([$\w]+)\)=>\5\.type==="text"\);if\(\4\.length>0\)\{let ([$\w]+)=\4\.at\(-1\);if\(\6&&"text"in \6\)\3=\6\.text\}\}/;
  const match = file.match(pattern);
  if (!match || match.index === undefined) {
    debug(
      'patch: complexityRouter: prev-assistant capture site absent - router runs without prior-assistant context'
    );
    return file;
  }
  const textVar = match[3];
  const capture = `try{var __twr=globalThis.__tweakccRouter;if(__twr&&globalThis.__tweakccRouterSyncSelection?.())__twr.prevAssistant=${textVar}}catch(__e){}`;
  const insertAt = match.index + match[0].length;
  const newFile = file.slice(0, insertAt) + capture + file.slice(insertAt);
  showDiff(file, newFile, capture, insertAt, insertAt);
  return newFile;
};

// ---------------------------------------------------------------------------
// Splice 4 (optional): capture CC's conversation-compaction summary. The
// compaction routine returns {ok:!0,summaryText:<text>,...,messages:[<one
// isCompactSummary message>]} - it replaces the history in the SAME session. We
// stash summaryText onto the router global (via the comma operator, so the
// returned object is untouched); the next routed turn resets the rolling summary
// and reseeds its TL;DR from it. Absent anchor only costs the reseed.
// ---------------------------------------------------------------------------
const injectCompactionCapture = (file: string): string => {
  const pattern = /return\{ok:!0,summaryText:([$\w]+),/;
  const match = file.match(pattern);
  if (!match || match.index === undefined) {
    debug(
      'patch: complexityRouter: compaction summary site absent - no compaction reseed'
    );
    return file;
  }
  const sumVar = match[1];
  const replacement = `return globalThis.__tweakccRouter&&((typeof globalThis.__tweakccRouterInvalidate==="function"&&globalThis.__tweakccRouterInvalidate(globalThis.__tweakccRouter),globalThis.__tweakccRouter.pendingCompaction=${sumVar})),{ok:!0,summaryText:${sumVar},`;
  const start = match.index;
  const end = start + match[0].length;
  const newFile = file.slice(0, start) + replacement + file.slice(end);
  showDiff(file, newFile, replacement, start, end);
  return newFile;
};

// ---------------------------------------------------------------------------
// Splice 5 (optional): capture the rewind TARGET's timestamp. CC's rewind dialog
// wires "Restore conversation" to `onRestoreMessage:(m)=>X(m,"message_selector")`
// where m is the message rewound TO. We tag the router global with m.timestamp
// (comma operator, return value untouched) so the next routed turn cuts its
// snapshot log back to that point. Timestamp is the only stable link: the restore
// forks with new uuids and m exposes no parentUuid. "Summarize from here/up to
// here" rewinds go through the compaction summaryText path instead (splice 4).
// Absent anchor only costs the cut on the plain-restore path.
// ---------------------------------------------------------------------------
const injectRestoreReset = (file: string): string => {
  const pattern =
    /onRestoreMessage:\(([$\w]+)\)=>([$\w]+(?:\.[$\w]+)?)\(\1,"message_selector"\)/;
  const match = file.match(pattern);
  if (!match || match.index === undefined) {
    debug(
      'patch: complexityRouter: restore-conversation site absent - no rewind cut'
    );
    return file;
  }
  const param = match[1];
  const fn = match[2];
  // Capture the rewound-TO message's timestamp - the only stable link across the
  // fork (it has no exposed parentUuid, and its own uuid is in the new fork space).
  const replacement = `onRestoreMessage:(${param})=>(globalThis.__tweakccRouter&&((typeof globalThis.__tweakccRouterInvalidate==="function"&&globalThis.__tweakccRouterInvalidate(globalThis.__tweakccRouter),globalThis.__tweakccRouter.pendingRewindCut=${param}&&${param}.timestamp)),${fn}(${param},"message_selector"))`;
  const start = match.index;
  const end = start + match[0].length;
  const newFile = file.slice(0, start) + replacement + file.slice(end);
  showDiff(file, newFile, replacement, start, end);
  return newFile;
};

// Locate CC's gB structured side-call helper (a one-shot, Haiku-pinned,
// json-schema side-call) and the km agent-context builder. gB has a near-twin
// `Vpt` with an identical destructure signature, so we anchor on the segment
// unique to gB: it pins `model:<fn>(),enablePromptCaching:` (Vpt has no `model:`).
// km is `function NAME(){return{agentType:"main",agentId:<fn>()}}`.
const findClassifierHelpers = (file: string): ClassifierHelpers | null => {
  const km = file.match(
    /function ([$\w]+)\(\)\{return\{agentType:"main",agentId:[$\w]+\(\)\}\}/
  );
  if (!km) return null;
  // Method 1 (2.1.285+): gB is a thin wrapper that resolves the small-fast
  // model itself (`let n=fn(fn2()),...`) and forwards the whole options object
  // plus model/fallback to the inner side-call: `return await Inner(e,g[h],g[h+1])`.
  const gbNew = file.match(
    /async function ([$\w]+)\(([$\w]+)\)\{(let ([$\w]+)=)([$\w]+\([$\w]+\(\)\)),[\s\S]{0,600}?return await [$\w]+\(\2,[$\w]+\[[$\w]+\],[$\w]+\[[$\w]+\+1\]\)/
  );
  if (gbNew) {
    const [full, name, param, letPrefix, , modelExpr] = gbNew;
    const head = `async function ${name}(${param}){${letPrefix}${modelExpr},`;
    return {
      gB: name,
      km: km[1],
      gBIndex: gbNew.index,
      kmIndex: km.index,
      gBSource: full,
      gBOptions: `${param}.options`,
      gBPatched:
        `async function ${name}(${param}){${letPrefix}${param}.options.querySource==="route_complexity"?"claude-haiku-4-5":${modelExpr},` +
        full.slice(head.length),
    };
  }
  // Method 2: gB itself pins `model:<fn>(),enablePromptCaching:`.
  const gb = file.match(
    /async function ([$\w]+)\(\{systemPrompt:[$\w]+=[$\w]+\(\[\]\),userPrompt:[$\w]+,outputFormat:[$\w]+,signal:[$\w]+,options:([$\w]+)\}\)\{return\(await [$\w]+\([\s\S]{0,500}?,model:[$\w]+\(\),enablePromptCaching:/
  );
  if (gb)
    return {
      gB: gb[1],
      km: km[1],
      gBIndex: gb.index,
      kmIndex: km.index,
      gBSource: gb[0],
      gBOptions: gb[2],
      gBPatched: gb[0].replace(
        /model:([$\w]+)\(\),enablePromptCaching:$/,
        `model:${gb[2]}.querySource==="route_complexity"?"claude-haiku-4-5":$1(),enablePromptCaching:`
      ),
    };
  return null;
};

// Locate CC's global session-id accessor for the sidecar key:
// `getSessionId(){return X()}` -> X is a module-scope fn returning the id.
// Optional - if absent, persistence is disabled (router stays in-memory).
const findSessionIdFn = (file: string): string | null => {
  const m = file.match(/getSessionId\(\)\{return ([$\w]+)\(\)\}/);
  return m ? m[1] : null;
};

export const writeComplexityRouter = (
  oldFile: string,
  config: ComplexityRouterConfig
): string | null => {
  // Idempotency: already patched.
  if (oldFile.includes(ROUTER_MARKER)) {
    debug('patch: complexityRouter: already patched - skipping');
    return oldFile;
  }

  // Both providers use the Haiku helper for conversation context. If it cannot
  // be found in this build, leave the router inactive.
  const helpers = findClassifierHelpers(oldFile);
  if (!helpers) {
    console.warn(
      'patch: complexityRouter: gB/km side-call helpers not found in this CC ' +
        'build - cannot maintain routing context; skipping the router'
    );
    return oldFile;
  }

  const sidFn = findSessionIdFn(oldFile);
  if (!sidFn) {
    debug(
      'patch: complexityRouter: session-id accessor not found - cross-session ' +
        'summary persistence disabled (in-memory only)'
    );
  }

  const bound = bindRouterModules(oldFile, helpers);
  if (!bound) return null;
  bound.file = bound.file.replace(helpers.gBSource, () => helpers.gBPatched);
  const afterResolver = wrapEffortResolver(
    bound.file,
    config,
    bound.helpers,
    sidFn
  );
  if (afterResolver === null) return null;
  // Graceful no-op (resolver absent) returns the file unchanged: nothing to hook.
  if (afterResolver === bound.file) return oldFile;

  const afterHook = injectSubmitHook(afterResolver, config.provider === 'jev');
  if (afterHook === null) return null;
  // All-or-nothing: if the submit handler is absent, don't ship the resolver wrap
  // + runtime with nothing to populate the global (a permanently inert wrap plus
  // dead code). Revert the whole patch instead.
  if (afterHook === afterResolver) {
    debug(
      'patch: complexityRouter: submit handler absent - reverting the resolver ' +
        'wrap too (all-or-nothing no-op)'
    );
    return oldFile;
  }

  // Splices 3, 4, 5 are optional: a missing capture site only costs prior-assistant
  // context / compaction reseed / rewind reset, so never fail the patch on them.
  const afterCapture = injectPrevAssistantCapture(afterHook);
  return writeComplexityRouterTurnStatus(
    injectRestoreReset(
      config.provider === 'jev'
        ? afterCapture
        : injectCompactionCapture(afterCapture)
    )
  );
};
