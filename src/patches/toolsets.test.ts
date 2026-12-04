import { describe, it, expect, vi } from 'vitest';
import {
  writeToolsetFieldToAppState,
  getToolsetFallbackExpression,
  getAppStateSelectorAndUseState,
  writeToolFetchingUseMemo,
  writeComputeToolsFilter,
  writePrintToolsFilter,
  findSelectComponentName,
  findModeChange,
  writeModeChangeUpdateToolset,
  appendToolsetToModeDisplay,
  appendToolsetToShortcutsDisplay,
  findToolChangeComponentScope,
  matchDelimiter,
  findStatusLineComponent,
  insertShiftTabAppStateVar,
} from './toolsets';
import type { Toolset } from '../types';

// ----------------------------------------------------------------------------
// Shared synthetic app-state fixture.
//
// Several sub-patches call getAppStateSelectorAndUseState(). The CC >=2.1.83
// shape it discovers is:
//   function SETSTATE(){return STORE().setState}
//   function SELECTOR(A){...STORE()...useSyncExternalStore(...)}
//   SELECTOR(...thinkingEnabled...)   // verification anchor
// The '$'-bearing store name ($St) exercises the patch's regex-escaping of '$'.
// ----------------------------------------------------------------------------
const APP_STATE =
  'function iA(){return $St().setState}' +
  'function D8(A){let q=$St(),r=Pc.useSyncExternalStore(a,b);return r}' +
  'D8(z).thinkingEnabled;';

const silenceErr = () =>
  vi.spyOn(console, 'error').mockImplementation(() => {});

const TS: Toolset[] = [
  { name: 'readonly', allowedTools: ['Read', 'Grep'] },
  { name: 'all', allowedTools: '*' },
];

// The mode-aware toolset-fallback expression injected in place of the old
// `state.toolset ?? default`, with no acceptEdits/planMode bindings configured
// (so every mode falls back to the default, overridable via TWEAKCC_TOOLSET_*).
const fallbackFor = (s: string, def: string | null): string => {
  const dv = `(process.env.TWEAKCC_TOOLSET_DEFAULT||${
    def ? JSON.stringify(def) : 'undefined'
  })`;
  return `${s}.toolPermissionContext?.mode!=="plan"&&${s}.toolsetAutoMode==="plan"?${dv}:(${s}.toolset??(${s}.toolPermissionContext?.mode==="plan"?(process.env.TWEAKCC_TOOLSET_PLAN||${dv}):(${s}.toolPermissionContext?.mode==="acceptEdits"?(process.env.TWEAKCC_TOOLSET_ALLOW_EDITS||${dv}):(${s}.toolPermissionContext?.mode==="auto"?(process.env.TWEAKCC_TOOLSET_AUTO||${dv}):${dv}))))`;
};

describe('getAppStateSelectorAndUseState', () => {
  it('finds the selector + setState fns in the CC >=2.1.336 let-bound selector store', () => {
    const mod =
      'var Yj=pn(null);function nr(){return Se(Yj)??o()}' +
      'function o(){throw ReferenceError("useAppState/useSetAppState cannot be called outside of an <AppStateProvider />")}' +
      'function Z(e){let t=w6i(Yj,e,o);return t}' +
      'function Rr(){return nr().setState}' +
      'function ia(e){return w6i(Yj,e)}';
    expect(getAppStateSelectorAndUseState(mod)).toEqual({
      appStateUseSelectorFn: 'Z',
      appStateSetState: 'Rr',
      selectorIndex: mod.indexOf('function Z('),
      setStateIndex: mod.indexOf('function Rr('),
    });
  });

  it('finds the selector + setState fns in the CC >=2.1.334 thrower-passing store', () => {
    const mod =
      'var qN=un(null);function Jo(){return ye(qN)??o()}' +
      'function o(){throw ReferenceError("useAppState/useSetAppState cannot be called outside of an <AppStateProvider />")}' +
      'function Z(e){return tPi(qN,e,o)}' +
      'function Er(){return Jo().setState}' +
      'function ma(e){return tPi(qN,e)}';
    const info = getAppStateSelectorAndUseState(mod);
    expect(info).toEqual({
      appStateUseSelectorFn: 'Z',
      appStateSetState: 'Er',
      selectorIndex: mod.indexOf('function Z('),
      setStateIndex: mod.indexOf('function Er('),
    });
  });

  it('finds the selector + setState fns in the CC >=2.1.251 helper-delegating store', () => {
    const mod =
      'function e(){let t=We(MP);if(!t)throw ReferenceError("useAppState/useSetAppState cannot be called outside of an <AppStateProvider />");return t}' +
      'function W(t){let r=e();return Xe(r,t)}' +
      'function At(){return e().setState}';
    expect(getAppStateSelectorAndUseState(mod)).toEqual({
      appStateUseSelectorFn: 'W',
      appStateSetState: 'At',
      selectorIndex: expect.any(Number),
      setStateIndex: expect.any(Number),
    });
  });

  it('finds the selector + setState fns in the CC >=2.1.246 ESM store', () => {
    const mod =
      'function o(){let t=r(p);if(!t)throw ReferenceError("useAppState/useSetAppState cannot be called outside of an <AppStateProvider />");return t}' +
      'function v(t){let e=o(),n=()=>{let i=e.getState();return t(i)};return s(e.subscribe,n,n)}' +
      'function y(){return o().setState}';
    expect(getAppStateSelectorAndUseState(mod)).toEqual({
      appStateUseSelectorFn: 'v',
      appStateSetState: 'y',
      selectorIndex: expect.any(Number),
      setStateIndex: expect.any(Number),
    });
  });

  it('finds the selector + setState fns in the CC >=2.1.83 shape', () => {
    const info = getAppStateSelectorAndUseState(APP_STATE);
    expect(info).toMatchObject({
      appStateUseSelectorFn: 'D8',
      appStateSetState: 'iA',
    });
  });

  it('finds the selector + setState fns in the CC <2.1.83 shape', () => {
    // function D8(...`Your selector in...function iA(){return ST().setState}
    const old =
      'function D8(A){let q=`Your selector in something`;return q}' +
      'function iA(){return ST().setState}';
    expect(getAppStateSelectorAndUseState(old)).toMatchObject({
      appStateUseSelectorFn: 'D8',
      appStateSetState: 'iA',
    });
  });

  it('returns null when no app-state store is present', () => {
    const err = silenceErr();
    expect(getAppStateSelectorAndUseState('function y(){return 1}')).toBeNull();
    err.mockRestore();
  });
});

describe('writeToolsetFieldToAppState', () => {
  it('starts both fields empty after every thinkingEnabled:X()', () => {
    const input = 'a={thinkingEnabled:k1()};b={thinkingEnabled:k2()};';
    const out = writeToolsetFieldToAppState(input);
    expect(out).toBe(
      'a={thinkingEnabled:k1(),toolset:undefined,toolsetAutoMode:null};' +
        'b={thinkingEnabled:k2(),toolset:undefined,toolsetAutoMode:null};'
    );
  });

  it('seeds no starting toolset, so the mode bindings are reachable', () => {
    // The selection expression is `state.toolset ?? <mode binding>`, so any
    // starting value short-circuits it and neither the permission mode nor the
    // TWEAKCC_TOOLSET_* variables are ever consulted.
    const out = writeToolsetFieldToAppState('x={thinkingEnabled:k()}')!;
    expect(out).toContain('toolset:undefined');
    expect(out).not.toMatch(/toolset:"/);
  });

  it('returns null when no thinkingEnabled site exists', () => {
    const err = silenceErr();
    expect(writeToolsetFieldToAppState('nothing here')).toBeNull();
    err.mockRestore();
  });
});

describe('getToolsetFallbackExpression', () => {
  it('JSON-escapes a malicious toolset name (config is untrusted)', () => {
    // settings.misc toolset names are reachable via --config-url, so a quote or
    // backslash must not break out of the emitted string literal. The default is
    // no longer written into app state, but it is still emitted here as the tail
    // of the selection expression, which is where the escaping has to hold.
    const evil = 'ev"il\\x';
    const out = getToolsetFallbackExpression('s', evil);
    expect(out).toContain(JSON.stringify(evil));
    expect(out).not.toContain(`"${evil}"`);
    const lit = out.match(/\|\|("(?:[^"\\]|\\.)*")\)/)![1];
    expect(() => JSON.parse(lit)).not.toThrow();
  });

  it('reads each mode binding from its TWEAKCC_TOOLSET_* variable', () => {
    const out = getToolsetFallbackExpression('s', 'def', 'edits', 'plan');
    for (const v of [
      'TWEAKCC_TOOLSET_DEFAULT',
      'TWEAKCC_TOOLSET_ALLOW_EDITS',
      'TWEAKCC_TOOLSET_PLAN',
      'TWEAKCC_TOOLSET_AUTO',
    ]) {
      expect(out).toContain(`process.env.${v}`);
    }
  });
});

describe('writeToolFetchingUseMemo', () => {
  // tool aggregation site: let VAR=FN(arg,arg.tools,arg),
  const AGG = 'let $tp=Gm($a,$b.tools,$c),next=1;';
  const FIXTURE = APP_STATE + AGG;

  it('wraps the aggregation in a toolset filter keyed off the selector', () => {
    const out = writeToolFetchingUseMemo(FIXTURE, TS, 'readonly')!;
    // currentToolset comes from the discovered selector fn (D8) + default.
    expect(out).toContain(
      `let currentToolset = D8(state => ${fallbackFor('state', 'readonly')});`
    );
    // The toolsets map is emitted as JSON and consulted with hasOwnProperty.
    expect(out).toContain(
      'const toolsets = {"readonly":["Read","Grep"],"all":"*"};'
    );
    expect(out).toContain('if (toolsets.hasOwnProperty(currentToolset))');
    // The '*' branch keeps the full aggregation; the else filters by name.
    expect(out).toContain('$tp = Gm($a,$b.tools,$c);');
    expect(out).toContain(
      '$tp = Gm($a,$b.tools,$c).filter((toolDef) => allowedTools.includes(toolDef.name));'
    );
  });

  it('returns null when the aggregation site is absent', () => {
    const err = silenceErr();
    expect(writeToolFetchingUseMemo(APP_STATE, TS, 'readonly')).toBeNull();
    err.mockRestore();
  });

  it('filters renderingTools inside derive() on the CC >=2.1.251 host class', () => {
    const src =
      'derive(){let S=this.store.getState(),x=FL(),de=[];' +
      'return{tools:de,renderingTools:this.addDisplayOnlyTools(de)}}';
    const out = writeToolFetchingUseMemo(src, TS, 'readonly')!;
    expect(out).toContain(
      'derive(){const __ts={"readonly":["Read","Grep"],"all":"*"}'
    );
    expect(out).toContain(
      'renderingTools:this.addDisplayOnlyTools(__tf(de,S))'
    );
    expect(out).toContain(fallbackFor('s', 'readonly'));
  });

  it('keeps the extra addDisplayOnlyTools argument on CC >=2.1.292', () => {
    const src =
      'derive(){let h=this.store.getState(),be=[],Me=this.combinedInitialToolsFor(h,k),' +
      '{tools:Ne,allowedAgentTypes:He}=this.computeToolPool(h,Me,k);' +
      'return{commands:Pe,tools:Ne,renderingTools:this.addDisplayOnlyTools(Ne,this.isThinClient&&NAe(h)),allowedAgentTypes:He}}';
    const out = writeToolFetchingUseMemo(src, TS, 'readonly')!;
    expect(out).toContain(
      'renderingTools:this.addDisplayOnlyTools(__tf(Ne,h),this.isThinClient&&NAe(h)),allowedAgentTypes:He'
    );
    expect(out).toContain('derive(){const __ts=');
  });
});

describe('writeComputeToolsFilter', () => {
  // computeTools closure (old, non-useCallback form).
  const CT =
    '$ct=()=>{let S=$ST.getState(),' +
    'AS=asm(S.toolPermissionContext,S.mcp.tools),' +
    'MG=mrg(IN,AS,S.toolPermissionContext.mode);' +
    'if(!AG)return MG;return rsl(AG,MG,!1,!0).resolvedTools}';
  const FIXTURE = APP_STATE + CT;

  it('rewrites computeTools to filter both return paths through the toolset', () => {
    const out = writeComputeToolsFilter(FIXTURE, TS, 'all')!;
    // Records the active toolset on globalThis for the error helper.
    expect(out).toContain('globalThis.__tweakcc_toolset=');
    // Reads the toolset straight from the store state in this closure.
    expect(out).toContain('__tc=' + fallbackFor('S', 'all'));
    // The '*' fast-path and the .filter restriction are both present.
    expect(out).toContain('if(a==="*")return t');
    expect(out).toContain('t.filter(d=>a.includes(d.name))');
    // Both original returns are wrapped in __tf(...).
    expect(out).toContain('if(!AG)return __tf(MG);');
    expect(out).toContain('return __tf(rsl(AG,MG,!1,!0).resolvedTools)');
    // The original unfiltered closure body is gone.
    expect(out).not.toContain('if(!AG)return MG;return rsl(AG,MG,!1,!0)');
  });

  it('JSON-escapes a toolset name with a quote so the closure stays valid JS', () => {
    const evil: Toolset[] = [{ name: 'ev"il', allowedTools: ['Read'] }];
    const out = writeComputeToolsFilter(FIXTURE, evil, 'ev"il')!;
    // The embedded map + fallback are valid JS string literals.
    expect(out).toContain('"ev\\"il"');
    expect(out).not.toContain('__tc=S.toolset??"ev"il"');
  });

  it('returns null when the computeTools closure is absent', () => {
    const err = silenceErr();
    expect(writeComputeToolsFilter(APP_STATE, TS, 'all')).toBeNull();
    err.mockRestore();
  });

  // CC >=2.1.219: the closure gained a ref-backed memo cache and the agent
  // branch collapsed into a ternary inside a post-filter call. Both exits
  // (cache hit + fresh compute) must be wrapped, and the cache must keep
  // storing the UNFILTERED list so /toolset switches take effect immediately.
  const CT_MEMO =
    ',$up=$NS.useCallback(()=>{let S=$ST.getState(),CH=$rf.current;' +
    'if(CH!==null&&CH.tpc===S.toolPermissionContext&&CH.cit===IN&&CH.mtad===AG)' +
    'return CH.result;side(S.replBridgeEnabled);' +
    'let AS=asm(S.toolPermissionContext,S.mcp.tools,{skillTools:S.skillTools}),' +
    'MG=mrg(IN,AS,S.toolPermissionContext.mode),' +
    'RS=post(AG?rsl(AG,MG,!1,!0).resolvedTools:MG,S.toolPermissionContext);' +
    'return $rf.current={tpc:S.toolPermissionContext,cit:IN,mtad:AG,result:RS},' +
    'RS},[$ST,IN,AG])';
  const MEMO_FIXTURE = APP_STATE + CT_MEMO;

  it('wraps both exits of the CC >=2.1.219 memoized closure', () => {
    const out = writeComputeToolsFilter(MEMO_FIXTURE, TS, 'all')!;
    // The helper is hoisted to the top of the closure body, before the cache
    // hit can return early.
    expect(out).toContain(
      '$up=$NS.useCallback(()=>{const __ts={"readonly":["Read","Grep"],"all":"*"}'
    );
    expect(out).toContain(
      '__tf=(t,s)=>{const n=' + fallbackFor('s', 'all') + ';'
    );
    expect(out).toContain('globalThis.__tweakcc_toolset=');
    expect(out).toContain('if(a==="*")return t');
    // Cache-hit exit and fresh-compute exit are both filtered.
    expect(out).toContain('return __tf(CH.result,S);');
    expect(out).toContain(',__tf(RS,S)},[$ST,IN,AG])');
    // The cache still stores the unfiltered list.
    expect(out).toContain('result:RS}');
    // The unwrapped exits are gone.
    expect(out).not.toContain('return CH.result;');
    expect(out).not.toContain('result:RS},RS}');
  });

  it('escapes a quoted toolset name in the memoized shape too', () => {
    const evil: Toolset[] = [{ name: 'ev"il', allowedTools: ['Read'] }];
    const out = writeComputeToolsFilter(MEMO_FIXTURE, evil, 'ev"il')!;
    expect(out).toContain('"ev\\"il"');
    expect(out).not.toContain('s.toolset??"ev"il"');
  });

  it('prefers the memoized shape but still handles the legacy closure', () => {
    const out = writeComputeToolsFilter(FIXTURE, TS, 'all')!;
    expect(out).toContain('if(!AG)return __tf(MG);');
  });

  it('wraps computeToolPoolFresh on the CC >=2.1.251 host class', () => {
    const src =
      'computeTools=()=>this.computeToolPoolFresh().tools;' +
      'computeToolPoolFresh=()=>{let S=this.store.getState(),x=FL(),' +
      'P=this.computeToolPool(S,this.combinedInitialToolsFor(S,x),x);' +
      'if(P.tools!==this.snapshot.tools)this.refresh();return P};';
    const out = writeComputeToolsFilter(src, TS, 'all')!;
    expect(out).toContain('globalThis.__tweakcc_appStore=this.store');
    expect(out).toContain('return{...P,tools:__tf(P.tools,S)}');
    expect(out).toContain('if(P.tools!==this.snapshot.tools)this.refresh()');
    expect(out).not.toContain('return P}');
  });
});

describe('writePrintToolsFilter', () => {
  const body = 'const ctx={tools:$tv,refreshTools:()=>$cf($gs())};' as const;

  it('handles the classic semicolon-terminated declaration', () => {
    const out = writePrintToolsFilter('let $tv=$cf($sv);' + body, TS, 'all')!;
    expect(out).toContain('let $tv=$cf($sv);const __tpts=');
    expect(out).toContain('$tv=__tptf($tv,$sv);');
    expect(out).toContain(
      'refreshTools:()=>{let s=$gs();return __tptf($cf(s),s)}'
    );
  });

  it('reopens the let when the declarator list continues with a comma', () => {
    // CC >=2.1.219: `let TOOLS=COMPUTE(STATE),NEXT=...`
    const out = writePrintToolsFilter(
      'let $tv=$cf($sv),$nx=1;' + body,
      TS,
      'all'
    )!;
    // The trailing declarator keeps its binding form instead of leaking global.
    expect(out).toContain('$tv=__tptf($tv,$sv);let $nx=1;');
    expect(out).toContain('let $tv=$cf($sv);const __tpts=');
    expect(out).toContain(
      'refreshTools:()=>{let s=$gs();return __tptf($cf(s),s)}'
    );
  });

  it('still binds when the declaration is far above its use site', () => {
    // CC 2.1.235 put 2,672 chars of MCP prewait code between `let Hm=ko(Hv),`
    // and `tools:Hm,refreshTools:()=>ko(l())`, which broke a 2500-char window.
    const filler = `if(a){${'/*x*/'.repeat(1200)}}`;
    const out = writePrintToolsFilter(
      'let $tv=$cf($sv);' + filler + body,
      TS,
      'all'
    )!;
    expect(out).toContain('let $tv=$cf($sv);const __tpts=');
    expect(out).toContain('$tv=__tptf($tv,$sv);');
    expect(out).toContain(
      'refreshTools:()=>{let s=$gs();return __tptf($cf(s),s)}'
    );
  });

  // CC 2.1.238 split the print path: the arrows are hoisted into named consts,
  // `tools:` and `refreshTools:` take the SAME thunk on the lazy branch, and the
  // eager array the non-SDK branch submits moved to its own declaration. Both
  // sites must be filtered, and both splices must be pure EXPRESSIONS — each one
  // is a declarator inside a `let` list, so a `const` statement in front of
  // either closes the list mid-declarator and yields JS Bun cannot parse.
  const split238 =
    'let $bu={a:1},$th=()=>$cf($gs()),$mc=()=>$mk($gs()),$cs={session:$e,refreshTools:$th,refreshMcpClients:$mc,verbose:1};' +
    'let $fm=$mk($sv);let $tv=$cf($sv),$a5=2;' +
    'Q??=ICy({...$cs,tools:$th,mcpClients:$mc,appendSystemPrompt:1});' +
    'ACy({...$cs,tools:$tv,mcpClients:$fm,appendSystemPrompt:1});';

  it('filters both sites of the CC 2.1.238 split print path', () => {
    const out = writePrintToolsFilter(split238, TS, 'all')!;
    expect(out).not.toBeNull();
    // the shared thunk (covers tools: on the lazy branch AND refreshTools:)
    expect(out).toContain('$th=()=>{let s=$gs();return ((t,s)=>{const p=');
    // the eager array the non-SDK branch submits
    expect(out).toContain('$tv=((t,s)=>{const p=');
    expect(out).toContain('})($cf($sv),$sv)');
    // no statement was spliced into a declarator list
    expect(out).not.toContain('const __tpts=');
  });

  it('emits parseable JS for the CC 2.1.238 split print path', () => {
    const out = writePrintToolsFilter(split238, TS, 'all')!;
    expect(
      () => new Function(out.replace(/Q\?\?=/, 'globalThis.Q??='))
    ).not.toThrow();
  });

  // CC 2.1.322 dropped the eager array: the print context factory wires the
  // thunk straight into `tools:` beside `mcpClients:`, and the only
  // `tools:X,mcpClients:Y,appendSystemPrompt:` use left belongs to an unrelated
  // `analysisOnly` caller whose X is a parameter, never `X=computeFn(S)`.
  const direct322 =
    'function $an(o,m,y){return $rq({tools:o,mcpClients:m,appendSystemPrompt:y,analysisOnly:!0})}' +
    'let $zh=()=>1,$th=()=>$cf($gs());$hm({x:()=>$th()});let $us=()=>$mk($gs().mcp);' +
    'let $fm=()=>({session:$e,refreshTools:$th,refreshMcpClients:$us,verbose:1}),' +
    '$xm=(M)=>({...M,commands:()=>1,tools:$th,mcpClients:$us,answers:2});' +
    '$en=$lf($xm($fm()));';

  it('filters the thunk alone on the CC 2.1.322 direct-wired print path', () => {
    const out = writePrintToolsFilter(direct322, TS, 'all')!;
    expect(out).not.toBeNull();
    expect(out).toContain(',$th=()=>{let s=$gs();return ((t,s)=>{const p=');
    expect(out).toContain('})($cf(s),s)};$hm(');
    // the context factory still hands the (now filtering) thunk to both slots
    expect(out).toContain('refreshTools:$th,refreshMcpClients:$us,verbose:');
    expect(out).toContain(',tools:$th,mcpClients:$us,answers:');
    // the unrelated analysisOnly caller is untouched
    expect(out).toContain(
      'return $rq({tools:o,mcpClients:m,appendSystemPrompt:y,analysisOnly:!0})'
    );
    expect(() => new Function(out)).not.toThrow();
  });

  it('is idempotent on the CC 2.1.322 shape', () => {
    const once = writePrintToolsFilter(direct322, TS, 'all')!;
    expect(writePrintToolsFilter(once, TS, 'all')).toBe(once);
  });

  // CC 2.1.326 put an `admitsMcpTool` arrow with a block body between
  // `refreshTools:` and `refreshMcpClients:`, and the thunk now ends its `let`.
  const admits326 =
    'function $an(o,m,y){return $rq({tools:o,mcpClients:m,appendSystemPrompt:y,analysisOnly:!0})}' +
    'let $zh=()=>1,$th=()=>$cf($gs());$hm({x:()=>$th()});let $us=()=>$mk($gs().mcp);' +
    'let $fm=()=>({session:$e,refreshTools:$th,admitsMcpTool:(L)=>{let X=$q(),o=X&&$v(X);return!o||$b(o,L)},refreshMcpClients:$us,verbose:1}),' +
    '$xm=(M)=>({...M,commands:()=>1,tools:$th,mcpClients:$us,answers:2});' +
    '$en=$lf($xm($fm()));';

  it('filters the thunk on the CC 2.1.326 admitsMcpTool print context', () => {
    const out = writePrintToolsFilter(admits326, TS, 'all')!;
    expect(out).not.toBeNull();
    expect(out).toContain(',$th=()=>{let s=$gs();return ((t,s)=>{const p=');
    expect(out).toContain('})($cf(s),s)};$hm(');
    expect(out).toContain(
      '{session:$e,refreshTools:$th,admitsMcpTool:(L)=>{let X=$q(),o=X&&$v(X);return!o||$b(o,L)},refreshMcpClients:$us,verbose:'
    );
    expect(out).toContain(',tools:$th,mcpClients:$us,answers:');
    expect(out).toContain(
      'return $rq({tools:o,mcpClients:m,appendSystemPrompt:y,analysisOnly:!0})'
    );
    expect(() => new Function(out)).not.toThrow();
  });

  it('is idempotent on the CC 2.1.326 shape', () => {
    const once = writePrintToolsFilter(admits326, TS, 'all')!;
    expect(writePrintToolsFilter(once, TS, 'all')).toBe(once);
  });

  it('still fails when no eager declaration exists and the thunk is not wired', () => {
    const err = silenceErr();
    const unwired = direct322.replace(',tools:$th,mcpClients:$us,', ',x:1,');
    expect(writePrintToolsFilter(unwired, TS, 'all')).toBeNull();
    err.mockRestore();
  });

  it('returns null when the print tools init is absent', () => {
    const err = silenceErr();
    expect(writePrintToolsFilter('x=1', TS, 'all')).toBeNull();
    err.mockRestore();
  });

  it('returns null when the use site is present but never declared', () => {
    const err = silenceErr();
    expect(writePrintToolsFilter(body, TS, 'all')).toBeNull();
    err.mockRestore();
  });
});

describe('findSelectComponentName', () => {
  it('extracts the Select component name from its createElement signature', () => {
    const input =
      'q=$R.createElement($Sel,{a:1},"Yes, use recommended settings");';
    expect(findSelectComponentName(input)).toBe('$Sel');
  });

  it('extracts the Select component name from the CC >=2.1.186 jsx call', () => {
    const input =
      'q=$Mb.jsx($Sel,{confirmLabel:"Yes, use recommended settings",b:1});';
    expect(findSelectComponentName(input)).toBe('$Sel');
  });

  it('returns null when the Select signature is absent', () => {
    const err = silenceErr();
    expect(findSelectComponentName('createElement(X,{})')).toBeNull();
    err.mockRestore();
  });
});

describe('findModeChange / writeModeChangeUpdateToolset', () => {
  const MODE =
    'if($s(($p)=>({...$p,toolPermissionContext:' +
    '{...$p.toolPermissionContext,mode:$md}})))';

  it('finds the mode var and the setState var', () => {
    const r = findModeChange(MODE)!;
    expect(r.setStateVar).toBe('$s');
    expect(r.modeVar).toBe('$md');
    expect(r.index).toBe(0);
  });

  it('injects a 4-mode toolset switch before the mode change', () => {
    const out = writeModeChangeUpdateToolset(
      MODE,
      'readonly',
      'accept-only',
      'plan-only'
    )!;
    expect(out).toContain(
      'if($md==="plan"){$s((prev)=>({...prev,toolset:process.env.TWEAKCC_TOOLSET_PLAN||"plan-only",toolsetAutoMode:"plan"}));}' +
        'else if($md==="acceptEdits"){$s((prev)=>({...prev,toolset:process.env.TWEAKCC_TOOLSET_ALLOW_EDITS||"accept-only",toolsetAutoMode:null}));}' +
        'else if($md==="auto"){$s((prev)=>({...prev,toolset:process.env.TWEAKCC_TOOLSET_AUTO||process.env.TWEAKCC_TOOLSET_DEFAULT||"readonly",toolsetAutoMode:null}));}' +
        'else{$s((prev)=>({...prev,toolset:process.env.TWEAKCC_TOOLSET_DEFAULT||"readonly",toolsetAutoMode:null}));}'
    );
    // The injection sits before the original mode-change expression.
    expect(
      out.indexOf('toolset:process.env.TWEAKCC_TOOLSET_PLAN||"plan-only"')
    ).toBeLessThan(out.indexOf('if($s('));
  });

  it('JSON-escapes toolset names with quotes', () => {
    const out = writeModeChangeUpdateToolset(MODE, 'de"f', 'ac"c', 'pl"an')!;
    expect(out).toContain(
      'toolset:process.env.TWEAKCC_TOOLSET_PLAN||"pl\\"an"'
    );
    expect(out).toContain(
      'toolset:process.env.TWEAKCC_TOOLSET_ALLOW_EDITS||"ac\\"c"'
    );
    expect(out).toContain(
      'toolset:process.env.TWEAKCC_TOOLSET_DEFAULT||"de\\"f"'
    );
  });

  const SETTER326 =
    'function $sm(h,x,N){let L=$v(h,x.getState().toolPermissionContext);if(!L.ok)return L;let te=L.mode;' +
    'return N((xe)=>{let De=xe.toolPermissionContext.mode;if(De===te){let Ke=$rc(xe.toolPermissionContext);' +
    'return Ke===xe.toolPermissionContext?xe:{...xe,toolPermissionContext:Ke}}' +
    'let Le=$tr(De,te,xe.toolPermissionContext);return{...xe,toolPermissionContext:{...Le,mode:te}}}),' +
    'setImmediate(()=>{}),{ok:!0}}';

  it('finds the CC 2.1.326 setter with a block same-mode branch', () => {
    const r = findModeChange(SETTER326)!;
    expect(r.setStateVar).toBe('N');
    expect(r.modeVar).toBe('te');
    expect(SETTER326.slice(r.index)).toMatch(/^return N\(\(xe\)=>\{/);
    const out = writeModeChangeUpdateToolset(SETTER326, 'd', 'a', 'p')!;
    expect(out).toContain(
      'let te=L.mode;if(te==="plan"){N((prev)=>({...prev,toolset:'
    );
    expect(out).toContain(
      'return{...xe,toolPermissionContext:{...Le,mode:te}}})'
    );
    expect(() => new Function(out)).not.toThrow();
  });

  it('returns null when no mode-change site exists', () => {
    const err = silenceErr();
    expect(findModeChange('x=1')).toBeNull();
    expect(writeModeChangeUpdateToolset('x=1', 'a', 'b', 'c')).toBeNull();
    err.mockRestore();
  });
});

describe('appendToolsetToModeDisplay', () => {
  it('rewrites the " on" mode label to show the current toolset', () => {
    const out = appendToolsetToModeDisplay('z=$tl($Y).toLowerCase()," on";')!;
    expect(out).toContain(
      '$tl($Y).toLowerCase(),currentToolset?` on [${currentToolset}]`:""'
    );
    expect(out).not.toContain('.toLowerCase()," on"');
  });

  it('returns null when the mode label is absent', () => {
    const err = silenceErr();
    expect(appendToolsetToModeDisplay('nope')).toBeNull();
    err.mockRestore();
  });

  it('rewrites the hoisted CC >=2.1.251 " on" const', () => {
    const src =
      'function Dk(p){let c=_(14),{bare:B}=p;const L=B?"":" on";return L}';
    const out = appendToolsetToModeDisplay(src)!;
    expect(out).toContain(
      'const L=B?"":(currentToolset?` on [${currentToolset}]`:" on")'
    );
    expect(out).not.toContain('const L=B?"":" on"');
  });
});

describe('appendToolsetToShortcutsDisplay', () => {
  it('rewrites the LAST "? for shortcuts" to include the toolset', () => {
    // Two occurrences exist in some CC builds; only the last is rewritten.
    const input = 'a,"? for shortcuts",b,"? for shortcuts",c';
    const out = appendToolsetToShortcutsDisplay(input)!;
    expect(out).toContain(
      'currentToolset?`? for shortcuts [${currentToolset}]`:"? for shortcuts"'
    );
    // The earlier occurrence is left untouched (only one raw literal remains).
    expect(out.match(/"\? for shortcuts",b/)).not.toBeNull();
  });

  it('returns null when the shortcuts label is absent', () => {
    const err = silenceErr();
    expect(appendToolsetToShortcutsDisplay('nope')).toBeNull();
    err.mockRestore();
  });
});

// ----------------------------------------------------------------------------
// CC >=2.1.204 status line (React-compiler memoized).
//
// The mode label and the "? for shortcuts" hint live in ONE compiler-memoized
// component (`function ctl(LpI){let bm=wOn.c(143),...`), while the shell-mode
// hint the old anchor keyed on moved ~1.1 MB away into a different component.
// Steps 5-7 must therefore all target this body: step 5 declares
// `currentToolset` in it, steps 6/7 read that binding.
// ----------------------------------------------------------------------------
const STATUS_LINE =
  'function ctl($L){let bm=wOn.c(143),{mode:$m}=$L;' +
  'let uI;if(kR==="shortcuts")uI=Ln.jsx(h,{dimColor:!0,children:"? for shortcuts"});' +
  'let xX;if(bm[35]!==dne||bm[36]!==EWf)xX=Ln.jsxs(h,{children:[Que(dne)," on",EWf]},"mode"),' +
  'bm[35]=dne,bm[36]=EWf,bm[38]=xX;else xX=bm[38];' +
  'let Jjt;if(bm[83]!==dne||bm[86]!==yWf)Jjt=Ln.jsxs(h,{children:[Que(dne)," on",bOn]},"mode"),' +
  'bm[83]=dne,bm[86]=yWf,bm[87]=Jjt;else Jjt=bm[87];' +
  'let LCe;if(bm[115]===J)LCe=Ln.jsx(h,{children:"? for shortcuts"},"shortcuts-hint"),bm[115]=LCe;' +
  'else LCe=bm[115];return xX}';

// A different compiler component that also renders the hint — it must be left
// alone, since `currentToolset` is not in scope there.
const OTHER_COMPONENT =
  'function zz($q){let mm=nn.c(4),ww=1;return or.jsx(h,{children:"? for shortcuts"})}';

const STATUS_LINE_FILE = APP_STATE + STATUS_LINE + OTHER_COMPONENT;

describe('matchDelimiter', () => {
  it('ignores braces inside strings, templates, comments and regexes', () => {
    const src = 'f(){let a="}",b=`x${{y:1}}`,c=/[}]/,d;/*}*/}';
    const open = src.indexOf('{');
    expect(matchDelimiter(src, open)).toBe(src.length - 1);
  });

  it('returns null when the delimiter never closes', () => {
    expect(matchDelimiter('f(){a', 3)).toBeNull();
    expect(matchDelimiter('abc', 1)).toBeNull();
  });
});

describe('findStatusLineComponent', () => {
  it('locates the memoized component owning the mode + shortcuts labels', () => {
    const comp = findStatusLineComponent(STATUS_LINE_FILE)!;
    expect(comp.name).toBe('ctl');
    expect(comp.cacheVar).toBe('bm');
    const body = STATUS_LINE_FILE.slice(comp.bodyStart, comp.bodyEnd);
    expect(body.startsWith('let bm=wOn.c(143)')).toBe(true);
    // The competing component sits entirely outside the span.
    expect(body).not.toContain('or.jsx');
  });

  it('re-locates the component from the injected declaration alone', () => {
    // Steps 6/7 rewrite the mode label, destroying the discovery anchor — the
    // `let currentToolset=` declaration has to keep the component findable.
    const injected = insertShiftTabAppStateVar(STATUS_LINE_FILE, 'ro')!;
    const rewritten = appendToolsetToModeDisplay(injected)!;
    expect(rewritten).not.toContain('," on"');
    const comp = findStatusLineComponent(rewritten)!;
    expect(comp.name).toBe('ctl');
  });

  it('returns null when no compiler component renders a mode label', () => {
    expect(findStatusLineComponent('var a=1;')).toBeNull();
  });
});

describe('insertShiftTabAppStateVar', () => {
  it('declares currentToolset at the top of the status line component', () => {
    const out = insertShiftTabAppStateVar(STATUS_LINE_FILE, 'readonly')!;
    expect(out).toContain(
      `function ctl($L){let currentToolset=D8(state => ${fallbackFor('state', 'readonly')});let bm=wOn.c(143)`
    );
  });

  it('is idempotent', () => {
    const once = insertShiftTabAppStateVar(STATUS_LINE_FILE, 'readonly')!;
    expect(insertShiftTabAppStateVar(once, 'readonly')).toBe(once);
  });

  it('falls back to the pre-2.1.204 shell-mode anchor', () => {
    const legacy =
      APP_STATE +
      'function QQ(T){z=or.createElement(k,{color:"bashBorder"},"! for shell mode")}';
    const out = insertShiftTabAppStateVar(legacy, null)!;
    expect(out).toContain(
      `function QQ(T){let currentToolset=D8(state => ${fallbackFor('state', null)});`
    );
  });

  it('returns null when neither anchor is present', () => {
    const err = silenceErr();
    expect(insertShiftTabAppStateVar(APP_STATE, null)).toBeNull();
    err.mockRestore();
  });
});

describe('appendToolsetToModeDisplay (CC >=2.1.204)', () => {
  it('rewrites every mode label in the component and widens the memo guards', () => {
    const out = appendToolsetToModeDisplay(STATUS_LINE_FILE)!;
    expect(out).not.toContain('," on"');
    expect(
      out.match(
        /Que\(dne\),currentToolset\?` on \[\$\{currentToolset\}\]`:" on"/g
      )
    ).toHaveLength(2);
    // A guard that does not compare currentToolset would keep serving the
    // element built for the previous toolset.
    expect(out).toContain('if(bm[35]!==dne||bm[36]!==EWf||!0)');
    expect(out).toContain('if(bm[83]!==dne||bm[86]!==yWf||!0)');
  });

  it('is idempotent once the declaration anchor exists', () => {
    const injected = insertShiftTabAppStateVar(STATUS_LINE_FILE, 'readonly')!;
    const once = appendToolsetToModeDisplay(injected)!;
    expect(appendToolsetToModeDisplay(once)).toBe(once);
  });
});

describe('appendToolsetToShortcutsDisplay (CC >=2.1.204)', () => {
  it('rewrites only the hints inside the status line component', () => {
    const out = appendToolsetToShortcutsDisplay(STATUS_LINE_FILE)!;
    expect(
      out.match(
        /currentToolset\?`\? for shortcuts \[\$\{currentToolset\}\]`:"\? for shortcuts"/g
      )
    ).toHaveLength(2);
    // The component that cannot see `currentToolset` is untouched.
    expect(out).toContain('or.jsx(h,{children:"? for shortcuts"})');
    // The compute-once sentinel guard is widened too.
    expect(out).toContain('if(bm[115]===J||!0)');
  });

  it('is idempotent once the declaration anchor exists', () => {
    const injected = insertShiftTabAppStateVar(STATUS_LINE_FILE, 'readonly')!;
    const once = appendToolsetToShortcutsDisplay(injected)!;
    expect(appendToolsetToShortcutsDisplay(once)).toBe(once);
  });
});

describe('findToolChangeComponentScope', () => {
  it('accepts the pre-2.1.219 statement-terminated shape', () => {
    const src =
      'a=1;jai(I,function(Wt){M("tengu_ext_at_mentioned",{});eQ(x)});';
    expect(findToolChangeComponentScope(src)).toBe(src.indexOf('jai('));
  });

  it('accepts the CC >=2.1.219 sequence-expression shape', () => {
    // The following statement folded into a comma expression.
    const src =
      'a=1;Wai(I,function(Wt){M("tengu_ext_at_mentioned",{}),eQ(Gai(Wt))});';
    expect(findToolChangeComponentScope(src)).toBe(src.indexOf('Wai('));
  });

  it('accepts the CC >=2.1.247 useCallback-arrow shape and returns a statement boundary', () => {
    // The handler became an arrow assigned inside a comma-declarator chain, so
    // its own start is NOT a statement boundary — splicing there would emit
    // `...]),const currentToolset=...;HM=B(...)`. The index must land after the
    // `;` that terminates the whole chain.
    const src =
      'let d=1,q=B((ee)=>{r(ee)},[d,q]),HM=B((E)=>{U("tengu_ext_at_mentioned",{}),Sa(eEe(E,d))},[d,Sa]);ZAe(h,HM);';
    const at = findToolChangeComponentScope(src);
    expect(at).toBe(src.indexOf('ZAe(h,HM);'));
    // Splicing a declaration there must keep the file parseable.
    const spliced =
      src.slice(0, at!) + 'const currentToolset=z();' + src.slice(at!);
    expect(() => new Function(spliced)).not.toThrow();
  });

  it('returns null when the at-mention handler is absent', () => {
    const err = silenceErr();
    expect(findToolChangeComponentScope('var a=1;')).toBeNull();
    err.mockRestore();
  });
});
