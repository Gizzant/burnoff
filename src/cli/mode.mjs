/**
 * @file src/cli/mode.mjs
 * CLI handler for `burnoff mode [off|coach|auto|status] [--clear] [--client ...] [--json]`.
 */

import path from 'node:path';
import { normalizeModeValue, resolveEffectiveMode } from '../config/mode.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import {
  clearWorkspaceModeOverrideAtomicSync,
  readWorkspaceControlState,
  resolveSnoozeTargetClients,
  setWorkspaceModeOverrideAtomicSync
} from '../guards/snooze.mjs';

function handleModeClear(targetClients, storeOptsFor, flags, io) {
  const results = targetClients.map((client) => ({
    client,
    ...clearWorkspaceModeOverrideAtomicSync(storeOptsFor(client))
  }));
  const clearedAny = results.some((r) => r.cleared);
  const payload = { ok: true, cleared: clearedAny, clients: targetClients, results };
  if (flags.json) {
    io.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else {
    io.stdout.write(
      clearedAny
        ? `Burnoff mode override cleared (${targetClients.join(', ')}).\n`
        : 'No active Burnoff mode override.\n'
    );
  }
  return 0;
}

function handleModeStatus(cwd, targetClients, storeOptsFor, env, flags, io) {
  const policy = loadBurnoffPolicy(cwd);
  const states = targetClients.map((client) => ({
    client,
    ...readWorkspaceControlState({}, storeOptsFor(client))
  }));
  const selected = states.find((s) => s.modeOverride !== null) || states[0];
  const resolved = resolveEffectiveMode({ policy, snoozeDoc: selected?.doc || null, env });
  const payload = {
    ok: true,
    mode: resolved.mode,
    source: resolved.source,
    invalid: resolved.invalid,
    clients: targetClients,
    overrides: states.map((s) => ({ client: s.client, path: s.path, modeOverride: s.modeOverride }))
  };
  if (flags.json) {
    io.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else {
    io.stdout.write(`Burnoff mode: ${resolved.mode} (source: ${resolved.source})\n`);
    for (const inv of resolved.invalid) {
      io.stdout.write(`  warning: ignored invalid mode "${inv.value}" from ${inv.source}\n`);
    }
  }
  return 0;
}

/**
 * Executes `burnoff mode [off|coach|auto|status] [--clear]`.
 * @param {string[]} positionals
 * @param {Record<string, any>} flags
 * @param {{ stdout: { write: (s: string) => any }, stderr: { write: (s: string) => any } }} io
 */
export function runModeCommand(positionals = [], flags = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const cwd = path.resolve(flags.cwd || process.cwd());
  const homeDir = flags.home || undefined;
  const env = flags.env || process.env;
  const targetClients = resolveSnoozeTargetClients(typeof flags.client === 'string' ? flags.client : 'auto', {
    cwd,
    homeDir
  });
  const storeOptsFor = (client) => ({ cwd, homeDir, client });
  const rawArg = String(positionals[1] ?? '')
    .trim()
    .toLowerCase();

  if (flags.clear || rawArg === 'clear') {
    return handleModeClear(targetClients, storeOptsFor, flags, io);
  }
  if (!rawArg || rawArg === 'status') {
    return handleModeStatus(cwd, targetClients, storeOptsFor, env, flags, io);
  }

  const norm = normalizeModeValue(rawArg);
  if (!norm.valid || !norm.value) {
    io.stderr.write(`Invalid mode "${positionals[1]}". Expected off, coach, auto, or status.\n`);
    return 1;
  }

  const results = targetClients.map((client) => ({
    client,
    ...setWorkspaceModeOverrideAtomicSync({ mode: norm.value }, storeOptsFor(client))
  }));
  const envNorm = normalizeModeValue(env?.BURNOFF_MODE);
  const envNote = envNorm.valid ? `BURNOFF_MODE=${envNorm.value} currently overrides workspace mode.` : null;
  const payload = {
    ok: true,
    mode: norm.value,
    source: 'workspace_override',
    clients: targetClients,
    results,
    envNote
  };
  if (flags.json) {
    io.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else {
    io.stdout.write(`Burnoff mode set to ${norm.value} (${targetClients.join(', ')}).\n`);
    if (envNote) io.stdout.write(`  note: ${envNote}\n`);
  }
  return 0;
}

export default {
  runModeCommand
};
