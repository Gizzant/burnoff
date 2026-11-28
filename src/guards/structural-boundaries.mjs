/**
 * @file src/guards/structural-boundaries.mjs
 * Pure structural boundary detector for >=128 KB bounded read clamping (BUG-16).
 * Zero Node built-ins; safe in any ESM runtime.
 */

export const UNSTRUCTURED_FALLBACK_LINE_THRESHOLD = 400;
export const UNSTRUCTURED_SPAN_SIZE = 150;
export const MIN_STRUCTURAL_BOUNDARIES = 3;

const MD_HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*$/;
const JS_TS_BOUNDARY_RE =
  /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|interface\s+([A-Za-z_$][\w$]*)|type\s+([A-Za-z_$][\w$]*)\s*=|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/;
const PY_BOUNDARY_RE = /^(?:async\s+)?def\s+([A-Za-z_]\w*)|^class\s+([A-Za-z_]\w*)/;
const GO_BOUNDARY_RE = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)/;
const RUST_BOUNDARY_RE = /^(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+([A-Za-z_]\w*)/;
const JSON_TOP_KEY_RE = /^ {0,2}"([^"\\]{1,120})"\s*:\s*[\[{]/;
const YAML_TOP_KEY_RE = /^([A-Za-z0-9_.-]{1,120})\s*:(?:\s|$)/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Matches a structural boundary line (heading, symbol declaration, top-level JSON/YAML key).
 *
 * @param {string} line
 * @param {boolean} [isMarkdownLike=false]
 * @returns {string | null}
 */
export function matchStructuralBoundary(line, isMarkdownLike = false) {
  const raw = typeof line === 'string' ? line : String(line || '');
  if (!raw || !raw.trim()) return null;

  if (isMarkdownLike) {
    const md = raw.trimEnd().match(MD_HEADING_RE);
    if (md) return `${md[1]} ${md[2].trim()}`.slice(0, 120);
  }

  const trimmedRight = raw.trimEnd();

  if (!/^\s/.test(raw)) {
    const js = trimmedRight.match(JS_TS_BOUNDARY_RE);
    if (js) {
      const name = js[1] || js[2] || js[3] || js[4] || js[5];
      return name ? `sym:${name}` : trimmedRight.slice(0, 80);
    }
    const py = trimmedRight.match(PY_BOUNDARY_RE);
    if (py) {
      const name = py[1] || py[2];
      return name ? `sym:${name}` : trimmedRight.slice(0, 80);
    }
    const go = trimmedRight.match(GO_BOUNDARY_RE);
    if (go) return `func:${go[1]}`;
    const rs = trimmedRight.match(RUST_BOUNDARY_RE);
    if (rs) return `rs:${rs[1]}`;
  }

  const jsonKey = trimmedRight.match(JSON_TOP_KEY_RE);
  if (jsonKey) {
    return `json:${jsonKey[1]}`;
  }

  if (!raw.startsWith('#') && !raw.startsWith('-')) {
    const yamlKey = trimmedRight.match(YAML_TOP_KEY_RE);
    if (yamlKey) {
      return `yaml:${yamlKey[1]}`;
    }
  }

  return null;
}

/**
 * Scans lines for structural boundaries while ignoring lines inside fenced code blocks.
 *
 * @param {string[]} [lines=[]]
 * @param {{ filePath?: string }} [options={}]
 * @returns {{ boundaries: Array<{ lineNum: number, label: string }>, totalLines: number, usedFallback: boolean }}
 */
export function detectStructuralBoundaries(lines = [], { filePath = '' } = {}) {
  const list = Array.isArray(lines) ? lines : [];
  const isMarkdownLike = /\.(?:md|mdx|markdown)$/i.test(String(filePath || ''));
  const boundaries = [];

  let activeFenceChar = '';
  let activeFenceLen = 0;

  for (let i = 0; i < list.length; i += 1) {
    const line = String(list[i] ?? '');
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const markerChar = marker[0];
      const rest = fenceMatch[2] || '';
      if (!activeFenceChar) {
        activeFenceChar = markerChar;
        activeFenceLen = marker.length;
        continue;
      }
      if (markerChar === activeFenceChar && marker.length >= activeFenceLen && /^\s*$/.test(rest)) {
        activeFenceChar = '';
        activeFenceLen = 0;
        continue;
      }
    }

    if (activeFenceChar) continue;

    const label = matchStructuralBoundary(line, isMarkdownLike);
    if (label) {
      boundaries.push({ lineNum: i + 1, label });
    }
  }

  const totalLines = list.length;
  const usedFallback =
    boundaries.length < MIN_STRUCTURAL_BOUNDARIES && totalLines > UNSTRUCTURED_FALLBACK_LINE_THRESHOLD;

  return { boundaries, totalLines, usedFallback };
}

/**
 * Selects a clamp end line within `[minLimit, maxLimit]` snapped cleanly before a structural boundary,
 * or falling back to a fixed 150-line span for large unstructured files (>400 lines, <3 boundaries).
 *
 * @param {string[]} [lines=[]]
 * @param {{ filePath?: string, maxLimit?: number, minLimit?: number }} [options={}]
 * @returns {{ endLine: number, snapped: boolean, usedFallback: boolean, boundaryCount: number }}
 */
export function chooseStructuralClampEndLine(
  lines = [],
  { filePath = '', maxLimit = 250, minLimit = 15 } = {}
) {
  const list = Array.isArray(lines) ? lines : [];
  const floorMin = Math.max(1, Number(minLimit) || 15);
  const rawMax = Math.max(1, Math.min(Number(maxLimit) || 250, list.length || Number(maxLimit) || 250));
  const effectiveMax = Math.max(Math.min(floorMin, rawMax), rawMax);

  const { boundaries, usedFallback } = detectStructuralBoundaries(list, { filePath });

  if (usedFallback) {
    const endLine = Math.max(Math.min(floorMin, effectiveMax), Math.min(effectiveMax, UNSTRUCTURED_SPAN_SIZE));
    return {
      endLine,
      snapped: true,
      usedFallback: true,
      boundaryCount: boundaries.length
    };
  }

  if (boundaries.length >= 1) {
    let candidateBoundary = null;
    for (let i = boundaries.length - 1; i >= 0; i -= 1) {
      const b = boundaries[i];
      if (b.lineNum > floorMin && b.lineNum <= effectiveMax + 1) {
        candidateBoundary = b;
        break;
      }
    }
    if (candidateBoundary) {
      const endLine = candidateBoundary.lineNum - 1;
      return {
        endLine,
        snapped: endLine !== effectiveMax,
        usedFallback: false,
        boundaryCount: boundaries.length
      };
    }
  }

  return {
    endLine: effectiveMax,
    snapped: false,
    usedFallback: false,
    boundaryCount: boundaries.length
  };
}
