#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadBundleSites } = require('./lib/bundleSites.cjs');
const { splitModuleBundle } = require('./lib/moduleBundle.cjs');
const { isAotSourceFile, loadAotInventory } = require('./lib/aotInventory.cjs');
const { extractStringsFromAot } = require('./lib/aotExtractor.cjs');

function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Shared identifierMap for the 10 bundled workflow scripts (2.1.146). Every
// `export const meta = {...}` block interpolates the same 5 slots in order:
// name, description, whenToUse, then the `${JSON.stringify(phases)}` pair.
const WORKFLOW_SCRIPT_IDENTIFIER_MAP = {
  0: 'WORKFLOW_NAME',
  1: 'WORKFLOW_DESCRIPTION',
  2: 'WORKFLOW_WHEN_TO_USE',
  3: 'JSON',
  4: 'WORKFLOW_PHASES',
};

// Manual ID/name assignments for prompts that are NEW in a CC version (not
// in the seed JSON, so the fuzzy matcher can't carry over a name from the
// previous version). Each entry's `matcher` runs against the reconstructed
// content; first match wins. Used for both inclusion (validateInput) and
// naming (mergeWithExisting fallback). The optional `identifierMap` provides
// semantic names for the prompt's interpolated identifiers — required when
// override .md files reference those names (`${ATTACHMENT_OBJECT.filename}`).
// Upstream's identifierMap is the authoritative placeholder<->slot binding for
// every shared prompt -- EXCEPT where it is verifiably wrong against the binary.
// Those corrections live here and are re-applied AFTER upstream adoption (which
// overwrites identifierMap wholesale). Keyed by id; `identifiers` must match, so
// a shape change disables the correction rather than silently mis-applying it.
//
// tool-description-bash-git-commit-and-pr-creation-instructions (verified on the
// pristine CC 2.1.206 cli.js): the template's tail reads
//   `## Summary\n${DYt()}\n\n## Test plan\n${PYt()}${o?`\n\n${o}`:""}`
// so slots 7/8/9 are (summary-template fn, test-plan-template fn, attribution).
// Upstream labels them (PR_GENERATED_WITH_CLAUDE_CODE, PR_SUMMARY_TEMPLATE_FN,
// PR_TEST_PLAN_TEMPLATE_FN) -- rotated by one. The LCC override writes
// `${PR_GENERATED_WITH_CLAUDE_CODE?`\n\n${PR_GENERATED_WITH_CLAUDE_CODE}`:""}`,
// which therefore bound to slot 7 = `DYt`, a FUNCTION: truthy, so the patched
// binary rendered the function's SOURCE TEXT into the Bash tool description.
// No crash, no warning, invisible to the mis-bind audit (which trusts upstream).
// system-prompt-coordinator-mode (verified against the pristine CC 2.1.211
// cli.js, function `Lng(e)`): slots are numbered by DISTINCT var in first-seen
// order, and the template's first interpolation is the conditional
// `o = e ? Ing : "Every message you send is to the user."` note — NOT a tool
// name. Our generated map never named that slot, so every label slid by one:
//   [0] o  "${o} Worker results and system notifications…"   <- we said AGENT_TOOL_NAME
//   [1] si "- **${si}** - Spawn a new worker"                 <- we said SENDMESSAGE_TOOL_NAME
//   [2] uf "- **${uf}** - Continue an existing worker"        <- we said TASKSTOP_TOOL_NAME
//   [3] RL "- **${RL}** - Stop a running worker"              <- we said WORKFLOW_CONDITIONAL_TOOL_NOTE
//   [4] n  "${n}- **subscribe_pr_activity…"                   <- we said LISTAGENTS_TOOL_NAME
//   [5] RV "- **${RV} / ${uf}** (cross-session, if ${RV}…"    <- we said WORKER_TOOLS_INTRO_TEXT
//   [6] i  "After launching agents, ${i} and end your response"
//   [7] r  "${r}\n\n## 4. Task Workflow"
// Upstream doesn't ship this prompt, so auditMisbinds had nothing to compare
// against and the mislabel was invisible. It bit both ways: opus-4-7's override
// used the HONEST label `${AGENT_TOOL_NAME}` for "Spawn a new worker" and bound
// to slot 0, rendering "- **Every message you send is to the user.** - Spawn a
// new worker" (valid var, wrong content, no crash); opus-4-8's override had been
// contorted to `${SENDMESSAGE_TOOL_NAME}` for the same line, which rendered
// CORRECTLY only because the map was wrong. Fix the map; the overrides then use
// names that mean what they say.
// An id may need more than one variant: the mislabel recurs whenever Anthropic
// restructures the prompt (the generated names slide again), and the entry only
// applies when `identifiers` matches exactly. Each value is a list of variants.
//
// 2.1.224 restructured the prompt (34 -> 30 slots: the ListAgents var is gone,
// its content folded into the cross-session peers block) and the names slid by
// one again. Slots re-derived from the binary in `CW_(e)`:
//   [0] a  = e?SW_:"Every message you send is to the user."
//   [1] li = AgentTool          "- **${li}** - Spawn a new worker"
//   [2] _f = SendMessage        "- **${_f}** - Continue an existing worker"
//   [3] U$ = TaskStop           "- **${U$}** - Stop a running worker"
//   [4] s  = workflow bullet    GR()?"- **${kI}** (if available) - Run a …":""
//   [5] i  = cross-session peers bullet (mentions ${cy}=ListAgents inside it)
//   [6] l  = e?TW_:"briefly tell the user what you launched"
//   [7] o  = "Workers have access to …" intro text
// system-prompt-coordinator-mode on CC 2.1.257 (37 uses, 12 distinct vars),
// re-derived from `Yxr(e)`:
//   [0] e   = comms-tool channel flag  `${e?Se:"Every message you send is to the user."}`
//   [1] Se  = the comms-tool channel note (bare text does not reach the user)
//   [2] yt  = Agent          "- **${yt}** - Spawn a new worker"
//   [3] eo  = SendMessage    "- **${eo}** - Continue an existing worker"
//   [4] dy  = TaskStop       "- **${dy}** - Stop a running worker"
//   [5] h   = Workflow bullet (vc() gated)
//   [6] l   = Skill bullet (F3t() gated)
//   [7] p   = cross-session peers bullet (Vo() gated)
//   [8] f   = worker model-parameter guidance
//   [9] Ae  = comms-tool "launched X" note  `${e?Ae:"briefly tell the user…"}`
//   [10] ibt = "[SYSTEM NOTIFICATION - NOT USER INPUT]"
//   [11] d  = "Workers have access to …" intro
// The 2.1.252 catalogue carried a map shifted by two from this (AGENT_TOOL_NAME
// on the flag, TASKSTOP on Agent, …) and named BOTH [5] and [10]
// WORKER_TOOLS_INTRO_TEXT, so the override could not address them apart.
const COORDINATOR_MODE_2_1_257_MAP = {
  0: 'IS_COMMS_TOOL_CHANNEL_FLAG',
  1: 'COMMS_TOOL_CHANNEL_NOTE',
  2: 'AGENT_TOOL_NAME',
  3: 'SENDMESSAGE_TOOL_NAME',
  4: 'TASKSTOP_TOOL_NAME',
  5: 'WORKFLOW_CONDITIONAL_TOOL_NOTE',
  6: 'SKILL_TOOL_CONDITIONAL_NOTE',
  7: 'CROSS_SESSION_PEERS_NOTE',
  8: 'WORKER_MODEL_PARAMETER_NOTE',
  9: 'COMMS_TOOL_LAUNCH_ANNOUNCE_NOTE',
  10: 'SYSTEM_REMINDER_OPENING_TEXT',
  11: 'WORKER_TOOLS_INTRO_TEXT',
};

const CURATED_IDENTIFIER_MAPS = {
  'system-reminder-post-compaction-conversation-reread-guidance': [
    {
      identifiers: [0, 1],
      identifierMap: {
        0: 'READ_CONVERSATION_TOOL_NAME',
        1: 'CONVERSATION_SEARCH_TOOL_NAME',
      },
    },
  ],
  'tool-description-bash-sandbox-tmpdir': [
    {
      identifiers: [0, 0],
      identifierMap: { 0: 'TOOL_DESCRIPTION_BASH_SANDBOX_TMPDIR_VAR_0' },
    },
  ],
  'system-reminder-auto-mode-no-verdict-after-another-hook-rewrite': [
    {
      identifiers: [0, 1, 1],
      identifierMap: { 0: 'AUTO_MODE_CLASSIFIER_NAME', 1: 'TOOL_NAME' },
    },
  ],
  'system-reminder-plan-mode-workflow': [
    {
      // CC 2.1.299 hoisted the closing NOTE sentence into its own constant, so
      // slot 12 is that note instead of the AskUserQuestion tool name. The
      // reworded tail broke carryover; slots 0-11 are unchanged.
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 10, 11, 9, 12],
      identifierMap: {
        0: 'PLAN_MODE_READONLY_INSTRUCTIONS',
        1: 'PLAN_FILE_INFO',
        2: 'INTERACTIVE_WORKSHOP_OPTION_BLOCK',
        3: 'ACTIVE_WORKSHOP_INSTRUCTIONS_BLOCK',
        4: 'PROTOTYPE_ARTIFACT_OPTION_BLOCK',
        5: 'PLAN_MODE_PHASE_1_INITIAL_UNDERSTANDING',
        6: 'PLAN_MODE_PHASE_2_DESIGN',
        7: 'PLAN_MODE_PHASE_3_REVIEW',
        8: 'PLAN_MODE_PHASE_4_FINAL_PLAN_FN',
        9: 'PLAN_MODE_CONTEXT',
        10: 'EXIT_PLAN_MODE_TOOL_NAME',
        11: 'EXIT_PLAN_MODE_INSTRUCTIONS_FN',
        12: 'PLAN_MODE_ASK_QUESTIONS_NOTE',
      },
    },
    {
      // CC 2.1.312 dropped the workshop and prototype option slots and the
      // PLAN_MODE_CONTEXT arguments, so the generated map lost its names. Order
      // in the binary: read-only banner, plan file info, phases 1-4 (phase 4 is
      // now a plain value), exit tool name, exit instructions fn, ask note.
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 8],
      identifierMap: {
        0: 'PLAN_MODE_READONLY_INSTRUCTIONS',
        1: 'PLAN_FILE_INFO',
        2: 'PLAN_MODE_PHASE_1_INITIAL_UNDERSTANDING',
        3: 'PLAN_MODE_PHASE_2_DESIGN',
        4: 'PLAN_MODE_PHASE_3_REVIEW',
        5: 'PLAN_MODE_PHASE_4_FINAL_PLAN',
        6: 'EXIT_PLAN_MODE_TOOL_NAME',
        7: 'EXIT_PLAN_MODE_INSTRUCTIONS_FN',
        8: 'PLAN_MODE_ASK_QUESTIONS_NOTE',
      },
    },
  ],
  'system-prompt-agent-summary-generation': [
    {
      // CC 2.1.302 hoisted the previous-summary line into a local and added a
      // background-agent flag that picks the subject and drops the no-tools
      // sentence, so the old map no longer matches the slots.
      identifiers: [0, 0, 1],
      identifierMap: {
        0: 'IS_BACKGROUND_AGENT',
        1: 'PREVIOUS_SUMMARY_LINE',
      },
    },
  ],
  'system-prompt-forked-agent-guidance': [
    {
      // CC 2.1.302 made the runs-in-the-background clause conditional.
      identifiers: [0, 1],
      identifierMap: {
        0: 'AGENT_TOOL_NAME',
        1: 'IS_FORK_BACKGROUND_ENABLED_FN',
      },
    },
  ],
  'system-reminder-plan-mode-workflow-ask-questions-note': [
    {
      identifiers: [0],
      identifierMap: { 0: 'ASK_USER_QUESTION_TOOL_NAME' },
    },
  ],
  'system-reminder-prefetched-artifact-type-instruction-files': [
    {
      // CC 2.1.277 turned slot 1 from the planned-read boolean into the
      // resolved sentence about reading the artifact's url. Upstream's map is
      // from 2.1.275 and still names the boolean.
      identifiers: [0, 1, 2, 3],
      identifierMap: {
        0: 'PREFETCHED_ARTIFACT_TYPE_FILES',
        1: 'ARTIFACT_URL_READ_NOTE',
        2: 'ARTIFACT_READ_INCLUDES_TYPE_SKILL',
        3: 'TYPE_REFERENCE_PAGE_READ_COMMANDS',
      },
    },
  ],
  'system-prompt-harness-instructions': [
    {
      // CC 2.1.274 hoisted the intro ternary into a local, so slot 0 is its
      // resolved value, then security policy (H9e), reminder-guidance fn,
      // tool context, and a new tengu_virtual_pancake-gated pasted-content
      // bullet. Upstream's map for this shape names slots 0/1/4 wrongly and
      // adoption runs after NEW_PROMPT_ASSIGNMENTS, so it must be curated.
      identifiers: [0, 1, 2, 3, 4],
      identifierMap: {
        0: 'AGENT_INTRO_LINE',
        1: 'SECURITY_POLICY_INSTRUCTIONS',
        2: 'SYSTEM_REMINDER_TAG_GUIDANCE_FN',
        3: 'TOOL_CONTEXT',
        4: 'PASTED_CONTENT_GUIDANCE_BULLET',
      },
    },
  ],
  'system-prompt-harness-instructions-3': [
    {
      // CC 2.1.312 inlined the intro, so the reshaped body took a suffix: slot 0
      // is the intro fn called on the opening variant (slot 1), then security
      // policy, the reminder-guidance fn and its explains-system-turns flag,
      // then the pasted-content bullet.
      identifiers: [0, 1, 2, 3, 4, 5],
      identifierMap: {
        0: 'AGENT_INTRO_FN',
        1: 'AGENT_INTRO_VARIANT',
        2: 'SECURITY_POLICY_INSTRUCTIONS',
        3: 'SYSTEM_REMINDER_TAG_GUIDANCE_FN',
        4: 'EXPLAINS_SYSTEM_TURNS',
        5: 'PASTED_CONTENT_GUIDANCE_BULLET',
      },
    },
  ],
  'system-prompt-harness-instructions-2': [
    {
      // CC 2.1.312: the intro fn called on the opening variant, then the
      // security policy.
      identifiers: [0, 1, 2],
      identifierMap: {
        0: 'AGENT_INTRO_FN',
        1: 'AGENT_INTRO_VARIANT',
        2: 'SECURITY_POLICY_INSTRUCTIONS',
      },
    },
  ],
  'tool-description-code-review-command': [
    {
      // CC 2.1.274 reworded the body, so fuzzy carryover dropped the id and the
      // classification cache restored it with generated slot names. The slots
      // are unchanged: the cloud-review gate fn, then the claude.ai access fn.
      identifiers: [0, 1],
      identifierMap: {
        0: 'IS_CLOUD_CODE_REVIEW_ENABLED_FN',
        1: 'HAS_CLAUDE_AI_ACCESS_FN',
      },
    },
  ],
  'tool-description-claude-in-chrome-bridge-timeout-error': [
    {
      // CC 2.1.274 moved the trailing advice out of this template; the one slot
      // is still the Chrome tool name, but the reword dropped the carried map.
      identifiers: [0],
      identifierMap: { 0: 'CHROME_TOOL_NAME' },
    },
  ],
  'system-prompt-worker-agent': [
    {
      // CC 2.1.273 reversed 2.1.269: the commit/PR-skill routing ternary is
      // gone and the commit line is plain literal text, so the three leading
      // slots left and only the spawn-depth predicate and the Agent tool name
      // remain. The map carries by INDEX, so the 2.1.269 names landed on the
      // wrong two slots and the override rendered the fan-out bullet off the
      // skill flag. Resolved from the binary, not from position: the site is a
      // code-split module importing `bE` from chunk-6bqmgxzc.js (returns
      // CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, else the GrowthBook value) and
      // `St` from chunk-x4zvdyx6.js (the literal "Agent").
      identifiers: [0, 1],
      identifierMap: {
        0: 'MAX_SUBAGENT_SPAWN_DEPTH_FN',
        1: 'AGENT_TOOL_NAME',
      },
    },
    {
      // CC 2.1.269 wrapped the commit line in the commit/PR-skill routing
      // ternary `${q0e()?`…\`/${kP}\` skill…\`/${zR}\` skill…`:"…"}`, which
      // puts three NEW distinct vars AHEAD of the spawn-depth predicate. The
      // carried 2-slot map then named the routing flag
      // MAX_SUBAGENT_SPAWN_DEPTH_FN and the commit skill name AGENT_TOOL_NAME:
      // valid names on the wrong slots, so the override rendered the fan-out
      // bullet off the skill flag. Site: `You are a worker agent executing a
      // task assigned by the coordinator`; distinct vars in first-seen order:
      // q0e (shipSkillsInvocable), kP ("commit"), zR ("pr"), gw, ht.
      identifiers: [0, 1, 2, 3, 4],
      identifierMap: {
        0: 'COMMIT_AND_PR_SKILLS_CONFIG_FN',
        1: 'COMMIT_SKILL_NAME',
        2: 'CREATE_PR_SKILL_NAME',
        3: 'MAX_SUBAGENT_SPAWN_DEPTH_FN',
        4: 'AGENT_TOOL_NAME',
      },
    },
  ],
  'system-prompt-memory-instructions': [
    {
      // CC 2.1.247 hoisted the memory-file size-cap note into a new conditional
      // on the linking-instructions line — `${ll.join(`\n`)}${b?` ${sr}`:""}` —
      // where `b` is `skipIndex || noPrivateDir` and `sr` is the cap note. That
      // inserts TWO slots at 2 and 3, taking the array from 10 to 12, so every
      // carried label from slot 4 on slides by two. Nothing else sees it: the
      // apply is clean, four zeros are green and the smoke boots, while the
      // deployed override renders `${b}` — a bare boolean — as prompt text and
      // silently drops the save-exclusions, recalled-memory-verification and
      // project-skill-upkeep blocks. Roles resolved from the definitions in
      // module _601, not from position: Br is the type descriptions, Xt the
      // size cap, Pr the save exclusions, Yr the recalled-memory verification,
      // Ht the skill-upkeep text, qt the predicate that gates it.
      // Site: `Each memory is one file holding one fact`, function cl(e);
      // distinct vars in first-seen order: m, ll, b, sr, tn, p, v, er, rn, g,
      // Jn, Xn.
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      identifierMap: {
        0: 'MEMORY_LOCATION_CONTEXT',
        1: 'MEMORY_LINKING_INSTRUCTIONS',
        2: 'HAS_NO_INDEX_OR_PRIVATE_DIR',
        3: 'MEMORY_FILE_SIZE_CAP_NOTE',
        4: 'MEMORY_TYPE_DESCRIPTIONS',
        5: 'TEAM_MEMORY_SCOPE_NOTE',
        6: 'MEMORY_INDEX_POINTER_INSTRUCTIONS',
        7: 'MEMORY_SAVE_EXCLUSIONS',
        8: 'RECALLED_MEMORY_VERIFICATION_GUIDANCE',
        9: 'MEMORY_CITATION_INSTRUCTIONS',
        10: 'HAS_PROJECT_SKILL_UPKEEP_INSTRUCTIONS_FN',
        11: 'PROJECT_SKILL_UPKEEP_INSTRUCTIONS',
      },
    },
  ],
  'tool-description-edit': [
    {
      // CC 2.1.237 turned the Edit description's leading ternary from
      // `${r?"":cES()}` into `${r?uES():cES()}` — the empty-string true branch
      // became a function returning the outside-working-directory read rule.
      // That inserts a NEW slot at index 1 and shifts every later label by one,
      // so upstream's 4-slot map no longer matches the 5-slot identifiers array
      // and adoption is skipped, leaving generated TOOL_DESCRIPTION_EDIT_VAR_N
      // names. The overrides address the slots by their human names, so without
      // this the apply reports `Unresolved placeholder
      // ${SHOULD_OMIT_READ_BEFORE_EDIT_REQUIREMENT}` and skips the prompt
      // entirely. Derived from the site at `Performs exact string replacements`:
      // r, uES, cES, n, and the trailing guidelines note, in first-seen order.
      identifiers: [0, 1, 2, 3, 4],
      identifierMap: {
        0: 'SHOULD_OMIT_READ_BEFORE_EDIT_REQUIREMENT',
        1: 'OUTSIDE_WORKING_DIR_READ_REQUIREMENT_FN',
        2: 'MUST_READ_FIRST_FN',
        3: 'LINE_NUMBER_PREFIX_FORMAT',
        4: 'ADDITIONAL_EDIT_GUIDELINES_NOTE',
      },
    },
  ],
  // CC 2.1.288 added a --max-findings option: every literal "≤N findings" cap
  // in the code-review effort tiers became `${B(n)}` (B = the "≤N findings" /
  // "all findings" label fn, n = the cap parameter), inserting two slots at
  // the FRONT of each template and sliding every carried label. The carried
  // names were also already wrong before the shift (the 2.1.286 maps named the
  // Phase-2 verify block ANGLE_EFFICIENCY and the output fn ANGLE_ALTITUDE).
  // Derived from each builder's template, distinct vars in first-seen order;
  // vocabulary follows upstream's honest maps for the same builders under
  // their agent-prompt-code-review-part-* ids, keeping our names where ours
  // were already right (PHASE_0_GATHER_DIFF = K, AGENT_TOOL_NAME = ht).
  'skill-code-review-effort-medium': [
    {
      // Uo(e,o,n=8): B, n, K, ht, vt (Agent-unavailable fallback), je (the
      // eight finder angles), ue (cleanup/altitude candidate shape note),
      // Oo (Phase 2 1-vote 3-state verify), e (output fn), n.
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 8, 1],
      identifierMap: {
        0: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        1: 'MAX_FINDINGS',
        2: 'PHASE_0_GATHER_DIFF',
        3: 'AGENT_TOOL_NAME',
        4: 'AGENT_UNAVAILABLE_INSTRUCTIONS',
        5: 'BASE_FINDER_ANGLES_BLOCK',
        6: 'CLEANUP_AND_ALTITUDE_CANDIDATES_NOTE',
        7: 'THREE_STATE_VERIFY_PHASE',
        8: 'OUTPUT_FORMAT_FN',
      },
    },
  ],
  'skill-code-review-effort-high': [
    {
      // jo(e,o,n=10): as medium, but slot 7 is sa (Phase 2 recall-biased verify).
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 8, 1],
      identifierMap: {
        0: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        1: 'MAX_FINDINGS',
        2: 'PHASE_0_GATHER_DIFF',
        3: 'AGENT_TOOL_NAME',
        4: 'AGENT_UNAVAILABLE_INSTRUCTIONS',
        5: 'BASE_FINDER_ANGLES_BLOCK',
        6: 'CLEANUP_AND_ALTITUDE_CANDIDATES_NOTE',
        7: 'RECALL_BIASED_VERIFY_PHASE',
        8: 'OUTPUT_FORMAT_FN',
      },
    },
  ],
  'skill-code-review-effort-max-3': [
    {
      // Ho(e)(o,n,s=15), the xhigh/max fan-out tier: e (effort level), B, s,
      // K, ht, vt, Ao (the ten finder angles), ue, Oo, aa (Phase 3 sweep), o.
      identifiers: [0, 1, 2, 0, 3, 4, 5, 6, 7, 8, 9, 10, 2],
      identifierMap: {
        0: 'EFFORT_LEVEL',
        1: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        2: 'MAX_FINDINGS',
        3: 'PHASE_0_GATHER_DIFF',
        4: 'AGENT_TOOL_NAME',
        5: 'AGENT_UNAVAILABLE_INSTRUCTIONS',
        6: 'EXTENDED_FINDER_ANGLES_BLOCK',
        7: 'CLEANUP_AND_ALTITUDE_CANDIDATES_NOTE',
        8: 'THREE_STATE_VERIFY_PHASE',
        9: 'GAP_SWEEP_PHASE',
        10: 'OUTPUT_FORMAT_FN',
      },
    },
  ],
  'skill-code-review-effort-max': [
    {
      // da(e,o=15), the xhigh inline tier: B, o, K, Vo (correctness angles
      // A-C), Wo (reuse), z, Q, Z, we, ue, Ko (output-with-minimum wrapper),
      // e (output fn), o. No effort-level slot: "xhigh" is literal here.
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 1],
      identifierMap: {
        0: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        1: 'MAX_FINDINGS',
        2: 'PHASE_0_GATHER_DIFF',
        3: 'CORRECTNESS_ANGLES',
        4: 'ANGLE_REUSE',
        5: 'ANGLE_SIMPLIFICATION',
        6: 'ANGLE_EFFICIENCY',
        7: 'ANGLE_ALTITUDE',
        8: 'ANGLE_CONVENTIONS',
        9: 'CLEANUP_AND_ALTITUDE_CANDIDATES_NOTE',
        10: 'FORMAT_REVIEW_OUTPUT_WITH_MINIMUM_FINDINGS_FN',
        11: 'OUTPUT_FORMAT_FN',
      },
    },
    {
      // CC 2.1.328 Vs(e,o=15): W, o, V, Re (correctness angles A-C), _o
      // (angles D-E), wo (reuse), Z, ee, se, te, de, Eo (inline gap sweep),
      // Pe, e, o.
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 1],
      identifierMap: {
        0: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        1: 'MAX_FINDINGS',
        2: 'PHASE_0_GATHER_DIFF',
        3: 'CORRECTNESS_ANGLES',
        4: 'EXTRA_CORRECTNESS_ANGLES',
        5: 'ANGLE_REUSE',
        6: 'ANGLE_SIMPLIFICATION',
        7: 'ANGLE_EFFICIENCY',
        8: 'ANGLE_ALTITUDE',
        9: 'ANGLE_CONVENTIONS',
        10: 'CLEANUP_AND_ALTITUDE_CANDIDATES_NOTE',
        11: 'INLINE_GAP_SWEEP_PHASE',
        12: 'FORMAT_REVIEW_OUTPUT_WITH_MINIMUM_FINDINGS_FN',
        13: 'OUTPUT_FORMAT_FN',
      },
    },
  ],
  // CC 2.1.328 bugs-only tiers. Upstream's maps for these three are shifted
  // by one or more slots (max-5 put PHASE_0_GATHER_DIFF on the "5+1" flag).
  // Distinct vars in first-seen order; names follow the sibling tiers above
  // and agent-prompt-code-review-unavailable-agent-inline-mode.
  'skill-code-review-effort-max-5': [
    {
      // at(e,o)(r,h,g=15): e, o (bugs-only), W, g, V, gt, tt, eo (bugs-only
      // angles), Zt (ten angles), Ce, de, so, Ws, ao, r, _e.
      identifiers: [
        0, 1, 2, 3, 0, 4, 1, 1, 5, 6, 1, 7, 8, 1, 9, 10, 11, 12, 1, 13, 14, 3,
        1, 15,
      ],
      identifierMap: {
        0: 'EFFORT_LEVEL',
        1: 'IS_BUGS_ONLY_REVIEW',
        2: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        3: 'MAX_FINDINGS',
        4: 'PHASE_0_GATHER_DIFF',
        5: 'AGENT_TOOL_NAME',
        6: 'AGENT_UNAVAILABLE_INSTRUCTIONS',
        7: 'BUGS_ONLY_FINDER_ANGLES_BLOCK',
        8: 'EXTENDED_FINDER_ANGLES_BLOCK',
        9: 'CONVENTIONS_CANDIDATES_NOTE_FN',
        10: 'CLEANUP_AND_ALTITUDE_CANDIDATES_NOTE',
        11: 'THREE_STATE_VERIFY_PHASE',
        12: 'GAP_SWEEP_PHASE',
        13: 'ASSIGN_FINDING_SEVERITY_NOTE',
        14: 'OUTPUT_FORMAT_FN',
        15: 'FINDING_SEVERITY_OUTPUT_OPTIONS',
      },
    },
  ],
  'skill-code-review-effort-max-4': [
    {
      // xo(e,o=15): W, o, V, Re, _o, te, Ce, Eo, Pe, e, o, _e.
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 1, 10],
      identifierMap: {
        0: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        1: 'MAX_FINDINGS',
        2: 'PHASE_0_GATHER_DIFF',
        3: 'CORRECTNESS_ANGLES',
        4: 'EXTRA_CORRECTNESS_ANGLES',
        5: 'ANGLE_CONVENTIONS',
        6: 'CONVENTIONS_CANDIDATES_NOTE_FN',
        7: 'INLINE_GAP_SWEEP_PHASE',
        8: 'FORMAT_REVIEW_OUTPUT_WITH_MINIMUM_FINDINGS_FN',
        9: 'OUTPUT_FORMAT_FN',
        10: 'FINDING_SEVERITY_OUTPUT_OPTIONS',
      },
    },
  ],
  'skill-code-review-effort-high-3': [
    {
      // So(e,o=10): W, o, V, Re, te, Ce, Pe, e, o, _e.
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 1, 8],
      identifierMap: {
        0: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        1: 'MAX_FINDINGS',
        2: 'PHASE_0_GATHER_DIFF',
        3: 'CORRECTNESS_ANGLES',
        4: 'ANGLE_CONVENTIONS',
        5: 'CONVENTIONS_CANDIDATES_NOTE_FN',
        6: 'FORMAT_REVIEW_OUTPUT_WITH_MINIMUM_FINDINGS_FN',
        7: 'OUTPUT_FORMAT_FN',
        8: 'FINDING_SEVERITY_OUTPUT_OPTIONS',
      },
    },
  ],
  // CC 2.1.328 ai(e,o) hoisted the report-tool ternary into a local, so the
  // template's slots are now the bugs-only flag and that resolved sentence.
  'skill-code-review-applying-fixes': [
    {
      identifiers: [0, 1],
      identifierMap: {
        0: 'IS_BUGS_ONLY_REVIEW',
        1: 'FIX_REPORT_CLOSING_INSTRUCTION',
      },
    },
  ],
  // Q = forkEnabled() && forkAvailable, unchanged since 2.1.326; upstream
  // renamed it CAN_FORK_CONTEXT. Keep the carried name the override binds.
  'system-prompt-writing-subagent-prompts': [
    {
      identifiers: [0, 0],
      identifierMap: { 0: 'HAS_SUBAGENT_TYPE' },
    },
  ],
  'skill-code-review-effort-low-2': [
    {
      // Fo(e,o=4): B, o, e (ReportFindings-tool branch flag), xe (the "at
      // most **N findings**" phrase fn), ZP ("ReportFindings").
      identifiers: [0, 1, 2, 3, 1, 4, 3, 1, 4],
      identifierMap: {
        0: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        1: 'MAX_FINDINGS',
        2: 'HAS_REPORT_FINDINGS_TOOL',
        3: 'FORMAT_FINDINGS_LIMIT_PHRASE_FN',
        4: 'REPORT_FINDINGS_TOOL_NAME',
      },
    },
  ],
  'skill-code-review-effort-low-3': [
    {
      // qo(e,o=8): as low-2, plus n = min(4, cap), the findings floor.
      identifiers: [0, 1, 2, 3, 1, 4, 5, 5, 3, 1, 5, 5],
      identifierMap: {
        0: 'FORMAT_FINDINGS_LIMIT_LABEL_FN',
        1: 'MAX_FINDINGS',
        2: 'HAS_REPORT_FINDINGS_TOOL',
        3: 'FORMAT_FINDINGS_LIMIT_PHRASE_FN',
        4: 'REPORT_FINDINGS_TOOL_NAME',
        5: 'MIN_FINDINGS_TARGET',
      },
    },
  ],
  'skill-code-review-output-format': [
    {
      // Mo(e): e (the cap, or "all"), I (pluralize), ZP ("ReportFindings").
      identifiers: [0, 0, 1, 0, 0, 0, 0, 2],
      identifierMap: {
        0: 'MAX_FINDINGS',
        1: 'PLURALIZE_FN',
        2: 'REPORT_FINDINGS_TOOL_NAME',
      },
    },
  ],
  'skill-code-review-output-report-findings': [
    {
      // Do(e): ZP ("ReportFindings"), e (the cap, or "all"), I (pluralize).
      identifiers: [0, 1, 1, 2, 1, 1, 1, 1],
      identifierMap: {
        0: 'REPORT_FINDINGS_TOOL_NAME',
        1: 'MAX_FINDINGS',
        2: 'PLURALIZE_FN',
      },
    },
  ],
  'skill-code-review-output-findings-target': [
    {
      // Ko's injected floor: s = max(1, floor(min(cap, default) / 2)), I.
      identifiers: [0, 1, 0],
      identifierMap: {
        0: 'MIN_FINDINGS_TARGET',
        1: 'PLURALIZE_FN',
      },
    },
  ],
  'system-prompt-coordinator-mode': [
    {
      // CC 2.1.288 hoisted both comms-mode ternaries into locals —
      // k = t?S:"Every message you send is to the user." and
      // v = t?A:"briefly tell the user what you launched" — so the flag and
      // the comms note are gone as slots and slot 0 is the resolved routing
      // sentence. It also added Z2o(), the note on which server's copy of the
      // PR-activity tools to call when both are listed, after the
      // subscribe_pr_activity bullet. The carried map then sat one off at
      // every slot (Agent was COMMS_TOOL_CHANNEL_NOTE). Distinct vars in
      // first-seen order: k, ht, no, Ic, p, c, Z2o, s, l, v, oIe, u.
      identifiers: [
        0, 1, 2, 3, 4, 5, 6, 7, 1, 8, 2, 9, 1, 10, 2, 1, 11, 2, 3, 1, 2, 1, 3,
        2, 1, 1, 1, 2, 1, 2, 2, 2, 1, 1, 10, 2,
      ],
      identifierMap: {
        0: 'USER_MESSAGE_ROUTING_INSTRUCTION',
        1: 'AGENT_TOOL_NAME',
        2: 'SENDMESSAGE_TOOL_NAME',
        3: 'TASKSTOP_TOOL_NAME',
        4: 'WORKFLOW_CONDITIONAL_TOOL_NOTE',
        5: 'SKILL_TOOL_CONDITIONAL_NOTE',
        6: 'PREFERRED_PR_ACTIVITY_TOOL_COPY_NOTE_FN',
        7: 'CROSS_SESSION_PEERS_NOTE',
        8: 'WORKER_MODEL_PARAMETER_NOTE',
        9: 'POST_LAUNCH_COMMS_INSTRUCTION',
        10: 'SYSTEM_REMINDER_OPENING_TEXT',
        11: 'WORKER_TOOLS_INTRO_TEXT',
      },
    },
    {
      // CC 2.1.269 appended three distinct vars after the 2.1.257 twelve, so
      // slots 0-11 keep their names: S (the `Commit${S}` suffix naming the
      // commit skill), A (the `draft PR${A}` suffix) and v (the git
      // skill-routing bullet after the QA note). Names match upstream's
      // system-prompt-coordinator-mode-orchestration at the same slots.
      identifiers: [
        0, 1, 2, 3, 4, 5, 6, 7, 2, 8, 3, 0, 9, 2, 10, 3, 2, 11, 3, 4, 2, 3, 2,
        4, 3, 2, 2, 2, 12, 3, 2, 3, 3, 12, 3, 12, 13, 12, 12, 14, 2, 2, 10, 3,
        12,
      ],
      identifierMap: {
        ...COORDINATOR_MODE_2_1_257_MAP,
        12: 'WORKER_COMMIT_INSTRUCTION_SUFFIX',
        13: 'WORKER_PR_CREATION_INSTRUCTION_SUFFIX',
        14: 'WORKER_GIT_SKILL_ROUTING_NOTE',
      },
    },
    {
      // 2.1.257 shape — see COORDINATOR_MODE_2_1_257_MAP.
      identifiers: [
        0, 1, 2, 3, 4, 5, 6, 7, 2, 8, 3, 0, 9, 2, 10, 3, 2, 11, 3, 4, 2, 3, 2,
        4, 3, 2, 2, 2, 3, 2, 3, 3, 3, 2, 2, 10, 3,
      ],
      identifierMap: COORDINATOR_MODE_2_1_257_MAP,
    },
    {
      // CC 2.1.239 inserted the comms-mode gate's SECOND use — the launch-announce
      // ternary `${e?FjS:"briefly tell the user what you launched"}` — which adds
      // two positions and one distinct slot, taking the array from 33/10 to 35/11.
      // The 2.1.238 entry below then stops matching and the GENERATED map takes
      // over, and it is wrong at every slot for the usual reason: slot 0 is the
      // comms-mode CONDITION (`e`), not a tool, so every carried label slides.
      // Rendered, `${SENDMESSAGE_TOOL_NAME}` bound to `NjS` — which is not a tool
      // name at all but the whole comms-mode note — and the tool list read
      // `- **Your bare assistant text does NOT reach the user...** - Continue an
      // existing worker`. Wrong content, no crash: the apply is clean and only the
      // apply-safety harness sees it, and then only once the override actually
      // applies (it had been skipped entirely on an unbound label, so it never did).
      // Derived from the builder at `You are Claude Code, an AI assistant that
      // orchestrates software engineering tasks`, distinct vars in first-seen
      // order: e, NjS, Oi, Xm, nz, a, i, s, FjS, _xa, o — each named for what its
      // own pristine context shows it to be, not for the position it used to hold.
      identifiers: [
        0, 1, 2, 3, 4, 5, 6, 7, 2, 3, 0, 8, 2, 9, 2, 10, 3, 4, 2, 3, 2, 4, 3, 2,
        2, 2, 3, 2, 3, 3, 3, 2, 2, 9, 3,
      ],
      identifierMap: {
        0: 'COMMS_MODE_FLAG',
        1: 'EVERY_MESSAGE_TO_USER_NOTE',
        2: 'AGENT_TOOL_NAME',
        3: 'SENDMESSAGE_TOOL_NAME',
        4: 'TASKSTOP_TOOL_NAME',
        5: 'WORKFLOW_CONDITIONAL_TOOL_NOTE',
        6: 'SKILL_TOOL_CONDITIONAL_NOTE',
        7: 'CROSS_SESSION_PEERS_NOTE',
        8: 'LAUNCH_ANNOUNCE_NOTE',
        9: 'SYSTEM_REMINDER_OPENING_TEXT',
        10: 'WORKER_TOOLS_INTRO_TEXT',
      },
    },
    {
      // CC 2.1.238 inserted a conditional Skill-tool bullet (`i`) between the
      // workflow note and the cross-session peers note, taking the prompt from
      // 9 distinct slots to 10 and from 32 positions to 33. That is a new
      // identifiers array, so the 2.1.234 entry below stops matching and the
      // GENERATED map takes over — and the generated map is wrong at every
      // slot, because slot 0 is the `Every message you send is to the user.`
      // conditional rather than a tool, so every carried label slides by one.
      // Rendered, that reads `- **${SENDMESSAGE_TOOL_NAME}** - Spawn a new
      // worker` and `- **${WORKFLOW_CONDITIONAL_TOOL_NOTE}** - Stop a running
      // worker`: valid names bound to the wrong slots, no crash, wrong content.
      // Derived from the builder at `You are Claude Code, an AI assistant that
      // orchestrates software engineering tasks`, distinct vars in first-seen
      // order: l, Ci, Zm, H3, a, i, s, c, __a, o.
      identifiers: [
        0, 1, 2, 3, 4, 5, 6, 1, 2, 7, 1, 8, 1, 9, 2, 3, 1, 2, 1, 3, 2, 1, 1, 1,
        2, 1, 2, 2, 2, 1, 1, 8, 2,
      ],
      identifierMap: {
        0: 'EVERY_MESSAGE_TO_USER_NOTE',
        1: 'AGENT_TOOL_NAME',
        2: 'SENDMESSAGE_TOOL_NAME',
        3: 'TASKSTOP_TOOL_NAME',
        4: 'WORKFLOW_CONDITIONAL_TOOL_NOTE',
        5: 'SKILL_TOOL_CONDITIONAL_NOTE',
        6: 'CROSS_SESSION_PEERS_NOTE',
        7: 'LAUNCH_ANNOUNCE_NOTE',
        8: 'SYSTEM_REMINDER_OPENING_TEXT',
        9: 'WORKER_TOOLS_INTRO_TEXT',
      },
    },
    {
      // CC 2.1.234: Anthropic added the `<system-reminder>` opening-text slot
      // (`aJs`) between LAUNCH_ANNOUNCE_NOTE and the worker-tools intro, which
      // renumbers everything after slot 6 and makes the generated map name slot
      // 0 (the `Every message you send is to the user.` conditional) after the
      // Agent tool. Derived from PIb() in the pristine bundle: a, di, lm, F4, s,
      // i, l, aJs, o in first-seen order.
      identifiers: [
        0, 1, 2, 3, 4, 5, 1, 2, 6, 1, 7, 1, 8, 2, 3, 1, 2, 1, 3, 2, 1, 1, 1, 2,
        1, 2, 2, 2, 1, 1, 7, 2,
      ],
      identifierMap: {
        0: 'EVERY_MESSAGE_TO_USER_NOTE',
        1: 'AGENT_TOOL_NAME',
        2: 'SENDMESSAGE_TOOL_NAME',
        3: 'TASKSTOP_TOOL_NAME',
        4: 'WORKFLOW_CONDITIONAL_TOOL_NOTE',
        5: 'CROSS_SESSION_PEERS_NOTE',
        6: 'LAUNCH_ANNOUNCE_NOTE',
        7: 'SYSTEM_REMINDER_OPENING_TEXT',
        8: 'WORKER_TOOLS_INTRO_TEXT',
      },
    },
    {
      identifiers: [
        0, 1, 2, 3, 4, 5, 1, 2, 6, 1, 1, 7, 2, 3, 1, 2, 1, 3, 2, 1, 1, 1, 2, 1,
        2, 2, 2, 1, 1, 2,
      ],
      identifierMap: {
        0: 'EVERY_MESSAGE_TO_USER_NOTE',
        1: 'AGENT_TOOL_NAME',
        2: 'SENDMESSAGE_TOOL_NAME',
        3: 'TASKSTOP_TOOL_NAME',
        4: 'WORKFLOW_CONDITIONAL_TOOL_NOTE',
        5: 'CROSS_SESSION_PEERS_NOTE',
        6: 'LAUNCH_ANNOUNCE_NOTE',
        7: 'WORKER_TOOLS_INTRO_TEXT',
      },
    },
    {
      identifiers: [
        0, 1, 2, 3, 4, 5, 2, 5, 5, 2, 1, 2, 6, 1, 1, 7, 2, 3, 1, 2, 1, 3, 2, 1,
        1, 1, 2, 1, 2, 2, 2, 1, 1, 2,
      ],
      identifierMap: {
        0: 'EVERY_MESSAGE_TO_USER_NOTE',
        1: 'AGENT_TOOL_NAME',
        2: 'SENDMESSAGE_TOOL_NAME',
        3: 'TASKSTOP_TOOL_NAME',
        4: 'WORKFLOW_CONDITIONAL_TOOL_NOTE',
        5: 'LISTAGENTS_TOOL_NAME',
        6: 'LAUNCH_ANNOUNCE_NOTE',
        7: 'WORKER_TOOLS_INTRO_TEXT',
      },
    },
  ],
  // 2.1.224 grew this from one slot to three, and fuzzy carryover kept the old
  // 2.1.221 name on slot 0 — which is now the WRONG slot. Verified at the
  // emission site: `…| \`"main"\` | The main conversation (background subagents
  // only) |${t}${""}\n\n…already rendered to the user.${n}${e?'\n\n## Protocol
  // responses (legacy)…':""}`, so t = the cross-session recipient rows, n = the
  // "## Cross-session" section, and e = the legacy-protocol flag at slot 2.
  // Upstream does not ship this prompt, so auditMisbinds had no reference.
  // 2.1.280 inserted a parallel-worktree note ahead of the remote-isolation
  // predicate: `…returned in the result.${B?`\n- ${B}`:""}${C3t()?'…remote…':""}
  // ${h6()?`…`:Aa()?`…`:""}${j}${he}\n\n${M?_e:Me}` in `w8r`, where B is the
  // "give EACH `isolation: \"worktree\"`" sentence. Fuzzy carryover kept every
  // later label on its old slot number, so each one named its left neighbour.
  // 2.1.294 put the continue note behind a flag: `${g?`To continue … use
  // ${SendMessage} … A new ${Agent} call`:`… cannot be continued from here.
  // Every ${Agent} call`}`, so a new slot 6 lands ahead of the tool names and
  // every later label moves up one.
  'tool-description-agent-usage-notes': [
    {
      identifiers: [
        0, 1, 2, 3, 2, 4, 2, 5, 3, 6, 7, 8, 8, 5, 9, 10, 8, 11, 11, 12, 13, 14,
        15, 16, 5, 17, 18,
      ],
      identifierMap: {
        0: 'TOOL_BASE_DESCRIPTION',
        1: 'WHEN_NOT_TO_USE_NOTE',
        2: 'CAN_RUN_BACKGROUND_AGENTS',
        3: 'IS_BACKGROUND_AGENTS_OPT_IN',
        4: 'IS_FORK_SUBAGENT_FEATURE_ENABLED',
        5: 'CAN_FORK_CONTEXT',
        6: 'IS_AGENT_CONTINUE_AVAILABLE',
        7: 'SEND_MESSAGE_TOOL_NAME',
        8: 'AGENT_TOOL_NAME',
        9: 'PROCESS_ENV',
        10: 'IS_DEFAULT_SUBAGENT_STEERING_MODE',
        11: 'PARALLEL_WORKTREE_ISOLATION_NOTE',
        12: 'IS_REMOTE_ISOLATION_AVAILABLE_FN',
        13: 'IS_IN_PROCESS_TEAMMATE_CONTEXT_FN',
        14: 'IS_TEAMMATE_CONTEXT_FN',
        15: 'FORK_USAGE_GUIDELINES',
        16: 'WRITING_SUBAGENT_PROMPTS_GUIDANCE',
        17: 'FORK_CAPABLE_SUBAGENT_DELEGATION_EXAMPLES',
        18: 'NON_FORK_SUBAGENT_DELEGATION_EXAMPLES',
      },
    },
    {
      identifiers: [
        0, 1, 2, 2, 3, 2, 4, 5, 6, 4, 7, 8, 6, 9, 9, 10, 11, 12, 13, 14, 4, 15,
        16,
      ],
      identifierMap: {
        0: 'TOOL_BASE_DESCRIPTION',
        1: 'WHEN_NOT_TO_USE_NOTE',
        2: 'CAN_RUN_BACKGROUND_AGENTS',
        3: 'IS_FORK_SUBAGENT_FEATURE_ENABLED',
        4: 'CAN_FORK_CONTEXT',
        5: 'SEND_MESSAGE_TOOL_NAME',
        6: 'AGENT_TOOL_NAME',
        7: 'PROCESS_ENV',
        8: 'IS_DEFAULT_SUBAGENT_STEERING_MODE',
        9: 'PARALLEL_WORKTREE_ISOLATION_NOTE',
        10: 'IS_REMOTE_ISOLATION_AVAILABLE_FN',
        11: 'IS_IN_PROCESS_TEAMMATE_CONTEXT_FN',
        12: 'IS_TEAMMATE_CONTEXT_FN',
        13: 'FORK_USAGE_GUIDELINES',
        14: 'WRITING_SUBAGENT_PROMPTS_GUIDANCE',
        15: 'FORK_CAPABLE_SUBAGENT_DELEGATION_EXAMPLES',
        16: 'NON_FORK_SUBAGENT_DELEGATION_EXAMPLES',
      },
    },
  ],
  'tool-description-sendmessagetool': [
    {
      identifiers: [0, 1, 2],
      identifierMap: {
        0: 'CROSS_SESSION_RECIPIENT_ROWS',
        1: 'CROSS_SESSION_SECTION',
        2: 'SHOULD_INCLUDE_LEGACY_PROTOCOL_RESPONSES',
      },
    },
    {
      identifiers: [0, 1, 0, 2, 3, 0],
      identifierMap: {
        0: 'IS_MESSAGING_BEYOND_OWN_AGENTS_DISABLED',
        1: 'CROSS_SESSION_RECIPIENT_ROWS',
        2: 'CROSS_SESSION_SECTION',
        3: 'SHOULD_INCLUDE_LEGACY_PROTOCOL_RESPONSES',
      },
    },
  ],
  'tool-description-bash-git-commit-and-pr-creation-instructions': {
    identifiers: [
      0, 1, 1, 2, 1, 1, 3, 4, 1, 1, 5, 6, 6, 2, 7, 8, 9, 9, 3, 4, 10, 10,
    ],
    identifierMap: {
      0: 'LOADED_COMMANDS_CONTEXT',
      1: 'COMMIT_CO_AUTHORED_BY_CLAUDE_CODE',
      2: 'BASH_TOOL_NAME',
      3: 'GET_TODO_TOOL_FN',
      4: 'TASK_TOOL_NAME',
      5: 'PR_INSTRUCTIONS_PREFIX',
      6: 'PR_WRITING_GUIDANCE_BLOCK',
      7: 'PR_SUMMARY_TEMPLATE_FN',
      8: 'PR_TEST_PLAN_TEMPLATE_FN',
      9: 'PR_GENERATED_WITH_CLAUDE_CODE',
      10: 'PR_COMMON_OPERATIONS_NOTE',
    },
  },
  'tool-parameter-artifact-supporting-files-2': [
    {
      // New in CC 2.1.261: the Artifact `files` parameter grew a second, longer
      // description for the copy-from surface, and its one slot is the cap on
      // how many source Artifact versions a single publish may copy from
      // (`at most ${xfe} source Artifact versions per publish`, @13389301).
      // The generated map came back EMPTY for it, so `syncPrompt` stubbed the
      // override with `${UNKNOWN_0}` — an unbound label, which makes the whole
      // override inert (the apply skips the file). Named from the binary site.
      identifiers: [0],
      identifierMap: {
        0: 'MAX_SOURCE_ARTIFACT_VERSIONS_PER_PUBLISH',
      },
    },
  ],
  // CC 2.1.284 moved /loop's status-update timing into shared helpers
  // (chunk-4expsfkw.js `Nln`, the loop skill's `O()` steps34/rearmUpdate) and
  // added PR Steward gates, inserting slots ahead of existing ones in the seven
  // prompts below. The by-index carry bound valid names to the wrong vars.
  // Every map is resolved from the module's definitions and the identifiers
  // arrays were reproduced from the templates' distinct vars.
  'system-prompt-monitor-fallback-heartbeat-guidance': [
    {
      // Autonomous-tick module chunk-s3c3fm9y.js `d()`: Tl ("Monitor"),
      // Dw ("TaskList"), n (local "Immediately before/After re-arming, …"
      // sentence), Nln (status-update visibility fn), Cl ("ScheduleWakeup"),
      // ug ("TaskStop"). Names match upstream's 2.1.285 map, which labels
      // slot 4 as the ScheduleWakeup tool (the `call … with stop: true` one).
      identifiers: [0, 1, 0, 2, 3, 4, 5, 1],
      identifierMap: {
        0: 'MONITOR_TOOL_NAME',
        1: 'TASK_LIST_TOOL_NAME',
        2: 'REARM_STATUS_UPDATE_INSTRUCTION',
        3: 'LOOP_STATUS_UPDATE_VISIBILITY_GUIDANCE_FN',
        4: 'SCHEDULE_WAKEUP_TOOL_NAME',
        5: 'TASK_STOP_TOOL_NAME',
      },
    },
  ],
  'skill-loop-slash-command-dynamic-mode': [
    {
      // Loop skill chunk-b82ys6y1.js `C()`: s (PR Steward label-check block or
      // ""), R (cloud-first offer fn), x (cron table), e_ ("CronCreate"), Phe
      // (recurringMaxAgeMs in days), iA ("CronDelete"), M (confirmation
      // suffix fn), h (dynamic-mode instructions), e (user input).
      identifiers: [0, 1, 2, 3, 4, 5, 6, 7, 8],
      identifierMap: {
        0: 'PR_STEWARD_LABEL_CHECK_BLOCK',
        1: 'ADDITIONAL_PARSING_NOTES_FN',
        2: 'CRON_CONVERSION_RULES',
        3: 'CRON_CREATE_TOOL_NAME',
        4: 'CANCEL_TIMEFRAME_DAYS',
        5: 'CRON_DELETE_TOOL_NAME',
        6: 'LOOP_CONFIRMATION_SUFFIX_FN',
        7: 'DYNAMIC_MODE_INSTRUCTIONS',
        8: 'USER_INPUT',
      },
    },
  ],
  'agent-prompt-agent-hook': [
    {
      // Hook agent XOt(): Et (task intro), Y (transcript path), F
      // (`h.remoteCall!==void 0`, the new served-for-another-machine branch),
      // bi ("StructuredOutput", chunk-1pns8tdv.js).
      identifiers: [0, 1, 1, 2, 3],
      identifierMap: {
        0: 'HOOK_EVALUATION_TASK_PROMPT',
        1: 'TRANSCRIPT_PATH',
        2: 'IS_REMOTE_HOOK_CALL',
        3: 'STRUCTURED_OUTPUT_TOOL_NAME',
      },
    },
    {
      // A later shape appends the verdict-instructions block. Upstream's
      // 2.1.295 map renames it; the name stays as shipped in 2.8.41.
      identifiers: [0, 1, 1, 2, 3, 4],
      identifierMap: {
        0: 'HOOK_EVALUATION_TASK_PROMPT',
        1: 'TRANSCRIPT_PATH',
        2: 'IS_REMOTE_HOOK_CALL',
        3: 'STRUCTURED_OUTPUT_TOOL_NAME',
        4: 'AGENT_PROMPT_AGENT_HOOK_VAR_4',
      },
    },
  ],
  'agent-prompt-pr-follow-up-cron': [
    {
      // /autofix-pr Xe(u,t,o,h): Ie ("Babysit PR "), u (PR ref owner/repo#N;
      // upstream's label kept), o (PR number), t (owner/repo), D (gTn():
      // tengu_federated_flask PR Steward gate, adds `,labels`), iA
      // ("CronDelete"), M (PR Steward label-handling note or ""), h (custom
      // autofix-instructions note).
      identifiers: [0, 1, 2, 3, 4, 3, 2, 5, 6, 7],
      identifierMap: {
        0: 'PR_INSTRUCTIONS_PREFIX',
        1: 'PR_GENERATED_WITH_CLAUDE_CODE',
        2: 'PR_NUMBER',
        3: 'GITHUB_REPOSITORY',
        4: 'IS_PR_STEWARD_ENABLED',
        5: 'CRON_DELETE_TOOL_NAME',
        6: 'PR_STEWARD_LABEL_HANDLING_NOTE',
        7: 'PR_COMMON_OPERATIONS_NOTE',
      },
    },
  ],
  'skill-dynamic-pacing-loop-execution': [
    {
      // Loop skill chunk-b82ys6y1.js `g()` dynamic branch: h (task label), Tl
      // ("Monitor"), v (arming fn), Cl ("ScheduleWakeup"), b (re-arm fn), E
      // (O().steps34: confirm + decide steps 3-4), I (O().rearmUpdate fn), m
      // (dynamic sentinel), ug ("TaskStop"), Dw ("TaskList"), k (loop-outcome
      // report fn), w (away-user outcome fn).
      identifiers: [0, 1, 2, 3, 4, 5, 6, 3, 7, 1, 3, 8, 1, 9, 10, 11],
      identifierMap: {
        0: 'TASK_RUN_LABEL',
        1: 'MONITOR_TOOL_NAME',
        2: 'MONITOR_ARMING_GUIDANCE_FN',
        3: 'SCHEDULE_WAKEUP_TOOL_NAME',
        4: 'MONITOR_REARM_GUIDANCE_FN',
        5: 'LOOP_CONFIRM_AND_DECIDE_STEPS',
        6: 'REARM_UPDATE_ORDER_FN',
        7: 'DYNAMIC_MODE_SENTINEL',
        8: 'TASK_STOP_TOOL_NAME',
        9: 'TASK_LIST_TOOL_NAME',
        10: 'LOOP_OUTCOME_REPORT_FN',
        11: 'ADDITIONAL_INFO_FN',
      },
    },
  ],
  'skill-loop-self-pacing-mode': [
    {
      // Loop skill chunk-b82ys6y1.js `C()` `h`: Tl, v, Cl, b, r (O().steps34),
      // n (O().rearmUpdate fn), ug, Dw, k, w — same roles as the dynamic
      // pacing prompt above.
      identifiers: [0, 1, 2, 3, 4, 5, 2, 0, 2, 6, 0, 7, 8, 9],
      identifierMap: {
        0: 'MONITOR_TOOL_NAME',
        1: 'MONITOR_ARMING_GUIDANCE_FN',
        2: 'SCHEDULE_WAKEUP_TOOL_NAME',
        3: 'MONITOR_REARM_GUIDANCE_FN',
        4: 'LOOP_CONFIRM_AND_DECIDE_STEPS',
        5: 'REARM_UPDATE_ORDER_FN',
        6: 'TASK_STOP_TOOL_NAME',
        7: 'TASK_LIST_TOOL_NAME',
        8: 'LOOP_OUTCOME_REPORT_FN',
        9: 'ADDITIONAL_INFO_FN',
      },
    },
  ],
  'agent-prompt-security-monitor-for-autonomous-agent-actions': [
    {
      // g$e(e=ah): AZe (host-context line guidance), n (`_Ho[e]`, the
      // baseline/candidate wording object read as .boundBullet,
      // .classifierBypassTail, …), g (`XP()?` ${mkt}`:""`), r and s (both "").
      identifiers: [0, 1, 2, 3, 4, 1, 1, 1, 1],
      identifierMap: {
        0: 'HOST_CONTEXT_LINE_GUIDANCE',
        1: 'CLASSIFIER_WORDING_VARIANT',
        2: 'PASTED_CONTENT_TRUST_RULE_BLOCK',
        3: 'EMPTY_STRING',
        4: 'EMPTY_SESSION_RULE_SLOT',
      },
    },
  ],
  // Upstream's 2.1.295 maps rename these generated slot names under an
  // unchanged layout. The names stay as shipped in 2.8.41 so overrides written
  // against it keep binding.
  'system-reminder-remote-chrome-browser-extension-not-connected': [
    {
      identifiers: [0, 1],
      identifierMap: {
        0: 'CHROME_EXTENSION_URL',
        1: 'SYSTEM_REMINDER_REMOTE_CHROME_BROWSER_EXTENSION_NOT_CONNECTED_VAR_1',
      },
    },
  ],
  'agent-prompt-hook-condition-evaluator': [
    {
      identifiers: [0],
      identifierMap: { 0: 'AGENT_PROMPT_HOOK_CONDITION_EVALUATOR_VAR_0' },
    },
  ],
  'agent-prompt-hook-condition-evaluator-stop': [
    {
      identifiers: [0],
      identifierMap: { 0: 'AGENT_PROMPT_HOOK_CONDITION_EVALUATOR_STOP_VAR_0' },
    },
  ],
  // CC 2.1.295 split the AskUserQuestion description: the base keeps the old
  // id and this plan-mode arm renders it through slot 0. Upstream names the
  // same layout under the base id, so adoption cannot reach it.
  'tool-description-askuserquestion-plan-mode-note': [
    {
      identifiers: [0, 1, 2],
      identifierMap: {
        0: 'ASKUSERQUESTION_BASE_DESCRIPTION',
        1: 'ENTER_PLAN_MODE_TOOL_NAME',
        2: 'EXIT_PLAN_MODE_TOOL_NAME',
      },
    },
  ],
  // CC 2.1.295 reworded the body past fuzzy carryover, so the classification
  // cache restored the id with generated names. The slots are unchanged.
  'tool-description-artifact-design-skill-loading-guidance-app-wording-2': [
    {
      identifiers: [0, 1, 2, 0, 3, 4, 5],
      identifierMap: {
        0: 'ARTIFACT_DESIGN_SKILL_NAME',
        1: 'WORKSHOP_SKILL_NAME',
        2: 'ARTIFACT_DIAGRAMMING_SKILL_NAME',
        3: 'TOOL_DESCRIPTION_ARTIFACT_DESIGN_SKILL_LOADING_GUIDANCE_APP_WORDING_2_VAR_3',
        4: 'TOOL_DESCRIPTION_ARTIFACT_DESIGN_SKILL_LOADING_GUIDANCE_APP_WORDING_2_VAR_4',
        5: 'TOOL_DESCRIPTION_ARTIFACT_DESIGN_SKILL_LOADING_GUIDANCE_APP_WORDING_2_VAR_5',
      },
    },
  ],
  // Upstream names by position; slots 18-20 are the earlier-reviews sentence
  // builder, the review-comment snapshot it reads and the pull request lookup.
  'skill-steward-start-pull-request-watch': [
    {
      identifiers: [
        0, 1, 2, 2, 3, 4, 5, 6, 7, 8, 7, 9, 10, 11, 4, 12, 6, 13, 14, 2, 15, 16,
        17, 15, 17, 12, 1, 18, 19, 20, 15, 20, 15, 15, 21, 2, 2, 15, 22, 23, 2,
        24, 1, 1, 25, 2, 26,
      ],
      identifierMap: {
        0: 'STEWARD_COMMAND_NAME',
        1: 'SHOULD_REVIEW',
        2: 'WATCHED_PULL_REQUEST',
        3: 'COMMAND_LEADING_NOTE',
        4: 'TERMS_ALREADY_SHOWN',
        5: 'TERMS_SHOWN_NOTE',
        6: 'FORMAT_QUOTED_LINES_FN',
        7: 'STARTUP_SUMMARY_LINES',
        8: 'BUILD_STARTUP_REPLY_INSTRUCTIONS_FN',
        9: 'WATCH_TERMS',
        10: 'AUTO_MERGE_WARNING_GUIDANCE',
        11: 'USE_FOLDED_TERMS',
        12: 'USER_WATCH_COMMAND',
        13: 'FULL_TERMS_LINES',
        14: 'BUILD_WATCH_RULES_FN',
        15: 'WATCH_COMMANDS',
        16: 'STOP_COMMAND',
        17: 'UNCOMMITTED_WORK_NOTICE_SHOWN',
        18: 'DESCRIBE_EARLIER_REVIEWS_FN',
        19: 'COMMENT_SNAPSHOT',
        20: 'PULL_REQUEST_LOOKUP',
        21: 'REVIEW_TOOL_GUIDANCE',
        22: 'SCHEDULE_WAKEUP_TOOL_NAME',
        23: 'FORMAT_WATCH_PROMPT_FN',
        24: 'FIRST_PASS_DELAY_SECONDS',
        25: 'BUILD_WAIT_AND_STOP_GUIDANCE_FN',
        26: 'REPORT_BEFORE_WAKE',
      },
    },
  ],
  // Upstream names by position; slot 0 is /ship-local, slot 2 the push outcome,
  // slot 9 why no watch started and slot 10 the usage-billing note.
  'skill-steward-review-only': [
    {
      identifiers: [
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 17,
        17, 18, 17, 17, 19, 11, 17, 17, 17, 18, 17, 17, 12, 13, 12, 12, 13, 20,
      ],
      identifierMap: {
        0: 'SHIP_LOCAL_COMMAND_NAME',
        1: 'COMMAND_LEADING_NOTE',
        2: 'PUSH_OUTCOME',
        3: 'IS_IN_A_ROW_FIELD',
        4: 'PRIOR_COMMAND_OUTPUT_NOTE',
        5: 'BUILD_REPLY_OPENING_INSTRUCTIONS_FN',
        6: 'STARTUP_SUMMARY_LINES',
        7: 'TERMS_DISPLAY',
        8: 'TERMS_WERE_SHOWN_FIELD',
        9: 'WATCH_NOT_STARTED_REASON',
        10: 'USAGE_BILLING_NOTE',
        11: 'REVIEW_EFFORT',
        12: 'MAY_FIX_FINDINGS',
        13: 'MAY_RUN_REVIEWED_CODE',
        14: 'HOSTED_AGENT_TAKEOVER',
        15: 'WATCH_START_REFUSAL',
        16: 'REVIEW_TOOL_GUIDANCE',
        17: 'PULL_REQUEST_LOOKUP',
        18: 'LOOKUP_KIND_FIELD',
        19: 'FETCH_BASE_COMMAND',
        20: 'PROTECTED_EDIT_PATHS',
      },
    },
  ],
};

const NEW_PROMPT_ASSIGNMENTS = [
  // 2.1.330 ships two design-sync skills side by side, the claude.ai/design
  // one and one that publishes to a Design System artifact, each with its own
  // Storybook source-shape sub-skill. Both SKILL.md files say `name:
  // design-sync`, so frontmatter inference gives them one id and the
  // disambiguator numbers them by position. The claude.ai/design files keep
  // the old ids; the artifact files get their own.
  {
    matcher: t =>
      t.startsWith(
        '---\nname: design-sync\ndescription: Publish a React design system to a Design System artifact'
      ),
    name: 'Skill: design-sync (Design System artifact)',
    id: 'skill-design-sync-artifact',
    description:
      'Bundled design-sync skill that publishes a React design system to a Design System artifact on claude.ai instead of claude.ai/design.',
  },
  {
    matcher: t =>
      t.startsWith('# Storybook source shape') &&
      t.includes('the same bundle the design agent builds with'),
    name: 'Skill: /design-sync Storybook source shape (Design System artifact)',
    id: 'skill-design-sync-artifact-storybook-source-shape',
    description:
      'Storybook source-shape sub-skill of the design-sync skill that publishes to a Design System artifact.',
  },
  // 2.1.330 Phase 0 of the code-review skill diffs against origin/HEAD unless
  // a target is named; the @{upstream} wording survives as a separate branch.
  {
    matcher: t =>
      t.startsWith('## Phase 0 — Gather the diff\n\nUnless a review target'),
    name: 'Skill: Code Review (Phase 0 — gather the diff)',
    id: 'skill-code-review-phase-0-gather-diff',
    description:
      'Phase 0 of the code-review skill: gather the unified diff under review against origin/HEAD unless a review target is named.',
  },
  {
    matcher: t =>
      t.startsWith(
        '## Phase 0 — Gather the diff\n\nRun \\`git diff @{upstream}'
      ),
    name: 'Skill: Code Review (Phase 0 — upstream diff)',
    id: 'skill-code-review-phase-0-gather-diff-upstream',
    description:
      'Phase 0 branch of the code-review skill that diffs against the upstream branch, falling back to main or HEAD~1.',
  },
  // 2.1.233 — the OTHER branch of four conditionals whose first branch is a
  // catalogued slot literal. Both branches share the phrase the slot-literal
  // allowlist is keyed on, so both capture and both want the same name; the
  // disambiguator then suffixes one `-2` and it inherits a description of its
  // sibling. Name each branch for what it actually says instead. These are
  // curated per-string decisions, so they belong here rather than in the
  // allowlist, and they run before applySlotLiteralNames.
  {
    // `n = embedded ? `- Use \`find\` via ${Glob} …` : `- Use ${Glob} …``
    matcher: t =>
      t.startsWith('- Use ${') && t.includes('for broad file pattern matching'),
    name: 'Agent Prompt: Explore — file pattern matching, dedicated tool',
    id: 'agent-prompt-explore-glob-dedicated-tool-line',
    description:
      "The Explore agent's file-pattern-matching instruction in the variant that names a dedicated tool, rather than routing `find` through Bash.",
  },
  {
    matcher: t =>
      t.startsWith('- Use ${') &&
      t.includes('for searching file contents with regex'),
    name: 'Agent Prompt: Explore — content search, dedicated tool',
    id: 'agent-prompt-explore-grep-dedicated-tool-line',
    description:
      "The Explore agent's content-search instruction in the variant that names a dedicated tool, rather than routing `grep` through Bash.",
  },
  {
    // The no-suggestion branch of the unknown-command message.
    matcher: t =>
      t.startsWith('Unknown command: /') && !t.includes('Did you mean'),
    name: 'System Prompt: Unknown slash command, no suggestion',
    id: 'system-prompt-unknown-slash-command-no-suggestion',
    description:
      'The unknown-command message returned to the model when no near-match command name was found to suggest.',
  },
  {
    // The Remote Control refusal without the consumed-token clause.
    matcher: t =>
      t.startsWith('/${') &&
      t.includes("isn't available over Remote Control") &&
      !t.includes('consumedToken'),
    name: 'System Prompt: Slash command unavailable over Remote Control (bare)',
    id: 'system-prompt-slash-command-unavailable-over-remote-control-bare',
    description:
      'The Remote Control refusal in the form that names only the command, without the consumed-token clause its sibling carries.',
  },
  // 2.1.228 — the two genuine holes found by the content-coverage gate
  // (tools/checkPromptCoverage.mjs). Both are TOOL DESCRIPTIONS, so they reach
  // the model on every session that exposes the tool, and both are instances of
  // the class the gate exists to catch: Claude Code ships MORE THAN ONE
  // description for the same tool on different code paths, and a name-level diff
  // sees nothing wrong because a sibling description is already catalogued under
  // the obvious id.
  //
  // Both extract cleanly and neither is hard-excluded; they were simply rejected
  // by the prose-quality gate, which a NEW_PROMPT_ASSIGNMENTS hit bypasses.
  {
    // A THIRD TodoWrite description, alongside tool-description-todowrite and
    // tool-description-todowrite-concise. Opens "Update the todo list…" where
    // the other two open "Use this tool to create…" and "Create and update…".
    matcher: t =>
      t.startsWith('Update the todo list for the current session') &&
      t.includes('To be used proactively and often'),
    name: 'Tool Description: TodoWrite (proactive-update variant)',
    id: 'tool-description-todowrite-proactive-update-guidance',
    description:
      'A third TodoWrite description Claude Code ships on a separate code path, pressing for proactive and frequent updates and for keeping exactly one task in_progress.',
  },
  {
    // The MemoryWrite tool description. We catalogue 28 memory-write RESULTS and
    // the good-memory criteria, but not the description itself — it carries the
    // if_version contract, which is the part that governs whether the model can
    // overwrite a document it has not read.
    matcher: t =>
      t.startsWith('Create or update a memory document with full content') &&
      t.includes('if_version'),
    name: 'Tool Description: MemoryWrite',
    id: 'tool-description-memorywrite-prompt',
    description:
      "The MemoryWrite tool description: writing a full memory document to a connected store, and the if_version contract that stops the model overwriting content it hasn't read.",
  },
  // 2.1.219 — ten fuzzy-carryover misses. Every one is still in the binary with a
  // bound override; Anthropic reworded each prompt's OPENING (inside FUZZY_PREFIX's
  // first 100 chars), so the carried name dropped. Four extracted anonymous; five
  // were additionally rejected by the prose-quality gate and only surfaced as
  // classify candidates (a NEW_PROMPT_ASSIGNMENTS hit bypasses that gate). Restoring
  // our established ids is what keeps the existing overrides bound — without these
  // the classify phase mints fresh ids and every override orphans.
  {
    // The claude-api skill's shared/model-migration.md, grown 145,946 -> 176,402 ch
    // by the "Migrating to Claude Opus 5" chapter. It QUOTES the whole
    // "# Communicating with the user" block, so the disambiguator collided it with
    // system-prompt-communicating-with-the-user and emitted "...-2".
    matcher: t =>
      t.includes('# Model Migration Guide') && t.includes('If you arrived via'),
    name: 'Skill: Model migration guide',
    id: 'skill-model-migration-guide',
    description:
      "The claude-api skill's model-migration reference (shared/model-migration.md), read by `/claude-api migrate`: per-model breaking changes, behavioral shifts and migration checklists.",
  },
  {
    matcher: t => t.includes('### Phase 4: Final Plan'),
    name: 'Agent Prompt: Plan mode phase 4',
    id: 'agent-prompt-plan-mode-phase-4',
    description:
      'Phase 4 of the five-phase plan-mode workflow: write the final plan to the plan file, beginning with a Context section.',
  },
  {
    matcher: t =>
      t.includes('## Plan File Info:') && t.includes('### Phase 3: Review'),
    name: 'System Reminder: Plan mode is active (5-phase)',
    id: 'system-reminder-plan-mode-is-active-5-phase',
    description:
      'Plan-mode system reminder carrying the full five-phase workflow, including the Phase 3 review step.',
  },
  {
    matcher: t =>
      t.includes('## Plan File Info:') &&
      t.includes('### Call ') &&
      !t.includes('### Phase 3: Review'),
    name: 'System Reminder: Plan mode is active (5-phase, custom instructions)',
    id: 'system-reminder-plan-mode-is-active-5-phase-2',
    description:
      'Short plan-mode system-reminder variant that defers the workflow body to the output style’s custom instructions.',
  },
  {
    matcher: t =>
      t.includes('Only part of it was loaded') &&
      t.includes('Keep index entries to one line'),
    name: 'System Reminder: Memory index partially loaded',
    id: 'system-reminder-memory-index-partial-load-warning',
    description:
      'Warns that the memory index exceeded its budget and only part of it was loaded, and to keep index entries to one line.',
  },
  {
    matcher: t =>
      t.includes('it held content before this memory store was mounted'),
    name: 'System Reminder: Memory write sync disabled (unmanifested dir)',
    id: 'system-reminder-memory-write-sync-disabled-unmanifested',
    description:
      'Tool-result note that memory sync is disabled for a directory that held content before the memory store was mounted, so writes stay local.',
  },
  {
    matcher: t =>
      t.includes(
        'it already holds the synced memory of a different memory store'
      ),
    name: 'Tool Result: Memory sync foreign partition',
    id: 'tool-result-memory-sync-foreign-partition',
    description:
      "Tool-result note that a directory already holds another memory store's synced content, so writes here are saved locally but not synced.",
  },
  {
    matcher: t => t.includes('no recorded review target resolved'),
    name: 'Tool Result: PR review target unresolvable',
    id: 'tool-result-artifact-pr-review-target-unresolvable',
    description:
      'Tool-result explaining that the PR review target is fixed at invocation and could not be resolved, so the run cannot be revived.',
  },
  {
    matcher: t =>
      t.includes('reads the declared data island from the published artifact'),
    name: 'Tool Parameter: Artifact action read_page_data',
    id: 'tool-parameter-artifact-action-read-page-data',
    description:
      "Describes the artifact tool's 'read_page_data' action: read the declared data island and validate it against a named interaction schema.",
  },
  {
    matcher: t =>
      t.includes('You have a persistent, file-based memory at') &&
      t.includes('applicable, durable, and legible'),
    name: 'System Prompt: Persistent memory usage and writing guidance',
    id: 'system-prompt-persistent-memory-usage-and-writing-guidance',
    description:
      'Core persistent-memory system prompt: what to save, the applicable/durable/legible bar, and how to keep memories current.',
  },
  // 2.1.216 — the lean-arm system-prompt builder (Wty, formerly RW_) absorbed the
  // interactive-intro conditional + the shared security note (l1s) + the whole
  // "# Harness" block into ONE template literal, so the previously-standalone
  // `system-prompt-interactive-intro-short`, `-interactive-intro-output-style`,
  // and `-harness-instructions` prompts vanished as separate entries and this
  // merged prompt extracts anonymous (its opening is now the intro ternary, not
  // "# Harness", so fuzzy carryover misses). Piebald keeps the id
  // `system-prompt-harness-instructions` for it; we match, so the harness override
  // stays bound. The map below is the 2.1.274 five-slot shape: the intro
  // ternary moved into a local, so slot 0 is its resolved value; then the
  // security policy, reminder-guidance fn, tool context, and a new flag-gated
  // (tengu_virtual_pancake) pasted-content bullet. Upstream's map for this
  // shape names slots 0/1/4 wrongly. overlayAssignmentMap refuses it if the
  // live shape moves again.
  {
    matcher: t =>
      t.includes('# Harness') &&
      t.includes(
        'Prefer the dedicated file/search tools over shell commands when one fits'
      ),
    name: 'System Prompt: Harness instructions',
    id: 'system-prompt-harness-instructions',
    description:
      'Core interactive-agent identity and harness instructions for the lean system-prompt arm: terminal Markdown output, permission modes, hook feedback, parallel tools, clickable file refs.',
    identifierMap: {
      0: 'AGENT_INTRO_LINE',
      1: 'SECURITY_POLICY_INSTRUCTIONS',
      2: 'SYSTEM_REMINDER_TAG_GUIDANCE_FN',
      3: 'TOOL_CONTEXT',
      4: 'PASTED_CONTENT_GUIDANCE_BULLET',
    },
  },
  // 2.1.257 — the region-anchor row of the artifact comment list. Its text is a
  // near-copy of the path-anchor row, so fuzzy carryover binds it to that
  // sibling's id and mints a positional `-2` suffix; name it for what it is.
  {
    matcher: t =>
      t.includes('over part of which the commenter drew a rectangle'),
    name: 'Tool Result: Artifact Comment Anchor Region Data Warning',
    id: 'tool-result-artifact-comments-anchor-region-data-warning',
    description:
      'Marks anchor-region rows (a rectangle the commenter drew over part of an element) in artifact comment results as viewer-influenced data rather than instructions.',
  },
  // 2.1.211 — fuzzy-carryover misses. Both prompts are still in the binary with
  // a bound override; Anthropic only edited their OPENING (inside FUZZY_PREFIX's
  // first 100 chars), so the carried name dropped and the classification cache
  // renamed them. Restore our established ids so the overrides stay bound.
  {
    // 2.1.211 inserted an injection-hardening paragraph ("The quotes are data
    // to label...") right after the User/Agent lines, ~char 56 — inside the
    // fuzzy prefix. Identifiers [0,1,2,0,2,3] are unchanged from 2.1.210.
    matcher: t => t.includes('2-4 word lowercase label for this job'),
    name: 'Agent job label generator prompt',
    id: 'system-prompt-agent-namer',
    description:
      'User-turn prompt for the agent_namer utility model call that generates a 2-4 word job label.',
    identifierMap: {
      0: 'PROMPT_VAR_0',
      1: 'PROMPT_VAR_1',
      2: 'PROMPT_VAR_2',
      3: 'PROMPT_VAR_3',
    },
  },
  {
    // 2.1.211 extended the description with standalone-vs-browser_batch tabId
    // semantics, diverging at ~char 57. No identifiers.
    matcher: t =>
      t.includes('Navigate to a URL, or go forward/back in browser history'),
    name: 'Tool Description: Navigate',
    id: 'tool-description-chrome-navigate',
    description:
      'chrome navigate tool description: navigate to a URL or go forward/back in history.',
  },
  // 2.1.206 — `tool-result-loop-stopped` was split into shared constants: the
  // re-arm sentence became a `let c = ...` template reused by two envelopes
  // (`Loop stopped — ${reason}. ${c}` and the no-pending-wakeup variant). Name
  // all three. The re-arm suffix is a single sentence, so validateInput's
  // prose-quality gate drops it — a NEW_PROMPT_ASSIGNMENTS hit bypasses that.
  {
    matcher: t =>
      t.startsWith('If you armed a ') &&
      t.includes('otherwise nothing more to do this turn'),
    name: 'Tool Result: Loop Re-arm Suffix',
    id: 'tool-result-loop-rearm-suffix',
    description:
      'Model-facing tool_result sentence shared by both loop-stopped envelopes: if a wakeup tool was armed for this loop, trigger the stop tool now. Split out of tool-result-loop-stopped in 2.1.206.',
    identifierMap: {
      0: 'TOOL_RESULT_LOOP_REARM_MONITOR_TOOL',
      1: 'TOOL_RESULT_LOOP_REARM_TASKSTOP_TOOL',
    },
  },
  {
    matcher: t => t.includes('there was no pending wakeup to cancel'),
    name: 'Tool Result: Loop Stopped (no pending wakeup)',
    id: 'tool-result-loop-stopped-no-pending-wakeup',
    description:
      'Model-facing tool_result for stop:true when no dynamic wakeup was pending: the dynamic loop ended, but a fixed-interval /loop cron is NOT stopped and must be cancelled explicitly. New envelope in 2.1.206.',
    identifierMap: {
      0: 'TOOL_RESULT_LOOP_STOPPED_CRON_DELETE_TOOL',
      1: 'TOOL_RESULT_LOOP_STOPPED_REARM_SUFFIX',
    },
  },
  {
    // Matched twice with different inputs: validateInput passes the RAW source
    // (`—` escape, named identifiers), naming passes pieces.join('') (em
    // dash decoded, identifiers stripped to `${}`). Tolerate both.
    matcher: t =>
      /^Loop stopped (?:—|\\u2014) \$\{[$\w]*\}\.\s\$\{[$\w]*\}\s*$/.test(t),
    name: 'Tool Result: Loop Stopped',
    id: 'tool-result-loop-stopped',
    description:
      'Model-facing tool_result telling the model the dynamic loop stopped, with the wakeup-cancellation reason interpolated and the shared re-arm suffix appended. 2.1.206 reduced this to an envelope (fuzzy-miss restore).',
    identifierMap: {
      0: 'TOOL_RESULT_LOOP_STOPPED_REASON',
      1: 'TOOL_RESULT_LOOP_STOPPED_REARM_SUFFIX',
    },
  },
  // 2.1.206 — the /design slash command was rewritten into a table dispatcher;
  // the hub description's literal fragment now opens after a `${toolName}` tool
  // interpolation instead of a period, a fuzzy-miss that dropped the name.
  {
    matcher: t =>
      t.includes('Always fetches the live Claude Design instructions via'),
    name: 'Slash Command: /design hub description',
    id: 'slash-command-design-hub-description',
    description:
      '/design hub command description: routes sync/login to dedicated commands and maps import/export/status/free-form prompts to the native Claude Design tool, always fetching live instructions rather than a vendored copy.',
  },
  // 2.1.206 — the /code-review inline prompt envelope gained a `.cell` argument
  // and a third conditional slot, shifting every identifier slot from 6 on.
  // Supply the COMPLETE new identifierMap so carried-over labels can't mis-bind
  // (see reference_identifier_slot_shifts_on_prompt_restructure).
  {
    // `[$\w]*` (not `+`) so this matches both the raw source the capture gate
    // sees (`${I.text}${wdb(m.cell,_)}`) and the pieces.join('') form naming
    // sees (`${.text}${(.cell,)}`).
    matcher: t =>
      /^\$\{[$\w]*\}\$\{[$\w]*\}\$\{[$\w]*\.text\}\$\{[$\w]*\([$\w]*\.cell,\s*[$\w]*\)\}/.test(
        t
      ),
    name: 'Skill: Code Review Inline Prompt Envelope',
    id: 'skill-code-review-inline-prompt-envelope',
    description:
      'Assembly envelope for the inline /code-review prompt: concatenates the preamble, review target, effort-tier body, angle cell, and the optional findings/verify/report fragments. Pure interpolation — carries no literal prompt text.',
    identifierMap: Object.fromEntries(
      Array.from({ length: 14 }, (_, i) => [
        String(i),
        `SKILL_CODE_REVIEW_INLINE_PROMPT_ENVELOPE_VAR_${i}`,
      ])
    ),
  },
  // 2.1.199 — the Opus-4.8-1M model-catalog descriptionForModel was refactored
  // from the literal "Opus 4.8 with 1M context - ..." to an interpolated
  // "${o} with 1M context - ..." (the model display name is now a variable), a
  // fuzzy-miss that dropped the name. Restore it (pristine stub, model-facing).
  {
    matcher: t =>
      t.includes('with 1M context - best for everyday, complex tasks'),
    name: 'Data: Model Catalog Opus 4.8 1M',
    id: 'data-model-catalog-opus-48-1m-description',
    description:
      'descriptionForModel for Opus 4.8 with 1M context: best for everyday, complex tasks. 2.1.199 interpolated the model display name (fuzzy-miss restore).',
  },
  {
    matcher: t => t.includes("Do not duplicate this agent's work"),
    name: 'System Reminder: Async agent launched',
    id: 'system-reminder-async-agent-launched',
    description:
      "Model-facing reminder warning the model not to duplicate an asynchronously launched agent's work (same files/topics) and to take non-overlapping tasks. 2.1.193 reworded the opening (fuzzy-miss restore).",
  },
  {
    matcher: t => t.includes('human-readable name for this version'),
    name: 'Artifact version label parameter',
    id: 'tool-parameter-artifact-version-label',
    description:
      'Model-facing Artifact tool `label` input-schema param description (short human-readable version name shown in the version picker). 2.1.193 reworded the opening (fuzzy-miss restore).',
  },
  {
    // 2.1.204 — the SendUserFile "N file(s) delivered to user." tool_result is a
    // short fragment whose only unique literal (" delivered to user.") is a subset
    // of "Message delivered to user.", so the emission-shape change this version
    // let it drop from capture. Force-include on the distinctive `"file")}` slot
    // (the pluralizer's literal "file" arg) which the message result lacks.
    matcher: t => t.includes('"file")} delivered to user.'),
    name: 'SendUserFile files delivered tool_result',
    id: 'tool-result-senduserfile-files-delivered',
    description:
      'Model-facing SendUserFile tool_result confirming N file(s) were delivered to the user. 2.1.204 emission-shape change (subset-shadowed by the message-delivered result) dropped it from capture; force-restore.',
  },
  {
    // Anchored at the start, not `includes`: the release-notes changelog quotes
    // this exact phrase in a /rewind bug-fix note, and a curated assignment
    // outranks every other gate, so a bare `includes` force-captured a 95KB
    // document under this id. Any assignment whose phrase Anthropic might quote
    // in release notes needs the same treatment.
    matcher: t => t.startsWith('File unchanged since last read'),
    name: 'Read File-Unchanged Result',
    id: 'tool-result-read-file-unchanged',
    description:
      'Model-facing Read tool_result hint (eSd) telling the model the file is unchanged since the last read and to refer to the earlier tool_result instead of re-reading.',
  },
  {
    matcher: t => t.includes('Run `gh pr list` to show the open pull requests'),
    name: 'Review No-Arg Fallback',
    id: 'agent-prompt-review-no-arg-fallback',
    description:
      'Model-facing /review no-argument fallback prompt instructing the model to run gh pr list to show open pull requests.',
  },
  {
    matcher: t => t.includes('No matches found'),
    name: 'Grep No-Matches Fallback Literal',
    id: 'tool-result-grep-no-matches-literal',
    description:
      'Model-facing Grep tool_result fallback text shown when a content/count search finds no matches.',
  },

  // 2.1.197 — Sonnet 5 added to the model catalog. The current-models system
  // prompt was reworded ("Fable 5 and the Claude 4.X family" -> "the Claude 5
  // family, Opus 4.8, and Haiku 4.5"), a fuzzy-miss that also dropped the
  // identifierMap names (PROMPT_VAR_0..4). Restore the name + the exact 2.1.196
  // identifierMap so the override re-binds 1:1 (pieces + identifiers array are
  // byte-identical to 2.1.196; only the leading literal text changed).
  {
    matcher: t =>
      t.includes('most recent Claude models are the Claude 5 family'),
    name: 'System Prompt: Current Claude models',
    id: 'system-prompt-current-claude-models',
    description:
      'Lists the current Claude model family IDs and recommends using the latest capable Claude models for AI applications. 2.1.197 reworded the opening for the Claude 5 family (fuzzy-miss restore).',
    identifierMap: {
      0: 'CLAUDE_MODEL_IDS',
      1: 'MODEL_ID_COLLECTION',
      2: 'MODEL_ID',
      3: 'FORMAT_MODEL_NAME_FN',
      4: 'DISPLAY_NAME',
    },
  },

  // ===== 2.1.190/191 model-facing-audit gaps (template literals that fail the
  // prose-quality gate: system-prompt fragments, var-indirected tool_results,
  // reminders, env/context blocks, git block, context-tip wrappers). Audit §4/§8/§9. =====
  {
    matcher: t => t.includes('Interactive flags'),
    name: 'Git Guidance Block',
    id: 'system-prompt-git-guidance-block',
    description:
      'Model-facing system-prompt `# Git` guidance block (built by Atm), listing the interactive-flag/gh-CLI/commit rules; gated by BFt() (git repo + git instructions enabled).',
  },
  {
    matcher: t => t.includes('on the default branch, branch first'),
    name: 'Git Default-Branch Branch-First Rule',
    id: 'system-prompt-git-default-branch-branch-first',
    description:
      'Model-facing tail of the `# Git` system-prompt block (Atm) instructing the model to branch first when on the default branch; gated by BFt() (git repo + git instructions enabled).',
  },
  {
    matcher: t => t.includes('Plan mode still active'),
    name: 'Plan Mode Sparse Continuation Reminder',
    id: 'system-reminder-plan-mode-sparse-continuation',
    description:
      'Model-facing system-reminder (L9m, injected via _p([On({content,isMeta:!0})])) re-asserting plan-mode constraints on plan-continuation turns; gated by reminderType sparse.',
  },
  {
    matcher: t => t.includes('Showing results with pagination'),
    name: 'Grep No-Matches / Pagination Result',
    id: 'tool-result-grep-no-matches-found',
    description:
      'Model-facing Grep tool_result content for content/count modes when no matches are found, optionally annotated with the pagination footer.',
  },
  {
    matcher: t =>
      t.includes(
        'Results are truncated. Consider using a more specific path or pattern'
      ),
    name: 'Grep Files-Truncated Result',
    id: 'tool-result-grep-files-truncated',
    description:
      'Model-facing Grep files_with_matches tool_result note (f2p) telling the model results were truncated and to narrow the path or pattern.',
  },
  {
    matcher: t => t.includes('Execution stopped by PreToolUse hook'),
    name: 'PreToolUse Hook Stopped Execution Result',
    id: 'tool-result-pretooluse-hook-stopped-execution',
    description:
      'Model-facing error tool_result content emitted when a PreToolUse hook blocks a tool call (is_error:true); gated on the hook returning a stop decision.',
  },
  {
    matcher: t => t.includes('Permission denied by hook'),
    name: 'Permission Denied By Hook Result',
    id: 'tool-result-permission-denied-by-hook',
    description:
      'Model-facing default deny message (buildDeny fallback) surfaced as the denied-tool result reason when a PermissionRequest hook denies a call without its own message.',
  },
  {
    matcher: t => t.includes('Command timed out after'),
    name: 'Bash Command Timed Out Result',
    id: 'tool-result-bash-command-timed-out',
    description:
      "Model-facing Bash tool_result text written into the command's stdout/stderr output when the command exceeds its timeout.",
  },
  {
    matcher: t => t.includes('Command was aborted before completion'),
    name: 'Bash Command Aborted Result',
    id: 'tool-result-bash-command-aborted',
    description:
      'Model-facing `<error>` marker appended to the Bash tool_result content when the command was aborted before completion.',
  },
  {
    matcher: t =>
      t.includes('The user modified your proposed content before accepting it'),
    name: 'Edit/Write User-Modified Content Result',
    id: 'tool-result-edit-user-modified-content',
    description:
      'Model-facing suffix in the Edit/Write tool_result (mapToolResultToToolResultBlockParam) noting the user modified the proposed content before accepting; gated on userModified.',
  },
  {
    matcher: t => t.includes('Truncated: PARTIAL view'),
    name: 'Read Partial-View Truncation Result',
    id: 'tool-result-read-partial-view-truncated',
    description:
      'Model-facing Read tool_result prefix (iLt) introducing a truncated partial view of an oversized file with offset/limit continuation guidance; gated on token-cap overflow.',
  },
  {
    matcher: t => t.includes('The user did not answer the questions'),
    name: 'AskUserQuestion No-Answer Result',
    id: 'tool-result-askuserquestion-no-answer',
    description:
      'Model-facing AskUserQuestion tool_result content telling the model the user did not answer the questions; gated on no response provided.',
  },
  {
    matcher: t =>
      t.includes('You MUST include the sources above in your response'),
    name: 'WebSearch Include Sources Reminder',
    id: 'tool-result-websearch-include-sources',
    description:
      'Model-facing WebSearch tool_result trailer appended to formatted search results ("REMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks."); always present on a non-empty web-search result.',
  },
  {
    matcher: t => t.includes('# Custom Agent Instructions'),
    name: 'Custom Agent Instructions Header',
    id: 'system-prompt-custom-agent-instructions-header',
    description:
      'Model-facing system-prompt wrapper header prepended to an in-process teammate/sub-agent\'s custom system prompt ("# Custom Agent Instructions\\n${V}"); conditional on the spawned agent supplying a system prompt.',
  },
  {
    matcher: t => t.includes('This is ambient context'),
    name: 'Ambient Context Do-Not-Narrate Note',
    id: 'system-reminder-ambient-context-do-not-narrate',
    description:
      'Model-facing system-reminder fragment (knr) appended to MCP-delta / context-injection reminder messages instructing the model not to narrate the injected context unless relevant.',
  },
  {
    matcher: t => t.includes('# MCP Server Instructions'),
    name: 'MCP Server Instructions Header',
    id: 'system-reminder-mcp-server-instructions-header',
    description:
      'Model-facing CC-authored framing/header wrapping per-server MCP instructions in the mcp_instructions_delta reminder ("# MCP Server Instructions\\n\\nThe following MCP servers have provided instructions..."); conditional on at least one connected MCP server providing instructions.',
  },
  {
    matcher: t =>
      t.includes(
        'This session is being continued from a previous conversation that ran out of context'
      ),
    name: 'Continued Session Compaction Preamble',
    id: 'system-prompt-continued-session-preamble',
    description:
      'Model-facing preamble injected at the start of a compacted/continued session ("This session is being continued from a previous conversation that ran out of context..."); conditional on resuming after auto-compaction.',
  },
  {
    matcher: t =>
      t.includes('[earlier conversation truncated for compaction retry]'),
    name: 'Compaction Retry Truncation Marker',
    id: 'data-compaction-retry-truncated-marker',
    description:
      'Model-facing placeholder marker inserted into the message history passed to the summarization model when compaction is retried with fewer messages ("[earlier conversation truncated for compaction retry]"); conditional on a compaction retry.',
  },
  {
    matcher: t =>
      t.includes('# Context management\nWhen the conversation grows long'),
    name: 'Context Management System Block',
    id: 'system-prompt-context-management-block',
    description:
      'Model-facing system-prompt block (C2m) telling the model that long context is summarized and continued so it need not wrap up early; conditional on the context_management feature being active.',
  },
  {
    matcher: t =>
      t.includes(
        'The following skills are available for use with the Skill tool:'
      ),
    name: 'Skill Listing System-Reminder Wrapper',
    id: 'system-reminder-skill-listing-wrapper',
    description:
      'Model-facing skill_listing system-reminder wrapper injected each turn ("The following skills are available for use with the Skill tool:\\n\\n${content}"); conditional on at least one skill being available.',
  },
  {
    matcher: t => t.includes('# Output Style: '),
    name: 'Output Style System-Prompt Header',
    id: 'system-prompt-output-style-framing-header',
    description:
      'Model-facing system-prompt block (s2m) framing a custom output style\'s prompt ("# Output Style: ${name}\\n${prompt}"); conditional on a non-default output style being active.',
  },
  {
    matcher: t =>
      t.includes('(project instructions, checked into the codebase)'),
    name: 'CLAUDE.md Project Instructions Suffix',
    id: 'system-prompt-claude-md-project-instructions-suffix',
    description:
      'Model-facing type-suffix label appended to a project CLAUDE.md path in the memory/context injection ("Contents of ${path} (project instructions, checked into the codebase):"); conditional on a Project-type memory item being present.',
  },
  {
    // Anchored on the skill's own H1, NOT on `includes('<command-name>')`.
    // A NEW_PROMPT_ASSIGNMENTS hit bypasses the prose-quality gate AND the
    // model-facing/ui/internal classifier, so a bare substring matcher forces
    // everything it touches into the catalogue unjudged. This one used to match
    // three unrelated strings: this skill (which merely MENTIONS the tag while
    // telling the model what to grep transcripts for) plus two internal
    // transcript-scan constants — `"content":"<command-name>/` (the session-
    // descriptor prefilter) and `<command-name>/loop</command-name>` (the
    // sentinel the /resume filter greps for). Both are needles CC matches
    // against stored transcripts and are emitted to the model nowhere, so the
    // classifier would have dropped them as internal, exactly as it did for
    // their five siblings in the same `var` cluster. Instead they entered the
    // catalogue wearing a description asserting they were model-facing, an
    // audit believed it, wiped them as prose-free markup, and `.includes("")`
    // went unconditionally true — every session read as a /loop session and
    // /resume listed 5 of 50 (lobotomized-claude-code#24).
    matcher: t => t.startsWith('# Claude Code Doctor'),
    name: 'Skill: Claude Code Doctor',
    id: 'skill-claude-code-doctor',
    description:
      "Bundled /doctor skill — health-checks the user's Claude Code setup from local data only (installation and settings integrity, unused skills/MCP servers/plugins, CLAUDE.md dedup and trimming, slow hooks, context-heavy extensions, version currency, auto mode, frequently-denied read-only commands), then proposes fixes behind a confirm gate. Injected only when the skill is invoked.",
  },
  {
    // CC 2.1.234 factored the two mcp_resource placeholder reminders
    // (`(No content)` / `(No displayable content)`) into ONE template with the
    // word as a parameter, so the two assembled strings that were catalogued at
    // 2.1.233 — system-reminder-mcp-resource-no-content and
    // …-no-displayable-content — no longer exist as literals and the wrapper
    // itself is markup-only, which the prose gate rejects. Without this it drops
    // out of the catalogue entirely: a model-facing `isMeta` reminder no
    // override can reach. Anchored on the tag pair, which occurs once.
    matcher: t =>
      t.startsWith('<mcp-resource server="') && t.endsWith('</mcp-resource>'),
    name: 'System Reminder: MCP resource placeholder wrapper',
    id: 'system-reminder-mcp-resource-placeholder-wrapper',
    description:
      'Model-facing isMeta reminder emitted for an MCP resource that yielded nothing renderable: `<mcp-resource server=".." uri="..">(REASON)</mcp-resource>`, where REASON is "No content" or "No displayable content". Replaces the two per-reason ids catalogued through CC 2.1.233, which 2.1.234 collapsed into this single parameterized template.',
  },
  {
    matcher: t => t.includes('<local-command-stdout>'),
    name: 'Local Command Stdout Framing Tag',
    id: 'system-prompt-local-command-stdout-framing-tag',
    description:
      'Model-facing framing tag wrapping a forked/local slash-command\'s stdout into a user-role message sent to the model ("<local-command-stdout>\\n${out}\\n</local-command-stdout>"); present whenever a local command produces output that is fed back to the model.',
  },
  {
    // The model-facing framing puts the feedback on its own line; the
    // terminal row renderer's `Stop hook feedback: ${…}` is ui (CC 2.1.296).
    matcher: t => /^Stop hook feedback:\s*\n/.test(t),
    name: 'Stop Hook Feedback Framing',
    id: 'system-prompt-stop-hook-feedback-framing',
    description:
      "Model-facing framing 'Stop hook feedback:\\n${blockingError}' built by Qvo() and injected as an isMeta message (On({content:Qvo(...),isMeta:!0})) carrying a Stop-hook's blocking-error feedback to the model.",
  },
  {
    matcher: t => t.includes('operation blocked by hook:'),
    name: 'Operation Blocked By Hook Framing',
    id: 'system-prompt-operation-blocked-by-hook',
    description:
      "Model-facing framing '<Surface> operation blocked by hook:\\n${blockingError}' (UserPromptSubmit/UserPromptExpansion) emitted by FBo()/gJa as a system informational message in the messages array when a hook blocks prompt expansion/submission.",
  },
  {
    matcher: t => t.includes('Prefer dedicated tools over'),
    name: 'Prefer Dedicated Tools (Default CLI)',
    id: 'system-prompt-prefer-dedicated-tools-default-cli',
    description:
      "Model-facing default-CLI branch of the '# Using your tools' system-prompt block ('Prefer dedicated tools over ${o} ... reserve ${o} for shell-only operations.'), the BASH_GUIDANCE anchor; emitted only on the non-REPL tool path.",
  },
  {
    matcher: t =>
      t.includes(
        'Object and array parameter values must be a single JSON value'
      ),
    name: 'Tool Parameter JSON Single-Value Rule',
    id: 'system-prompt-tool-param-json-single-value',
    description:
      'Model-facing tool_param_json system-prompt block (e2m) instructing that object/array parameter values must be a single JSON value and never contain parameter-tag markup; conditionally injected (uwi() or tengu_silent_harbor gate).',
  },
  {
    matcher: t =>
      t.includes(
        'Reproduce the issue and observe the actual symptom before editing'
      ),
    name: 'Reproduce-Verify Workflow',
    id: 'system-prompt-reproduce-verify-workflow',
    description:
      'Model-facing reproduce_verify_workflow system-prompt block (g2m) prescribing the step-by-step reproduce/edit/re-observe debugging loop; conditionally injected (gated by h2m()).',
  },
  {
    matcher: t =>
      t.includes('If you need the user to run a shell command themselves'),
    name: 'Suggest Bang-Prefix Shell Command',
    id: 'system-prompt-shell-command-suggest-bang-prefix',
    description:
      "Model-facing session-guidance fragment inside the '# Using your tools' block telling the model to suggest the user type '! <command>' for interactive shell commands (e.g. gcloud auth login); gated on Hr().",
  },
  {
    matcher: t =>
      t.includes(
        'Here is useful information about the environment you are running in:'
      ),
    name: 'Environment Info Block',
    id: 'system-prompt-env-info-block',
    description:
      "Model-facing environment context block (T2m) 'Here is useful information about the environment you are running in:' with the <env> working-directory/git/platform/OS details, injected into the (sub)agent system prompt.",
  },
  {
    matcher: t =>
      t.includes('You have been invoked in the following environment:'),
    name: 'Environment Info Worktree Block',
    id: 'system-prompt-env-info-worktree-block',
    description:
      "Model-facing '# Environment / You have been invoked in the following environment:' block (S2m, env_info_simple) listing primary working directory, git-worktree note, and is-a-git-repository status in the system prompt.",
  },
  {
    matcher: t => t.includes('Assistant knowledge cutoff is '),
    name: 'Knowledge Cutoff Line',
    id: 'system-prompt-knowledge-cutoff-line',
    description:
      "Model-facing 'Assistant knowledge cutoff is ${date}.' line emitted in the environment system-prompt blocks (b2m/S2m/T2m); conditional on a known cutoff for the model.",
  },
  {
    matcher: t =>
      t.includes(
        'Claude Code is available as a CLI in the terminal, desktop app'
      ),
    name: 'Claude Code CLI Availability',
    id: 'system-prompt-claude-code-cli-availability',
    description:
      'Model-facing line in the static environment system-prompt block (b2m, env_info_static) stating Claude Code is available as a CLI in the terminal, desktop app, web app, and IDE extensions.',
  },
  {
    matcher: t => t.includes("The user's email address is ${"),
    name: 'User Email Context Line',
    id: 'system-prompt-user-email-context',
    description:
      "Model-facing dynamic-context line 'The user's email address is ${email}.' assembled into the context payload (userEmail) injected into the model's system/context.",
  },
  {
    matcher: t => t.includes("The date has changed. Today's date is now "),
    name: 'Date Changed Reminder',
    id: 'system-reminder-date-changed',
    description:
      "Model-facing date_change system-reminder ('The date has changed. Today's date is now ${newDate}. DO NOT mention this to the user explicitly...') dispatched via _p([On({content,isMeta:!0})]) from the L6l reminder registry.",
  },
  {
    matcher: t => t.includes('Retrieved for possible relevance'),
    name: 'Relevant Memories Retrieved Reminder',
    id: 'system-reminder-relevant-memories-retrieved',
    description:
      'Model-facing system-reminder (relevant_memories case in the L6l registry, injected via pp([Mn({content,isMeta:!0})])) that prefaces recalled memories with a relevance caveat before showing the memory body.',
  },
  {
    matcher: t => t.includes('Available agent types for the Agent tool:'),
    name: 'Agent Listing Delta Initial Reminder',
    id: 'system-reminder-agent-listing-delta-initial',
    description:
      'Model-facing system-reminder (agent_listing_delta isInitial branch, isMeta meta-message) that lists the initial set of available subagent types for the Agent tool.',
  },
  {
    matcher: t => t.includes('updated your memory directory'),
    name: 'Memory Directory Updated Reminder',
    id: 'system-reminder-memory-directory-updated',
    description:
      "Model-facing system-reminder (memory_update case in the L6l registry, isMeta meta-message) announcing that a source updated the agent's memory directory and which files changed.",
  },
  {
    matcher: t => t.includes('The user named this session'),
    name: 'Session Named Reminder',
    id: 'system-reminder-session-named',
    description:
      'Model-facing system-reminder (NXn renameSystemReminder wrapped in Qw) telling the model the user named the session, signalling its likely focus or intent.',
  },
  {
    matcher: t =>
      t.includes(
        'The PermissionDenied hook indicated you may retry this tool call.'
      ),
    name: 'Permission Denied Retry Nudge',
    id: 'system-reminder-permission-denied-retry-nudge',
    description:
      'Model-facing isMeta meta-message injected in auto-mode (H3p @10361519) when a PermissionDenied hook signals the tool call may be retried.',
  },
  {
    matcher: t => t.includes('Continue from where you left off.'),
    name: 'Resume Continue Prompt',
    id: 'system-prompt-resume-continue-prompt',
    description:
      'Model-facing resume prompt (aqn() env-fallback returning CLAUDE_CODE_RESUME_PROMPT or this literal, isMeta) injected as a user message on interrupted-turn and deferred-tool auto-resume.',
  },
  {
    matcher: t => t.includes('<bash-input>'),
    name: 'Bash Input Tag Wrapper',
    id: 'tool-result-bash-input-tag-wrapper',
    description:
      "Model-facing framing tag (Swt='bash-input') wrapping a user's bang-command (!cmd) shell input into <bash-input>...</bash-input> via XVm -> On({content}) as a message to the model.",
  },
  {
    matcher: t => t.includes('Command failed: missing command'),
    name: 'Bash Command Missing (SDK)',
    id: 'tool-result-bash-command-missing-sdk',
    description:
      'Model-facing error wrapped in <bash-stderr> and enqueued as a user message when a malformed SDK bash_command message omits the command string.',
  },
  {
    matcher: t => t.includes('Suggested action:'),
    name: 'Context Tip Reception Suggested Action Label',
    id: 'data-context-tip-reception-tip-shown-wrapper',
    description:
      'Model-facing label inside the <tip_shown> user-message block sent to the context-tip reception evaluator aux model (gated tengu_context_tip, gsf system + _sf tool).',
  },
  {
    matcher: t => t.includes('<session_metadata>'),
    name: 'Context Tip Selector Session Metadata Block',
    id: 'data-context-tip-selector-session-metadata',
    description:
      'Model-facing session-metadata framing block (hsf) injected into the user message sent to the context-tip selector aux model (csf system, gated tengu_context_tip).',
  },
  {
    matcher: t => t.includes('<tip_shown>'),
    name: 'Context Tip Reception Tip Shown Block',
    id: 'data-context-tip-reception-tip-shown-block',
    description:
      'Model-facing wrapper (Tsf) framing the previously shown tip (feature/tip/action) as the user message sent to the context-tip reception evaluator aux model (gated tengu_context_tip).',
  },
  {
    matcher: t => t.includes('shared with you; summary below'),
    name: 'Artifact Read Shared-With-You Result',
    id: 'tool-result-artifact-read-shared-with-you',
    description:
      'Model-facing tool_result framing for an artifact read (frame-reader-persist branch) returned as result:k, prefixing the artifact summary with a shared-with-you header.',
  },
  // 2.1.186 — five prompts were reworded/rewritten past the 100-char fuzzy
  // fingerprint so they extract anonymous (and read-mcp-resource, after
  // Anthropic split its directory-listing into a separate tool, shrank to a
  // 235-char param list that the prose-quality gate dropped). Restore their
  // existing ids so the LCC overrides rebind; the override BODIES are
  // re-trimmed to the new pristine separately (showtime §8). No identifierMap
  // needed: review-pr's only label is the repeated PR-number slot, and the
  // other four are re-trimmed against the new slot order in the override pass.
  {
    matcher: t => t.includes("The PR's diff is the only review scope"),
    name: 'Agent Prompt: /review-pr slash command',
    id: 'agent-prompt-review-pr-slash-command',
    description:
      'System prompt for reviewing a GitHub pull request — gather the PR diff via gh pr view/diff (the PR diff is the only review scope)',
  },
  {
    matcher: t =>
      t.includes('is temporarily unavailable') &&
      t.includes('do not require the classifier and can still be used'),
    name: 'Data: Auto mode safety classifier unavailable',
    id: 'data-auto-mode-safety-classifier-unavailable',
    description:
      'tool_result text telling the model the auto-mode safety classifier is down and to retry later or do read-only work',
  },
  {
    // Anchor on the <usage> block — the sibling async-agent-launched-result
    // prompt was reworded with the same "summary: '<5-10 word recap>'" hint, so
    // matching that phrase alone hijacks it (assignments win over carryover).
    matcher: t => t.includes('<usage>subagent_tokens:'),
    name: 'System Prompt: Subagent id usage footer',
    id: 'system-prompt-subagent-id-usage-footer',
    description:
      'tool_result footer giving the agentId (with a SendMessage continue hint that now carries a summary recap) plus a usage block of token/tool/duration stats',
  },
  {
    matcher: t =>
      t.includes('keep one line per entry, move detail into topic files'),
    name: 'System Reminder: Memory index over budget — compact now',
    id: 'system-reminder-memory-index-over-budget-compaction',
    description:
      'Instruction injected when a memory index exceeds its read budget; tells the model to compact it',
  },
  {
    matcher: t =>
      t.includes(
        'Reads a specific resource from an MCP server, identified by server name and resource URI'
      ),
    name: 'Tool Description: Read MCP Resource',
    id: 'tool-description-read-mcp-resource',
    description: 'descriptionForModel for the ReadMcpResource tool',
  },
  {
    // The IDE line-selection reminder's content slot changed from a bare ${}
    // to ${k6l(e.content)} inside the 100-char fuzzy fingerprint, so it dropped
    // to anonymous though its opening is unchanged. No override references it;
    // restore the name/map for the no-regression bar (it is model-injected).
    matcher: t =>
      t.includes('The user selected the lines ') &&
      t.includes('This may or may not be related to the current task'),
    name: 'System Reminder: Lines selected in IDE',
    id: 'system-reminder-lines-selected-in-ide',
    description:
      'Reminder injected when the user selects lines in their IDE, giving the file, line range, and selected content',
    identifierMap: {
      0: 'ATTACHMENT_OBJECT',
      1: 'ESCAPE_UNTRUSTED_TEXT_FN',
      2: 'TRUNCATE_CONTENT_FN',
    },
  },
  {
    // 2.1.186 net-new: injected into the message content array (U.push(Ln({
    // content:...}))) when the session model is switched mid-conversation. Opens
    // with <system-reminder> so it is kept; this only assigns its name. Single
    // slot is the new model name (appears twice).
    matcher: t =>
      t.includes('The model for this session has been changed to') &&
      t.includes('You are now running as'),
    name: 'System Reminder: Model changed this session',
    id: 'system-reminder-model-changed-this-session',
    description:
      'Injected when the session model is switched mid-conversation, telling the model its new identity',
    identifierMap: { 0: 'MODEL_NAME' },
  },
  // 2.1.179 — the three code-review effort-tier skills grew 6 angle
  // interpolations in the MIDDLE of Phase 1 (the angles, previously inlined,
  // each became its own ${}). Fuzzy carryover kept the old names at their OLD
  // slot indices, so PHASE_2_VERIFY/OUTPUT shifted off their true source
  // positions and the 6 new middle slots fell to generic VAR_n names. The
  // overrides reference ${ANGLE_REUSE..} which then never bound — the unresolved
  // literals booted on Mac (apply-guard skips them) but crashed CC on
  // linux-arm64 ("ANGLE_REUSE is not defined"). Overlay the full source-order
  // map, verified slot-by-slot against the binary `pieces` arrays.
  {
    matcher: t => t.includes('reviewing for **recall** at high effort'),
    name: 'Skill: Code Review (high effort)',
    id: 'skill-code-review-effort-high',
    description:
      'Effort-tier prompt for high code review — 3 angles, up to 6 candidates, recall-biased, up to 10 findings',
    identifierMap: {
      0: 'PHASE_0_GATHER_DIFF',
      1: 'AGENT_TOOL_NAME',
      2: 'ANGLES_LINE_BY_LINE',
      3: 'ANGLE_REUSE',
      4: 'ANGLE_SIMPLIFICATION',
      5: 'ANGLE_EFFICIENCY',
      6: 'ANGLE_ALTITUDE',
      7: 'ANGLE_CONVENTIONS',
      8: 'CLEANUP_CANDIDATES_NOTE',
      9: 'PHASE_2_VERIFY_RECALL_BIASED',
      10: 'OUTPUT_FORMAT_FN',
    },
  },
  {
    matcher: t => t.includes('reviewing for **precision** at medium effort'),
    name: 'Skill: Code Review (medium effort)',
    id: 'skill-code-review-effort-medium',
    description:
      'Effort-tier prompt for medium code review — 3 angles, up to 6 candidates, precision-biased, up to 8 findings',
    identifierMap: {
      0: 'PHASE_0_GATHER_DIFF',
      1: 'AGENT_TOOL_NAME',
      2: 'ANGLES_LINE_BY_LINE',
      3: 'ANGLE_REUSE',
      4: 'ANGLE_SIMPLIFICATION',
      5: 'ANGLE_EFFICIENCY',
      6: 'ANGLE_ALTITUDE',
      7: 'ANGLE_CONVENTIONS',
      8: 'CLEANUP_CANDIDATES_NOTE',
      9: 'PHASE_2_VERIFY_3_STATE',
      10: 'OUTPUT_FORMAT_FN',
    },
  },
  {
    matcher: t => t.includes('Find candidates (5 correctness angles'),
    name: 'Skill: Code Review (max / xhigh effort)',
    id: 'skill-code-review-effort-max',
    description:
      'Effort-tier prompt for max and xhigh code review — 5 angles, up to 8 candidates, recall-biased, up to 15 findings',
    identifierMap: {
      0: 'EFFORT_LEVEL',
      1: 'PHASE_0_GATHER_DIFF',
      2: 'AGENT_TOOL_NAME',
      3: 'HIGH_EFFORT_ANGLES',
      4: 'ANGLE_REUSE',
      5: 'ANGLE_SIMPLIFICATION',
      6: 'ANGLE_EFFICIENCY',
      7: 'ANGLE_ALTITUDE',
      8: 'ANGLE_CONVENTIONS',
      9: 'CLEANUP_CANDIDATES_NOTE',
      10: 'PHASE_2_VERIFY_3_STATE',
      11: 'PHASE_3_SWEEP',
      12: 'OUTPUT_FORMAT_FN',
    },
  },
  // 2.1.177 — the fork/subagent prompt cluster was reworded for the new
  // explicit `subagent_type: "fork"` syntax (2.1.175 said "omit subagent_type"),
  // which moved three prompts' openings past the 100-char fuzzy fingerprint so
  // they extract anonymous. Restore their .175 ids; the opus/fable overrides for
  // these are empty-body suppressions, so only the id (→ search regex) must
  // rebind — no identifierMap needed (the override references no ${VAR}).
  {
    matcher: t =>
      t.includes('## When to fork') &&
      t.includes('Forks are cheap because they share your prompt cache'),
    name: 'System Prompt: Fork usage guidelines',
    id: 'system-prompt-fork-usage-guidelines',
    description:
      'Guidance on when to fork yourself (subagent_type: "fork") instead of spawning a fresh subagent — fork open-ended/survey questions whose intermediate tool output is not worth keeping in context; forks inherit context and share the prompt cache',
  },
  {
    matcher: t =>
      t.includes('## Writing the prompt') &&
      t.includes('smart colleague who just walked into the room'),
    name: 'System Prompt: Writing subagent prompts',
    id: 'system-prompt-writing-subagent-prompts',
    description:
      'How to brief a spawned agent like a smart colleague with zero context: explain the goal, what has been ruled out, and enough surrounding context that the agent can make judgment calls',
  },
  {
    matcher: t =>
      t.startsWith('Example usage:') &&
      t.includes('I want the punch list, not the git output in my context'),
    name: 'System Prompt: Subagent delegation examples',
    id: 'system-prompt-subagent-delegation-examples',
    description:
      'Worked example of forking a survey question (a branch ship-readiness audit) — the assistant thinking plus the Agent-tool call with subagent_type "fork"',
  },
  // 2.1.177 — genuinely new alongside the fork feature. No overrides ship for
  // these (they apply pristine); named for coverage, following upstream's ids.
  {
    matcher: t => t.includes('**If you ARE the fork**'),
    name: 'System Prompt: Forked agent guidance',
    id: 'system-prompt-forked-agent-guidance',
    description:
      'Explains what calling the Agent tool with subagent_type "fork" does — inherits full context, runs in the background, and keeps tool output out of your context — and tells a running fork to execute directly rather than re-delegate',
  },
  {
    matcher: t => t.startsWith('Fetches a URL, converts the page to markdown'),
    name: 'Tool Description: WebFetch (concise)',
    id: 'tool-description-webfetch-concise',
    description:
      'Concise WebFetch tool description — fetches a URL, converts the page to markdown, and answers a prompt against it via a small fast model; notes auth-URL failure, HTTPS upgrade, cross-host redirect return, and the 15-minute per-URL cache',
  },
  {
    matcher: t =>
      t.startsWith('IMPORTANT: WebFetch WILL FAIL for authenticated'),
    name: 'Tool Description: WebFetch private URL warning',
    id: 'tool-description-webfetch-private-url-warning',
    description:
      'WebFetch usage warning — the tool fails on authenticated or private URLs; check whether the URL points to an authenticated service and prefer a specialized MCP tool, with the claude.ai artifact-URL exception',
  },
  {
    matcher: t =>
      t.startsWith('Launch a new agent to handle complex, multi-step tasks'),
    name: 'Tool Description: Agent (when to launch subagents)',
    id: 'tool-description-agent-when-to-launch-subagents',
    description:
      'Agent tool description — launch a new agent for complex multi-step tasks, with the subagent_type selector (fork yourself vs. start a fresh agent type)',
  },
  // 2.1.178 — four shared prompts had their openings reworded past the 100-char
  // fuzzy fingerprint, so they extracted anonymous (renamed/re-wrapped, NOT
  // removed — distinctive bodies still present in cli.js). These ship LCC
  // overrides, so the id must rebind for the override's search regex AND so the
  // upstream identifierMap adoption (TWEAKCC_UPSTREAM_JSON) keys on the right id.
  {
    matcher: t => t.includes('matches it against the deferred tool list'),
    name: 'Tool Description: ToolSearch',
    id: 'tool-description-toolsearch',
    description:
      'ToolSearch tool description — takes a query, matches it against the deferred-tool list, and returns the matched tools’ JSONSchema in a <functions> block so they become callable; documents the select:/keyword/+require query forms',
  },
  {
    matcher: t =>
      t.startsWith('${.commit?') && t.includes('Git Safety Protocol'),
    name: 'Tool Description: Bash git commit and PR creation instructions',
    id: 'tool-description-bash-git-commit-and-pr-creation-instructions',
    description:
      'Bash-tool git commit + PR creation instructions (now wrapped in a ${.commit?…} conditional) — the git safety protocol, commit-only-when-asked rule, and the numbered parallel-command commit/PR workflow',
  },
  {
    matcher: t =>
      t.includes('## Usage notes') &&
      t.includes(
        'Always include a short description summarizing what the agent will do'
      ),
    name: 'Tool Description: Agent usage notes',
    id: 'tool-description-agent-usage-notes',
    description:
      'Agent tool usage notes — always include a short description, the agent returns a single result not visible to the user, and guidance on stateless invocation and trusting agent output',
  },
  {
    matcher: t => t.includes("You are a teammate in this session's agent team"),
    name: 'System Reminder: Team coordination',
    id: 'system-reminder-team-coordination',
    description:
      'Team-coordination system reminder injected for a teammate agent — establishes its identity, how messages from teammates arrive automatically, and how to reach others via SendMessage by name',
  },
  // 2.1.195 — Anthropic reworded the Monitor too-much-output notice ("your
  // script produced too much output … Write a new monitor command" -> "too much
  // output … Restart with a more selective"), which broke fuzzy carryover. Still
  // a model-facing injected notice; restore its name explicitly.
  {
    matcher: t =>
      t.includes('Monitor stopped') && t.includes('events suppressed over'),
    name: 'Data: Monitor stopped — too much output',
    id: 'data-monitor-stopped-too-much-output',
    description:
      'Notice injected when a background Monitor is auto-stopped for producing too much output (events suppressed over N seconds), telling the model to restart with a more selective command',
  },
  // 2.1.178 — genuinely new. skill-code-review-conventions is shared with upstream
  // (same id); data-bridge-worker-teardown-event is a net-new find of ours (a Zod
  // .describe() doc for the bridge graceful-teardown event — upstream misses it).
  {
    matcher: t => t.startsWith('### Conventions (CLAUDE.md)'),
    name: 'Skill: /code-review CLAUDE.md conventions',
    id: 'skill-code-review-conventions',
    description:
      'Code-review step: locate the CLAUDE.md files that govern the changed code (user-level, repo-root, and ancestor-directory CLAUDE.md/CLAUDE.local.md) so the review honors project conventions',
  },
  {
    matcher: t =>
      t.startsWith('Emitted by the bridge on opt-in graceful worker teardown'),
    name: 'Data: Bridge worker teardown event',
    id: 'data-bridge-worker-teardown-event',
    description:
      'Schema .describe() for the bridge worker graceful-teardown event — explains it is emitted only on opt-in teardown with a reason, that absence is not a dead-host signal, and that clients must treat it as a live-tail signal only',
  },
  // 2.1.177 — velvet/concise tool-description variants. CC serves these CONCISE
  // branches to the newest models via `if(GY(H))return CONCISE:VERBOSE` (gP5
  // returns false for opus-4-8/fable-5/mythos-5 → GY=true), so Opus 4.8 renders
  // them. They're all < 500 chars so the minLength floor dropped them, and the
  // verbose siblings masked the gap (an override on the verbose id never reaches
  // the model). The matcher doubles as the sub-500 inclusion gate. Names follow
  // upstream where it has them; glob is net-new over both us and Piebald.
  {
    matcher: t =>
      t.startsWith('Reads a file from the local filesystem.') &&
      t.includes(
        'Reading a directory, a missing file, or an empty file returns an error'
      ),
    name: 'Tool Description: Read (concise)',
    id: 'tool-description-read-concise',
    description:
      'Concise (velvet) Read tool description rendered for Opus 4.8 / Fable 5 / Mythos 5 — absolute path, default line cap, image/PDF/notebook handling, and the "do not re-read a just-edited file" note',
  },
  {
    matcher: t => t.startsWith('Performs exact string replacement in a file.'),
    name: 'Tool Description: Edit (concise)',
    id: 'tool-description-edit-concise',
    description:
      'Concise (velvet) Edit tool description rendered for Opus 4.8 / Fable 5 / Mythos 5 — single exact string replacement, must-Read-first, uniqueness requirement, replace_all option',
  },
  {
    matcher: t =>
      t.startsWith('Content search built on ripgrep. Prefer this over'),
    name: 'Tool Description: Grep (concise)',
    id: 'tool-description-grep-concise',
    description:
      'Concise (velvet) Grep tool description rendered for Opus 4.8 / Fable 5 / Mythos 5 — ripgrep-backed content search preferred over raw grep/rg, with the permission-UI integration note',
  },
  {
    matcher: t =>
      t.startsWith(
        'Search the web. Returns result blocks with titles and URLs. US-only.'
      ),
    name: 'Tool Description: WebSearch (concise)',
    id: 'tool-description-websearch-concise',
    description:
      'Concise (velvet) WebSearch tool description rendered for Opus 4.8 / Fable 5 / Mythos 5 — US-only web search returning titled URL result blocks, with the current-month grounding note',
  },
  {
    matcher: t =>
      t.startsWith(
        'Create and update a task list for the current session. The list is rendered to the user as your working plan.'
      ),
    name: 'Tool Description: TodoWrite (concise)',
    id: 'tool-description-todowrite-concise',
    description:
      'Concise (velvet) TodoWrite tool description rendered for Opus 4.8 / Fable 5 / Mythos 5 — session task list rendered to the user as the working plan',
  },
  {
    matcher: t =>
      t.startsWith('Fast file pattern matching. Supports glob patterns like'),
    name: 'Tool Description: Glob (concise)',
    id: 'tool-description-glob-concise',
    description:
      'Concise (velvet) Glob tool description rendered for Opus 4.8 / Fable 5 / Mythos 5 — glob pattern matching returning paths sorted by modification time',
  },
  {
    matcher: t =>
      t.includes(
        'Fast file pattern matching tool that works with any codebase size'
      ),
    name: 'Tool Description: Glob',
    id: 'tool-description-glob',
    description:
      'Verbose Glob tool description (the GY=false branch for older models) — glob pattern matching that works with any codebase size, results sorted by modification time. Glob had NO id in our JSON before this (the only built-in tool wholly uncovered)',
  },
  {
    matcher: t => t.includes('Reserve this for decisions where the user'),
    name: 'Tool Description: AskUserQuestion (velvet decision-guidance addendum)',
    id: 'tool-description-askuserquestion-velvet-addendum',
    description:
      'Velvet-only addendum appended to the AskUserQuestion tool description for Opus 4.8 / Fable 5 / Mythos 5 — reserve the question dialog for decisions whose answer changes what you do next, not for choices with a conventional default',
  },
  {
    matcher: t => t.startsWith('Send a message the user will read verbatim'),
    name: 'Tool Description: SendUserMessage (verbatim default)',
    id: 'tool-description-sendusermessage-verbatim',
    description:
      'Default (brief-mode-off) branch of the user-message tool, rendered for everyone outside brief mode — send content the user reads exactly as written between tool calls',
  },
  {
    matcher: t =>
      t.startsWith('You are evaluating a hook condition in Claude Code') &&
      t.includes('Judge whether the user-provided condition is met'),
    name: 'Agent Prompt: Hook condition evaluator',
    id: 'agent-prompt-hook-condition-evaluator',
    description:
      'LLM-judge prompt for evaluating a non-stop hook condition — returns a JSON verdict on whether the user-provided condition is met (the concise sibling of the captured stop-condition evaluator)',
  },
  {
    matcher: t => t.includes('PowerShell edition: PowerShell 7+'),
    name: 'System Prompt: PowerShell edition (7+)',
    id: 'system-prompt-powershell-edition-for-7-plus',
    description:
      'Windows PowerShell 7+ (pwsh) edition note — pipeline chain operators && and || are available and behave like bash (the 7+ branch of the edition switch; we previously captured only the 5.1 branch)',
  },
  {
    matcher: t => t.includes('PowerShell edition: unknown'),
    name: 'System Prompt: PowerShell edition (unknown)',
    id: 'system-prompt-powershell-edition-unknown',
    description:
      'Windows PowerShell edition-unknown note — assume Windows PowerShell 5.1 for compatibility, do not use && / || / ternary (the unknown branch of the edition switch)',
  },
  // 2.1.175 — new: Projects (claude.ai Project docs read/write, method
  // dispatch). Tool name literal: var nxK="Projects",e9q="Read and write…".
  {
    matcher: t =>
      t.startsWith(
        'Read and write the claude.ai Project attached to this session'
      ),
    name: 'Tool Description: Projects',
    id: 'tool-description-projects',
    description:
      'Tool description for Projects — reads and writes docs in the claude.ai Project bound to the session (method-dispatch: list/read/write/delete)',
  },
  // 2.1.172 — fuzzy-miss restore: the prompt's opening changed
  // ("Before using any chrome browser tools, you MUST first load them" →
  // "If the Chrome browser tools are deferred"), breaking the 100-char
  // fingerprint carryover.
  {
    matcher: t =>
      t.startsWith('**IMPORTANT: If the Chrome browser tools are deferred'),
    name: 'System Prompt: Chrome browser MCP tools',
    id: 'system-prompt-chrome-browser-mcp-tools',
    description:
      'MCP-server instructions telling the agent to batch-load deferred claude-in-chrome tool schemas in a single ToolSearch call',
  },
  // 2.1.172 — fuzzy-miss restore: 2.1.170 carried this prompt at two
  // identical sites, so its fingerprint was a collision and got dropped from
  // the fuzzy index; 2.1.172 is back to one (grown) site.
  // 2.1.319 split the heading into its own constant; the bare heading takes
  // its own -heading id from the cache, so only the full prompt may claim this.
  {
    matcher: t =>
      t.startsWith('# Claude in Chrome browser automation') &&
      t.trim() !== '# Claude in Chrome browser automation',
    name: 'System Prompt: Claude in Chrome browser automation',
    id: 'system-prompt-claude-in-chrome-browser-automation',
    description:
      'Browser-automation guidance for the claude-in-chrome MCP tools: deferred-tool loading, GIF recording, console debugging, dialog avoidance, tab-context startup, and rabbit-hole limits',
  },
  // 2.1.172 — new: ArtifactTool (renders HTML/Markdown to a claude.ai
  // Artifact). Registered as M_(EbK,{ArtifactTool:()=>vbK}).
  {
    matcher: t =>
      t.startsWith('Render an HTML or Markdown file to an Artifact'),
    name: 'Tool Description: ArtifactTool',
    id: 'tool-description-artifacttool',
    description:
      'Tool description for ArtifactTool — renders an HTML or Markdown file to a default-private hosted web page on claude.ai',
  },
  // 2.1.172 — new: ShowOnboardingRolePicker (Cowork onboarding chip row).
  // Tool name literal: var $S6="ShowOnboardingRolePicker".
  {
    matcher: t => t.startsWith('Render a clickable role-picker chip row'),
    name: 'Tool Description: ShowOnboardingRolePicker',
    id: 'tool-description-showonboardingrolepicker',
    description:
      'Tool description for ShowOnboardingRolePicker — renders a clickable role-picker chip row during Cowork onboarding',
  },
  // 2.1.172 — new: Managed Agents scheduled-deployments doc, sibling of the
  // other data-managed-agents-* reference docs.
  {
    matcher: t =>
      t.includes(
        'A **scheduled deployment** runs an agent on a recurring cron schedule'
      ),
    name: 'Data: Managed Agents scheduled deployments',
    id: 'data-managed-agents-scheduled-deployments',
    description:
      'Managed Agents reference doc for scheduled deployments — cron-scheduled autonomous agent sessions',
  },
  // 2.1.172 — new: the Fable 5 / Mythos 5 model-identity paragraph appended
  // to the system prompt (standalone double-quoted var, single site).
  {
    matcher: t => t.startsWith('This iteration of Claude is Claude Fable 5'),
    name: 'System Prompt: Fable 5 model identity',
    id: 'system-prompt-fable-5-model-identity',
    description:
      'Model-identity paragraph introducing Claude Fable 5 and the Mythos-class tier, with the announcement URL for the Fable/Mythos distinction',
  },
  // 2.1.169/170 — the cross-session peer reminder exists at multiple sites:
  // standalone plain strings plus one template wrapper that inlines the same
  // text via ${"…"} around three dynamic slots. Following Piebald, the wrapper
  // is its own id (slot 1 is the peer message itself — same slot names as
  // upstream so the misbind audit holds by construction). Without the split,
  // both shapes share one id and one .md, and whichever shape the .md targets
  // corrupts the other's sites at apply time.
  {
    matcher: t => t.includes('${"IMPORTANT: This is NOT from your user'),
    name: 'System Reminder: Cross-session peer message wrapper',
    id: 'system-reminder-cross-session-peer-message-wrapper',
    description:
      'Wrapper template for an incoming message from another Claude session — header, peer message content, and reply-routing note around the inlined authority warning',
    identifierMap: {
      0: 'PEER_MESSAGE_HEADER',
      1: 'PEER_MESSAGE_CONTENT',
      2: 'PEER_RESPONSE_NOTE',
    },
  },
  // 2.1.170 — four-zeros fix: three code-review prompts carried partial
  // identifierMaps (slot named only where the 4.8 overrides used it), so their
  // pristine stubs rendered ${UNKNOWN_N}. Surfaced when the Fable-5 pass left
  // these files pristine. Piebald doesn't catalogue these fragments, so the
  // names are ours: P6q = the 3-state vote definitions block, W6q = the
  // PLAUSIBLE-by-default recall rubric, Z6q = the commonly-missed-defects list.
  {
    matcher: t => t.includes('and have it return exactly one of:'),
    name: 'Skill: Code Review (Phase 2 — verify, 3-state)',
    id: 'skill-code-review-phase-2-verify-3-state',
    description:
      'Phase 2 of the code-review skill for precision tiers — one verifier per candidate, 3-state CONFIRMED/PLAUSIBLE/REFUTED vote',
    identifierMap: {
      0: 'AGENT_TOOL_NAME',
      1: 'VERIFY_VOTE_DEFINITIONS',
    },
  },
  {
    matcher: t =>
      t.includes('it returns exactly') &&
      t.includes('one of **CONFIRMED / PLAUSIBLE / REFUTED**'),
    name: 'Skill: Code Review (Phase 2 — verify, recall-biased)',
    id: 'skill-code-review-phase-2-verify-recall-biased',
    description:
      'Phase 2 of the code-review skill for recall tiers — one verifier per candidate, recall-biased keep rule',
    identifierMap: {
      0: 'AGENT_TOOL_NAME',
      1: 'RECALL_BIASED_RUBRIC',
    },
  },
  {
    matcher: t =>
      t.startsWith('## Phase 3 — Sweep for gaps') &&
      t.includes('what the first pass tends to miss:'),
    name: 'Skill: Code Review (Phase 3 — sweep for gaps)',
    id: 'skill-code-review-phase-3-sweep',
    description:
      'Shared Phase 3 of the code-review skill — a fresh finder re-reads the diff for defects not already listed',
    identifierMap: {
      0: 'SWEEP_MISS_CATEGORIES',
    },
  },
  // 2.1.169
  {
    // 2.1.169 restructured "Communicating with the user" enough to drop below
    // the fuzzy-match threshold (it gained a `${cond?…:…}` conditional opener),
    // so it extracts anonymous and its opus-4-8 override stops binding. Re-pin
    // the .168 id/name. The override is a static full replacement (no `${VAR}`),
    // so no identifierMap is needed.
    matcher: t =>
      t.includes('# Communicating with the user') &&
      t.includes('Write it for a teammate who stepped away'),
    name: 'System Prompt: Communicating with the user',
    id: 'system-prompt-communicating-with-the-user',
    description:
      'System-prompt section on writing user-facing text between tool calls (the reader usually cannot see thinking or raw tool results)',
  },
  {
    // 2.1.169 reworked the bundled design-sync package source adapter (the
    // non-Storybook `package` adapter); content moved past the rename threshold
    // so it extracts anonymous. Re-pin the .168 id/name. Executable adapter
    // source, no interpolation slots.
    matcher: t =>
      t.includes('Non-storybook') &&
      t.includes('adapter. Bundles dist/ when present'),
    name: 'Skill: /design-sync package source adapter',
    id: 'skill-design-sync-package-source-adapter',
    description:
      'Bundled lib/source-kit.mjs adapter for the design-sync skill: the non-Storybook package source adapter that bundles dist/ and enriches components from shipped .d.ts',
  },
  {
    // New in 2.1.169: the /code-review "Efficiency" review dimension (cL section
    // listing wasted-work signals). Net-new section, no override yet.
    matcher: t =>
      t.includes('### Efficiency') &&
      t.includes('Flag wasted work the diff introduces'),
    name: 'Skill: /code-review efficiency dimension',
    id: 'skill-code-review-efficiency',
    description:
      'Code-review dimension: flag wasted work the diff introduces (redundant computation/IO, needless sequential work, closures that retain large scopes) and name the cheaper alternative',
  },
  {
    // New in 2.1.169: EnterWorktree isolation directive — instructs the agent to
    // call EnterWorktree before its first edit unless already isolated. Net-new
    // system-prompt fragment paired with the EnterWorktree/ExitWorktree tools.
    matcher: t => t.includes('use the EnterWorktree tool to isolate your work'),
    name: 'System Prompt: EnterWorktree isolation directive',
    id: 'system-prompt-enter-worktree-isolation-directive',
    description:
      "Directs the agent to call EnterWorktree before its first edit to isolate work from parallel jobs and the user's working copy, unless the cwd is already under .claude/worktrees/",
  },
  {
    // New in 2.1.169: "operating autonomously" directive — the AFK-mode guidance
    // that suppresses permission-seeking and requires finishing promised work
    // before ending the turn. Distinct from the autonomous-loop-tick prompts.
    // startsWith, not includes: the 2.1.172 model-migration-guide doc quotes
    // this sentence mid-body, and an includes matcher steals its id.
    matcher: t =>
      t.startsWith(
        'You are operating autonomously. The user is not watching in real time'
      ),
    name: 'System Prompt: Operating autonomously',
    id: 'system-prompt-operating-autonomously',
    description:
      'Autonomous-mode directive: proceed on reversible actions without asking, stop only for destructive actions or genuine scope changes, and finish any promised work before ending the turn',
  },
  // 2.1.168
  {
    // croncreate's carried-over identifierMap was partial: 3 of 7 slots named,
    // frozen at 2.1.144 before Anthropic grew the prompt to 7 interpolations
    // (durability section, monitor-enabled gate, MONITOR_TOOL_NAME, durable
    // runtime note). The 4 unnamed slots shifted the carried labels, so the
    // override's ${CANCEL_TIMEFRAME_DAYS} bound to the IS_MONITOR_TOOL_ENABLED
    // function instead of the day-count value and rendered function source into
    // the tool description (boots, so four-zeros + smoke missed it). Overlay the
    // full 7-slot map — matches Piebald's canonical naming; the identifiers
    // array is byte-identical, so the names drop straight onto our slots.
    matcher: t =>
      t.includes('Schedule a prompt to be enqueued at a future time'),
    name: 'Tool Description: CronCreate',
    id: 'tool-description-croncreate',
    description:
      'Describes the CronCreate tool for enqueuing one-shot or recurring cron-based jobs with jitter and off-minute scheduling guidance',
    // Later releases added the jitter constants and the CronList name: the
    // map below is the 12-slot shape (identical to the carried map).
    identifierMap: {
      0: 'CRON_DURABILITY_SECTION',
      1: 'IS_MONITOR_TOOL_ENABLED_FN',
      2: 'CRON_CREATE_TOOL_NAME',
      3: 'MONITOR_TOOL_NAME',
      4: 'CRON_DURABLE_RUNTIME_NOTE',
      5: 'MATH_OBJECT',
      6: 'RECURRING_JITTER_FRACTION',
      7: 'RECURRING_JITTER_CAP_MS',
      8: 'ONE_SHOT_JITTER_MAX_MS',
      9: 'CRON_LIST_TOOL_NAME',
      10: 'CANCEL_TIMEFRAME_DAYS',
      11: 'CRON_DELETE_TOOL_NAME',
    },
  },
  // 2.1.167
  {
    // New in 2.1.167: cross-session peer-message authority disclaimer (d_q).
    // uIK() wraps a relayed peer message as
    // `${Jy6}\n${msg}\n\n${d_q}${dbK}` — Jy6 "Another Claude session sent a
    // message[ while you were working]:" + body + this disclaimer (+ dbK
    // follow-up). Matches Piebald's canonical id for the same string.
    matcher: t =>
      t.includes(
        'relaying denied actions between sessions is permission laundering'
      ),
    name: 'System Reminder: Cross-session peer message authority warning',
    id: 'system-reminder-cross-session-peer-message-authority-warning',
    description:
      'Warns that an incoming message from another Claude session is not user authority, cannot grant consent, and must not be used for permission laundering',
  },
  {
    // New in 2.1.167: bundled storybook/probe.mjs (cL4) for the design-sync
    // skill — net-new vs Piebald, analogous to the
    // skill-design-sync-*-source-adapter bundled-code prompts. The 2.1.165
    // monolithic lib/source-storybook.mjs was decomposed into
    // storybook/{http-serve,probe,build,emit,validate}.mjs; this is the probe
    // that visits the repo's own _sb/iframe.html in headless chromium.
    matcher: t => t.includes('One chromium page visit against'),
    name: 'Skill: /design-sync Storybook probe',
    id: 'skill-design-sync-storybook-probe',
    description:
      "Bundled storybook/probe.mjs for the design-sync skill: visits the repo's own _sb/iframe.html in headless chromium to extract argTypes (prop tables) and fiber-walk provider detection",
  },
  // 2.1.165
  {
    // Fuzzy-carryover miss: the $TMPDIR tool-description's opening was reworded
    // ("set to the same sandbox-writable directory for both sandboxed and
    // unsandboxed commands" -> "automatically set to the correct
    // sandbox-writable directory in sandbox mode"), changing the 100-char fuzzy
    // fingerprint so the name dropped. Same prompt -> same id.
    matcher: t =>
      t.includes(
        'TMPDIR is automatically set to the correct sandbox-writable directory in sandbox mode'
      ),
    name: 'Tool Description: Bash (sandbox — tmpdir)',
    id: 'tool-description-bash-sandbox-tmpdir',
    description: 'Use $TMPDIR for temporary files in sandbox mode',
  },
  {
    // New system-prompt section in 2.1.165 (returned by tg3(), injected into the
    // assembled system prompt alongside the security-testing guidance).
    matcher: t =>
      t.startsWith(
        '# Communicating with the user\n\nYour text output is what the user reads'
      ),
    name: 'System Prompt: Communicating with the user',
    id: 'system-prompt-communicating-with-the-user',
    description:
      'System-prompt section on writing user-facing text between tool calls (the reader usually cannot see thinking or raw tool results)',
  },
  {
    // New "Cowork Plugin Authoring" skill (SKILL.md = jG4); bundles four
    // reference docs under references/ (the four entries below).
    matcher: t => t.startsWith('# Cowork Plugin Authoring'),
    name: 'Skill: Cowork Plugin Authoring',
    id: 'skill-cowork-plugin-authoring',
    description:
      'Skill for creating a new Cowork plugin from scratch or customizing an existing one for an organization, delivering an installable .plugin file',
  },
  {
    // references/component-schemas.md (KG4) bundled by the Cowork skill.
    matcher: t =>
      t.startsWith(
        '# Component Schemas\n\nDetailed format specifications for every plugin component'
      ),
    name: 'Skill: Cowork Plugin Authoring — Component Schemas',
    id: 'skill-cowork-plugin-authoring-component-schemas',
    description:
      'Cowork plugin-authoring reference: format specifications for every plugin component type (skills, commands, agents, MCP, hooks)',
  },
  {
    // references/example-plugins.md (TG4).
    matcher: t =>
      t.startsWith('# Example Plugins\n\nThree complete plugin structures'),
    name: 'Skill: Cowork Plugin Authoring — Example Plugins',
    id: 'skill-cowork-plugin-authoring-example-plugins',
    description:
      'Cowork plugin-authoring reference: three complete example plugin structures (minimal to complex) used as implementation templates',
  },
  {
    // references/mcp-servers.md (zG4).
    matcher: t => t.startsWith('# MCP Discovery and Connection'),
    name: 'Skill: Cowork Plugin Authoring — MCP Discovery and Connection',
    id: 'skill-cowork-plugin-authoring-mcp-discovery',
    description:
      'Cowork plugin-authoring reference: how to find and connect MCP servers during plugin customization (search_mcp_registry et al.)',
  },
  {
    // references/search-strategies.md (YG4).
    matcher: t => t.startsWith('# Knowledge MCP Search Strategies'),
    name: 'Skill: Cowork Plugin Authoring — Knowledge MCP Search Strategies',
    id: 'skill-cowork-plugin-authoring-search-strategies',
    description:
      'Cowork plugin-authoring reference: query patterns for gathering organizational context from a Knowledge MCP during plugin customization',
  },
  {
    // shared/token-counting.md (Ak4) bundled by the Build-with-Claude-API skill.
    // In 2.1.162 "# Token Counting" only existed as a section inside the
    // per-language API reference docs; 2.1.165 promoted it to a shared doc.
    matcher: t => t.startsWith('# Token Counting\n\nUse the '),
    name: 'Data: Token counting',
    id: 'data-token-counting',
    description:
      'Shared Build-with-Claude-API reference: using the count_tokens endpoint for accurate, model-specific token counts',
  },
  // 2.1.162
  {
    // NotebookEdit description rewritten in 2.1.162 (was "Completely replaces
    // the contents of a specific cell..."; now supports insert/delete and
    // gained a ${Read} tool-name slot). Same tool/prompt -> same id; the
    // rewrite changed the fuzzy fingerprint so carryover dropped the name.
    matcher: t =>
      t.includes(
        'Replaces, inserts, or deletes a single cell in a Jupyter notebook'
      ),
    name: 'Tool Description: NotebookEdit',
    id: 'tool-description-notebookedit',
    description:
      'Describes the NotebookEdit tool for replacing, inserting, or deleting a single cell in a Jupyter notebook (.ipynb)',
    identifierMap: { 0: 'READ_TOOL_NAME' },
  },
  {
    matcher: t =>
      t.includes('# Package source shape\n\nNo Storybook — the component list'),
    name: 'Skill: /design-sync package source shape',
    id: 'skill-design-sync-package-source-shape',
    description:
      'design-sync skill reference shown when no Storybook is present: the component list comes from the package’s shipped .d.ts exports and previews are generated from .d.ts prop types',
  },
  {
    matcher: t => t.includes('# Storybook source shape\n\n'),
    name: 'Skill: /design-sync Storybook source shape',
    id: 'skill-design-sync-storybook-source-shape',
    description:
      'design-sync skill reference shown when .storybook/ is found: the component list and story args come from storybook-static/index.json',
  },
  {
    // Bundled .mjs adapter source (lib/source-kit.mjs) — net-new vs Piebald,
    // analogous to the workflow-script-* bundled-code prompts.
    matcher: t => t.includes('Always bundles dist/ (the authoritative'),
    name: 'Skill: /design-sync package source adapter',
    id: 'skill-design-sync-package-source-adapter',
    description:
      'Bundled lib/source-kit.mjs adapter for the design-sync skill: the non-Storybook package source adapter that bundles dist/ and enriches components from shipped .d.ts',
  },
  {
    // Bundled .mjs adapter source (lib/source-storybook.mjs).
    matcher: t =>
      t.includes(
        '// Storybook source adapter. Builds (or copies) storybook-static'
      ),
    name: 'Skill: /design-sync Storybook source adapter',
    id: 'skill-design-sync-storybook-source-adapter',
    description:
      'Bundled lib/source-storybook.mjs adapter for the design-sync skill: builds storybook-static, parses index.json, and runs composeStories to extract story args',
  },
  // 2.1.142
  {
    matcher: t => t.includes('Generate a short kebab-case name (2-4 words)'),
    name: 'Agent Prompt: /rename auto-generate session name',
    id: 'agent-prompt-rename-auto-generate-session-name',
    description:
      'Prompt used by /rename (no args) to auto-generate a kebab-case session name from conversation context',
  },
  {
    matcher: t =>
      t.includes(
        'Send files to the user. Use this when the file *is* the deliverable'
      ),
    name: 'Tool Description: SendUserFile',
    id: 'tool-description-senduserfile',
    description:
      'Describes the SendUserFile tool for surfacing generated deliverable files to the user, with optional captions and normal or proactive status',
  },
  {
    matcher: t =>
      t.includes('verifier skills that can be used by the Verify agent'),
    name: 'Skill: Create verifier skills',
    id: 'skill-create-verifier-skills',
    description:
      'Prompt for creating verifier skills for the Verify agent to automatically verify code changes',
    identifierMap: {
      0: 'ENABLE_TASKS_FEATURE',
      1: 'TASKCREATE_TOOL_NAME',
      2: 'TODOWRITE_TOOL_NAME',
    },
  },
  {
    matcher: t =>
      t.includes('was read before the last conversation was summarized'),
    name: 'System Reminder: Compact file reference',
    id: 'system-reminder-compact-file-reference',
    description: 'Reference to file read before conversation summarization',
    identifierMap: {
      0: 'ESCAPE_UNTRUSTED_TEXT_FN',
      1: 'ATTACHMENT_OBJECT',
      2: 'READ_TOOL_NAME',
    },
  },
  {
    matcher: t =>
      t.includes(
        'other modified files in this turn already exceeded the snippet budget'
      ),
    name: 'System Reminder: File modification detected (budget exceeded)',
    id: 'system-reminder-file-modification-detected-budget-exceeded',
    description:
      'System reminder for when a file modification is detected - specifically when other modified files in the turn already exceeded the budget.',
    identifierMap: { 0: 'FILE_OBJECT' },
  },
  {
    matcher: t =>
      t.includes('Here are the relevant changes (shown with line numbers):'),
    name: 'System Reminder: File modified by user or linter',
    id: 'system-reminder-file-modified-externally',
    description: 'Notification that a file was modified externally',
    identifierMap: { 0: 'ATTACHMENT_OBJECT' },
  },
  {
    matcher: t =>
      t.includes('was too large and has been truncated to the first'),
    name: 'System Reminder: File truncated',
    id: 'system-reminder-file-truncated',
    description: 'Notification that file was truncated due to size',
    identifierMap: {
      0: 'ESCAPE_UNTRUSTED_TEXT_FN',
      1: 'ATTACHMENT_OBJECT',
      2: 'MAX_LINES_CONSTANT',
      3: 'READ_TOOL_NAME',
    },
  },
  {
    matcher: t => /^\$\{[^}]+\} hook additional context: /.test(t),
    name: 'System Reminder: Hook additional context',
    id: 'system-reminder-hook-additional-context',
    description: 'Additional context from a hook',
    identifierMap: { 0: 'ATTACHMENT_OBJECT' },
  },
  {
    matcher: t => /^\$\{[^}]+\} hook blocking error from command:/.test(t),
    name: 'System Reminder: Hook blocking error',
    id: 'system-reminder-hook-blocking-error',
    description: 'Error from a blocking hook command',
    identifierMap: { 0: 'ATTACHMENT_OBJECT' },
  },
  {
    matcher: t => /^\$\{[^}]+\} hook success: \$\{/.test(t),
    name: 'System Reminder: Hook success',
    id: 'system-reminder-hook-success',
    description: 'Success message from a hook',
    identifierMap: { 0: 'ATTACHMENT_OBJECT' },
  },
  {
    matcher: t => t.includes('(No content)</mcp-resource>'),
    name: 'System Reminder: MCP resource no content',
    id: 'system-reminder-mcp-resource-no-content',
    description: 'Shown when MCP resource has no content',
    identifierMap: { 0: 'ATTACHMENT_OBJECT' },
  },
  {
    matcher: t => t.includes('(No displayable content)</mcp-resource>'),
    name: 'System Reminder: MCP resource no displayable content',
    id: 'system-reminder-mcp-resource-no-displayable-content',
    description: 'Shown when MCP resource has no displayable content',
    identifierMap: { 0: 'ATTACHMENT_OBJECT' },
  },
  {
    matcher: t => t.includes('output style is active'),
    name: 'System Reminder: Output style active',
    id: 'system-reminder-output-style-active',
    description: 'Notification that an output style is active',
    identifierMap: {
      0: 'OUTPUT_STYLE_CONFIG',
      1: 'OUTPUT_STYLE_TURN_REMINDER',
    },
  },
  {
    matcher: t => t.startsWith('Token usage: ${'),
    name: 'System Reminder: Token usage',
    id: 'system-reminder-token-usage',
    description: 'Current token usage statistics',
    identifierMap: { 0: 'ATTACHMENT_OBJECT' },
  },
  {
    matcher: t => t.startsWith('USD budget: $${'),
    name: 'System Reminder: USD budget',
    id: 'system-reminder-usd-budget',
    description: 'Current USD budget statistics',
    identifierMap: { 0: 'ATTACHMENT_OBJECT' },
  },
  {
    // cli.js has `it’s` (curly apostrophe escape) so match what's stable.
    matcher: t =>
      t.includes('better to use the built-in tools as they provide a better'),
    name: 'Tool Description: Bash (built-in tools note)',
    id: 'tool-description-bash-built-in-tools-note',
    description:
      'Note that built-in tools provide better UX than Bash equivalents',
    identifierMap: { 0: 'BASH_TOOL_NAME' },
  },
  // 2.1.144
  {
    matcher: t =>
      t.startsWith(
        '## Durability\n\nBy default (durable: false) the job lives only in this Claude session'
      ),
    name: 'Tool Description: CronCreate (durability note)',
    id: 'tool-description-croncreate-durability',
    description:
      'Sub-prompt explaining the durable: true / false trade-off, inserted into CronCreate when the durable-cron feature flag is on',
  },
  // 2.1.148 — the /code-review skill was restructured from one prompt
  // (skill-code-review) into 11 composable fragments. The skill (tK4)
  // assembles the prompt at invocation time: xYO={low,medium,high,xhigh,max}
  // selects an effort-tier prompt, which interpolates the shared phase /
  // angle / output sub-fragments; the --comment GitHub section is appended
  // when the flag is passed.
  {
    matcher: t => t.includes('## Posting to GitHub (--comment)'),
    name: 'Skill: Code Review (--comment GitHub posting)',
    id: 'skill-code-review-posting-to-github',
    description:
      'Appended to the code-review prompt when --comment is passed; instructs posting each finding as an inline PR comment',
  },
  // 2.1.151+ shape: effort-tier prompts gained 5 per-angle fragment slots
  // (g4q/Q4q/d4q/c4q/l4q = Reuse/Simplification/Efficiency/Altitude/Cleanup-note
  // plus zD4 or HEO for the verify phase). The header line gained a "+N angles"
  // suffix that uniquely identifies the new shape: medium/high → "3+4 angles",
  // max/xhigh → "5+4 angles". These 2.1.151+ entries land first so they win
  // over the 2.1.148-shape fallbacks below.
  {
    matcher: t =>
      t.includes('5+4 angles') && t.includes('"maximum":"extra-high"'),
    name: 'Skill: Code Review (max / xhigh effort)',
    id: 'skill-code-review-effort-max',
    description:
      'Effort-tier prompt for max and xhigh code review — 5+4 angles, up to 8 candidates, recall-biased, sweep + 3-state verify, up to 15 findings',
    identifierMap: {
      0: 'EFFORT_LEVEL',
      1: 'PHASE_0_GATHER_DIFF',
      2: 'AGENT_TOOL_NAME',
      3: 'HIGH_EFFORT_ANGLES_INTRO',
      4: 'ANGLE_REUSE',
      5: 'ANGLE_SIMPLIFICATION',
      6: 'ANGLE_EFFICIENCY',
      7: 'ANGLE_ALTITUDE',
      8: 'CLEANUP_CANDIDATES_NOTE',
      9: 'PHASE_2_VERIFY_3_STATE',
      10: 'PHASE_3_SWEEP',
      11: 'OUTPUT_FORMAT_FN',
    },
  },
  {
    matcher: t =>
      t.includes('3+4 angles') && t.includes('catch every real bug a careful'),
    name: 'Skill: Code Review (high effort)',
    id: 'skill-code-review-effort-high',
    description:
      'Effort-tier prompt for high code review — 3+4 angles, up to 6 candidates, recall-biased verify, up to 10 findings',
    identifierMap: {
      0: 'PHASE_0_GATHER_DIFF',
      1: 'AGENT_TOOL_NAME',
      2: 'ANGLES_LINE_BY_LINE',
      3: 'ANGLE_REUSE',
      4: 'ANGLE_SIMPLIFICATION',
      5: 'ANGLE_EFFICIENCY',
      6: 'ANGLE_ALTITUDE',
      7: 'CLEANUP_CANDIDATES_NOTE',
      8: 'PHASE_2_VERIFY_RECALL_BIASED',
      9: 'OUTPUT_FORMAT_FN',
    },
  },
  {
    matcher: t =>
      t.includes('3+4 angles') &&
      t.includes('at medium effort: every finding you surface'),
    name: 'Skill: Code Review (medium effort)',
    id: 'skill-code-review-effort-medium',
    description:
      'Effort-tier prompt for medium code review — 3+4 angles, up to 6 candidates, precision-biased 3-state verify, up to 8 findings',
    identifierMap: {
      0: 'PHASE_0_GATHER_DIFF',
      1: 'AGENT_TOOL_NAME',
      2: 'ANGLES_LINE_BY_LINE',
      3: 'ANGLE_REUSE',
      4: 'ANGLE_SIMPLIFICATION',
      5: 'ANGLE_EFFICIENCY',
      6: 'ANGLE_ALTITUDE',
      7: 'CLEANUP_CANDIDATES_NOTE',
      8: 'PHASE_2_VERIFY_3_STATE',
      9: 'OUTPUT_FORMAT_FN',
    },
  },

  // 2.1.148 shape (pre-restructure): kept as fallbacks for older binaries.
  {
    matcher: t => t.includes('"maximum":"extra-high"} effort: catch'),
    name: 'Skill: Code Review (max / xhigh effort)',
    id: 'skill-code-review-effort-max',
    description:
      'Effort-tier prompt for max and xhigh code review — 5 angles, up to 8 candidates, recall-biased, up to 15 findings',
    identifierMap: {
      0: 'EFFORT_LEVEL',
      1: 'PHASE_0_GATHER_DIFF',
      2: 'AGENT_TOOL_NAME',
      3: 'HIGH_EFFORT_ANGLES',
      4: 'PHASE_2_VERIFY_3_STATE',
      5: 'PHASE_3_SWEEP',
      6: 'OUTPUT_FORMAT_FN',
    },
  },
  {
    matcher: t => t.includes('catch every real bug a careful'),
    name: 'Skill: Code Review (high effort)',
    id: 'skill-code-review-effort-high',
    description:
      'Effort-tier prompt for high code review — 3 angles, up to 6 candidates, recall-biased, up to 10 findings',
    identifierMap: {
      0: 'PHASE_0_GATHER_DIFF',
      1: 'AGENT_TOOL_NAME',
      2: 'ANGLES_LINE_BY_LINE',
      3: 'PHASE_2_VERIFY_RECALL_BIASED',
      4: 'OUTPUT_FORMAT_FN',
    },
  },
  {
    matcher: t => t.includes('at medium effort: every finding you surface'),
    name: 'Skill: Code Review (medium effort)',
    id: 'skill-code-review-effort-medium',
    description:
      'Effort-tier prompt for medium code review — 3 angles, up to 6 candidates, precision-biased, up to 8 findings',
    identifierMap: {
      0: 'PHASE_0_GATHER_DIFF',
      1: 'AGENT_TOOL_NAME',
      2: 'ANGLES_LINE_BY_LINE',
      3: 'PHASE_2_VERIFY_3_STATE',
      4: 'OUTPUT_FORMAT_FN',
    },
  },
  {
    matcher: t => t.includes('1 diff pass '),
    name: 'Skill: Code Review (low effort)',
    id: 'skill-code-review-effort-low',
    description:
      'Effort-tier prompt for low code review — single diff pass, no verify, up to 4 findings',
  },
  {
    matcher: t => t.includes('Return findings as a JSON array of at most'),
    name: 'Skill: Code Review (findings JSON output)',
    id: 'skill-code-review-output-format',
    description:
      'Shared output spec for the code-review skill — findings as a JSON array with file/line/summary/failure_scenario',
    identifierMap: { 0: 'MAX_FINDINGS' },
  },
  {
    matcher: t => t.includes('Gather the diff'),
    name: 'Skill: Code Review (Phase 0 — gather the diff)',
    id: 'skill-code-review-phase-0-gather-diff',
    description:
      'Shared Phase 0 of the code-review skill — gather the unified diff under review via git diff',
  },
  {
    matcher: t => t.includes('Verify (1-vote, 3-state)'),
    name: 'Skill: Code Review (Phase 2 — verify, 3-state)',
    id: 'skill-code-review-phase-2-verify-3-state',
    description:
      'Phase 2 of the code-review skill for precision tiers — one verifier per candidate, 3-state CONFIRMED/PLAUSIBLE/REFUTED vote',
    identifierMap: { 0: 'AGENT_TOOL_NAME' },
  },
  {
    matcher: t => t.includes('Verify (1-vote, recall-biased)'),
    name: 'Skill: Code Review (Phase 2 — verify, recall-biased)',
    id: 'skill-code-review-phase-2-verify-recall-biased',
    description:
      'Phase 2 of the code-review skill for recall tiers — one verifier per candidate, recall-biased keep rule',
    identifierMap: { 0: 'AGENT_TOOL_NAME' },
  },
  {
    matcher: t => t.includes('Sweep for gaps'),
    name: 'Skill: Code Review (Phase 3 — sweep for gaps)',
    id: 'skill-code-review-phase-3-sweep',
    description:
      'Shared Phase 3 of the code-review skill — a fresh finder re-reads the diff for defects not already listed',
  },
  {
    matcher: t => t.includes('line-by-line diff scan'),
    name: 'Skill: Code Review (Angle A — line-by-line diff scan)',
    id: 'skill-code-review-angle-line-by-line',
    description:
      'The line-by-line diff-scan finder angle of the code-review skill — read every hunk plus the enclosing function',
  },

  // 2.1.160 — the code-review skill's finder angles B–E and the recall-biased
  // verify rubric ship as standalone string constants (shared between the
  // inline /code-review cells and the new bundled workflow script). Each is
  // pure markdown with no interpolation, so no identifierMap is needed.
  {
    matcher: t => t.includes('removed-behavior auditor'),
    name: 'Skill: Code Review (Angle B — removed-behavior auditor)',
    id: 'skill-code-review-angle-removed-behavior-auditor',
    description:
      'The removed-behavior finder angle of the code-review skill — for every deleted/replaced line, name the invariant it enforced and check it is re-established',
  },
  {
    matcher: t => t.includes('cross-file tracer'),
    name: 'Skill: Code Review (Angle C — cross-file tracer)',
    id: 'skill-code-review-angle-cross-file-tracer',
    description:
      'The cross-file finder angle of the code-review skill — for each changed function, trace its callers to flag broken contracts',
  },
  {
    matcher: t => t.includes('language-pitfall specialist'),
    name: 'Skill: Code Review (Angle D — language-pitfall specialist)',
    id: 'skill-code-review-angle-language-pitfall-specialist',
    description:
      "The language-pitfall finder angle of the code-review skill — scan for the classic pitfalls of the diff's language/framework",
  },
  {
    matcher: t => t.includes('wrapper/proxy correctness'),
    name: 'Skill: Code Review (Angle E — wrapper/proxy correctness)',
    id: 'skill-code-review-angle-wrapper-proxy-correctness',
    description:
      'The wrapper/proxy finder angle of the code-review skill — when a type wraps another (cache, proxy, decorator), check the forwarding is faithful',
  },
  {
    matcher: t => t.includes('**PLAUSIBLE by default**'),
    name: 'Skill: Code Review (verify — PLAUSIBLE/REFUTED rubric)',
    id: 'skill-code-review-verify-plausible-refuted-rubric',
    description:
      'The keep/kill rubric for the code-review verify phase — PLAUSIBLE by default, REFUTED only when constructible from the code',
  },

  // 2.1.160 — DesignSync tool, paired with the new design-sync skill. Reads and
  // updates the user's claude.ai/design design-system projects via their
  // claude.ai login; dispatches on a `method` field.
  {
    matcher: t =>
      t.includes(
        "Read and update the user's claude.ai/design design-system projects"
      ),
    name: 'Tool Description: DesignSync',
    id: 'tool-description-designsync',
    description:
      "Describes the DesignSync tool — reads/updates the user's claude.ai/design design-system projects through their claude.ai login, dispatching on a method field, paired with the /design-sync skill",
  },

  // 2.1.160 — bundled /code-review workflow script (export const meta = {...}
  // JS source, like the other workflow-script-* entries). Embeds the angle and
  // verdict-ladder fragments via ${JSON.stringify(...)} so they stay one source
  // of truth with the inline cells. Slot 0 is the repeated JSON global; slots
  // 1–4 are the standard meta fields; 5–10 are the embedded prompt fragments.
  {
    matcher: t =>
      t.includes('export const meta') && t.includes('// code-review: Scope'),
    name: 'Workflow Script: /code-review',
    id: 'workflow-script-code-review',
    description:
      'Bundled /code-review workflow — scopes the diff, fans out per-angle finders, dedups, verifies, sweeps for gaps (xhigh/max), and synthesizes; effort-parameterized via LEVEL_PARAMS',
    identifierMap: {
      0: 'JSON',
      1: 'WORKFLOW_NAME',
      2: 'WORKFLOW_DESCRIPTION',
      3: 'WORKFLOW_WHEN_TO_USE',
      4: 'WORKFLOW_PHASES',
      5: 'CORRECTNESS_ANGLES',
      6: 'CLEANUP_ANGLES',
      7: 'VERDICT_LADDER',
      8: 'VERDICT_LADDER_RECALL',
      9: 'CLEANUP_PRECEDENCE',
      10: 'SWEEP_GAP_FOCUS',
    },
  },
  {
    // The memory-synthesis subagent has a single trailing ${...} interpolation
    // that resolves to "" in 2.1.150 — an inert hook for future conditional
    // notes. Naming it here so the override doesn't reference UNKNOWN_0.
    matcher: t =>
      t.startsWith(
        'You read persistent memory files for an AI coding assistant'
      ),
    name: 'Agent Prompt: Memory synthesis',
    id: 'agent-prompt-memory-synthesis',
    description:
      'Subagent that reads persistent memory files and returns a JSON synthesis of only the information relevant to each query, with cited filenames',
    identifierMap: { 0: 'OPTIONAL_TAIL_NOTE' },
  },
  // 2.1.145 — the "run" skill family (launch and drive a project's app):
  // /run + /run-skill-generator bundled skills plus their 6 shared example
  // docs and the run-<unit-name> template. Plus a new Managed Agents doc.
  // All registered unconditionally in the bundled-skills init; the skills
  // are conditional injections (only when the command fires).
  {
    matcher: t => t.startsWith('---\nname: run\n'),
    name: 'Skill: run',
    id: 'skill-run',
    description:
      "Bundled /run skill — launches and drives a project's actual app (CLI, server, TUI, Electron, browser, or library) to confirm a change works; prefers a project run skill, else falls back to built-in per-project-type patterns",
  },
  {
    matcher: t => t.startsWith('---\nname: run-<unit-name>\n'),
    name: 'Skill: run-<unit-name> (template)',
    id: 'skill-run-unit-name-template',
    description:
      'Template skeleton for a per-project run-<unit-name> skill, bundled as template.md inside run-skill-generator — prerequisites, setup, build, agent/human run paths, test, and gotchas sections',
  },
  {
    matcher: t => t.startsWith('---\nname: run-skill-generator\n'),
    name: 'Skill: run-skill-generator',
    id: 'skill-run-skill-generator',
    description:
      "Bundled /run-skill-generator skill (user-invocable only) — authors or improves a project's run-<unit> skill telling agents how to build, launch, and drive the app from a clean environment",
  },
  {
    matcher: t => t.startsWith('# Example: Browser-driven web app'),
    name: 'Skill: run example — Browser-driven web app',
    id: 'skill-run-example-browser-driven-web-app',
    description:
      'Bundled example doc (examples/playwright.md) for the run skill: driving a browser-based web app via a background dev server plus headless chromium-cli',
  },
  {
    matcher: t => t.startsWith('# Example: CLI tool'),
    name: 'Skill: run example — CLI tool',
    id: 'skill-run-example-cli-tool',
    description:
      'Bundled example doc (examples/cli.md) for the run skill: installing, invoking, and testing a command-line tool',
  },
  {
    matcher: t => t.startsWith('# Example: Electron / desktop GUI app'),
    name: 'Skill: run example — Electron / desktop GUI app',
    id: 'skill-run-example-electron',
    description:
      'Bundled example doc (examples/electron.md) for the run skill: launching an Electron desktop app under xvfb and driving it with a Playwright _electron REPL driver',
  },
  {
    matcher: t => t.startsWith('# Example: Library / SDK'),
    name: 'Skill: run example — Library / SDK',
    id: 'skill-run-example-library-sdk',
    description:
      'Bundled example doc (examples/library.md) for the run skill: building a library or SDK from source, running its test suite, and writing an import-and-call smoke script',
  },
  {
    matcher: t => t.startsWith('# Example: TUI / interactive terminal app'),
    name: 'Skill: run example — TUI / interactive terminal app',
    id: 'skill-run-example-tui',
    description:
      'Bundled example doc (examples/tui.md) for the run skill: driving an interactive terminal app by wrapping it in tmux send-keys / capture-pane',
  },
  {
    matcher: t => t.startsWith('# Example: Web server / API'),
    name: 'Skill: run example — Web server / API',
    id: 'skill-run-example-web-server-api',
    description:
      'Bundled example doc (examples/server.md) for the run skill: background-launching a web server or API, polling for readiness, smoke-testing with curl, and shutting it down cleanly',
  },
  {
    matcher: t =>
      t.startsWith('# Managed Agents') && t.includes('Self-Hosted Sandboxes'),
    name: 'Data: Managed Agents self-hosted sandboxes',
    id: 'data-managed-agents-self-hosted-sandboxes',
    description:
      'Managed Agents reference for self-hosted sandboxes (config.type: self_hosted) — running an EnvironmentWorker that keeps tool execution on infrastructure you control',
  },
  // 2.1.146 — the Workflow feature (WorkflowTool, env-gated behind
  // CLAUDE_CODE_WORKFLOWS). The tool runs a deterministic JS script that
  // orchestrates subagents; 10 bundled workflow scripts ship with it, plus
  // two subagent prompts. Items below for skill-code-review and
  // system-prompt-worker-instructions are existing prompts whose fuzzy
  // carryover broke when Anthropic renamed the `simplify` skill to
  // `code-review` (the first-100-char fingerprint prefix changed).
  {
    matcher: t => t.startsWith('# Code Review and Cleanup'),
    name: 'Skill: Code Review',
    id: 'skill-code-review',
    description:
      'Bundled /code-review skill (renamed from /simplify in 2.1.146) — reviews all changed files for reuse, quality, and efficiency across three parallel review agents and fixes issues found',
    identifierMap: { 0: 'AGENT_TOOL_NAME' },
  },
  {
    matcher: t => t.startsWith('After you finish implementing the change:'),
    name: 'System Prompt: Worker instructions',
    id: 'system-prompt-worker-instructions',
    description:
      'Post-implementation checklist injected for worker/subagent turns — run the code-review skill, run unit tests, test end-to-end',
    identifierMap: { 0: 'SKILL_TOOL_NAME' },
  },
  {
    matcher: t =>
      t.startsWith(
        'Execute a workflow script that orchestrates multiple subagents deterministically'
      ),
    name: 'Tool Description: Workflow',
    id: 'tool-description-workflow',
    description:
      'Describes the Workflow tool (alias RunWorkflow) — runs a deterministic JavaScript workflow script that orchestrates subagents via agent()/parallel()/pipeline()/phase(); env-gated behind CLAUDE_CODE_WORKFLOWS',
    // 5 interpolation slots, named by their role in the prompt text: three
    // are currently empty-string conditional notes, one is the 'worktree'
    // isolation literal, one is the ▸ glyph prefixing the /workflows group.
    identifierMap: {
      0: 'WORKFLOW_INVOCATION_QUALIFIER',
      1: 'WORKFLOW_RESEND_NOTE',
      2: 'WORKFLOW_ISOLATION_TYPE',
      3: 'WORKFLOW_WORKTREE_NOTE',
      4: 'WORKFLOW_GROUP_GLYPH',
    },
  },
  {
    matcher: t =>
      t.startsWith(
        'You are a subagent spawned by a workflow orchestration script'
      ) && t.includes('You MUST call the'),
    name: 'Agent Prompt: Workflow subagent structured output',
    id: 'agent-prompt-workflow-subagent-structured-output',
    description:
      'Prompt for a workflow-spawned subagent that must return its answer by calling a structured-output tool exactly once',
    identifierMap: { 0: 'STRUCTURED_OUTPUT_TOOL_NAME' },
  },
  {
    matcher: t =>
      t.startsWith(
        'You are a subagent spawned by a workflow orchestration script'
      ) && t.includes('returned **verbatim**'),
    name: 'Agent Prompt: Workflow subagent plain text output',
    id: 'agent-prompt-workflow-subagent-plain-text-output',
    description:
      'Prompt for a workflow-spawned subagent whose final text response is returned verbatim as a string to the calling script',
  },
  // 10 bundled workflow scripts (export const meta = {...} JS source).
  // Registered via initBundledWorkflows; matched on distinctive literal body
  // text since the name field is an interpolated ${...}. Every meta block has
  // the same 5 interpolation slots — name/description/whenToUse, then the
  // `${JSON.stringify(phases)}` pair — so they share one identifierMap.
  {
    matcher: t =>
      t.includes('export const meta') &&
      t.includes('// ===== Phase 0: Scope ====='),
    name: 'Workflow Script: review-branch',
    id: 'workflow-script-review-branch',
    description:
      'Bundled review-branch workflow — scopes branch changes then runs multi-dimension review and verification',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },
  {
    matcher: t =>
      t.includes('export const meta') && t.includes('const FLEET_SIZE = 5'),
    name: 'Workflow Script: bughunt',
    id: 'workflow-script-bughunt',
    description:
      'Bundled bughunt workflow — a fleet of finders plus pigeonhole adversarial verification to surface real bugs',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },
  {
    matcher: t =>
      t.includes('export const meta') &&
      t.includes('const RAPID_PROMPT = idx =>'),
    name: 'Workflow Script: bughunt-lite',
    id: 'workflow-script-bughunt-lite',
    description:
      'Bundled bughunt-lite workflow — a lighter bug hunt with rapid surface scanners and deep analysts',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },
  {
    matcher: t => t.includes('export const meta') && t.includes("key: 'mvp',"),
    name: 'Workflow Script: plan-hunter',
    id: 'workflow-script-plan-hunter',
    description:
      'Bundled plan-hunter workflow — drafts and judges implementation plans across multiple lenses',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },
  {
    matcher: t =>
      t.includes('export const meta') && t.includes('// deep-research: Scope'),
    name: 'Workflow Script: deep-research',
    id: 'workflow-script-deep-research',
    description:
      'Bundled deep-research workflow — a scoped search pipeline with URL dedup, fetch/extract, and vote-based verification',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },
  {
    matcher: t =>
      t.includes('export const meta') &&
      t.includes('Command that runs the repro and fails'),
    name: 'Workflow Script: bugfix',
    id: 'workflow-script-bugfix',
    description:
      'Bundled bugfix workflow — reproduces a reported bug, implements a fix, and verifies it',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },
  {
    matcher: t =>
      t.includes('export const meta') &&
      t.includes('Path to an existing dashboard to pattern'),
    name: 'Workflow Script: dashboard',
    id: 'workflow-script-dashboard',
    description:
      'Bundled dashboard workflow — builds a dashboard, optionally patterned after an existing one',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },
  {
    matcher: t =>
      t.includes('export const meta') &&
      t.includes("['hypothesis', 'mechanism', 'predicts']"),
    name: 'Workflow Script: investigate',
    id: 'workflow-script-investigate',
    description:
      'Bundled investigate workflow — forms and tests hypotheses about a problem mechanism',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },
  {
    matcher: t =>
      t.includes('export const meta') &&
      t.includes('Where the new/updated doc should live'),
    name: 'Workflow Script: docs',
    id: 'workflow-script-docs',
    description:
      'Bundled docs workflow — writes or updates documentation for a target audience and conventions',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },
  {
    matcher: t =>
      t.includes('export const meta') &&
      t.includes('const COMPLETENESS_SCHEMA = {'),
    name: 'Workflow Script: autopilot',
    id: 'workflow-script-autopilot',
    description:
      'Bundled autopilot workflow — plans a task, implements it, and judges completeness across blocker/major/minor holes',
    identifierMap: WORKFLOW_SCRIPT_IDENTIFIER_MAP,
  },

  // 2.1.151/2.1.152 — coordinator mode (multi-worker orchestration). CC ships
  // a new top-level system-prompt path: iG5() emits the coordinator prompt
  // when coordinator mode is active (SH("coordinator_mode_start")); workers
  // launched via the Agent tool receive Qw7() (getWorkerSystemPrompt).
  {
    matcher: t =>
      t.includes(
        'You are Claude Code, an AI assistant that orchestrates software engineering tasks across multiple workers'
      ),
    name: 'System Prompt: Coordinator mode',
    id: 'system-prompt-coordinator-mode',
    description:
      'Top-level CC system prompt when coordinator mode is active — orchestrates worker subagents through Agent/SendMessage/TaskStop, with optional cross-session peer discovery and workflow tool guidance',
    identifierMap: COORDINATOR_MODE_2_1_257_MAP,
  },
  {
    matcher: t =>
      t.includes(
        'You are a worker agent executing a task assigned by the coordinator'
      ),
    name: 'System Prompt: Worker agent',
    id: 'system-prompt-worker-agent',
    description:
      'System prompt for a worker subagent in coordinator mode — scoped execution, reports back to the coordinator (not the user) via task-note output',
    // Upstream carries this prompt under a different id, so the shared-id map
    // adoption never corrects it; the per-shape map lives in
    // CURATED_IDENTIFIER_MAPS.
  },

  // 2.1.151/2.1.152 — /code-review --fix extension. The --fix flag appends
  // OEO to the assembled code-review prompt; tells the model to apply the
  // findings to the working tree instead of stopping at the report.
  {
    matcher: t => t.includes('## Applying fixes (--fix)'),
    name: 'Skill: Code Review (--fix applying fixes)',
    id: 'skill-code-review-applying-fixes',
    description:
      'Appended to the code-review prompt when --fix is passed; instructs applying each finding to the working tree, skipping behavior-changing or out-of-scope fixes',
  },

  // 2.1.151/2.1.152 — leading ${""} prefix shifted the tool-description-bash
  // commit/PR template; fuzzy carryover misses it. Same prompt as the
  // tool-description-bash-git-commit-and-pr-creation-instructions in 2.1.150,
  // with one extra identifier slot (T = future PR preamble stub, currently "").
  // Note: TASK_TOOL_NAME slot was renamed to AGENT_TOOL_NAME in 2.1.151+.
  {
    matcher: t => t.startsWith('${""}# Committing changes with git'),
    name: 'Tool Description: Bash (Git commit and PR creation instructions)',
    id: 'tool-description-bash-git-commit-and-pr-creation-instructions',
    description:
      'Embedded in the Bash tool description: end-to-end guidance for git commit and gh pr create workflows with safety protocol, staging rules, and HEREDOC formatting',
    identifierMap: {
      0: 'BASH_TOOL_NAME',
      1: 'COMMIT_CO_AUTHORED_BY_CLAUDE_CODE',
      2: 'TODO_TOOL_OBJECT',
      3: 'AGENT_TOOL_NAME',
      4: 'PR_PREAMBLE_STUB',
      5: 'PR_GENERATED_WITH_CLAUDE_CODE',
    },
  },

  // 2.1.151/2.1.152 — ultrareview help wording extended (was just /ultrareview;
  // now /code-review ultra with /ultrareview noted as deprecated alias).
  // Fuzzy carryover misses because the leading phrase changed.
  {
    matcher: t =>
      t.includes(
        '/code-review ultra launches a multi-agent cloud review of the current branch'
      ),
    name: 'System Prompt: Ultrareview help',
    id: 'system-prompt-ultrareview-help',
    description:
      "Session-specific guidance line surfaced when the user asks about 'ultrareview' — explains the /code-review ultra command (with /ultrareview as a deprecated alias) and that the agent cannot launch it itself",
  },

  // 2.1.161 — the action-safety prompt gained a `${k5q()?A:B}` conditional
  // opening (k5q is a memoized CLAUDE_CODE_OWNERSHIP_FRAME / tengu_walnut_prism
  // flag that appends "; approval in one context doesn't extend to the next.").
  // The new leading `${...}` changes the first 100 chars, so fuzzy carryover
  // dropped the name; the prompt itself is unchanged otherwise. Restore it.
  {
    matcher: t =>
      t.includes(
        'hard to reverse or outward-facing, confirm first unless durably authorized'
      ),
    name: 'System Prompt: Action safety and truthful reporting',
    id: 'system-prompt-action-safety-and-truthful-reporting',
    description:
      'Requires confirmation for irreversible or outward-facing actions, checking targets before destructive edits, and truthful reporting of outcomes',
  },
  // The two strings the coverage gate reports missing on 2.1.276, both reaching
  // the model. Named after the ids upstream (Piebald) uses, so the gate and the
  // reference catalogue agree on what to call them.
  {
    matcher: t =>
      t.startsWith('You are an agent for Claude Code, Anthropic') &&
      t.includes('When you complete the task, respond with a concise report') &&
      !t.includes('Your strengths') &&
      t.trimEnd().endsWith('so it only needs the essentials.'),
    name: 'Agent Prompt: General task agent',
    id: 'agent-prompt-general-task-agent',
    description:
      "Instructs a Claude Code task agent to complete the user's request fully and report the essential outcome",
  },
  {
    matcher: t => t.includes('will be announced here once they connect'),
    name: 'System Reminder: MCP servers connecting without ToolSearch',
    id: 'system-reminder-mcp-servers-connecting-without-toolsearch',
    description:
      'Lists MCP servers still connecting when ToolSearch is absent and tells the agent to await tool announcements rather than report the capability unavailable',
  },
  // 2.1.280 — two string concatenations whose head alone clears the capture
  // floor; the tail ("…or have the shape of an agent id", "does not accept —
  // nothing was sent.") is a separate literal. Named like the sibling
  // changed-recipient-after-approval head, which is catalogued the same way.
  {
    // Agent tool `name` refine: `…"user" or '+'"system", in any spelling) …`
    matcher: t =>
      t.startsWith('name must not be a reserved name ("main", "team-lead"'),
    name: 'Tool Result: Agent name is reserved',
    id: 'tool-result-agent-name-reserved',
    description:
      'Validation error returned when a spawned agent is given a reserved name (main, team-lead, user, system) or an agent-id-shaped name.',
  },
  {
    matcher: t =>
      t.startsWith(
        'The permission handler narrowed the input to a shape SendMessage'
      ),
    name: 'Tool Result: SendMessage permission handler narrowed the input',
    id: 'tool-result-send-message-permission-handler-narrowed-input',
    description:
      'SendMessage refusal when a permission handler rewrote the input into a shape the tool does not accept, so nothing was sent.',
  },
];

// Overlay a NEW_PROMPT_ASSIGNMENTS identifierMap onto a carried/generated one,
// but only when the result still names every live slot once. An assignment
// map is written against ONE shape of a prompt and rots when Anthropic adds
// slots: on CC 2.1.257 `system-prompt-harness-instructions` carried the
// correct 7-slot map from 2.1.252, and a stale 4-slot assignment overlaid
// slots 1–3 with names that belonged to the 2.1.216 shape. The result named
// two slots `SYSTEM_REMINDER_TAG_GUIDANCE_FN` and two `TOOL_CONTEXT`, the
// override's `OUTPUT_STYLE_AGENT_INTRO_FN()` no longer resolved, the raw
// identifier shipped into a template literal, and every interactive turn
// ended with 0 tokens on a swallowed ReferenceError. A stale assignment must
// lose to a complete carried map, loudly.
function overlayAssignmentMap(base, assigned, identifiers, label) {
  if (!assigned) return base;
  const merged = { ...(base || {}), ...assigned };
  const slots = [...new Set((identifiers || []).map(String))];
  const dupes = duplicateSlotNames(merged, slots);
  // A partial assignment that RENAMES a slot the carried map already names is
  // written against another shape; one that only fills blanks or agrees is
  // fine. A complete assignment is trusted for this shape (it is the fix).
  const renames = Object.keys(assigned).filter(
    k => base && base[k] && base[k] !== assigned[k]
  );
  const partial = Object.keys(assigned).length < slots.length;
  if (dupes.length > 0 || (partial && renames.length > 0)) {
    console.warn(
      `Warning: NEW_PROMPT_ASSIGNMENTS identifierMap for "${label}" is stale ` +
        `(${Object.keys(assigned).length} named vs ${slots.length} live slots` +
        (dupes.length ? `; overlay would duplicate ${dupes.join(', ')}` : '') +
        (renames.length ? `; would rename slot(s) ${renames.join(', ')}` : '') +
        `) — keeping the ${base ? 'carried' : 'generated'} map. Update the assignment.`
    );
    return base;
  }
  return merged;
}

// Names that would label more than one DISTINCT slot. Two slots sharing a name
// cannot both be addressed by an override, so this is always a catalogue bug.
function duplicateSlotNames(map, slots) {
  const seen = new Map();
  for (const k of new Set(slots)) {
    const n = map && map[k];
    if (!n) continue;
    seen.set(n, (seen.get(n) || 0) + 1);
  }
  return [...seen].filter(([, c]) => c > 1).map(([n]) => n);
}

function lookupNewPromptAssignment(content) {
  for (const a of NEW_PROMPT_ASSIGNMENTS) {
    if (a.matcher(content)) {
      return {
        name: a.name,
        id: a.id,
        description: a.description,
        identifierMap: a.identifierMap,
      };
    }
  }
  return null;
}

function parseMarkdownFrontmatter(content) {
  if (!content.startsWith('---\n')) return null;
  const end = content.indexOf('\n---', 4);
  if (end === -1) return null;
  const data = {};
  for (const line of content.slice(4, end).split('\n')) {
    const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!match) continue;
    data[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return data;
}

function inferPromptIdentity(content) {
  const frontmatter = parseMarkdownFrontmatter(content);
  if (
    frontmatter &&
    typeof frontmatter.name === 'string' &&
    frontmatter.name.trim()
  ) {
    const skillName = frontmatter.name.trim();
    if (
      !/^[A-Za-z0-9][A-Za-z0-9_-]{1,80}$/.test(skillName) ||
      content.includes('TODO')
    ) {
      return null;
    }
    const description =
      typeof frontmatter.description === 'string'
        ? frontmatter.description.trim()
        : '';
    return {
      name: `Skill: ${skillName}`,
      id: `skill-${slugify(skillName)}`,
      description: description
        ? `Bundled ${skillName} skill — ${description}`
        : `Bundled ${skillName} skill`,
    };
  }

  return null;
}

// ////////////////////////////////////////////////////////////////////////////
// Model-facing capture below the 500-char floor.
//
// The inherited minLength=500 floor (Piebald, #115) silently drops every prompt
// shorter than 500 chars. A 2026-06-16 classification of the ~1100 sub-500
// strings the floor was eating found ~425 are genuinely model-facing (system
// reminders, tool/param descriptions, short system-prompt fragments) — exactly
// the override surface the floor was hiding. The other ~675 are user-facing UI
// (error toasts, tooltips, --help) or internal (thrown errors, logs, config
// schemas). The decisive signal is the EMISSION SITE, not the prose.
//
// Rather than reproduce the bundler-minified drop contexts (console/throw/JSX
// factory names change every CC version and per platform — a maintenance trap),
// we keep the floor as the default gate (so junk stays dropped by construction)
// and lower it ONLY for strings carrying a STABLE, non-minified model-facing
// signal: (a) lead-in context Anthropic controls semantically (the JSON-schema
// tool/param shape, descriptionForModel, tool-result text), and (b) content
// markers (<system-reminder>, plus distinctive anchors for residual prose
// prompts, collision-checked against the drop set).
// ////////////////////////////////////////////////////////////////////////////

// (a) Lead-in context (the source immediately before the string) that marks a
// HIGH-CONFIDENCE model-facing emission site. Checked in extractStrings, where
// node.start is available. A match makes the string a capture regardless of
// length AND bypasses the prose-quality gates (those gates assume a long
// English prompt and wrongly reject short tool/param descriptions). All signals
// are STABLE — JSON-schema keys + Anthropic-controlled property names, never
// bundler-minified identifiers — so they survive version bumps.
function leadShowsModelFacingContext(lead, text = '') {
  const tail = lead.slice(-120);
  // A description: field sitting beside a name: or a JSON-schema type: in the
  // same object literal = a tool / agent / skill / command DEFINITION or a
  // JSON-schema PARAM the model reads in an inputSchema. (Plain description:
  // alone is ambiguous — config/CLI use it too — so it must be paired.)
  if (
    /\bdescription:\s*$/.test(tail) &&
    (/\bname:/.test(tail) ||
      /\btype:\s*["'](?:string|number|integer|boolean|array|object)["']/.test(
        tail
      ))
  )
    return true;
  // Tool descriptions explicitly surfaced to the model.
  if (/\bdescriptionForModel:\s*$/.test(tail)) return true;
  // Static tool-result text block the model reads: {type:"text",text:"<here>"}.
  if (/\btype:\s*["']text["']\s*,\s*text:\s*$/.test(tail)) return true;
  // Static tool_result content the model reads: {type:"tool_result",content:"…"}.
  // (The var-indirected / template-literal forms are caught as ≥40-char candidates
  // + classified; this catches the inline-literal content. Audit gap G5/G23.)
  if (/\btype:\s*["']tool_result["']\s*,\s*content:\s*$/.test(tail))
    return true;
  // Skill/slash-command "when to use" guidance — surfaced in the model's
  // available-skills list.
  if (/\bwhenToUse:\s*$/.test(tail)) return true;
  // Zod `.describe()` — a tool/param/schema description. The model reads tool
  // inputSchema param descriptions (audit gap G3: ~61 of 70 missed because Zod's
  // JSON shape is generated at RUNTIME, so statically only `.describe("…")` exists,
  // not the flat {description,type} the rule above matches). This broadens capture;
  // the classification cache then drops SDK control-protocol and CLI `.describe()`
  // as facing:'internal'. Settings-schema descriptions are model-facing (the model
  // reads the whole schema via /update-config and settings validation errors) and
  // are captured structurally by lib/settingsSchema.cjs, ahead of the cache.
  if (/\.describe\(\s*$/.test(tail)) return true;
  // Usage-nudge catalog fields ({id, situation, feature, action}): the catalog
  // is injected into the model's context so IT can decide when a nudge applies.
  // The field names are Anthropic-controlled vocabulary — stable across bumps.
  // Short command-string values ("git worktree add …") carry no prose signal at
  // all, so only the emission site can admit them. Each rule is anchored to the
  // nudge object's own shape, because the bare keys collide elsewhere in the
  // bundle: `situation:` is safe only right after the nudge's `id:"…",`;
  // `feature:`/`action:` must directly follow a closing string value (the
  // POSIX signal table emits `number:1,action:"terminate"`, keybinding entries
  // emit `[{action:"app:exit"`, TUI keyboard hints emit
  // `chord:"enter",action:"confirm"`, and the filetype→language map emits
  // `nc:"gcode",feature:"gherkin"`. So `feature:`/`action:` additionally
  // require a sibling nudge key earlier in the WIDE lead window (their long
  // string values push `id:`/`situation:` beyond the 120-char tail), plus a
  // length floor on feature.
  if (/\bid:\s*["'][-\w]+["']\s*,\s*situation:\s*$/.test(tail)) return true;
  if (
    text.length >= 25 &&
    /["'`],\s*feature:\s*$/.test(tail) &&
    /\b(?:id|situation):\s*["'`]/.test(lead)
  )
    return true;
  if (
    /["'`],\s*action:\s*$/.test(tail) &&
    /\b(?:situation|feature):\s*["'`]/.test(lead)
  )
    return true;
  // A hardcoded user-turn message: {role:"user",content:"<here>"} is by
  // definition text the model reads (utility-agent inputs, command-failure
  // tool_result envelopes). The floor drops the `max_tokens:1` API health-check
  // payloads ("." / "test" / "quota").
  if (
    text.length >= 25 &&
    /\brole:\s*["']user["']\s*,\s*content:\s*$/.test(tail)
  )
    return true;
  // A systemPrompt: field — the utility-agent system prompts (conversation
  // summarizer, bash-command processor, web-search agent, issue-title
  // generator) are passed inline here. Tolerate one minified wrapper call /
  // array-open between the stable key and the string, but NOT a member call:
  // `systemPrompt:t.join("\n\n")`'s argument is a separator, not a prompt.
  if (/\bsystemPrompt:\s*(?:[$\w]+\()?\[?\s*$/.test(tail)) return true;
  return false;
}

// (b) Lead-in context that marks a NON-model-facing emission site. All STABLE
// JS keywords / built-ins / library method names (NOT minified identifiers), so
// they keep working across versions. A match drops the string regardless of how
// prompt-like its prose is (the emission site overrides the tone) — unless a
// classification-cache verdict, read at this exact emission site, says the
// model sees it (see shouldCapture).
//
// Only sites whose output can never reach the model belong here. Exception
// messages used to: they do not (see leadShowsExceptionContext).
function leadShowsDropContext(lead) {
  const tail = lead.slice(-120);
  // Console / leveled-logger diagnostics (internal).
  if (/\bconsole\.(?:log|error|warn|info|debug|trace)\(\s*$/.test(tail))
    return true;
  // React/Ink element children (TUI copy shown to the human, never the model).
  // The factory var is minified but `.createElement(` is a stable React API.
  if (/\.createElement\(/.test(tail)) return true;
  // Direct terminal writes (user-facing).
  if (/process\.(?:stderr|stdout)\.write\(\s*$/.test(tail)) return true;
  // commander/yargs --help builders (render in the terminal, not the model).
  if (/\.(?:option|command|usage|epilog|epilogue|example)\(\s*$/.test(tail))
    return true;
  // React jsx-runtime element children (TUI copy shown to the human). CC
  // 2.1.186 migrated createElement -> jsx()/jsxs(); the factory var is
  // minified but the `children:` prop key is stable. Two anchored forms: a
  // direct child / first array element (`children:"…"`, `children:["…"`), and
  // a subsequent array element (`children:[Da," …"` — anything after the `[`
  // as long as no `]` closed the array). Deliberately NOT an unanchored
  // `.jsx(`-anywhere-in-tail test: jsx residue from an ADJACENT function
  // lands inside the 140-char window and false-drops model-facing strings
  // (it ate tool-result-ask-user-question-timeout-no-response, whose
  // `function …(e){return\`No response after …\`}` sits right after a
  // jsxs() call).
  if (/\bchildren:\s*\[?\s*$/.test(tail)) return true;
  if (/\bchildren:\s*\[[^\]]*,\s*$/.test(tail)) return true;
  // highlight.js language-definition grammar keys — keyword lists and lexer
  // regexes for the markdown code-highlighter, never model-facing. All keys
  // are stable hljs API vocabulary.
  if (
    /\b(?:keyword|built_in|literal|\$pattern|beginKeywords|className|begin|end|illegal|subLanguage|lexemes|aliases|keywords|contains|classNameAliases)\s*:\s*$/.test(
      tail
    )
  )
    return true;
  return false;
}

// (b2) Lead-in context that marks an EXCEPTION message: `throw …`, `new
// <Anything>Error|Exception(`, `super(` (Error-subclass constructors),
// `Promise.reject(`, and a zod `.refine(…, {message:})`. These used to drop
// outright, but an error thrown inside a tool's call path becomes the
// tool_result the model reads (the gh stand-in's "{owner}/{repo} would be the
// repository of …" reaches Bash stderr; EnterWorktree's "Cannot enter
// worktree: … is the current working directory." is the whole result). Zod
// refine messages reach the model too: a tool-input validation failure is
// returned to it as an InputValidationError tool_result, and settings
// validation errors are surfaced to it as well.
//
// The site alone cannot say which route a given message takes, so it decides
// nothing about facing. It only withholds direct capture: an unclassified
// string here becomes a classification candidate (when it reads as prose), and
// the classifier's verdict — model, ui or internal — is what the next
// extraction acts on.
function leadShowsExceptionContext(lead) {
  const tail = lead.slice(-120);
  if (/\bthrow\s+(?:new\s+)?[$\w.]*\(?\s*$/.test(tail)) return true;
  if (/\bnew\s+[$\w]*(?:Error|Exception)[$\w]*\(\s*$/.test(tail)) return true;
  if (/\bsuper\(\s*$/.test(tail)) return true;
  if (/\bPromise\.reject\(\s*(?:new\s+[$\w.]*\(\s*)?$/.test(tail)) return true;
  if (/\.refine\((?:[^()]|\([^()]*\))*message:\s*$/.test(tail)) return true;
  return false;
}

// (c) Content markers (text-only) that a short string IS model-facing.
function contentIsModelFacingShortPrompt(text) {
  // A real system-reminder BLOCK (opens with the tag) is always model-injected.
  // (Merely mentioning <system-reminder> in prose is handled by other signals.)
  if (/^\s*<system-reminder>/.test(text)) return true;
  // A <tool_use_error> wrapper is a tool_result the model reads (any length).
  // Audit gap G5: these are assembled at the dispatch site (often from a thrown
  // error message wrapped at runtime), so the wrapper template carries the tag.
  if (/<tool_use_error>/.test(text)) return true;
  return false;
}

// Floor for UNSIGNALLED strings (no model-facing lead/content signal). Replaces
// the inherited 500-char floor: a string this long that clears the drop-context
// rules + prose-quality gates is admitted. Lead/content-signalled model-facing
// strings ignore this entirely (captured at any length).
const ADMIT_FLOOR = 40;

// ////////////////////////////////////////////////////////////////////////////
// Classification cache — the authority for below-floor capture.
//
// Static rules can't reliably tell a model-facing tool-result from a UI/internal
// error ("X is not available" reads identically; only the per-version minified
// emission site disambiguates). So the extractor captures broadly and defers the
// precise model-facing vs UI/internal call to this cache, which is populated by
// an LLM classification phase that reads each string's emission site in cli.js
// (see `driver.mjs classify` + the showtime-skrabe skill). Keyed by content hash
// so it is version-independent: identical prompts hit across versions; only
// genuinely-new strings need re-classification. facing: 'model' (keep, what the
// AI reads) | 'ui' | 'internal' (drop). Optional id/name/desc name the keepers.
// ////////////////////////////////////////////////////////////////////////////
const CLASSIFICATION_CACHE_PATH = path.join(
  __dirname,
  '..',
  'data',
  'prompt-classification.json'
);
let _classificationCache = null;
let _classificationCacheInjected = false;
// Test seam: inject a cache object (pass null to restore file-backed loading).
function _setClassificationCacheForTests(obj) {
  _classificationCache = obj;
  _classificationCacheInjected = !!obj;
}
function loadClassificationCache() {
  if (_classificationCache) return _classificationCache;
  try {
    _classificationCache = JSON.parse(
      fs.readFileSync(CLASSIFICATION_CACHE_PATH, 'utf-8')
    );
  } catch {
    _classificationCache = {};
  }
  return _classificationCache;
}
// ////////////////////////////////////////////////////////////////////////////
// Slot literals — prose that renders INTO a catalogued prompt's substitution
// slot, so it reaches the model on the back of an id that is not its own.
//
// The classification cache above answers "is this string model-facing?" for
// strings the extractor SEES as candidates. A slot literal is a candidate it
// sees and drops on length: `system-reminder-team-coordination` builds two
// slots off one flag, and the long branch (" Check the task list
// periodically…") cleared the prose gate and got an id while the short one
// ("\n- Task list: ") did not. Both render into the same reminder.
//
// `tools/checkSlotLiterals.mjs` finds them and records a per-hash verdict in
// data/slot-literal-allowlist.json: `catalogue` (carries an instruction, so it
// needs its own id) or `glue` (labels an interpolated value). A `catalogue`
// verdict is a curated human decision about one specific string, exactly like
// NEW_PROMPT_ASSIGNMENTS, so it outranks the cache — but not the hard
// structural excludes.
//
// Keyed by sha256-first-16 of the whitespace-normalized text, which is that
// tool's convention and deliberately NOT the classification cache's sha1-40 of
// the raw body. Two files, two conventions; do not cross them.
// ////////////////////////////////////////////////////////////////////////////
const SLOT_LITERAL_PATH = path.join(
  __dirname,
  '..',
  'data',
  'slot-literal-allowlist.json'
);
let _slotLiterals = null;
// Test seam: inject an allowlist object (pass null to restore file loading).
function _setSlotLiteralsForTests(obj) {
  _slotLiterals = obj === null ? null : buildSlotLiteralIndex(obj);
}
function buildSlotLiteralIndex(raw) {
  const byHash = new Map();
  for (const [h, v] of Object.entries(raw || {})) {
    if (v && v.verdict === 'catalogue') byHash.set(h, v);
  }
  return byHash;
}
function loadSlotLiterals() {
  if (_slotLiterals) return _slotLiterals;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(SLOT_LITERAL_PATH, 'utf-8'));
  } catch {
    raw = {};
  }
  _slotLiterals = buildSlotLiteralIndex(raw);
  return _slotLiterals;
}
// Debug seam: `TWEAKCC_DUMP_CANDIDATES=<path>` writes one JSON line per string
// node the extractor considers, as {start, end, kind, cacheBody}, plus
// `legacyCacheBodies` for a template an earlier extractor cut differently (the
// further bodies classifyByCache looks it up under).
//
// It exists because the cache key for a TEMPLATE literal is not the text anyone
// reading the binary would write down. `cacheBody` is `pieces.join('')` — the
// source with the IDENTIFIER inside each `${…}` removed — so
// `${Rt(s,"line")}` is keyed as `${Rt(,"line")}`. A verdict recorded against
// the obvious form silently never binds: 125 of 128 rows from the 2.1.233
// local-jsx audit missed for exactly this, and nothing reported an error,
// because a cache miss just means "fall through to the static gates".
// Dump the candidates and key against what the extractor actually hashes.
const CANDIDATE_DUMP_PATH = process.env.TWEAKCC_DUMP_CANDIDATES || null;
let _candidateDumpFd = null;
// In-memory twin of the dump, used by collectLiteralSites (classify evidence).
let _siteCollector = null;
let _collectComposites = false;
function dumpCandidate(rec) {
  if (_siteCollector) _siteCollector.push(rec);
  if (!CANDIDATE_DUMP_PATH) return;
  if (_candidateDumpFd === null)
    _candidateDumpFd = fs.openSync(CANDIDATE_DUMP_PATH, 'w');
  fs.writeSync(_candidateDumpFd, JSON.stringify(rec) + '\n');
}

const slotNorm = s => s.replace(/\s+/g, ' ').trim();
const slotHash = s =>
  crypto.createHash('sha256').update(slotNorm(s)).digest('hex').slice(0, 16);
function slotLiteralVerdict(text) {
  if (typeof text !== 'string' || !text) return null;
  return loadSlotLiterals().get(slotHash(text)) || null;
}
// A captured prompt's `pieces` are split at the IDENTIFIER inside each
// substitution, so a piece keeps the opening of the next expression on its tail
// and the remainder of the previous one on its head. The tail is NOT always a
// bare `${`: `${[...gZt()].join(", ")}` splits after `${[...`, which is why
// stripping only a literal `${` left the agent-namer prompt anonymous. Cut from
// the last unclosed `${` and drop any leading expression remainder, then try
// every combination. Anything finer would need the AST back.
function slotLiteralCandidates(piece) {
  const out = new Set([piece]);
  const noOpen = piece.replace(/\$\{[^}]*$/, '');
  out.add(noOpen);
  for (const s of [piece, noOpen]) {
    const noClose = s.replace(/^[^}]*\}/, '');
    if (noClose !== s) out.add(noClose);
  }
  // `pieces` hold RAW source, so a backtick or `$` inside a template literal is
  // stored escaped. The allowlist hashes the COOKED text, which is what the
  // model receives. Without undoing those two escapes the REPL shQuote guidance
  // and the Agent fork semantics stay anonymous — both open on a `\`` .
  for (const s of [...out]) {
    const cooked = s.replace(/\\`/g, '`').replace(/\\\$/g, '$');
    if (cooked !== s) out.add(cooked);
  }
  out.delete('');
  return [...out];
}

// The CC version of the binary being extracted, set by the CLI entry before
// extraction. Needed because cache keys exist in two forms for any string
// containing the version: extraction-time lookups hash RAW content ("2.1.206")
// while post-merge lookups (applyCacheNames, driver classify-candidates) hash
// the <<CCVERSION>>-normalized form. Without trying both, a version-containing
// string can never be cache-dropped at capture nor cache-named post-merge.
let _ccVersionForCache = null;
function setCcVersionForCacheLookups(version) {
  _ccVersionForCache = version || null;
}
// BUILD_TIME is normalized into the stored pieces exactly like the version, so
// it needs the same two-form lookup: capture-time hashes the raw ISO stamp
// while post-merge hashes the placeholder. Without it a verdict on a
// build-stamped string can never bind, and the string re-surfaces as an
// anonymous candidate every single bump.
// Learned from the first raw stamp seen (capture-time bodies are raw, and they
// are hashed before any post-merge lookup), so the placeholder->raw direction
// works too. Without both directions only one side of the asymmetry resolves.
let _buildTimeForCache = null;
const normalizeBuildTime = s =>
  s.replace(
    /BUILD_TIME:"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)"/g,
    (_m, stamp) => {
      _buildTimeForCache = stamp;
      return 'BUILD_TIME:"<<BUILD_TIME>>"';
    }
  );

// Inside each `${…}` slot, a bare-identifier bracket index (`[Ye]`) becomes
// `[]`. The cacheBody keeps member/index access, so a minifier rename of an
// index variable between builds (Ye→Xe) changes the sha1 of an otherwise
// byte-identical prompt and silently strands its verdict. Numeric, quoted and
// operator indexes (`[0]`, `["x"]`, `[P-1]`) are a different class and stay.
function normalizeBracketIndexes(body) {
  const BARE = /\[[A-Za-z_$][\w$]*\]/g;
  let out = '';
  let i = 0;
  while (i < body.length) {
    if (body[i] === '$' && body[i + 1] === '{' && body[i - 1] !== '\\') {
      let depth = 1;
      let j = i + 2;
      let seg = '';
      let segStart = j;
      const flush = end => {
        seg += body.slice(segStart, end).replace(BARE, '[]');
      };
      while (j < body.length && depth > 0) {
        const c = body[j];
        if (c === "'" || c === '"' || c === '`') {
          flush(j);
          let k = j + 1;
          while (k < body.length && body[k] !== c)
            k += body[k] === '\\' ? 2 : 1;
          const lit = body.slice(j, k + 1);
          seg +=
            c === '`'
              ? '`' + normalizeBracketIndexes(lit.slice(1, -1)) + lit.slice(-1)
              : lit;
          j = k + 1;
          segStart = j;
          continue;
        }
        if (c === '{') depth += 1;
        else if (c === '}') depth -= 1;
        j += 1;
      }
      flush(j);
      out += '${' + seg;
      i = j;
      continue;
    }
    out += body[i];
    i += 1;
  }
  return out;
}

const sha1Hex = s => crypto.createHash('sha1').update(s).digest('hex');

// Every raw (un-normalized) form a body is looked up under.
function rawCacheForms(body) {
  const forms = [body];
  if (_ccVersionForCache) {
    if (body.includes(_ccVersionForCache))
      forms.push(body.split(_ccVersionForCache).join('<<CCVERSION>>'));
    if (body.includes('<<CCVERSION>>'))
      forms.push(body.split('<<CCVERSION>>').join(_ccVersionForCache));
  }
  for (const form of forms.slice()) {
    const nb = normalizeBuildTime(form);
    if (nb !== form) forms.push(nb);
    if (_buildTimeForCache && form.includes('<<BUILD_TIME>>'))
      forms.push(form.split('<<BUILD_TIME>>').join(_buildTimeForCache));
  }
  return forms;
}

// Every form classifyByCache hashes, lazily and in lookup order: the raw forms,
// then their bracket-index-normalized twins.
function* cacheLookupForms(body) {
  const raw = rawCacheForms(body);
  yield* raw;
  for (const form of raw) {
    const nf = normalizeBracketIndexes(form);
    if (nf !== form) yield nf;
  }
}

// `legacyBodies` are the bodies a template had in an earlier extractor's slot
// shape (tools/lib/bundleSites.cjs); verdicts recorded against them still bind.
// A single body string is accepted too.
function classifyByCache(body, legacyBodies) {
  const cache = loadClassificationCache();
  const bodies = [body, ...[].concat(legacyBodies || []).filter(Boolean)];
  for (const b of bodies) {
    for (const form of cacheLookupForms(b)) {
      const hit = cache[sha1Hex(form)];
      if (hit) return hit;
    }
  }
  return null;
}

const legacyBodiesOf = p =>
  (p.legacyShapes || []).map(l =>
    l.pieces.filter(x => typeof x === 'string').join('')
  );

// Serialize the cache in the repo's canonical one-entry-per-line format (the
// showtime driver's classify-merge writes the same bytes).
function serializeClassificationCache(cache) {
  const parts = [];
  for (const [k, v] of Object.entries(cache)) {
    const keys = Object.keys(v);
    let val;
    if (keys.length === 1) {
      val = `{ "facing": ${JSON.stringify(v.facing)} }`;
    } else {
      const lines = ['facing', 'id', 'name', 'desc']
        .filter(f => f in v)
        .map(f => `    ${JSON.stringify(f)}: ${JSON.stringify(v[f])}`);
      val = `{\n${lines.join(',\n')}\n  }`;
    }
    parts.push(`  ${JSON.stringify(k)}: ${val}`);
  }
  return `{\n${parts.join(',\n')}\n}\n`;
}

// For each prompt whose body has a bare-identifier bracket index and whose
// verdict was recorded under a raw key, return the cache with an alias
// `sha1(normalized) -> same verdict` inserted directly after its source entry,
// so the file diff is insertions only. Returns {cache, added}.
function withBracketAliases(prompts, cache) {
  const aliases = new Map();
  for (const p of prompts) {
    const body = (p.pieces || []).filter(x => typeof x === 'string').join('');
    for (const form of rawCacheForms(body)) {
      const nf = normalizeBracketIndexes(form);
      if (nf === form) continue;
      const srcKey = sha1Hex(form);
      const aliasKey = sha1Hex(nf);
      if (!cache[srcKey] || cache[aliasKey] || aliases.has(aliasKey)) continue;
      aliases.set(aliasKey, { srcKey, verdict: { ...cache[srcKey] } });
    }
  }
  if (!aliases.size) return { cache, added: 0 };
  const bySrc = new Map();
  for (const [aliasKey, { srcKey, verdict }] of aliases)
    bySrc.set(srcKey, [...(bySrc.get(srcKey) || []), [aliasKey, verdict]]);
  const next = {};
  for (const [k, v] of Object.entries(cache)) {
    next[k] = v;
    for (const [ak, av] of bySrc.get(k) || []) next[ak] = av;
  }
  return { cache: next, added: aliases.size };
}

// Writes to `cachePath` (default: the real file). A cache injected through the
// test seam is never persisted to the default path.
function backfillCacheAliases(prompts, cachePath) {
  if (!cachePath && _classificationCacheInjected) return 0;
  const file = cachePath || CLASSIFICATION_CACHE_PATH;
  const cache = cachePath
    ? JSON.parse(fs.readFileSync(file, 'utf-8'))
    : loadClassificationCache();
  const { cache: next, added } = withBracketAliases(prompts, cache);
  if (!added) return 0;
  fs.writeFileSync(file, serializeClassificationCache(next));
  if (!cachePath) _classificationCache = next;
  console.log(
    `Added ${added} classification-cache alias key(s) for bracket-indexed slots`
  );
  return added;
}

// Structural excludes that win even over a classification-cache 'model'
// verdict: executable code shapes and the apply-correctness drops (strings
// that ARE model-facing but can never be independently overridden, so
// cataloguing them only manufactures "Could not find" warnings at --apply).
// Everything here is also the first gate inside validateInput.
// The template's text with every `${…}` slot replaced by the contents of the
// string literals inside it. Balanced-brace walk; nested templates recurse.
function proseOutsideSlots(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '$' && text[i + 1] === '{' && text[i - 1] !== '\\') {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const c = text[j];
        if (c === "'" || c === '"') {
          let k = j + 1;
          while (k < text.length && text[k] !== c)
            k += text[k] === '\\' ? 2 : 1;
          out += ' ' + text.slice(j + 1, k) + ' ';
          j = k + 1;
          continue;
        }
        if (c === '`') {
          let k = j + 1;
          while (k < text.length && text[k] !== '`')
            k += text[k] === '\\' ? 2 : 1;
          out += ' ' + proseOutsideSlots(text.slice(j + 1, k)) + ' ';
          j = k + 1;
          continue;
        }
        if (c === '{') depth += 1;
        else if (c === '}') depth -= 1;
        j += 1;
      }
      i = j;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

// One bare word: an enum value, key or pluralised noun (`error`, `read_file`).
// Model-facing only as a value inside a catalogued prompt's slot, which the
// slot-literal gate covers. Never a catalogue entry of its own: the cache is
// keyed on content, so a `model` verdict earned at one site catalogues every
// `e==="error"` comparison in the bundle (3,837 entries on CC 2.1.296), and an
// override would rewrite all of them.
const BARE_TOKEN = /^[A-Za-z_$][\w$-]*$/;
function isBareToken(text) {
  return BARE_TOKEN.test(text.trim());
}

function isHardExcluded(text) {
  if (isBareToken(text)) return true;
  // No prose at all — a template that is only interpolation scaffolding
  // (`${x}\n\n${y()}`, `${a}, ${b}`). Nothing model-facing is authored here,
  // so an override can only ever be "unchanged", while the regex built from
  // punctuation-only pieces matches EVERY site of that shape in the bundle:
  // on CC 2.1.257 the four-site `tool-result-readmcpresourcedir-listing`
  // entry absorbed the Workflow tool description's `${t}\n\n${ain()}` and
  // the shared override spliced `ain(…_VAR_2)` — a bare identifier — into it.
  // `text` is the raw template source. Prose counts outside the `${…}`
  // slots and inside any string literal within them (`${x??"rejected as too
  // large…"}` is model-facing); identifiers and operators inside a slot do
  // not (`ain`, `content`, `command` are not prose).
  // A lone glyph prefix (`⚠ ${e.content}`, stored as `\u26a0` in the Bun
  // bundle) is still authored text; keep it.
  if (!/[A-Za-z]{3,}|[^ -~\s]|\\u[0-9a-fA-F]{4}/.test(proseOutsideSlots(text)))
    return true;
  // The release-notes changelog (`Inn()` -> computeUpdateSummary -> the startup
  // "what's new" notice). It is a DOCUMENT, not a prompt: no system prompt, tool
  // schema or tool result ever carries it, and at 95KB it is by far the largest
  // string in the bundle.
  //
  // It is hard-excluded rather than left to a cache verdict because it is the one
  // string guaranteed to QUOTE other prompts: release notes describe prompt-level
  // fixes by quoting the prompt. On CC 2.1.266 the note `Fixed /rewind leaving
  // stale file-read tracking … which caused "File unchanged since last read"
  // stubs` made it match the NEW_PROMPT_ASSIGNMENTS matcher for
  // `tool-result-read-file-unchanged` — and a curated assignment outranks both the
  // classification cache and the prose gate, so a `ui` verdict could not suppress
  // it. It was captured under that prompt's id, pushed the real 154-char prompt to
  // a `-2` suffix, and shipped a 95KB "override" nobody could have meant.
  //
  // Keyed on the shape, not on any one release's text: a leading `## <semver>`
  // heading plus several more of them. No prompt looks like that.
  if (
    /^## \d+\.\d+\.\d+\s*\n/.test(text) &&
    (text.match(/\n## \d+\.\d+\.\d+\s*\n/g) || []).length >= 5
  )
    return true;
  // Bundled skill build-tooling / spawned-subprocess scripts — executable
  // JS/MJS source shipped inside a skill, not prompt text.
  if (text.startsWith('#!/usr/bin/env node')) return true;
  if (text.startsWith('#!/usr/bin/env bun')) return true;
  // @internal JSDoc annotations on staged-release Options fields.
  if (text.startsWith('@internal ')) return true;
  // lib/*.mjs ESM modules: `// ` banner + import + top-level export.
  if (
    /^\/\/ /.test(text) &&
    /\nimport\s.+\sfrom\s['"]/.test(text) &&
    /\nexport\s+(function|const|default|\{)/.test(text)
  )
    return true;
  // Runtime-hardening IIFEs the bundler emits (executable code).
  if (text.startsWith('(() => {')) return true;
  // A general-purpose-agent fragment with no working override target (a
  // nested/clobbered span; see the inline notes in validateInput's history).
  if (
    text.startsWith(
      'Your strengths:\n- Searching for code, configurations, and patterns across large codebases'
    )
  )
    return true;
  // The standalone general-task agent prompt. Upstream catalogues it and the
  // coverage gate flags it, so a curated NEW_PROMPT_ASSIGNMENTS entry names it;
  // this rule yields to that entry and otherwise keeps the fragment dropped.
  if (
    text.startsWith('You are an agent for Claude Code, Anthropic') &&
    text.includes(
      'When you complete the task, respond with a concise report'
    ) &&
    !text.includes('Your strengths') &&
    text.trimEnd().endsWith('so it only needs the essentials.') &&
    !lookupNewPromptAssignment(text)
  )
    return true;
  // Anything that interpolates the inline ${{ISSUES_EXPLAINER, ..., GIT_SHA,
  // BUILD_TIME, DD_SOURCEMAP_GROUP}} object. The object's values are
  // BUILD-SPECIFIC (the darwin binary embeds DD_SOURCEMAP_GROUP:"darwin" and
  // that build's GIT_SHA/BUILD_TIME), so pristine pieces extracted on one
  // platform can never match another platform's binary — cataloguing them
  // produced two "Could not find" warnings on every Linux apply (seen on
  // tencent, 2.7.0). Model-facing but no working cross-platform override
  // target, same category as the general-purpose fragments above.
  //
  // Keyed on the object's own markers rather than on each fragment's opening
  // words: the two prefix rules this replaces covered only the fragments known
  // in 2.7.0, and 2.1.227 added two more (the /version build stamp and the
  // recent-releases block) that slipped straight through and reproduced the
  // same Linux-only "Could not find".
  //
  // Match on GIT_SHA too, not DD_SOURCEMAP_GROUP alone: the object literal is
  // PLATFORM-ASYMMETRIC. darwin emits `…GIT_SHA:"5ecc…",DD_SOURCEMAP_GROUP:
  // "darwin"}`, while linux-arm64 omits that key from the literal entirely and
  // reads it as a property (`…GIT_SHA:"5ecc…"}.DD_SOURCEMAP_GROUP)`). Keying on
  // DD_SOURCEMAP_GROUP alone therefore only fires when extraction runs on a
  // Mac — correct today by accident, and silently wrong the day it doesn't. A
  // build sha in a prompt body is disqualifying on its own merits anyway.
  if (text.includes('DD_SOURCEMAP_GROUP:') || text.includes('GIT_SHA:'))
    return true;
  return false;
}

// English-prose heuristic for surfacing prose-gate rejections as
// classification candidates. Deliberately strict: the drop band is dominated
// by highlight.js keyword lists whose tokens ARE English words ("if else for
// while…"), so lexical checks alone admit thousands of junk entries. Real
// prompt fragments — even single sentences — carry punctuation-then-space
// (or terminal punctuation) plus function words. Recall-validated against the
// 110 ground-truth model-facing drops of 2.1.206: every one either passes
// this filter or is admitted outright by a leadShowsModelFacingContext rule.
const PROSE_STOPWORDS = new Set(
  'the a an to of in for with on is are be this that when if it as and or not from by at you your was were will can may should must'.split(
    ' '
  )
);
function looksLikeEnglishProse(text) {
  const ascii = text.replace(/[^\x20-\x7e\n\t]/g, '');
  if (ascii.length / text.length < 0.9) return false;
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 6) return false;
  let stop = 0;
  for (const w of words) {
    if (PROSE_STOPWORDS.has(w.toLowerCase().replace(/[^a-z]/g, ''))) stop++;
    if (stop >= 2) break;
  }
  if (stop < 2) return false;
  // Punctuation is the usual sentence signal, but a multi-line instruction
  // block can carry none at all — the Opus 5 pair ("Do not call the AgentTool
  // unless the user requested it\nDo not use workflows…") is exactly that, and
  // a punctuation-only test dropped it before it could even become a
  // classification candidate. A line break marks the same boundary.
  return /[.,:;!?)](\s|$)/.test(text) || /\n/.test(text.trim());
}

// The prose bar for an EXCEPTION message. Error text is often a single clause
// with no terminal punctuation ("comments could not be read reliably right now
// — try again"), which looksLikeEnglishProse rejects for want of a sentence
// boundary. This accepts a run of real words instead: interpolations removed,
// at least three lowercase-bodied words making up most of the tokens, and one
// function word. Identifiers, paths and schema paths are one token; regex
// sources and keyword tables fail the word share or carry no function word.
const ERROR_WORD = /^[("'`]?[A-Za-z][a-z]+(?:['’-][a-z]+)*[)"'`.,:;!?]*$/;
function looksLikeErrorPhrase(text) {
  const plain = text.replace(/\$\{[^}]*\}/g, ' ');
  const ascii = plain.replace(/[^\x20-\x7e\n\t]/g, '');
  if (ascii.length / plain.length < 0.9) return false;
  const tokens = plain.split(/\s+/).filter(Boolean);
  const words = tokens.filter(t => ERROR_WORD.test(t));
  if (words.length < 3 || words.length / tokens.length < 0.6) return false;
  return words.some(w =>
    PROSE_STOPWORDS.has(w.toLowerCase().replace(/[^a-z]/g, ''))
  );
}

// Strings rejected ONLY by the prose-quality gates (they cleared the drop
// contexts, the hard excludes, and the floor) that read like English prose.
// These are the classification candidates the prose gates used to eat
// silently — ~14k raw drops per version funnel down to a few thousand
// one-time candidates here; the LLM classification phase writes each a
// verdict and the NEXT extraction acts on it (capture + name for 'model',
// permanent drop for 'ui'/'internal'). Collected during extractStrings,
// filtered against the final catalogue, and written as a sidecar by the CLI.
//
// Each candidate keeps the ranges it was rejected at, because whether it still
// needs a verdict is a question about SITES, not text: it needs none only when
// every one of its sites lies inside a captured prompt. The 80-char prefix test
// this replaced dropped any candidate whose OPENING a captured prompt shared;
// on CC 2.1.294 it discarded all 321 candidates, 107 of them at sites no
// captured prompt covers, among them the resume-only tail of the
// orphaned-agents notification, whose first 89 chars are its relaunch
// sibling's. Full-body containment is no better: 56 of the 107 are text some
// captured prompt also contains, emitted from a site of their own.
const _gateCandidates = new Map(); // body -> { lead, ranges }
function recordGateCandidate(body, lead, range) {
  let rec = _gateCandidates.get(body);
  if (!rec) {
    rec = { lead: lead.slice(-120).replace(/\n/g, ' '), ranges: [] };
    _gateCandidates.set(body, rec);
  }
  if (range && typeof range.start === 'number') rec.ranges.push(range);
}

// A candidate whose every site sits inside (or is) a captured prompt is that
// prompt's text and needs no verdict of its own. A candidate recorded without a
// range (a direct shouldCapture call) is kept.
function uncoveredGateCandidates(captured) {
  const exact = new Set(captured.map(item => `${item.start}:${item.end}`));
  const isNested = nestedRangeIndex(
    captured.map(item => [item.start, item.end])
  );
  const covered = r =>
    exact.has(`${r.start}:${r.end}`) || isNested(r.start, r.end);
  const out = [];
  for (const [body, rec] of _gateCandidates) {
    if (rec.ranges.length && rec.ranges.every(covered)) continue;
    out.push({
      hash: crypto.createHash('sha1').update(body).digest('hex'),
      len: body.length,
      lead: rec.lead,
      body,
    });
  }
  return out;
}

// The capture decision for one emission site. Order:
//   1. UI-only drop contexts (jsx children, console, terminal writes, --help
//      builders, hljs grammar) always drop. Their output provably never reaches
//      the model, and no verdict can argue with that: the cache is keyed on
//      CONTENT, not site, so a 'model' verdict earned at a tool-result site
//      would otherwise catalogue every Ink copy of the same words ("Auto-compact
//      is currently disabled (see /config)" is UI-only in 2.1.291 yet carries a
//      model verdict). A string that is model-facing at some other site is
//      caught there, or by the identical-site backfill.
//   2. Curated verdicts (slot-literal `catalogue`, settings-schema
//      descriptions), then the classification cache — authoritative for
//      everything else, exception sites included: a 'model' verdict captures, a
//      'ui'/'internal' verdict drops. Hard structural excludes still win.
//   3. Exception sites (throw, new XError(, super(, Promise.reject(, zod
//      refine) are never captured unclassified: a prose string there becomes
//      a classification candidate, so the classifier decides its facing.
//   4. Otherwise the static gates decide; a prose-gate-only rejection that
//      looks like English prose becomes a classification candidate.
function shouldCapture(text, cacheBody, lead, minLength, opts = {}) {
  if (leadShowsDropContext(lead)) return false;
  // A slot-literal `catalogue` verdict says a human read this exact string at
  // its emission site and found it renders into a catalogued prompt's slot.
  // That is a stronger claim than any heuristic below can make, and the same
  // kind of curated decision NEW_PROMPT_ASSIGNMENTS encodes, so it wins over
  // the cache and the prose gate alike. Hard structural excludes still win over
  // it, exactly as they do over a cached 'model'.
  if (opts.slotLiteral) {
    if (isHardExcluded(text)) return false;
    // A quasi's verdict was read at one host, and the same quasi recurs in
    // other templates (CC 2.1.296: " isn't available in this session." closes
    // both the in-session refusal and a CLI-only `claude plugin` error). A
    // verdict on THIS template's whole body is the more specific ruling.
    // The veto is a cache verdict, so the curated rulings that outrank the
    // cache (a settings-schema description, a NEW_PROMPT_ASSIGNMENTS pin)
    // outrank it here too.
    if (opts.slotLiteral === 'quasi' && !opts.settingsDescription) {
      const own = classifyByCache(cacheBody, opts.legacyCacheBodies);
      if (own && own.facing !== 'model' && !lookupNewPromptAssignment(text))
        return false;
    }
    return true;
  }
  // A settings-schema description is found structurally (the model reads the
  // whole schema via /update-config and settings validation errors), which
  // survives a reword that would orphan any per-string cache row.
  if (opts.settingsDescription) return !isHardExcluded(text);
  const cls = classifyByCache(cacheBody, opts.legacyCacheBodies);
  if (cls) {
    if (isHardExcluded(text)) return false;
    if (cls.facing === 'model') return true;
    // A CURATED assignment outranks the cached verdict. The cache is written by
    // an LLM classification pass reading each string's emission site, and it is
    // right often enough to be the authority for below-floor capture — but it is
    // still a heuristic, and when it is wrong it is wrong SILENTLY, because it
    // short-circuits every gate below including the curated list that exists to
    // say "this one, specifically, is a prompt".
    //
    // It classified the TodoWrite description ("Update the todo list for the
    // current session. To be used proactively and often…") as `ui`. That is a
    // tool description: the model reads it on every session that exposes the
    // tool. Naming a prompt in NEW_PROMPT_ASSIGNMENTS is a human decision about
    // one specific string, so it wins; everything else still defers to the cache.
    if (!lookupNewPromptAssignment(text)) return false;
  }
  if (leadShowsExceptionContext(lead)) {
    // No length floor: a short tool error ("Path does not exist: ${p}") is
    // the whole tool_result. The prose bars keep identifiers and enums out.
    if (
      validateInput(text, 1, { bypassQuality: true }) &&
      (looksLikeEnglishProse(cacheBody) || looksLikeErrorPhrase(cacheBody))
    ) {
      recordGateCandidate(cacheBody, lead, opts.range);
    }
    return false;
  }
  const signalled = leadShowsModelFacingContext(lead, text);
  const eff = signalled ? 1 : Math.min(minLength, ADMIT_FLOOR);
  if (validateInput(text, eff, { bypassQuality: signalled })) return true;
  if (
    !signalled &&
    text.length >= ADMIT_FLOOR &&
    validateInput(text, eff, { bypassQuality: true }) &&
    looksLikeEnglishProse(cacheBody)
  ) {
    recordGateCandidate(cacheBody, lead, opts.range);
  }
  return false;
}

function validateInput(text, minLength = 500, opts = {}) {
  if (!text || typeof text !== 'string') return false;

  // ////////////////
  // What to exclude.
  // ////////////////

  // Structural + apply-correctness excludes, shared with the cache-verdict
  // path in shouldCapture (a cache 'model' verdict cannot override these).
  // History/rationale for each rule lives on isHardExcluded.
  if (isHardExcluded(text)) return false;

  // ////////////////
  // What to include.
  // ////////////////

  // Context about Git status
  if (text.startsWith('This is the git status')) return true;

  // Include the system reminder accompanying every Read tool.
  if (text.includes('Whenever you read a file, you should consider whether it'))
    return true;

  // Another prompt smaller then 500 characters that should be included
  if (text.includes('IMPORTANT: Assist with authorized security testing'))
    return true;

  // Markdown skill / data-doc / section-headed prompt: any text 300+
  // chars starting with `# Header`, `## Header`, or `### Header` is a real
  // prompt regardless of the English-keyword heuristic below. Catches
  // skills (`# Anthropic CLI`), section-prefixed system prompts
  // (`\n## Insights\n...`), and shorter section fragments like
  // `# Focus mode`, `# Language`, `# Autonomous loop tick`.
  if (text.length >= 300 && /^\s*#{1,3} [A-Z]/.test(text)) return true;

  // Tool / agent / skill descriptions that open with a directive verb and
  // are bullet-heavy markdown (fail the sentence-pattern check below).
  // Catches TaskUpdate / TaskList / TaskGet / Agent / claude-code-guide
  // descriptions, schedule skill, settings-locations skill, etc.
  // NOTE: do NOT add `Your version of Claude Code` here — that is the
  // outdated-version banner, excluded below. As of 2.1.145 its interpolated
  // ${{ISSUES_EXPLAINER,PACKAGE_URL,...}} object pushes it past 400 chars, so
  // an include rule here would shadow the exclude and leak 2 junk entries.
  if (
    text.length >= 400 &&
    /^\s*(Use this (?:tool|skill|agent)|Your strengths:|<system-reminder>)/.test(
      text
    )
  )
    return true;

  // Specific medium-length prompts (400–500c) that open with directive
  // patterns. Each entry is anchored to text confirmed unique in 2.1.141
  // cli.js. `trimStart` lets us catch leading-whitespace variants (some
  // cli.js templates open with `\n` before the directive verb).
  const ts = text.trimStart();
  if (
    text.includes('Provide a concise response based only on the content above')
  )
    return true;
  if (ts.startsWith('Find elements on the page using natural language'))
    return true;
  if (
    ts.startsWith('Your plan has been submitted to the team lead for approval')
  )
    return true;
  if (
    ts.startsWith("I'm sending this plan to Ultraplan to be refined remotely")
  )
    return true;
  if (text.includes('If the user asks about "ultrareview" or how to run it'))
    return true;
  if (text.includes('If they want a one-time run (e.g., "once at 3pm"'))
    return true;
  if (ts.startsWith('You are an interactive agent that helps users'))
    return true;
  if (
    ts.startsWith("You are an agent for Claude Code, Anthropic's official CLI")
  )
    return true;

  // Very short interpolated fragments (under 100 chars) that ship in
  // cli.js. Bash-alt-* tool sub-descriptions and subagent-guidance.
  if (ts.startsWith('Edit files: Use ${')) return true;
  if (ts.startsWith('Read files: Use ${')) return true;
  if (ts.startsWith('Write files: Use ${')) return true;
  if (ts.startsWith('File search: Use ${')) return true;
  if (ts.startsWith('Content search: Use ${')) return true;
  if (
    ts.startsWith('Use the ${') &&
    ts.includes('tool with specialized agents')
  )
    return true;
  if (ts.startsWith('Contents of ${') && ts.includes(':')) return true;

  // ////////////////
  // Short-prompt allow-list: distinctive substrings of prompts under 500
  // chars that the length check below would otherwise drop. Compiled by
  // cross-referencing Piebald's published 2.1.140 JSON against the cli.js
  // for 2.1.141 — each entry is a substring confirmed unique enough not to
  // false-positive within the prompts set.
  //
  // Mirrors PR #731 (Add include rules for short system prompt fragments)
  // from the upstream Piebald repo plus an additional batch we compiled
  // here. If PR #731 merges upstream, the overlapping entries will be
  // deduped on the next `git merge upstream/main`.
  // ////////////////

  // PR #731 — short fragments from the doing-tasks / tone-and-style / memory sections.
  if (text.includes('exploratory questions')) return true;
  if (text.includes('well-named identifiers already do that')) return true;
  if (text.includes('golden path and edge cases')) return true;
  if (text.includes('Prefer editing existing files')) return true;
  if (text.includes('Default to writing no comments')) return true;
  if (text.startsWith("Don't add features, refactor")) return true;
  if (text.includes('Only use emojis if the user explicitly')) return true;
  if (text === 'Your responses should be short and concise.') return true;
  if (text.includes('Do not use a colon before tool calls')) return true;
  if (text.includes('What NOT to save in memory')) return true;

  // Agent / skill / system / tool short prompts that ship in 2.1.141 and earlier.
  if (text.includes('Generate a short kebab-case name (2-4 wo')) return true;
  if (text.includes('The user just ran /insights to generate')) return true;
  if (text.includes('You are highly capable and often allow u')) return true;
  if (text.includes('The user will primarily request you to p')) return true;
  if (text.includes('If the user asks for help or wants to gi')) return true;
  if (text.includes('Avoid backwards-compatibility hacks like')) return true;
  if (text.includes("Don't add error handling, fallbacks, or")) return true;
  if (text.includes('Be careful not to introduce security vul')) return true;
  if (text.includes('Do not retry failing commands ')) return true;
  if (text.includes('When referencing specific functions or p')) return true;
  if (text.includes('You have exited plan mode. You can now')) return true;
  if (text.includes('minder>Warning: the file exists but the')) return true;
  if (text.includes('minder>Warning: the file exists but is s')) return true;
  if (text.includes('hook stopped continuation:')) return true;
  if (text.includes('<new-diagnostics>The following new diagn')) return true;
  if (text.includes('This session is being continued from ano')) return true;
  if (text.includes("The task tools haven't been used recentl")) return true;
  if (text.includes("The TodoWrite tool hasn't been used rece")) return true;
  if (text.includes('You have completed implementing the plan')) return true;
  if (text.includes('ion: Output text directly (NOT echo/prin')) return true;
  if (text.includes('Before running destructive ope')) return true;
  if (text.includes('Never skip hooks (--no-verify)')) return true;
  if (text.includes('Prefer to create a new commit ')) return true;
  if (text.includes('Try to maintain your current working dir')) return true;
  if (text.includes('DO NOT use newlines to separat')) return true;
  if (text.includes('Executes a given bash command and return')) return true;
  if (text.includes('If the commands are independen')) return true;
  if (text.includes('Always quote file paths that c')) return true;
  if (text.includes('If a command fails due to sandbox restri')) return true;
  if (text.includes('You should always default to running com')) return true;
  if (text.includes('Access denied to specific paths outside')) return true;
  if (text.includes('Evidence of sandbox-caused failures incl')) return true;
  if (text.includes('Network connection failures to non-white')) return true;
  if (text.includes('"Operation not permitted" errors for fil')) return true;
  if (text.includes('Unix socket connection er')) return true;
  if (text.includes('Briefly explain what sandbox restriction')) return true;
  if (text.includes('A specific command just failed and you s')) return true;
  if (text.includes('All commands MUST run in sandbox mode -')) return true;
  if (text.includes('Commands cannot run outside the sandbox')) return true;
  if (text.includes('Do not suggest adding sensitive paths li')) return true;
  if (text.includes('Treat each command you execute with `dan')) return true;
  if (text.includes('This will prompt the user for permission')) return true;
  if (text.includes('When you see evidence of sandbox-caused')) return true;
  if (text.includes('Immediately retry with `dangerouslyDisab')) return true;
  if (text.includes('For temporary files, always use the `$TM')) return true;
  if (text.includes("Use ';' only when you need to run comman")) return true;
  if (text.includes('If the commands depend on each')) return true;
  if (text.includes('If you must sleep, keep the du')) return true;
  if (text.includes('If waiting for a background ta')) return true;
  if (text.includes('Do not sleep between commands ')) return true;
  if (text.includes('external process, use a check command (e')) return true;
  if (text.includes('You may specify an optional timeout in m')) return true;
  if (text.includes('If your command will create new director')) return true;
  if (text.includes('The working directory persists between c')) return true;
  if (text.includes('Writes a file to the local filesystem, o')) return true;

  // Short prompts new in a CC version: NEW_PROMPT_ASSIGNMENTS doubles as
  // an inclusion gate (here) and a naming source (mergeWithExisting fallback).
  if (lookupNewPromptAssignment(text)) return true;
  if (inferPromptIdentity(text)) return true;

  // System-reminder short fragments and a few specific tool-description /
  // system-prompt fragments shipped under 500 chars in 2.1.141.
  if (text.startsWith('Stop hook blocking error from command')) return true;
  if (
    text.startsWith('The user opened the file ') &&
    text.includes('in the IDE')
  )
    return true;
  if (text.includes('The user selected the lines ')) return true;
  if (text.includes('The user has expressed a desire to invoke the agent'))
    return true;
  if (text.startsWith('A plan file exists from plan mode at:')) return true;
  if (text.includes('IMPORTANT: Avoid using this tool to run')) return true;
  if (text.startsWith('Break down and manage your work with the')) return true;

  // ////////////////
  // What to exclude.
  // ////////////////

  // In one specific case, some of the TUI code shows up in the prompts files.  Exclude it.
  if (text.includes('.dim("Note:')) return false;

  // CLI help text for `claude mcp add` is not a prompt - it's user-facing documentation.
  if (text.startsWith('Add an MCP server to Claude Code.')) return false;

  // Skip the warning about keybindings when connecting to a remote server.
  if (text.includes('Cannot install keybindings from a remote')) return false;

  // HTML output from the /insights report (and similar). Not a prompt.
  if (text.startsWith('<!DOCTYPE html>') || text.startsWith('<html'))
    return false;
  if (/^\s*<h\d[\s>]/.test(text)) return false;

  // `claude` CLI help screens (Remote Control feature et al). Not prompts.
  if (
    text.includes('Remote Control - Control local sessions from claude.ai/code')
  )
    return false;

  // CC version-update banner shown to users when their install is outdated.
  if (text.startsWith('Your version of Claude Code (')) return false;

  // JSON-schema-style config option descriptions (not prompts). Pattern:
  // `When true, ...` followed by `Equivalent to setting <flag>: false on
  // the API.` These appear as tool/server config docstrings.
  if (
    text.startsWith('When true, ') &&
    text.includes('Equivalent to setting ') &&
    text.includes(' on the API')
  )
    return false;

  // Model-facing short prompts the floor would otherwise drop (2026-06-16).
  // Runs after the exclude rules above (so genuine junk is still filtered) and
  // before the floor, so a verified model-facing signal survives sub-500.
  if (contentIsModelFacingShortPrompt(text)) return true;

  if (text.length < minLength) return false;

  const first10 = text.substring(0, 10);
  if (first10.startsWith('AGFzbQ') || /^[A-Z0-9+/=]{10}$/.test(first10)) {
    return false;
  }

  // Lead-signalled model-facing strings (tool/param descriptions, etc.) skip the
  // prose-quality gates below — those gates assume a long English prompt and
  // wrongly reject short, single-sentence tool descriptions.
  if (opts.bypassQuality) return true;

  const sample = text.substring(0, 500);
  const words = sample.split(/\s+/).filter(w => w.length > 0);

  if (words.length === 0) return false;

  const uppercaseWords = words.filter(
    w => w === w.toUpperCase() && /[A-Z]/.test(w)
  );
  const uppercaseRatio = uppercaseWords.length / words.length;

  if (uppercaseRatio > 0.6) {
    return false;
  }

  const lowerText = text.toLowerCase();
  const hasYou = lowerText.includes('you');
  // DELIBERATELY a substring test, not \bai\b. It looks like slop — it also
  // matches "available"/"detail"/"bailing" — but it is load-bearing: measured
  // on 2.1.206, tightening it to a word boundary drops six genuinely
  // model-facing catalogued prompts (system-prompt-minimal-mode,
  // tool-parameter-computer-action, agent-prompt-claude-code-docs-description,
  // skill-plan-artifact-html-template, data-github-actions-workflow-for-
  // claude-mentions, skill-schedule-recurring-cron-…-compact) that pass this
  // gate only via such substrings. The junk it over-admits is neutralized
  // downstream by the classification cache; the capture loss would not be.
  const hasAI = lowerText.includes('ai') || lowerText.includes('assistant');
  const hasInstruct =
    lowerText.includes('must') ||
    lowerText.includes('should') ||
    lowerText.includes('always');

  if (!hasYou && !hasAI && !hasInstruct) {
    return false;
  }

  const sentencePattern = /[.!?]\s+[A-Z\(]/;
  const hasSentences = sentencePattern.test(text);
  if (!hasSentences) {
    return false;
  }

  const avgWordLength =
    words.reduce((sum, w) => sum + w.length, 0) / words.length;

  if (avgWordLength > 15) {
    return false;
  }

  const spaceCount = (sample.match(/\s/g) || []).length;
  const spaceRatio = spaceCount / sample.length;

  if (spaceRatio < 0.1) {
    return false;
  }

  return true;
}

// Template decoding and multi-node composite assembly live in
// lib/bundleSites.cjs with the rest of the bundle-only site collection.

// A prompt that is byte-identical at several sites needs ONE CATALOGUE ENTRY
// PER SITE: the apply consumes one site per entry, and when the binary matches
// in more places than the catalogue has entries no site is attributable and the
// whole group is skipped rather than spliced into whichever came first.
//
// Capture is gated on `lead` — the 600 characters before the node — so whether
// a site is admitted depends on the code around it. Anthropic emits the same
// error text from several call sites with quite different surroundings, so one
// site clears the gate and its twins do not: `project_write: local_path was
// replaced during the upload.` occupies 6 sites and produced 1 entry, and the
// group then resolved as ambiguous and applied nowhere.
//
// If a body is model-facing at one site it is the same prompt text at every
// site, so admit the twins. Gated on length: below this floor the "same text"
// is something like `/mcp` (144 sites) or `(empty)`, which is a shared token
// rather than a repeated prompt, and admitting 144 entries for it would be
// worse than skipping. Those stay skipped by design.
const IDENTICAL_SITE_FLOOR = 40;

// Literal text of a template, with ONLY the interpolations that are a bare
// variable or member chain blanked — `${d}`, `${c.status}` — so two sites that
// differ purely by minifier renaming key alike.
//
// Every other interpolation stays verbatim, because its own text is part of the
// prompt. Blanking those too made `${x.env.A??"Custom Fable"}` and
// `${y.env.B??"Custom Opus"}` key alike and minted 48 entries for a prompt with
// one site — entries with nowhere to splice, which is the same cardinality
// failure this backfill exists to remove, pointed the other way.
//
// Returns null when nothing was blanked (nothing to generalise over) or when an
// interpolation nests braces, which the cheap scan cannot read correctly. A
// missed backfill is safe; a wrong one is not.
const BARE_VAR = /^([A-Za-z_$][\w$]*)((?:\.[A-Za-z_$][\w$]*)*)$/;

function templateKey(source) {
  if (/\$\{[^{}]*\{/.test(source)) return null;
  let blanked = 0;
  const key = source.replace(/\$\{([^{}]*)\}/g, (whole, expr) => {
    const parts = BARE_VAR.exec(expr.trim());
    if (!parts) return whole;
    blanked++;
    // Blank ONLY the identifier root. The member suffix stays, because the
    // extractor splits pieces around the IDENTIFIER, so `.name` is literal
    // prompt text in the entry — `${Od.name}` and `${Ls}` are different
    // prompts, and treating them as twins minted 14 entries for 6 sites.
    return '${\u0000' + parts[2] + '}';
  });
  return blanked > 0 ? key : null;
}

// Whether a candidate site shares the captured site's variable-reuse pattern.
// `identifiers` is label-encoded positionally (0,1,1,2 = first var, second var,
// second var again, third), so it is only transferable when the candidate reuses
// its own vars in the same places.
function sameVarPattern(template, node, code) {
  const expected = template.identifiers || [];
  const expressions = node.expressions || [];
  if (expressions.length !== expected.length) return false;
  const labels = new Map();
  for (let i = 0; i < expressions.length; i++) {
    const text = code.slice(expressions[i].start, expressions[i].end);
    if (!labels.has(text)) labels.set(text, labels.size);
    if (labels.get(text) !== expected[i]) return false;
  }
  return true;
}

// Whether a range sits strictly inside one of `ranges` (equal bounds do not
// count). Built once per backfill: the plain scan was O(captures) per node and
// ran over every node of the bundle. Reproduces that scan for any input:
// `start >= s && end <= e && !(start === s && end === e)`, where an end that is
// not a number compares through ToNumber and is never `===` the query.
function nestedRangeIndex(ranges) {
  const usable = [];
  for (const [s, e] of ranges) {
    const end = Number(e);
    // NaN fails every relational comparison, so such a range nests nothing.
    if (typeof s !== 'number' || Number.isNaN(s) || Number.isNaN(end)) continue;
    usable.push({ s, end, strict: typeof e === 'number' });
  }
  usable.sort((a, b) => a.s - b.s);
  const starts = usable.map(r => r.s);
  const prefixMaxEnd = [];
  let max = -Infinity;
  for (const r of usable) {
    max = Math.max(max, r.end);
    prefixMaxEnd.push(max);
  }
  // Per start: the largest end, and the ends that can never be `===` a query.
  const atStart = new Map();
  for (const r of usable) {
    let slot = atStart.get(r.s);
    if (!slot) {
      slot = { max: -Infinity, loose: new Set() };
      atStart.set(r.s, slot);
    }
    slot.max = Math.max(slot.max, r.end);
    if (!r.strict) slot.loose.add(r.end);
  }
  return (start, end) => {
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] < start) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && prefixMaxEnd[lo - 1] >= end) return true;
    const slot = atStart.get(start);
    return Boolean(slot) && (slot.max > end || slot.loose.has(end));
  };
}

function backfillIdenticalSites(stringData, sites, code) {
  // A StringLiteral twin is identified by its VALUE — quoting may differ between
  // sites and the search regex matches the value either way.
  //
  // A TemplateLiteral twin cannot be identified by raw source, because the twins
  // differ in exactly the thing the minifier renames: the binary carries both
  // `Task ${d} is not running (status: ${c.status})` and `Task ${i} is not
  // running (status: ${s.status})`. Identity is therefore the LITERAL TEXT with
  // every interpolation blanked, and the entry is cloned only after the twin's
  // own variable-sharing pattern is confirmed to match — a site that reuses one
  // var where the captured site used two has a different label encoding, and
  // cloning the wrong one would build a regex that cannot match.
  // Candidate sites NESTED inside an already-captured span are not separate
  // sites. Anthropic embeds one message inside a larger template, and a nested
  // template literal is exempt from the subset filter below (it opens right
  // after a `${`), so those copies survive as their own nodes while the search
  // regex only ever matches the outer span. Backfilling them produced 14 entries
  // for the 6 matchable sites of `Permission to use ${} with command ${} has
  // been denied.` — entries with nowhere to splice, the same cardinality failure
  // this exists to remove, pointed the other way.
  const isNested = nestedRangeIndex(
    stringData
      .filter(item => typeof item.start === 'number')
      .map(item => [item.start, item.end])
  );

  const byValue = new Map();
  const bySource = new Map();
  for (const item of stringData) {
    const body = (item.pieces || []).join('');
    if (body.trim().length < IDENTICAL_SITE_FLOOR) continue;
    if ((item.pieces || []).length === 1 && !(item.identifiers || []).length) {
      if (!byValue.has(item.pieces[0])) byValue.set(item.pieces[0], item);
    } else if (typeof item.start === 'number' && typeof item.end === 'number') {
      const key = templateKey(code.slice(item.start, item.end));
      if (key && !bySource.has(key)) bySource.set(key, item);
    }
  }
  if (byValue.size === 0 && bySource.size === 0) return;

  const takenStarts = new Set(stringData.map(item => item.start));
  const added = new Map();
  const clone = (template, site) => {
    takenStarts.add(site.start);
    const body = (template.pieces || []).join('');
    added.set(body, (added.get(body) || 0) + 1);
    stringData.push({
      name: '',
      id: '',
      description: '',
      pieces: [...template.pieces],
      identifiers: [...(template.identifiers || [])],
      identifierMap: { ...(template.identifierMap || {}) },
      start: site.start,
      end: site.end,
      ...(template.legacyShapes && { legacyShapes: template.legacyShapes }),
    });
  };

  for (const site of sites) {
    if (site.kind === 'composite') continue;
    if (takenStarts.has(site.start) || isNested(site.start, site.end)) continue;
    if (site.kind === 'string') {
      if (byValue.has(site.value)) clone(byValue.get(site.value), site);
      continue;
    }
    const key = templateKey(code.slice(site.start, site.end));
    const template = key ? bySource.get(key) : null;
    if (template && sameVarPattern(template, templateExprNode(site), code)) {
      clone(template, site);
    }
  }

  for (const [body, count] of added) {
    console.log(
      `Backfilled ${count} identical site(s) for "${body.slice(0, 60).replace(/\n/g, ' ')}${body.length > 60 ? '…' : ''}"`
    );
  }
}

// The `{ expressions: [{ start, end }] }` view of a template site that
// sameVarPattern reads.
function templateExprNode(site) {
  const expressions = [];
  for (let i = 0; i < site.expressions.length; i += 2) {
    expressions.push({
      start: site.expressions[i],
      end: site.expressions[i + 1],
    });
  }
  return { expressions };
}

function literalSiteRecord(site) {
  const range = { start: site.start, end: site.end, kind: site.kind };
  if (site.kind === 'composite')
    return {
      ...range,
      cacheBody: site.text,
      fragments: site.fragments.map(f => ({
        start: f.start,
        end: f.end,
        body: f.value,
      })),
    };
  if (site.kind === 'string') return { ...range, cacheBody: site.value };
  return {
    ...range,
    cacheBody: site.pieces.join(''),
    ...(site.legacyShapes && {
      legacyCacheBodies: site.legacyShapes.map(l => l.pieces.join('')),
    }),
  };
}

// `opts.cache` reuses the bundle-only site collection from the on-disk cache
// (tools/lib/bundleSites.cjs). The CLI and collectLiteralSites turn it on;
// TWEAKCC_EXTRACT_NO_CACHE=1 forces a cold collection either way.
// Text-asset segments of a virtual bundle (src/nativeTextAssets.ts): a module
// whose whole body is one template literal holding the asset's text. Keyed by
// the literal's start offset.
function textAssetSegments(code) {
  const out = new Map();
  for (const seg of splitModuleBundle(code) || []) {
    if (!seg.source.startsWith('`')) continue;
    out.set(seg.start, {
      name: seg.name,
      end: seg.start + seg.source.length,
    });
  }
  return out;
}

// `/$bunfs/root/state-library.js-wy8y4843.txt` -> `state-library.js`: the
// file name without the loader extension, `.zst`, or Bun's per-build content
// hash, so the id survives a rebuild.
function assetStem(modulePath) {
  return modulePath
    .split('/')
    .pop()
    .replace(/\.zst$/, '')
    .replace(/\.(?:md|txt)$/, '')
    .replace(/-[a-z0-9]{8}(?=\.[A-Za-z0-9]+$|$)/, '');
}

function assetHeading(text) {
  const heading =
    text.match(/^#{1,3}[ \t]+(.+)$/m) ||
    text.match(/<title>([^<]+)<\/title>/i) ||
    text.match(/^\s*(\S.*)$/m);
  return heading ? heading[1].trim() : '';
}

// The catalogue before CC 2.1.246 moved these docs into text assets. Its ids
// are the ones their overrides were written under, so a doc it holds keeps
// its old id instead of getting a new one.
const ASSET_HISTORY_CATALOGUE = path.join(
  __dirname,
  '..',
  'data',
  'prompts',
  'prompts-2.1.241.json'
);

function loadAssetHistory() {
  if (!fs.existsSync(ASSET_HISTORY_CATALOGUE)) return [];
  try {
    return (
      JSON.parse(fs.readFileSync(ASSET_HISTORY_CATALOGUE, 'utf-8')).prompts ||
      []
    );
  } catch {
    return [];
  }
}

// Name the captured text assets that are still anonymous, or only carry the
// id inferPromptIdentity guessed from SKILL.md frontmatter. Order: the
// reference catalogue's id for the same document (full body, then its
// opening), the pre-split catalogue's id, the frontmatter skill name, and
// finally `data-<file stem>`, with the document's heading added when several
// assets share a stem (README, tool-use, template.html).
function applyAssetNames(prompts, upstreamPrompts = [], historyPrompts = []) {
  const norm = s =>
    s
      .replace(/\\([`$\\])/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  const body = p =>
    (p.pieces || []).filter(x => typeof x === 'string').join('');
  const PREFIX = 160;
  const index = list => {
    const full = new Map();
    const prefix = new Map();
    for (const u of list) {
      if (!u.id) continue;
      const b = norm(body(u));
      if (!full.has(b)) full.set(b, u);
      const k = b.slice(0, PREFIX);
      if (k.length < PREFIX) continue;
      const seen = prefix.get(k);
      if (seen === undefined) prefix.set(k, u);
      else if (seen && seen.id !== u.id) prefix.set(k, null);
    }
    return { full, prefix };
  };
  const up = index(upstreamPrompts);
  const hist = index(historyPrompts);

  const fresh = [];
  const unmatched = [];
  let adopted = 0;
  let restored = 0;
  for (const p of prompts) {
    if (!p.asset) continue;
    const text = body(p);
    const inferred = inferPromptIdentity(text);
    if (p.id && !(inferred && p.id === inferred.id)) continue;
    const b = norm(text);
    const k = b.slice(0, PREFIX);
    const fromUp = up.full.get(b) || up.prefix.get(k);
    const hit =
      up.full.get(b) || hist.full.get(b) || fromUp || hist.prefix.get(k);
    if (hit) {
      p.id = hit.id;
      p.name = hit.name || '';
      p.description = hit.description || '';
      if (hit === fromUp || hit === up.full.get(b)) adopted++;
      else restored++;
    } else {
      unmatched.push({ p, b });
    }
  }

  // A doc edited since the split no longer matches its old opening. Fall back
  // to how much of the old body survives: evenly spaced 60-char windows of it,
  // most of which must occur in the asset. Each old id goes to at most one
  // asset, best score first, and a tie between two old ids names neither.
  const taken = new Set(prompts.map(p => p.id).filter(Boolean));
  const scored = [];
  for (const h of historyPrompts) {
    if (!h.id || taken.has(h.id)) continue;
    const hb = norm(body(h));
    if (hb.length < 200) continue;
    const step = Math.max(1, Math.floor((hb.length - 60) / 8));
    const windows = [];
    for (let i = 0; i + 60 <= hb.length && windows.length < 9; i += step)
      windows.push(hb.slice(i, i + 60));
    for (const u of unmatched) {
      if (u.b.length < hb.length / 2 || u.b.length > hb.length * 2) continue;
      const hits = windows.filter(w => u.b.includes(w)).length;
      if (hits * 2 >= windows.length && hits >= 4)
        scored.push({ u, h, score: hits / windows.length });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const claimed = new Set();
  for (const { u, h, score } of scored) {
    if (u.named || claimed.has(h.id)) continue;
    const rival = scored.find(
      s => s.u === u && s.h.id !== h.id && s.score === score
    );
    if (rival) continue;
    u.named = true;
    claimed.add(h.id);
    u.p.id = h.id;
    u.p.name = h.name || '';
    u.p.description = h.description || '';
    restored++;
  }
  for (const u of unmatched) if (!u.named && !u.p.id) fresh.push(u.p);

  const slug = s =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const baseId = p => `data-${slug(assetStem(p.asset))}`;
  const stems = new Map();
  for (const p of fresh) stems.set(baseId(p), (stems.get(baseId(p)) || 0) + 1);
  for (const p of fresh) {
    const stem = assetStem(p.asset);
    const heading = assetHeading(body(p).replace(/\\([`$\\])/g, '$1'));
    const headingSlug = slug(heading).split('-').slice(0, 6).join('-');
    p.id =
      stems.get(baseId(p)) > 1 && headingSlug
        ? `${baseId(p)}-${headingSlug}`
        : baseId(p);
    p.name = `Data: ${stem}${stems.get(baseId(p)) > 1 && heading ? ` (${heading.slice(0, 60)})` : ''}`;
    p.description = `Text asset ${stem} that Claude Code loads by path from its bundle.`;
  }
  console.log(
    `Named ${adopted + restored + fresh.length} text asset(s): ${adopted} from the reference catalogue, ${restored} from the pre-split catalogue, ${fresh.length} from their file name`
  );
  return prompts;
}

function aotHelpers() {
  return {
    classifyByCache,
    isHardExcluded,
    looksLikeEnglishProse,
    contentIsModelFacingShortPrompt,
    lookupNewPromptAssignment,
    slotLiteralVerdict,
    ADMIT_FLOOR,
    sha1Hex,
  };
}

function extractStrings(filepath, minLength = 500, opts = {}) {
  _gateCandidates.clear(); // idempotent across calls
  if (isAotSourceFile(filepath)) {
    const inv = opts.aotInventory || loadAotInventory(filepath);
    if (opts.sitesOnly) {
      for (const e of inv.entries) {
        if (e.isAtom || e.hasIdentifierNumber) continue;
        dumpCandidate({
          kind: 'string',
          start: e.cid,
          end: e.cid,
          value: e.text,
          cacheBody: e.text,
        });
      }
      for (const a of inv.assets) {
        dumpCandidate({
          kind: 'template',
          start: -1,
          end: -1,
          value: a.text,
          cacheBody: a.text,
          asset: a.name,
        });
      }
      return null;
    }
    const aotRes = extractStringsFromAot(inv, {
      existingData: opts.existingData || null,
      version: opts.version || inv.version || null,
      minLength,
      prevBundlePath: opts.prevBundlePath || null,
      helpers: aotHelpers(),
    });
    if (aotRes.stats) {
      console.log(`extractStrings (AOT): ${JSON.stringify(aotRes.stats)}`);
    }
    return aotRes;
  }
  const code = fs.readFileSync(filepath, 'utf-8');
  const bundle = loadBundleSites(code, { useCache: Boolean(opts.cache) });
  if (bundle.cache !== 'off') {
    console.log(
      bundle.cache === 'hit'
        ? `extractStrings: site cache hit (${bundle.file})`
        : `extractStrings: site cache miss, collected and stored (${bundle.file})`
    );
  }
  if (opts.sitesOnly) {
    for (const site of bundle.sites) {
      if (site.kind === 'composite' && !_collectComposites) continue;
      dumpCandidate(literalSiteRecord(site));
    }
    return null;
  }
  const settingsIndex = new Map(bundle.settings);
  const settingsAt = site => {
    const hit = settingsIndex.get(site.start);
    return hit && hit.safe ? hit : null;
  };
  const leadOf = start => code.slice(Math.max(0, start - 600), start);

  const stringData = [];

  // Multi-node composites only ever emit FRAGMENTS (never the joined text —
  // see the note in lib/bundleSites.cjs), each at its own range, so nothing
  // already captured is enclosed or retired.
  const decideComposite = site => {
    if (_siteCollector && _collectComposites)
      dumpCandidate(literalSiteRecord(site));
    const fragCaptured = site.fragments.map(frag => {
      const v = frag.value;
      return shouldCapture(v, v, leadOf(frag.start), minLength, {
        settingsDescription: Boolean(settingsAt(frag)),
        range: frag,
      });
    });
    const lead = leadOf(site.start);
    // Model-facing if a sibling already made it into the catalogue, or if
    // the assembled text carries a cache verdict / clears the gate.
    const modelFacing =
      fragCaptured.some(Boolean) ||
      classifyByCache(site.text)?.facing === 'model' ||
      shouldCapture(site.text, site.text, lead, minLength, { range: site });
    if (!modelFacing) return;

    site.fragments.forEach((frag, i) => {
      if (fragCaptured[i]) return; // the normal path already took it
      const v = frag.value;
      if (!v) return;
      // The cache stays authoritative here exactly as inside shouldCapture: a
      // 'ui'/'internal' verdict must be able to drop a fragment, a 'model'
      // verdict admits it outright.
      const verdict = classifyByCache(v);
      if (verdict) {
        if (verdict.facing !== 'model' || isHardExcluded(v)) return;
      } else {
        // Deliberately NOT looksLikeEnglishProse: these fragments are
        // mid-sentence by construction (one sentence split across array
        // elements), so a full-sentence test rejects exactly the ones worth
        // rescuing. The captured sibling is the evidence the array is
        // model-facing; here we only exclude markdown scaffolding ("```json",
        // "", "- ") and code.
        const words = v.trim().split(/\s+/).length;
        if (
          v.trim().length < ADMIT_FLOOR ||
          words < 5 ||
          !/[a-z]/.test(v) ||
          isHardExcluded(v)
        ) {
          return;
        }
      }
      stringData.push({
        name: '',
        id: '',
        description: '',
        pieces: [v],
        identifiers: [],
        identifierMap: {},
        start: frag.start,
        end: frag.end,
      });
    });
  };

  // shouldCapture folds together the drop contexts, the classification cache
  // (authoritative — a 'model' verdict rescues prose-gate rejections, a
  // 'ui'/'internal' verdict drops), the static gates, and candidate recording.
  // NAMES are applied post-merge so established fuzzy-carryover ids win over
  // cache names (applyCacheNames).
  //
  // 600 chars of lead: the last 120 (tail) drive most rules; the wide window
  // exists for the nudge-catalog compound rules, whose sibling keys sit beyond
  // a long preceding string value.
  const decideString = site => {
    const lead = leadOf(site.start);
    const slotLiteral = Boolean(slotLiteralVerdict(site.value));
    const settings = settingsAt(site);
    dumpCandidate(literalSiteRecord(site));
    if (
      shouldCapture(site.value, site.value, lead, minLength, {
        slotLiteral,
        settingsDescription: Boolean(settings),
        range: site,
      })
    ) {
      stringData.push({
        name: '',
        id: '',
        description: '',
        pieces: [site.value],
        identifiers: [],
        identifierMap: {},
        start: site.start,
        end: site.end,
        slotLiteral,
        ...(settings && { settings }),
      });
    }
  };

  // A template's gate checks run on its raw source (fullContent), while the
  // cache key and prose heuristic use the decoded pieces (tbody). A rejected
  // template does not hide the literals nested inside it: those are sites of
  // their own.
  const decideTemplate = site => {
    const fullContent = code.substring(site.start + 1, site.end - 1);
    const lead = leadOf(site.start);
    const tbody = site.pieces.join('');
    // A template's slot literal is one of its QUASIS, not the whole raw
    // source: `\n- Task list: ${e.taskListPath}` was hashed as its leading
    // quasi. Any quasi carrying a `catalogue` verdict captures the template,
    // because the template is the unit that can be overridden — unless the
    // template's own body carries a ui/internal verdict (see shouldCapture).
    // With no substitution the lone quasi IS the template, so the verdict is a
    // ruling on this exact text and outranks the cache like a string's does.
    const slotLiteral = !site.quasis.some(q => Boolean(slotLiteralVerdict(q)))
      ? false
      : site.quasis.length === 1
        ? true
        : 'quasi';
    const settings = settingsAt(site);
    dumpCandidate(literalSiteRecord(site));
    if (
      shouldCapture(fullContent, tbody, lead, minLength, {
        slotLiteral,
        settingsDescription: Boolean(settings),
        legacyCacheBodies:
          site.legacyShapes && site.legacyShapes.map(l => l.pieces.join('')),
        range: site,
      })
    ) {
      const identifierMap = {};
      for (let label = 0; label < site.labels; label++)
        identifierMap[label] = '';
      stringData.push({
        name: '',
        id: '',
        description: '',
        pieces: [...site.pieces],
        identifiers: [...site.identifiers],
        identifierMap,
        start: site.start,
        end: site.end,
        slotLiteral,
        ...(settings && { settings }),
        ...(site.legacyShapes && { legacyShapes: site.legacyShapes }),
      });
    }
  };

  // A text asset (a skill file, a reference doc) is one whole document: it is
  // captured as a unit, past the prose gates, and only a cache verdict can drop
  // it. Without a verdict it is also handed to classification, so its facing
  // gets decided like any other new string.
  const assets = textAssetSegments(code);
  const decideAsset = (site, asset) => {
    dumpCandidate(literalSiteRecord(site));
    const tbody = site.pieces.join('');
    const cls = classifyByCache(tbody);
    if (cls && cls.facing !== 'model') return;
    if (!cls) recordGateCandidate(tbody, leadOf(site.start));
    stringData.push({
      name: '',
      id: '',
      description: '',
      pieces: [...site.pieces],
      identifiers: [],
      identifierMap: {},
      start: site.start,
      end: site.end,
      asset: asset.name,
    });
  };

  for (const site of bundle.sites) {
    const asset = site.kind === 'template' && assets.get(site.start);
    if (asset && asset.end === site.end) decideAsset(site, asset);
    else if (site.kind === 'composite') decideComposite(site);
    else if (site.kind === 'string') decideString(site);
    else decideTemplate(site);
  }
  if (bundle.modules) {
    console.log(
      `extractStrings: parsed ${bundle.modules.parsed}/${bundle.modules.total} bundle modules`
    );
  }
  backfillIdenticalSites(stringData, bundle.sites, code);

  // Filter out strings that are subsets of other strings
  // Step 1: Sort by start index (ascending), then by end index (descending)
  // This puts earliest strings first, and among strings with same start, longest first
  stringData.sort((a, b) => {
    if (a.start !== b.start) {
      return a.start - b.start;
    }
    return b.end - a.end;
  });

  // Step 2: Track seen ranges and filter out subsets.
  // Exception: items starting immediately after `${` are interpolated
  // values inside a larger template — semantically distinct prompts that
  // happen to be nested. Don't drop them as subsets of the outer.
  const seenRanges = [];
  const filteredData = [];

  for (const item of stringData) {
    const isInterpolated =
      item.start >= 2 &&
      code[item.start - 2] === '$' &&
      code[item.start - 1] === '{';

    // A slot literal is nested inside its parent prompt by definition — that is
    // what makes it a slot literal — and it rarely starts immediately after
    // `${`, because the usual shape is a ternary branch: `${cond?`…`:""}`. So
    // the exemption above misses it and the subset rule eats it. Five of them
    // (the REPL shQuote guidance, the Agent fork semantics, two SendMessage
    // sections and the MCP redirect instructions) were captured and then
    // silently dropped here.
    //
    // Exempting by SHAPE was tried before and rejected: relaxing the rule for
    // nested ternary branches in general added 19 duplicate captures. This
    // exemption is driven by the curated `catalogue` verdict instead, so it can
    // only ever admit strings a human has already ruled on one at a time.
    const isSubset =
      !isInterpolated &&
      !item.slotLiteral &&
      seenRanges.some(
        range => item.start >= range.start && item.end <= range.end
      );

    if (!isSubset) {
      // The flag is internal bookkeeping for the rule above; it must not reach
      // the JSON, where it would show up as a spurious field on 40-odd prompts.
      delete item.slotLiteral;
      filteredData.push(item);
      seenRanges.push({ start: item.start, end: item.end });
    }
  }

  return {
    prompts: filteredData,
    gateCandidates: uncoveredGateCandidates(filteredData),
  };
}

// Post-merge per-id normalization. One JSON entry per code-site is correct —
// identical prompts at disjoint ranges are each patched at --apply (entry N's
// splice consumes match-site N, so the next entry hits the next site) — but
// two same-id artifacts are extraction bugs:
//
// 1. An entry whose byte range sits inside another same-id entry's range is
//    the re-extracted `${"…"}` interior of that same template site. (Step 2's
//    subset filter exempts ${-interpolated strings because a *different*
//    prompt can legitimately live nested inside a template; a same-id nest is
//    just the same site twice.) The outer entry already patches the site, so
//    the inner one is a surplus apply op that turns into a "Could not find"
//    warning the moment the override diverges from pristine. Drop it.
//
// 2. Mixed version stamps inside an id-group (exact-match carryover keeps each
//    entry's own old version, so a site Anthropic restructured gets the new
//    version while its untouched twins keep the old one) make the .md sync
//    restamp ccVersion to whichever entry writes last — seen as the
//    cross-session reminder override flip-flopping 2.1.167↔2.1.169. Sites of
//    one body take the newest stamp among them; a different body on the id is
//    split off by disambiguateIdCollisions and keeps its own.
// Fill names for still-anonymous prompts from the classification cache. Runs
// AFTER mergeWithExisting, so an id the previous JSON gave this exact body
// always wins over a cache name — the cache only NAMES genuinely-new
// model-facing captures. A fuzzy carry yields to a cached id (the merge skips
// it), since a body the classifier named is not an edit of its sibling. (Facing/keep-drop already happened in
// extractStrings.) See [[reference_below_floor_classification_cache]].
function applyCacheNames(prompts) {
  const body = p =>
    (p.pieces || []).filter(x => typeof x === 'string').join('');
  for (const p of prompts) {
    if (p.id) continue; // established/fuzzy-carried name wins
    const cls = classifyByCache(body(p), legacyBodiesOf(p));
    if (cls && cls.facing === 'model' && cls.id) {
      p.id = cls.id;
      p.name = cls.name || '';
      p.description = cls.desc || '';
    }
  }
  return prompts;
}

// Name the slot literals the bypass just rescued. Runs after applyCacheNames
// for the same reason that one runs after the fuzzy carryover: an established
// id always beats a new name. Matching is by HASH, never by substring — a slot
// literal is often a short fragment, and a containment test would happily name
// an unrelated prompt that merely quotes it.
function applySlotLiteralNames(prompts) {
  const lits = loadSlotLiterals();
  if (!lits.size) return prompts;
  const named = [];
  for (const p of prompts) {
    if (p.id) continue;
    const pieces = (p.pieces || []).filter(x => typeof x === 'string');
    // Whole body first (a StringLiteral capture IS the literal), then each
    // piece, longest first, so a template naming from its most specific quasi.
    const legacyPieces = (p.legacyShapes || []).flatMap(l => l.pieces);
    const probes = [pieces.join('')].concat(
      pieces.slice().sort((a, b) => b.length - a.length),
      legacyPieces.slice().sort((a, b) => b.length - a.length)
    );
    let hit = null;
    for (const probe of probes) {
      for (const cand of slotLiteralCandidates(probe)) {
        const v = lits.get(slotHash(cand));
        if (v && v.id) {
          hit = v;
          break;
        }
      }
      if (hit) break;
    }
    if (hit) {
      p.id = hit.id;
      p.name = hit.name || '';
      p.description = hit.desc || '';
      named.push(hit.id);
    }
  }
  if (named.length) {
    console.log(
      `Named ${named.length} slot-literal capture(s) from the allowlist`
    );
  }
  return prompts;
}

// Name the settings-schema descriptions from their key path. Runs after the
// other namers, so an id the catalogue already carries always wins (renaming
// one would orphan its overrides). A description the reference catalogue
// already holds takes its id as-is, because shared prompts must keep the
// reference ids for identifierMap adoption and the mis-bind audit. The same
// text at several schema sites (a sub-schema reused under several keys) is one
// multi-site prompt, so it gets one id, named from the path its sites share.
function applySettingsDescriptionNames(prompts, upstreamPrompts = []) {
  const norm = s => s.replace(/\\(['"`\\])/g, '$1');
  const body = p =>
    (p.pieces || []).filter(x => typeof x === 'string').join('');
  const upstreamByBody = new Map();
  for (const u of upstreamPrompts) {
    if (u.id) upstreamByBody.set(norm(body(u)), u);
  }
  const groups = new Map();
  for (const p of prompts) {
    if (p.id || !p.settings) continue;
    const b = body(p);
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push(p);
  }
  let adopted = 0;
  let generated = 0;
  for (const [b, group] of groups) {
    const up = upstreamByBody.get(norm(b));
    let id, name, description;
    if (up) {
      ({ id, name, description } = up);
      adopted++;
    } else {
      const { keyPath, part, parts } = sharedSettingsPath(
        group.map(p => p.settings)
      );
      const slug = keyPath
        .replace(/[()]/g, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
      const partSuffix = parts > 1 ? `-part-${part}` : '';
      id = `data-settings-${slug}-description${partSuffix}`;
      name = `Data: ${keyPath} setting description${parts > 1 ? ` (part ${part} of ${parts})` : ''}`;
      description =
        `Description of the \`${keyPath}\` setting in Claude Code's settings ` +
        'JSON schema. The model reads it through /update-config and settings ' +
        'validation errors; it is also shown to users in the settings help.';
      generated++;
    }
    for (const p of group) {
      p.id = id;
      p.name = name || '';
      p.description = description || '';
    }
  }
  if (adopted || generated) {
    console.log(
      `Named ${adopted + generated} settings description(s): ${adopted} from the reference catalogue, ${generated} from their key path`
    );
  }
  return prompts;
}

// One name for a text found at several key paths: keep the leading segments
// all paths share, then the final key when they agree on it.
function sharedSettingsPath(sites) {
  const paths = sites.map(s => s.keyPath.split('.'));
  const common = [];
  for (let i = 0; i < Math.min(...paths.map(p => p.length)); i++) {
    if (paths.every(p => p[i] === paths[0][i])) common.push(paths[0][i]);
    else break;
  }
  const last = paths[0][paths[0].length - 1];
  if (
    common[common.length - 1] !== last &&
    paths.every(p => p[p.length - 1] === last)
  ) {
    common.push(last);
  }
  return {
    keyPath: common.join('.') || 'root',
    part: sites[0].part,
    parts: sites[0].parts,
  };
}

function loadUpstreamPrompts() {
  const file = process.env.TWEAKCC_UPSTREAM_JSON;
  if (!file || !fs.existsSync(file)) return [];
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')).prompts || [];
  } catch {
    return [];
  }
}

// Disambiguate DIFFERENT-content strings that landed on the SAME id (a curated
// matcher or the classification cache can give several distinct sites one id).
// Same-content same-id entries are intentional multi-site splices and are left
// alone. Distinct bodies of one family (the id and its `-N` suffixes) get
// their ids from the PREVIOUS catalogue, never from bundle order: Bun's module
// layout reorders sites between releases, and a positional suffix then moves
// to a different body under the same id (CC 2.1.292 and 2.1.294 swapped the
// `<local-command-stdout>` wrappers' -2 and -3). A body keeps the id it had;
// an edited body keeps the id of the unclaimed member it uniquely fingerprints
// to; anything else takes a suffix no current or previous body of the family
// has used, so a removed body's id is never handed to a different body.
//
// Bodies compare byte for byte. Pieces are already cooked string values, so a
// backslash in them is real text: `\server` and `\\server` are two prompts.
function disambiguateIdCollisions(prompts, existingData, options = {}) {
  const text = p =>
    (p.pieces || []).filter(x => typeof x === 'string').join('');
  const shape = p =>
    JSON.stringify([
      (p.pieces || []).map(x => (typeof x === 'string' ? x : null)),
      p.identifiers || [],
    ]);
  const fingerprint = p => {
    const fp = text(p).slice(0, 100);
    return fp.length >= 60 ? fp : null;
  };
  const previous = ((existingData && existingData.prompts) || []).filter(
    p => p.id
  );
  const idShapes = new Map();
  for (const p of prompts) {
    if (!p.id) continue;
    if (!idShapes.has(p.id)) idShapes.set(p.id, new Set());
    idShapes.get(p.id).add(shape(p));
  }
  const byId = new Map();
  for (const p of prompts) {
    if (!p.id) continue;
    if (!byId.has(p.id)) byId.set(p.id, []);
    byId.get(p.id).push(p);
  }
  const familyRe = id =>
    new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:-\\d+)?$`);
  for (const [id, group] of byId) {
    const clusters = new Map(); // shape -> [prompts]
    for (const p of group) {
      const k = shape(p);
      if (!clusters.has(k)) clusters.set(k, []);
      clusters.get(k).push(p);
    }
    const inFamily = familyRe(id);
    const family = previous.filter(p => inFamily.test(p.id));
    const familyIds = new Set(family.map(p => p.id));
    // One body on an id is a multi-site splice and needs nothing, unless the id
    // headed a family last release: then that body may be a sibling that now
    // lands on the bare id (it keeps its suffix), or a new body that must not
    // inherit the bare id of a removed one.
    if (
      clusters.size < 2 &&
      (options.trustedSingleIds?.has(id) || ![...familyIds].some(f => f !== id))
    )
      continue;
    const prevIdOf = new Map(); // shape -> previous id
    for (const p of family) {
      const k = shape(p);
      if (!prevIdOf.has(k)) prevIdOf.set(k, p.id);
    }
    // An id can be granted to a body only if no other body holds it now.
    const groupShapes = new Set(clusters.keys());
    const heldByOther = (cand, k) =>
      [...(idShapes.get(cand) || [])].some(
        s => s !== k && !(cand === id && groupShapes.has(s))
      );
    const assigned = new Map(); // shape -> id
    const claimed = new Set();
    const grant = (k, cand) => {
      if (claimed.has(cand) || heldByOther(cand, k)) return false;
      assigned.set(k, cand);
      claimed.add(cand);
      return true;
    };
    for (const k of clusters.keys()) {
      if (prevIdOf.has(k)) grant(k, prevIdOf.get(k));
    }
    const unclaimedByFp = new Map(); // fingerprint -> Set(previous id)
    for (const p of family) {
      const fp = fingerprint(p);
      if (!fp || claimed.has(p.id)) continue;
      // A sibling still live on its own body cannot be this body's old id.
      if (p.id !== id && idShapes.get(p.id)?.size) continue;
      if (!unclaimedByFp.has(fp)) unclaimedByFp.set(fp, new Set());
      unclaimedByFp.get(fp).add(p.id);
    }
    const pending = [...clusters.keys()].filter(k => !assigned.has(k));
    const pendingFps = pending.map(k => fingerprint(clusters.get(k)[0]));
    pending.forEach((k, i) => {
      const fp = pendingFps[i];
      const ids = fp && unclaimedByFp.get(fp);
      if (!ids || ids.size !== 1) return;
      if (pendingFps.filter(f => f === fp).length !== 1) return;
      grant(k, [...ids][0]);
    });
    const rest = [...clusters.keys()]
      .filter(k => !assigned.has(k))
      .sort((a, b) => {
        const la = text(clusters.get(a)[0]).length;
        const lb = text(clusters.get(b)[0]).length;
        return lb - la || (a < b ? -1 : a > b ? 1 : 0);
      });
    if (rest.length && !familyIds.has(id) && !claimed.has(id)) {
      // all-new family: longest content keeps the bare id.
      grant(rest.shift(), id);
    }
    for (const k of rest) {
      let n = 2;
      while (
        idShapes.has(`${id}-${n}`) ||
        familyIds.has(`${id}-${n}`) ||
        claimed.has(`${id}-${n}`)
      )
        n++;
      assigned.set(k, `${id}-${n}`);
      claimed.add(`${id}-${n}`);
      console.log(
        `Disambiguated id collision: "${id}" -> "${id}-${n}" (distinct content not established)`
      );
    }
    idShapes.set(
      id,
      new Set([...idShapes.get(id)].filter(k => assigned.get(k) === id))
    );
    for (const [k, newId] of assigned) {
      for (const p of clusters.get(k)) p.id = newId;
      if (!idShapes.has(newId)) idShapes.set(newId, new Set());
      idShapes.get(newId).add(k);
      if (newId !== id && prevIdOf.get(k) === newId) {
        console.log(
          `Kept id collision member: "${id}" -> "${newId}" (body matches the previous catalogue)`
        );
      }
    }
  }
  return prompts;
}

function normalizeIdGroups(prompts) {
  const byId = new Map();
  for (const p of prompts) {
    if (!p.id) continue;
    if (!byId.has(p.id)) byId.set(p.id, []);
    byId.get(p.id).push(p);
  }

  const semverNewer = (a, b) => {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d > 0;
    }
    return false;
  };

  const dropped = new Set();
  for (const [id, group] of byId) {
    if (group.length < 2) continue;
    for (const inner of group) {
      const outer = group.find(
        o =>
          o !== inner &&
          !dropped.has(o) &&
          inner.start >= o.start &&
          inner.end <= o.end
      );
      if (outer) {
        dropped.add(inner);
        console.log(
          `Dropped nested same-id duplicate of "${id}" (${inner.start}-${inner.end} inside ${outer.start}-${outer.end})`
        );
      }
    }
    // Only sites of one body share a version. A different body on the same id
    // is split off by disambiguateIdCollisions next, and lifting the unchanged
    // body to the newcomer's version would flag every override of it as
    // drifted although its text did not change.
    const byBody = new Map();
    for (const p of group) {
      if (dropped.has(p)) continue;
      const k = JSON.stringify([p.pieces || [], p.identifiers || []]);
      if (!byBody.has(k)) byBody.set(k, []);
      byBody.get(k).push(p);
    }
    for (const sites of byBody.values()) {
      const maxVersion = sites.reduce(
        (v, p) =>
          p.version && (!v || semverNewer(p.version, v)) ? p.version : v,
        ''
      );
      if (!maxVersion) continue;
      for (const p of sites) {
        if (p.version !== maxVersion) {
          console.log(
            `Normalized "${id}" entry version ${p.version} → ${maxVersion} (same-body max)`
          );
          p.version = maxVersion;
        }
      }
    }
  }

  return prompts.filter(p => !dropped.has(p));
}

// Slot identity across catalogues. A catalogue entry's labels name slots only
// within the slot shape its extractor cut: two shapes of one template can hold
// equal `identifiers` arrays over different slots (drop a destructuring key and
// promote a later name, and [0,1,2] still reads [0,1,2]). So a name never moves
// label-to-label between entries; it moves slot-to-slot, through the shape the
// old entry was cut in and that shape's `occurrences` into the current slots.
//
// The shapes a fresh item can be matched in: its own, then each earlier
// extractor's (tools/lib/bundleSites.cjs `legacyShapes`).
function itemShapes(item) {
  const ids = item.identifiers || [];
  return [
    {
      pieces: item.pieces || [],
      identifiers: ids,
      occurrences: ids.map((_, i) => i),
    },
    ...(item.legacyShapes || []),
  ];
}

// `oldItem`'s names for the slots `pairs` ([oldSlot, shapeSlot], …) aligns
// with `shape`, keyed by the new item's labels. A shape slot that is no longer
// a slot drops its name; a pairing that is not one-to-one between old and new
// labels drops both rather than guess.
function remapThroughShape(oldItem, newItem, shape, pairs) {
  const oldMap = oldItem.identifierMap || {};
  const links = [];
  for (const [oi, si] of pairs) {
    const slot = shape.occurrences[si];
    if (slot === undefined || slot < 0) continue;
    links.push([
      String(oldItem.identifiers[oi]),
      String(newItem.identifiers[slot]),
    ]);
  }
  const fan = (from, to) => {
    const m = new Map();
    for (const l of links) {
      if (!m.has(l[from])) m.set(l[from], new Set());
      m.get(l[from]).add(l[to]);
    }
    return m;
  };
  const outOf = fan(0, 1);
  const into = fan(1, 0);
  const map = {};
  for (const [o, n] of links) {
    if (outOf.get(o).size !== 1 || into.get(n).size !== 1) continue;
    if (oldMap[o]) map[n] = oldMap[o];
  }
  return map;
}

// The shape among `shapes` that `oldItem` was cut in, when its pieces and
// labels are exactly that shape's (`norm` folds formatting the two pipelines
// disagree on). Index into `shapes`, or -1.
function exactShapeIndex(oldItem, shapes, norm = x => x) {
  const key = item =>
    JSON.stringify([(item.pieces || []).map(norm), item.identifiers || []]);
  const k = key(oldItem);
  return shapes.findIndex(sh => key(sh) === k);
}

const ALL_SLOTS = item => (item.identifiers || []).map((_, i) => [i, i]);

// Each slot's surroundings: the text up to ANCHOR chars either side, with every
// other slot written as `sep`. Two shapes of one template differ exactly there
// (a name is slot or text), so equal surroundings mean the same slot, and an
// edit elsewhere in a long prompt leaves them alone.
const ANCHOR = 24;
function slotAnchors(pieces, sep, norm) {
  let text = '';
  const at = [];
  pieces.forEach((p, i) => {
    text += norm(p);
    if (i < pieces.length - 1) {
      at.push(text.length);
      text += sep;
    }
  });
  return at.map(q => [
    text.slice(Math.max(0, q - ANCHOR), q),
    text.slice(q + 1, q + 1 + ANCHOR),
  ]);
}

// Order-preserving pairing of `oldItem`'s slots with `shape`'s, maximizing the
// number of matching surroundings (a pair needs at least one side equal).
//
// A name moves only along a pair that every optimal pairing makes. Repeated
// surroundings tie several pairings (three slots in identical sentences, one
// deleted, leave no way to tell which went), and picking one of them binds
// names to the wrong variables with nothing to show for it; an unnamed slot is
// caught by the orphan check instead. Between two such pairs (or a pair and an
// end of the text), a lone old slot facing a lone new slot is the same slot
// with its text rewritten on both sides, so it pairs too. A wider gap could be
// one slot deleted and another inserted, so it stays unnamed. `complete`
// counts only the evidenced pairs.
function alignSlots(oldItem, shape, norm) {
  const all = [...(oldItem.pieces || []), ...shape.pieces];
  let sep = '\u0000';
  for (let c = 0xe000; all.some(p => p.includes(sep)); c++)
    sep = String.fromCharCode(c);
  const A = slotAnchors(oldItem.pieces || [], sep, norm);
  const B = slotAnchors(shape.pieces, sep, norm);
  const w = (i, j) => (A[i][0] === B[j][0]) + (A[i][1] === B[j][1]);
  const m = A.length;
  const n = B.length;
  const table = () =>
    Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  // suffix[i][j]: best score of old i.. against shape j..; prefix[i][j]: best
  // of old ..i-1 against shape ..j-1.
  const suffix = table();
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--) {
      const wij = w(i, j);
      suffix[i][j] = Math.max(
        suffix[i + 1][j],
        suffix[i][j + 1],
        wij ? wij + suffix[i + 1][j + 1] : 0
      );
    }
  const prefix = table();
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++) {
      const wij = w(i - 1, j - 1);
      prefix[i][j] = Math.max(
        prefix[i - 1][j],
        prefix[i][j - 1],
        wij ? wij + prefix[i - 1][j - 1] : 0
      );
    }
  const best = suffix[0][0];
  const certain = [];
  for (let i = 0; i < m; i++) {
    // Some optimal pairing leaves old slot i unpaired: it splits at a column.
    let canSkip = false;
    for (let j = 0; j <= n && !canSkip; j++)
      canSkip = prefix[i][j] + suffix[i + 1][j] === best;
    if (canSkip) continue;
    const partners = [];
    for (let j = 0; j < n; j++) {
      const wij = w(i, j);
      if (wij && prefix[i][j] + wij + suffix[i + 1][j + 1] === best)
        partners.push(j);
    }
    if (partners.length === 1) certain.push([i, partners[0]]);
  }
  const pairs = [];
  const bounds = [[-1, -1], ...certain, [m, n]];
  for (let k = 1; k < bounds.length; k++) {
    const [pi, pj] = bounds[k - 1];
    const [qi, qj] = bounds[k];
    if (qi - pi === 2 && qj - pj === 2) pairs.push([pi + 1, pj + 1]);
    if (k < bounds.length - 1) pairs.push(bounds[k]);
  }
  return {
    pairs,
    score: best,
    complete: certain.length === m && m === n,
  };
}

// `oldItem`'s identifierMap for `newItem`'s slots when the bodies differ (a
// fuzzy carry, or upstream's entry for another build): the slots are paired by
// their surroundings in whichever shape fits the old entry best, and names
// move only along those pairs. Shapes that fit equally well keep only the
// names they agree on. `complete` is whether every old slot and every slot of
// the chosen shape paired on matching surroundings, so a partial map names
// only slots it is sure of and the rest are left for the synthetic fill.
function alignedIdentifierMap(oldItem, newItem, norm = x => x) {
  const shapes = itemShapes(newItem);
  const fits = shapes.map(sh => ({ sh, ...alignSlots(oldItem, sh, norm) }));
  const best = Math.max(...fits.map(f => f.score));
  const top = fits.filter(f => f.score === best);
  const maps = top.map(f => remapThroughShape(oldItem, newItem, f.sh, f.pairs));
  const map = {};
  for (const [k, v] of Object.entries(maps[0]))
    if (maps.every(m => m[k] === v)) map[k] = v;
  return { map, complete: top.length === 1 && top[0].complete };
}

// Upstream's extractor cuts slots in our 'base' shape (no promotion, keys as
// slots). Its names move to the slots they named; slots upstream does not
// name keep ours unless the name is taken by an adopted one.
function adoptUpstreamIdentifierMap(p, u) {
  if (!u || !u.identifierMap) return false;
  const shapes = itemShapes(p);
  const norm = x => x.replace(/\\(['"`\\])/g, '$1');
  const exact = exactShapeIndex(u, shapes, norm);
  let adopted;
  if (exact >= 0) {
    adopted = remapThroughShape(u, p, shapes[exact], ALL_SLOTS(u));
  } else {
    const { map, complete } = alignedIdentifierMap(u, p, norm);
    if (!complete) return false;
    adopted = map;
  }
  const taken = new Set(Object.values(adopted));
  const live = new Set((p.identifiers || []).map(String));
  const kept = {};
  for (const [k, v] of Object.entries(p.identifierMap || {}))
    if (live.has(k) && !(k in adopted) && v && !taken.has(v)) kept[k] = v;
  p.identifierMap = { ...kept, ...adopted };
  return true;
}

// Fills every blank identifierMap name of one prompt with a stable synthetic
// name and drops names of slots that left. See the call site in the CLI.
function fillSlotNames(p) {
  if (!p.identifierMap) return;
  // Two sites of one collision-disambiguated id inherit the SAME carried map
  // object by reference, so the slot-pruning below runs twice over one object:
  // the site with fewer slots deletes names its sibling still uses, and that
  // sibling's override then binds nothing and is skipped whole. Seen 2.1.273
  // on tool-description-artifact-watching-unavailable, whose `-2` site
  // (identifiers [0,1,2]) deleted VAR_3 from the 4-slot base site.
  p.identifierMap = { ...p.identifierMap };
  const slug =
    String(p.id || 'prompt')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase() || 'PROMPT';
  // A content change can add interpolation slots: the fresh `identifiers`
  // array picks them up but a carried-over `identifierMap` won't, leaving
  // those labels with no entry -> applyIdentifierMapping's UNKNOWN_<slot>
  // fallback. Seed every label used in `identifiers` so the fill below names
  // it (seen 2.1.196: code-review-routing slots 10/11, review-pr slot 3).
  for (const lbl of p.identifiers || []) {
    if (!(lbl in p.identifierMap)) p.identifierMap[lbl] = '';
  }
  // The reverse case: a slot that LEFT the prompt keeps its carried name
  // otherwise, and the sync then writes a phantom `variables:` entry that an
  // override can reference with nothing behind it (git-guidance-block on
  // 2.1.257 carried a VAR_3 for a fourth slot that no longer existed).
  const live = new Set((p.identifiers || []).map(String));
  for (const k of Object.keys(p.identifierMap)) {
    if (!live.has(String(k))) delete p.identifierMap[k];
  }
  // A promoted slot must not renumber the others: each unpromoted slot is
  // named from its label in the newest earlier shape, so an override written
  // before promotion keeps binding, and promoted slots take the next unused
  // index.
  const legacy = (p.legacyShapes || [])[0];
  const legacyLabel = new Map();
  if (legacy) {
    legacy.occurrences.forEach((slot, i) => {
      if (slot >= 0)
        legacyLabel.set(String(p.identifiers[slot]), legacy.identifiers[i]);
    });
  }
  const used = new Set(Object.values(p.identifierMap).filter(Boolean));
  let spare = legacy
    ? new Set(legacy.identifiers).size
    : Object.keys(p.identifierMap).length;
  for (const k of Object.keys(p.identifierMap)) {
    if (p.identifierMap[k] || !legacyLabel.has(k)) continue;
    const name = `${slug}_VAR_${legacyLabel.get(k)}`;
    if (used.has(name)) continue;
    used.add(name);
    p.identifierMap[k] = name;
  }
  for (const k of Object.keys(p.identifierMap)) {
    if (p.identifierMap[k]) continue;
    let name = `${slug}_VAR_${legacy ? spare++ : k}`;
    while (used.has(name)) name = `${slug}_VAR_${spare++}`;
    used.add(name);
    p.identifierMap[k] = name;
  }
}

function mergeWithExisting(newData, oldData, currentVersion) {
  if (!oldData || !oldData.prompts) {
    // No old data, add current version to all new prompts
    return {
      prompts: newData.prompts.map(item => ({
        ...item,
        version: currentVersion,
      })),
    };
  }

  // Helper to reconstruct content from pieces and identifiers
  const reconstructContent = item => {
    return item.pieces.join(''); // Don't actually insert the vairables.
  };

  // Fingerprint normalization: Piebald's pipeline stores source-form escapes
  // (`\'`, `\"`, `` \` ``) in StringLiteral pieces, while our extractor uses
  // babel's cooked node.value (escapes decoded). Strip these escape forms
  // before fingerprinting so the prefix compares equal across pipelines.
  const fpNormalize = s => s.replace(/\\(['"`\\])/g, '$1');

  // Fuzzy-fingerprint index: prompts whose content shifted slightly between
  // versions still have an unchanged opening. We index old prompts by their
  // normalized first 100 chars and drop collisions so we never carry over
  // the wrong name. Built once per merge — O(n) — and consulted only when
  // the strict content+identifier match fails.
  const FUZZY_PREFIX = 100;
  const FUZZY_MIN = 60;
  const fpIds = new Map(); // fingerprint -> Set(old ids sharing it)
  const fpToOld = new Map();
  for (const oldItem of oldData.prompts) {
    if (!oldItem.id) continue; // no carryover value without a name
    const fp = fpNormalize(reconstructContent(oldItem)).slice(0, FUZZY_PREFIX);
    if (fp.length < FUZZY_MIN) continue;
    if (!fpIds.has(fp)) fpIds.set(fp, new Set());
    fpIds.get(fp).add(oldItem.id);
    fpToOld.set(fp, oldItem);
  }
  // Drop a fingerprint only when it is genuinely AMBIGUOUS — i.e. it belongs to
  // two or more DIFFERENT old ids, where carrying either one over would be a
  // coin flip (the wrong name is worse than no name; the classification cache
  // names the leftover accurately downstream).
  //
  // A fingerprint shared by several entries of the SAME id is NOT ambiguous:
  // same-id entries are multi-site splices of one prompt (each JSON entry is one
  // binary site), so every candidate carries identical identity. Counting raw
  // entries instead of distinct ids threw those away too — measured on 2.1.210:
  // 76 fingerprints dropped for nothing vs 25 genuinely ambiguous ones. Those 76
  // lose their name the moment Anthropic edits the prompt's body, which is
  // precisely the case fuzzy carryover exists to survive.
  for (const [fp, ids] of fpIds) {
    if (ids.size > 1) {
      fpToOld.delete(fp);
      // Surface it: the affected prompt extracts ANONYMOUS and reads as
      // "removed" in the version-bump report. Say so, so nobody triages a
      // deliberate ambiguity drop as a real removal.
      console.log(
        `Fuzzy index: ambiguous fingerprint shared by ${ids.size} ids (${[...ids].join(', ')}) — carryover skipped; expect these to need cache/assignment naming`
      );
    }
  }

  // Exact-match index: the FIRST old item per (pieces, label-encoded
  // identifiers), the same item a linear find over oldData.prompts returns.
  // Pieces, not their joined text: the split is where the slots are, and
  // labels only mean the same slots when it is identical.
  const exactKey = item =>
    JSON.stringify([item.pieces || [], item.identifiers || []]);
  const exactOld = new Map();
  const oldKeysById = new Map();
  for (const oldItem of oldData.prompts) {
    const key = exactKey(oldItem);
    if (!exactOld.has(key)) exactOld.set(key, oldItem);
    if (!oldItem.id) continue;
    if (!oldKeysById.has(oldItem.id)) oldKeysById.set(oldItem.id, new Set());
    oldKeysById.get(oldItem.id).add(key);
  }
  // A fuzzy carry renames an edited body. When the id's previous body is still
  // in this extraction it was not edited: the fuzzy match is a new sibling
  // sharing its opening, and the previous owner keeps the id.
  const currentKeys = new Set();
  for (const item of newData.prompts) {
    for (const shape of itemShapes(item)) currentKeys.add(exactKey(shape));
  }
  const ownerStillPresent = id =>
    [...(oldKeysById.get(id) || [])].some(k => currentKeys.has(k));

  const newPrompts = newData.prompts.map((newItem, idx) => {
    const newContent = reconstructContent(newItem);
    const shapes = itemShapes(newItem);

    // Try to find a matching old item by pieces and label-encoded identifiers,
    // in the current shape and then in each earlier extractor's, since the old
    // catalogue may have been cut by one of them.
    let shapeIndex = -1;
    let exactHit;
    for (let k = 0; k < shapes.length && !exactHit; k++) {
      exactHit = exactOld.get(exactKey(shapes[k]));
      if (exactHit) shapeIndex = k;
    }
    const currentOld = shapeIndex === 0 ? exactHit : undefined;
    const legacyOld = shapeIndex > 0 ? exactHit : undefined;

    if (legacyOld) {
      // The prompt text is unchanged, but its pristine body now names a slot
      // the override still spells as a literal minified name. Restamp it so
      // the override is flagged for realignment rather than passing as current.
      const assignedFromMap = lookupNewPromptAssignment(newContent);
      const overlaidIdentifierMap = overlayAssignmentMap(
        remapThroughShape(
          legacyOld,
          newItem,
          shapes[shapeIndex],
          ALL_SLOTS(legacyOld)
        ),
        assignedFromMap && assignedFromMap.identifierMap,
        newItem.identifiers,
        (assignedFromMap && assignedFromMap.id) || legacyOld.id
      );
      console.log(
        `Re-cut slot(s) in "${legacyOld.id || legacyOld.name}": identifiers ${JSON.stringify(legacyOld.identifiers)} → ${JSON.stringify(newItem.identifiers)}`
      );
      return {
        ...newItem,
        name: (assignedFromMap && assignedFromMap.name) || legacyOld.name,
        id:
          (assignedFromMap && assignedFromMap.id) ||
          legacyOld.id ||
          slugify(legacyOld.name),
        description:
          (assignedFromMap && assignedFromMap.description) ||
          legacyOld.description,
        identifierMap: overlaidIdentifierMap,
        ...(legacyOld.platforms ? { platforms: legacyOld.platforms } : {}),
        version: currentVersion,
      };
    }

    const matchingOld = currentOld;

    // If we found a match, copy over the metadata
    if (matchingOld) {
      // Prompt matches exactly
      // If old prompt has no version, use current version; otherwise use old version
      // NEW_PROMPT_ASSIGNMENTS is hand-curated and wins over carried identity:
      // identifierMap entries overlay the carried map, and an assigned id/name
      // renames the prompt even on exact match — so a curated rename (e.g. the
      // cross-session wrapper split) is derivable from ANY seed, not only from
      // post-rename JSONs. Without this, a report/greenfield extraction seeded
      // from an older JSON silently resurrects the old id.
      const assignedFromMap = lookupNewPromptAssignment(newContent);
      const overlaidIdentifierMap = overlayAssignmentMap(
        matchingOld.identifierMap,
        assignedFromMap && assignedFromMap.identifierMap,
        newItem.identifiers,
        (assignedFromMap && assignedFromMap.id) || matchingOld.id
      );
      return {
        ...newItem,
        name: (assignedFromMap && assignedFromMap.name) || matchingOld.name,
        id:
          (assignedFromMap && assignedFromMap.id) ||
          matchingOld.id ||
          slugify(matchingOld.name),
        description:
          (assignedFromMap && assignedFromMap.description) ||
          matchingOld.description,
        identifierMap: overlaidIdentifierMap,
        // Platform tags (tools/tagPlatforms.mjs) carry over until the next
        // tagging run re-derives them from the other platforms' bundles.
        ...(matchingOld.platforms ? { platforms: matchingOld.platforms } : {}),
        version: matchingOld.version || currentVersion,
      };
    }

    // Fuzzy match: same prompt across versions, content shifted by a few
    // chars. Carry over the identity (name/id/description/identifierMap)
    // and bump version since pieces changed.
    const fuzzyFor = content => {
      const fp = fpNormalize(content).slice(0, FUZZY_PREFIX);
      return fp.length >= FUZZY_MIN ? fpToOld.get(fp) : undefined;
    };
    let fuzzyCandidate;
    for (const shape of shapes) {
      fuzzyCandidate = fuzzyCandidate || fuzzyFor(shape.pieces.join(''));
    }
    // A body the classifier already named is a prompt of its own; applyCacheNames
    // gives it that name. Carrying a sibling's id onto it would leave its
    // verdict unused and hand it a positional suffix of the sibling.
    const cached =
      fuzzyCandidate && classifyByCache(newContent, legacyBodiesOf(newItem));
    const cachedId =
      cached && cached.facing === 'model' && cached.id ? cached.id : null;
    let fuzzyOld = fuzzyCandidate;
    if (fuzzyOld && cachedId && cachedId !== fuzzyOld.id) {
      console.log(
        `Fuzzy carry of "${fuzzyOld.id}" onto item ${idx} skipped: the classification cache names it "${cachedId}"`
      );
      fuzzyOld = undefined;
    } else if (fuzzyOld && ownerStillPresent(fuzzyOld.id)) {
      console.log(
        `Fuzzy carry of "${fuzzyOld.id}" onto item ${idx} skipped: its previous body is still present`
      );
      fuzzyOld = undefined;
    }
    if (fuzzyOld) {
      const oldLen = reconstructContent(fuzzyOld).length;
      console.log(
        `Fuzzy-matched item ${idx} to "${fuzzyOld.name || fuzzyOld.id}" (${oldLen} → ${newContent.length} chars)`
      );
      const assignedFromMap = lookupNewPromptAssignment(newContent);
      const overlaidIdentifierMap = overlayAssignmentMap(
        alignedIdentifierMap(fuzzyOld, newItem).map,
        assignedFromMap && assignedFromMap.identifierMap,
        newItem.identifiers,
        (assignedFromMap && assignedFromMap.id) || fuzzyOld.id
      );
      return {
        ...newItem,
        name: (assignedFromMap && assignedFromMap.name) || fuzzyOld.name,
        id:
          (assignedFromMap && assignedFromMap.id) ||
          fuzzyOld.id ||
          slugify(fuzzyOld.name),
        description:
          (assignedFromMap && assignedFromMap.description) ||
          fuzzyOld.description,
        identifierMap: overlaidIdentifierMap,
        ...(fuzzyOld.platforms ? { platforms: fuzzyOld.platforms } : {}),
        version: currentVersion,
      };
    }

    // No exact match found - check if there's a prompt with same metadata but different content
    const similarOld = oldData.prompts.find(oldItem => {
      // Check if names match (not placeholder) as a heuristic for "same prompt, different content"
      return oldItem.name !== '' && oldItem.name === newItem.name;
    });

    if (similarOld && similarOld.version) {
      // Old prompt exists with a version and content changed - use current version
      console.log(
        `Content changed for "${newItem.name}", updating version from ${similarOld.version} to ${currentVersion}`
      );
      return {
        ...newItem,
        id: similarOld.id || slugify(similarOld.name),
        version: currentVersion,
      };
    }

    // Check if there's any old prompt without a version (we should add current version)
    const oldWithoutVersion = oldData.prompts.find(oldItem => !oldItem.version);

    // Hand-curated or high-confidence inferred assignment for prompts new in this CC version.
    const assigned =
      lookupNewPromptAssignment(newContent) || inferPromptIdentity(newContent);
    if (assigned) {
      console.log(`Assigned new prompt item ${idx} → "${assigned.id}"`);
      // If the assignment provides identifierMap (semantic names for the
      // ${var.field} interpolations), use it. Override files reference these
      // semantic names — without them, syncPrompt falls back to UNKNOWN_<idx>.
      const finalIdentifierMap = overlayAssignmentMap(
        newItem.identifierMap,
        assigned.identifierMap,
        newItem.identifiers,
        assigned.id
      );
      return {
        ...newItem,
        name: assigned.name,
        id: assigned.id,
        description: assigned.description || newItem.description || '',
        identifierMap: finalIdentifierMap,
        version: currentVersion,
      };
    }

    // New prompt or old prompt didn't have version - add current version
    console.log(
      `No match for item ${idx}: ${JSON.stringify(newContent.slice(0, 100))}`
    );
    console.log();
    return {
      ...newItem,
      id: slugify(newItem.name),
      version: currentVersion,
    };
  });

  return { prompts: newPrompts };
}

// CLI
if (require.main === module) {
  const filepath = process.argv[2];

  if (!filepath) {
    console.error(
      'Usage: node promptExtractor.cjs <path-to-cli.js> [output-file]'
    );
    process.exit(1);
  }

  const outputFile = process.argv[3] || 'prompts.json';

  // Try to read existing output file
  let existingData = null;
  if (fs.existsSync(outputFile)) {
    try {
      const existingContent = fs.readFileSync(outputFile, 'utf-8');
      existingData = JSON.parse(existingContent);
      console.log(
        `Found existing output file with ${existingData.prompts?.length || 0} prompts`
      );
    } catch (err) {
      console.warn(
        `Warning: Could not parse existing output file: ${err.message}`
      );
    }
  }

  const isAot = isAotSourceFile(filepath);
  const aotInventory = isAot ? loadAotInventory(filepath) : null;

  // Look for package.json alongside the input file
  const path = require('path');
  const inputDir = path.dirname(path.resolve(filepath));
  const packageJsonPath = path.join(inputDir, 'package.json');

  // A null version silently stamps every changed prompt `version: null`, which
  // permanently disables drift detection for its override, and disables the
  // <<CCVERSION>> normalization the classification cache is keyed on. Both are
  // invisible downstream, so refuse to run rather than emit a poisoned catalogue.
  let version = process.env.TWEAKCC_CC_VERSION || null;
  if (version) {
    console.log(`Using TWEAKCC_CC_VERSION=${version}`);
  } else if (fs.existsSync(packageJsonPath)) {
    try {
      version = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')).version;
    } catch (err) {
      throw new Error(
        `promptExtractor: could not parse ${packageJsonPath}: ${err.message}`
      );
    }
    console.log(`Found package.json with version ${version}`);
  } else if (aotInventory && aotInventory.version) {
    version = aotInventory.version;
    console.log(`Using AOT inventory version ${version}`);
  } else {
    throw new Error(
      `promptExtractor: no package.json beside ${filepath}. Extract from the ` +
        `directory form (/tmp/cc-X.Y.Z/cli.js with a sibling package.json), ` +
        `pass a Bun AOT binary/inventory, or set TWEAKCC_CC_VERSION=X.Y.Z.`
    );
  }
  if (!version || !/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error(
      `promptExtractor: unusable CC version ${JSON.stringify(version)} ` +
        `(from ${packageJsonPath} or TWEAKCC_CC_VERSION).`
    );
  }

  // Helper functions to replace version strings with placeholder
  const replaceVersionInString = (str, versionStr) => {
    if (!versionStr) return str;
    // Escape dots for regex
    const escapedVersion = versionStr.replace(/\./g, '\\.');
    // Replace version with placeholder
    return str.replace(new RegExp(escapedVersion, 'g'), '<<CCVERSION>>');
  };

  // Helper function to replace BUILD_TIME timestamps with placeholder
  // BUILD_TIME is an ISO 8601 timestamp like "2025-12-09T19:43:43Z"
  const replaceBuildTimeInString = str => {
    // Match ISO 8601 timestamps in the format YYYY-MM-DDTHH:MM:SSZ
    // Only match when preceded by BUILD_TIME:" to avoid false positives
    return str.replace(
      /BUILD_TIME:"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)"/g,
      'BUILD_TIME:"<<BUILD_TIME>>"'
    );
  };

  const replaceVersionInPieces = (pieces, versionStr) =>
    pieces.map(piece => {
      let result = piece;
      // Replace BUILD_TIME first (always)
      result = replaceBuildTimeInString(result);
      // Then replace version if provided
      if (versionStr) {
        result = replaceVersionInString(result, versionStr);
      }
      return result;
    });

  const replaceVersionInPrompts = (data, versionStr) => {
    return {
      ...data,
      prompts: data.prompts.map(prompt => ({
        ...prompt,
        pieces: replaceVersionInPieces(prompt.pieces, versionStr),
        ...(prompt.legacyShapes && {
          legacyShapes: prompt.legacyShapes.map(l => ({
            ...l,
            pieces: replaceVersionInPieces(l.pieces, versionStr),
          })),
        }),
      })),
    };
  };

  // Cache lookups must recognize both the raw ("2.1.206") and the
  // <<CCVERSION>>-normalized form of version-containing content.
  setCcVersionForCacheLookups(version);

  const result = extractStrings(filepath, 500, {
    cache: true,
    existingData,
    version,
    aotInventory,
  });
  // Replace version in newly extracted strings BEFORE merging
  const versionReplacedResult = replaceVersionInPrompts(result, version);

  const mergedResult = isAot
    ? { prompts: versionReplacedResult.prompts }
    : mergeWithExisting(versionReplacedResult, existingData, version);
  mergedResult.prompts = applyCacheNames(mergedResult.prompts);
  backfillCacheAliases(mergedResult.prompts);
  mergedResult.prompts = applySlotLiteralNames(mergedResult.prompts);
  mergedResult.prompts = applySettingsDescriptionNames(
    mergedResult.prompts,
    loadUpstreamPrompts()
  );
  mergedResult.prompts = applyAssetNames(
    mergedResult.prompts,
    loadUpstreamPrompts(),
    loadAssetHistory()
  );
  mergedResult.prompts = normalizeIdGroups(mergedResult.prompts);
  mergedResult.prompts = disambiguateIdCollisions(
    mergedResult.prompts,
    existingData,
    isAot ? { trustedSingleIds: result.seedMatchedIds } : undefined
  );

  // For every prompt upstream also ships whose `identifiers` array matches ours,
  // take upstream's identifierMap. Upstream labels every slot, so it is the
  // authoritative placeholder<->slot binding for shared prompts; only net-new
  // prompts (upstream lacks them) keep our carried/curated names. This is what
  // keeps an override's `${NAME}` landing on the slot it means. Point
  // TWEAKCC_UPSTREAM_JSON at upstream's prompts-<ver>.json.
  //
  // The step is NOT optional. A run without it regenerates every adopted map
  // from carried/generated names — on CC 2.1.257 that silently moved the slot
  // names of eight prompts whose shape had not changed, and every override
  // written against the adopted names stopped resolving. Refuse to run without
  // an upstream JSON unless the caller says so explicitly (TWEAKCC_NO_UPSTREAM=1,
  // for a greenfield extraction with nothing to adopt from).
  if (
    !process.env.TWEAKCC_NO_UPSTREAM &&
    !(
      process.env.TWEAKCC_UPSTREAM_JSON &&
      fs.existsSync(process.env.TWEAKCC_UPSTREAM_JSON)
    )
  ) {
    console.error(
      'FATAL: TWEAKCC_UPSTREAM_JSON is unset or missing. Point it at the newest ' +
        'upstream prompts-<ver>.json (git show upstream/main:data/prompts/…) so ' +
        'shared identifierMaps are adopted; set TWEAKCC_NO_UPSTREAM=1 only for a ' +
        'deliberate extraction with no upstream to adopt from.'
    );
    process.exit(1);
  }
  if (
    process.env.TWEAKCC_UPSTREAM_JSON &&
    fs.existsSync(process.env.TWEAKCC_UPSTREAM_JSON)
  ) {
    try {
      const up = JSON.parse(
        fs.readFileSync(process.env.TWEAKCC_UPSTREAM_JSON, 'utf-8')
      );
      const upById = new Map();
      for (const p of up.prompts || []) if (p.id) upById.set(p.id, p);
      let adopted = 0;
      for (const p of mergedResult.prompts) {
        if (adoptUpstreamIdentifierMap(p, p.id && upById.get(p.id))) adopted++;
      }
      console.log(
        `Adopted upstream identifierMap for ${adopted} shared prompt(s)`
      );
      // ...except where upstream's map is verifiably WRONG against the binary.
      // Adoption runs last and overwrites wholesale, so curated corrections must
      // be re-applied on top of it. See CURATED_IDENTIFIER_MAPS.
      let curated = 0;
      for (const p of mergedResult.prompts) {
        const entry = p.id && CURATED_IDENTIFIER_MAPS[p.id];
        if (!entry) continue;
        const variants = Array.isArray(entry) ? entry : [entry];
        const fix = variants.find(
          v => JSON.stringify(v.identifiers) === JSON.stringify(p.identifiers)
        );
        if (fix) {
          p.identifierMap = { ...fix.identifierMap };
          curated++;
        }
      }
      if (curated)
        console.log(`Applied ${curated} curated identifierMap correction(s)`);
    } catch (err) {
      console.warn(
        `Warning: could not apply upstream identifierMaps: ${err.message}`
      );
    }
  }

  // Stamp the current version on any prompt still lacking one. Net-new
  // captures named during extraction (classifyByCache) or by applyCacheNames
  // never pass through mergeWithExisting's new-prompt branch, so they carry no
  // version. An absent version dumps as `ccVersion: undefined`, which js-yaml
  // refuses — aborting syncPrompt stub generation for every prompt after it,
  // so the new prompts get no override stub and `--apply` floods ENOENT.
  for (const p of mergedResult.prompts) {
    if (!p.version) p.version = version;
  }

  // Normalize empty identifierMap names to stable synthetic names. An empty
  // name forces applyIdentifierMapping's `UNKNOWN_<slot>` fallback, which ships
  // a latent ReferenceError risk and unreadable overrides; it happens for
  // prompts whose interpolations are complex expressions (ternaries, `??`,
  // method/function calls) the curated NEW_PROMPT_ASSIGNMENTS table doesn't
  // name. Synthetic name = <ID_SLUG>_VAR_<slot>: unique per prompt+slot and
  // stable across re-extraction, so overrides referencing it keep binding.
  // Curated/real names always win (this only fills blanks).
  for (const p of mergedResult.prompts) fillSlotNames(p);

  // A name that labels two distinct slots of one prompt is unaddressable from an
  // override and has already shipped a ReferenceError once (2.1.257). Refuse to
  // write a catalogue that carries one.
  const dupReport = mergedResult.prompts
    .map(p => [
      p.id,
      duplicateSlotNames(p.identifierMap, (p.identifiers || []).map(String)),
    ])
    .filter(([, d]) => d.length > 0);
  if (dupReport.length > 0) {
    for (const [id, d] of dupReport) {
      console.error(
        `FATAL: "${id}" names ${d.join(', ')} on more than one slot`
      );
    }
    process.exit(1);
  }

  // Sort prompts by lexicographic order of pieces joined together (without interpolated vars)
  mergedResult.prompts.sort((a, b) => {
    const contentA = a.pieces.join('');
    const contentB = b.pieces.join('');
    return contentA.localeCompare(contentB);
  });

  // Remove extraction bookkeeping before writing. `asset` stays: the apply
  // keeps a text-asset prompt inside its own asset and every other prompt out
  // of the assets (src/virtualBundle.ts BundleRegions).
  mergedResult.prompts = mergedResult.prompts.map(
    ({ start, end, settings, legacyShapes, ...rest }) => rest
  );

  // Add version as top-level field
  const outputData = {
    version,
    ...mergedResult,
  };

  fs.writeFileSync(outputFile, JSON.stringify(outputData, null, 2));

  console.log(`Extracted ${mergedResult.prompts.length} strings`);
  console.log(`Written to ${outputFile}`);

  // Sidecar: prose-gate-rejected English-prose strings that still need a
  // classification verdict. extractStrings already dropped the ones whose every
  // site lies inside a captured prompt. `driver.mjs classify-candidates` merges
  // these into the chunk files the classification workflow consumes;
  // classify-merge writes the verdicts and the next extraction acts on them.
  const gateCandidates = result.gateCandidates || [];
  const sidecarPath =
    process.env.TWEAKCC_GATE_CANDIDATES ||
    path.join(
      process.env.SHOWTIME_TMP || '/tmp',
      'tweakcc-gate-candidates.json'
    );
  fs.writeFileSync(
    sidecarPath,
    JSON.stringify(
      { version, source: path.resolve(filepath), candidates: gateCandidates },
      null,
      1
    )
  );
  console.log(
    `Prose-gate candidates needing classification: ${gateCandidates.length} -> ${sidecarPath}`
  );
}

// Every string/template literal the extractor visits, with the exact body it
// hashes (`cacheBody`) and its absolute range. This is the extractor's own AST
// view, so a candidate hash maps to its emission sites without re-deriving the
// template-piece encoding. Runs the traversal pass only. `composites: true`
// also records each multi-node composite (kind 'composite', the joined text
// classifyByCache hashes, and its fragments with the body each one is looked
// up under).
function collectLiteralSites(filepath, { composites = false } = {}) {
  _siteCollector = [];
  _collectComposites = composites;
  try {
    extractStrings(filepath, 500, { sitesOnly: true, cache: true });
    return _siteCollector;
  } finally {
    _siteCollector = null;
    _collectComposites = false;
  }
}

module.exports = extractStrings;
module.exports.collectLiteralSites = collectLiteralSites;
module.exports.normalizeIdGroups = normalizeIdGroups;
module.exports.disambiguateIdCollisions = disambiguateIdCollisions;
// Exported for the test suite (below-floor capture rules — battleproof guarantee).
module.exports.leadShowsModelFacingContext = leadShowsModelFacingContext;
module.exports.leadShowsDropContext = leadShowsDropContext;
module.exports.leadShowsExceptionContext = leadShowsExceptionContext;
module.exports.contentIsModelFacingShortPrompt =
  contentIsModelFacingShortPrompt;
module.exports.validateInput = validateInput;
module.exports.isBareToken = isBareToken;
module.exports.ADMIT_FLOOR = ADMIT_FLOOR;
module.exports.shouldCapture = shouldCapture;
module.exports.looksLikeEnglishProse = looksLikeEnglishProse;
module.exports.looksLikeErrorPhrase = looksLikeErrorPhrase;
module.exports.isHardExcluded = isHardExcluded;
// Exposed so a test can assert that no curated assignment claims a document that
// merely QUOTES a prompt — the failure mode that force-captured the changelog.
module.exports.lookupNewPromptAssignment = lookupNewPromptAssignment;
module.exports.setCcVersionForCacheLookups = setCcVersionForCacheLookups;
module.exports._setClassificationCacheForTests =
  _setClassificationCacheForTests;
// Test seam: fuzzy-carryover collision policy (same-id multi-site vs
// genuinely-ambiguous cross-id) is behavior worth locking down.
module.exports.mergeWithExisting = mergeWithExisting;
module.exports.fillSlotNames = fillSlotNames;
module.exports.adoptUpstreamIdentifierMap = adoptUpstreamIdentifierMap;
module.exports.alignedIdentifierMap = alignedIdentifierMap;
module.exports.classifyByCache = classifyByCache;
module.exports.rawCacheForms = rawCacheForms;
module.exports.cacheLookupForms = cacheLookupForms;
module.exports.sha1Hex = sha1Hex;
module.exports.normalizeBracketIndexes = normalizeBracketIndexes;
module.exports.withBracketAliases = withBracketAliases;
module.exports.backfillCacheAliases = backfillCacheAliases;
module.exports.serializeClassificationCache = serializeClassificationCache;
module.exports.templateKey = templateKey;
module.exports.sameVarPattern = sameVarPattern;
module.exports.IDENTICAL_SITE_FLOOR = IDENTICAL_SITE_FLOOR;
// Test seam: the slot-literal bypass and its naming pass. Both read
// data/slot-literal-allowlist.json, which is load-bearing for the ids it mints.
module.exports._setSlotLiteralsForTests = _setSlotLiteralsForTests;
module.exports.slotLiteralCandidates = slotLiteralCandidates;
module.exports.slotLiteralVerdict = slotLiteralVerdict;
module.exports.applySlotLiteralNames = applySlotLiteralNames;
module.exports.applyCacheNames = applyCacheNames;
module.exports.applySettingsDescriptionNames = applySettingsDescriptionNames;
module.exports.applyAssetNames = applyAssetNames;
module.exports.assetStem = assetStem;
module.exports.textAssetSegments = textAssetSegments;
module.exports.nestedRangeIndex = nestedRangeIndex;
module.exports.extractStringsFromAot = extractStringsFromAot;
