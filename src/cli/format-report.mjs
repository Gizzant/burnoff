/**
 * @file src/cli/format-report.mjs
 * Generates a value-stripped transcript format-drift report (`burnoff doctor --format-report`).
 * Reports only unknown entry types, unknown field names, and JS value type shapes — never values or paths.
 */

import { getHomeDir } from '../config/paths.mjs';
import { discoverClaudeCodeSessions, parseTranscriptIncremental } from '../storage/jsonl-parser.mjs';
import { discoverAntigravityTranscripts, parseAntigravityTranscript } from '../storage/antigravity-parser.mjs';
import { mergeParseCoverage } from '../storage/parse-coverage.mjs';

/**
 * Scans up to `limit` local transcripts read-only and returns a value-stripped format-drift report.
 * @param {{ cwd?: string, homeDir?: string | null, limit?: number }} [options]
 */
export function buildDoctorFormatReport(options = {}) {
  const homeDir = options.homeDir || getHomeDir();
  const limit = Math.max(1, Number(options.limit ?? 10));
  const coverages = [];

  const claudeFiles = discoverClaudeCodeSessions(homeDir, { cwd: options.cwd }).slice(0, limit);
  for (const meta of claudeFiles) {
    const parsed = parseTranscriptIncremental(meta.filePath, { homeDir: options.homeDir, readOnly: true });
    if (parsed?.parseCoverage) coverages.push(parsed.parseCoverage);
  }

  const agFiles = discoverAntigravityTranscripts({ homeDir, cwd: options.cwd }).slice(0, limit);
  for (const meta of agFiles) {
    const parsed = parseAntigravityTranscript(meta.filePath, { sessionId: meta.sessionId });
    if (parsed?.parseCoverage) coverages.push(parsed.parseCoverage);
  }

  const aggregate = mergeParseCoverage(coverages);
  return {
    ok: true,
    format: 'burnoff-format-report/v1',
    generatedAt: new Date().toISOString(),
    filesScanned: coverages.length,
    privacy: {
      valuesStripped: true,
      pathsStripped: true,
      promptsIncluded: false
    },
    ...aggregate
  };
}

/**
 * Formats a `buildDoctorFormatReport()` payload for terminal output / GitHub issue paste.
 */
export function formatDoctorFormatReportText(report = {}) {
  const lines = [
    `Burnoff Format-Drift Report (${report.filesScanned ?? 0} transcript(s) scanned; values & paths stripped)`,
    `  Lines Parsed  : ${report.recognizedLines ?? 0}/${report.totalLines ?? 0} recognized (${report.unrecognizedPct ?? 0}% unrecognized)`,
    `  Cost Reliable : ${report.unreliableCost ? 'NO (>1% unrecognized lines)' : 'yes'}`
  ];
  for (const [client, info] of Object.entries(report.byClient || {})) {
    const ver = info.clientVersion ? ` v${info.clientVersion}` : '';
    lines.push(
      `  Client [${client}${ver}]: ${info.recognizedLines}/${info.totalLines} recognized (${info.unrecognizedPct}% unrecognized)`
    );
  }
  const unknownTypes = Object.entries(report.unknownTypes || {});
  if (unknownTypes.length > 0) {
    lines.push(`  Unknown Types : ${unknownTypes.map(([t, n]) => `${t}(${n})`).join(', ')}`);
  }
  const unknownFields = Object.entries(report.unknownFields || {});
  if (unknownFields.length > 0) {
    lines.push('  Unknown Fields (name: shapes):');
    for (const [field, shapes] of unknownFields.slice(0, 30)) {
      lines.push(`    - ${field}: ${Array.isArray(shapes) ? shapes.join(' | ') : String(shapes)}`);
    }
  } else {
    lines.push('  Unknown Fields: none');
  }
  return lines.join('\n') + '\n';
}
