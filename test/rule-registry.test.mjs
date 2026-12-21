/**
 * @file test/rule-registry.test.mjs
 * Validates RULE_LIST / RULE_REGISTRY metadata, PRE_TOOL_RULES dispatch contracts,
 * markdown rendering, and verdict precedence ordering.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  RULE_LIST,
  RULE_REGISTRY,
  formatRuleRegistryMarkdownTable,
  isRegisteredRuleId
} from '../src/config/rule-registry.mjs';
import {
  PRE_TOOL_RULES,
  PRE_TOOL_STAGE_ORDER,
  runPreToolRules,
  selectHighestPrecedenceVerdict
} from '../src/guards/rules/index.mjs';

function makeMinimalRuleContext(overrides = {}) {
  const state = { advisoryNotice: null, det20SnoozedOrPaused: false, sightseeingMode: false };
  return {
    event: {},
    options: {},
    canonical: {},
    policy: { guards: {} },
    guardsCfg: {},
    priorSnap: null,
    tIn: {},
    toolName: 'Read',
    sessionId: 'test-rule-registry',
    baseCwd: process.cwd(),
    cwdOptions: {},
    shouldPersistState: false,
    canRecordLedger: false,
    rawPath: '',
    command: '',
    modelId: 'claude-sonnet-5-5',
    explicitEventModel: '',
    explicitEffort: '',
    effortTier: '',
    lastUserInput: '',
    guardMode: 'guard',
    ownerId: 'test-owner',
    isSubagent: false,
    promptTok: 0,
    strictScopeLockDeny: false,
    state,
    finalize: (res) => res,
    evaluateAskWithSnooze: (verdict) => ({
      snoozed: false,
      response: { exitCode: 0, stdout: JSON.stringify(verdict), stderr: '', verdict }
    }),
    appendAdvisory(existing, nextVerdict) {
      if (!nextVerdict) return existing;
      if (!existing) return nextVerdict;
      return {
        ...existing,
        additionalContext: [
          existing.additionalContext || existing.reason,
          nextVerdict.additionalContext || nextVerdict.reason
        ]
          .filter(Boolean)
          .join('\n'),
        reason: [existing.reason, nextVerdict.reason].filter(Boolean).join('\n')
      };
    },
    ...overrides
  };
}

describe('Rule registry & PreToolUse dispatch contracts', () => {
  it('keeps RULE_LIST and RULE_REGISTRY 1:1 with unique IDs and without owners field', () => {
    const listIds = RULE_LIST.map((entry) => entry.id);
    const uniqueListIds = new Set(listIds);
    const mapIds = Object.keys(RULE_REGISTRY);

    assert.equal(uniqueListIds.size, RULE_LIST.length, 'RULE_LIST must have unique IDs');
    assert.deepEqual(listIds, mapIds, 'RULE_LIST and RULE_REGISTRY must share identical ordered IDs');

    for (const entry of RULE_LIST) {
      assert.equal('owners' in entry, false, `Rule ${entry.id} must not carry removed owners field`);
    }
  });

  it('registers every PreToolUse rule with valid stage, shape, unique id, and registry entry', () => {
    const validStages = new Set(PRE_TOOL_STAGE_ORDER);
    const seen = new Set();

    for (const rule of PRE_TOOL_RULES) {
      assert.equal(typeof rule.id, 'string');
      assert.ok(!seen.has(rule.id), `Duplicate PRE_TOOL_RULES id: ${rule.id}`);
      seen.add(rule.id);

      assert.equal(rule.hook, 'PreToolUse');
      assert.ok(validStages.has(rule.stage), `Invalid stage "${rule.stage}" on ${rule.id}`);
      assert.ok(rule.tools !== undefined, `Missing tools filter on ${rule.id}`);
      assert.equal(typeof rule.evaluate, 'function', `Missing evaluate() on ${rule.id}`);
      assert.equal(isRegisteredRuleId(rule.id), true, `Rule ${rule.id} missing from RULE_REGISTRY`);
    }
  });

  it('renders every registered rule ID in formatRuleRegistryMarkdownTable()', () => {
    const md = formatRuleRegistryMarkdownTable();
    assert.ok(md.startsWith('| ID | Domain | Category | Severity | Action | Summary |'));
    for (const entry of RULE_LIST) {
      assert.ok(md.includes(`| ${entry.id} |`), `Markdown table missing rule ${entry.id}`);
    }
  });

  it('dispatches custom dummy advisory and terminal deny rules via runPreToolRules()', () => {
    const advisoryDummy = {
      id: 'DUMMY-ADV',
      hook: 'PreToolUse',
      stage: 'hard_safety',
      tools: ['Read'],
      evaluate: () => ({
        action: 'advisory',
        verdict: { detectorId: 'DUMMY-ADV', triggered: true, decision: 'allow', reason: '[Dummy advisory]' }
      })
    };
    const advCtx = makeMinimalRuleContext({ toolName: 'Read' });
    const advRes = runPreToolRules(advCtx, { rules: [...PRE_TOOL_RULES, advisoryDummy] });
    assert.equal(advRes, null);
    assert.equal(advCtx.state.advisoryNotice?.detectorId, 'DUMMY-ADV');

    const denyDummy = {
      id: 'DUMMY-DENY',
      hook: 'PreToolUse',
      stage: 'hard_safety',
      tools: ['Bash'],
      evaluate: () => ({
        action: 'deny',
        verdict: { detectorId: 'DUMMY-DENY', triggered: true, decision: 'deny', reason: '[Dummy deny]' }
      })
    };
    const denyCtx = makeMinimalRuleContext({ toolName: 'Bash' });
    const denyRes = runPreToolRules(denyCtx, { rules: [...PRE_TOOL_RULES, denyDummy] });
    assert.equal(denyRes?.exitCode, 2);
    assert.equal(denyRes?.verdict?.detectorId, 'DUMMY-DENY');
  });

  it('honors verdict precedence deny > ask > clamp > advisory in selectHighestPrecedenceVerdict()', () => {
    const adv = { detectorId: 'R1', triggered: true, decision: 'allow', action: 'advisory' };
    const clamp = { detectorId: 'R2', triggered: true, decision: 'clamp', action: 'clamp' };
    const ask = { detectorId: 'R3', triggered: true, decision: 'ask', action: 'ask' };
    const deny = { detectorId: 'R4', triggered: true, decision: 'deny', action: 'deny' };

    assert.equal(selectHighestPrecedenceVerdict([adv, clamp])?.detectorId, 'R2');
    assert.equal(selectHighestPrecedenceVerdict([clamp, ask, adv])?.detectorId, 'R3');
    assert.equal(selectHighestPrecedenceVerdict([adv, ask, deny, clamp])?.detectorId, 'R4');
    assert.equal(selectHighestPrecedenceVerdict([null, { triggered: false, decision: 'deny' }]), null);
  });

  it('maintains 1:1 parity between the 20 registered rule IDs and implementations in src/', () => {
    assert.equal(RULE_LIST.length, 20, `Expected 20 registered rules, got ${RULE_LIST.length}`);

    const collectMjs = (dir) => {
      const files = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) files.push(...collectMjs(full));
        else if (ent.name.endsWith('.mjs')) files.push(full);
      }
      return files;
    };

    const implCorpus = collectMjs(path.resolve('src'))
      .filter((f) => !f.endsWith(`${path.sep}rule-registry.mjs`))
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');

    for (const rule of RULE_LIST) {
      assert.ok(implCorpus.includes(rule.id), `Registered rule ${rule.id} has no implementation reference in src/`);
    }
    for (const preRule of PRE_TOOL_RULES) {
      assert.ok(RULE_REGISTRY[preRule.id], `PRE_TOOL_RULES entry ${preRule.id} missing from RULE_REGISTRY`);
    }
  });
});
