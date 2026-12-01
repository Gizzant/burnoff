import fs from 'node:fs';
import path from 'node:path';
import { suppressSqliteExperimentalWarning } from '../config/paths.mjs';
import { atomicWriteFileSync } from './atomic-io.mjs';
import { withFileLockSync } from './file-lock.mjs';

const BURNOFF_OWNED_DB_DIR_RE = /(?:^|[\\/])(?:\.burnoff|\.claude)(?:[\\/]|$)/i;

let probedModule = undefined;

function extractFtsTokens(rawQuery = '') {
  const cleaned = String(rawQuery || '')
    .replace(/\bNEAR\s*\([^)]*\)/gi, ' ')
    .replace(/[A-Za-z0-9_]+\s*:/g, ' ')
    .replace(/['"*()]/g, ' ')
    .trim();
  if (!cleaned) return { mode: 'EMPTY', include: [], exclude: [] };

  if (/\s+NOT\s+/i.test(cleaned)) {
    const [incPart, ...excParts] = cleaned.split(/\s+NOT\s+/i);
    const include = incPart.split(/\s+(?:AND\s+|OR\s+)?/i).map((t) => t.trim().toLowerCase()).filter(Boolean);
    const exclude = excParts.join(' ').split(/\s+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
    return { mode: 'AND', include, exclude };
  }
  if (/\s+OR\s+/i.test(cleaned)) {
    const include = cleaned.split(/\s+OR\s+|\s+/i).map((t) => t.trim().toLowerCase()).filter((t) => t && t !== 'or' && t !== 'and');
    return { mode: 'OR', include, exclude: [] };
  }
  const include = cleaned.split(/\s+AND\s+|\s+/i).map((t) => t.trim().toLowerCase()).filter((t) => t && t !== 'and');
  return { mode: 'AND', include, exclude: [] };
}

function evaluateFtsMatch(haystack = '', rawQuery = '') {
  const text = String(haystack || '').toLowerCase();
  const { mode, include, exclude } = extractFtsTokens(rawQuery);
  if (mode === 'EMPTY' || include.length === 0) return 0;
  for (const ex of exclude) {
    if (text.includes(ex)) return 0;
  }
  if (mode === 'OR') {
    return include.some((tok) => text.includes(tok)) ? 1 : 0;
  }
  return include.every((tok) => text.includes(tok)) ? 1 : 0;
}

function evaluateFtsBm25(haystack = '', rawQuery = '') {
  const text = String(haystack || '').toLowerCase();
  const { include } = extractFtsTokens(rawQuery);
  if (include.length === 0) return 0.0;
  let score = 0;
  for (const tok of include) {
    let idx = 0;
    while ((idx = text.indexOf(tok, idx)) !== -1) {
      score += 1;
      idx += tok.length;
    }
  }
  return score > 0 ? -score : 0.0;
}

function evaluateFtsSnippet(haystack = '', rawQuery = '', openTag = '[', closeTag = ']', ellipsis = '...', maxTokens = 16) {
  const rawStr = String(haystack || '');
  const { include } = extractFtsTokens(rawQuery);
  const segments = rawStr.includes('\x1f') ? rawStr.split('\x1f') : [rawStr];
  let chosenSegment = segments[segments.length - 1] || '';
  if (include.length > 0) {
    for (const seg of segments) {
      const lowerSeg = seg.toLowerCase();
      if (include.some((tok) => lowerSeg.includes(tok))) {
        chosenSegment = seg;
        break;
      }
    }
  }
  if (!chosenSegment || include.length === 0) return chosenSegment.slice(0, 120);
  let out = chosenSegment;
  for (const tok of include) {
    const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(${escaped})`, 'gi');
    if (re.test(out)) {
      out = out.replace(re, `${openTag}$1${closeTag}`);
    }
  }
  const words = out.split(/\s+/);
  const limit = Math.max(4, Number(maxTokens) || 16);
  if (words.length > limit) {
    let matchWordIdx = 0;
    const lowerInclude = include.map((t) => t.toLowerCase());
    for (let i = 0; i < words.length; i++) {
      const wLower = words[i].toLowerCase();
      if (lowerInclude.some((tok) => wLower.includes(tok))) {
        matchWordIdx = i;
        break;
      }
    }
    const startIdx = Math.max(0, Math.min(words.length - limit, matchWordIdx - Math.floor(limit / 3)));
    const endIdx = startIdx + limit;
    const prefix = startIdx > 0 ? ellipsis : '';
    const suffix = endIdx < words.length ? ellipsis : '';
    return `${prefix}${words.slice(startIdx, endIdx).join(' ')}${suffix}`;
  }
  return out;
}

function createFts5PolyfillClass(RawDatabaseSync) {
  const Fts5PolyfillDatabaseSync = class DatabaseSync extends RawDatabaseSync {
    constructor(...args) {
      super(...args);
      this._activeFtsQuery = '';
      this._ftsColsCache = new Map();
      try {
        if (typeof this.function === 'function') {
          this.function('__burnoff_fts_match', (haystack, q) => {
            this._activeFtsQuery = String(q ?? '');
            return evaluateFtsMatch(haystack, q);
          });
          this.function('__burnoff_fts_bm25', (haystack) => {
            return evaluateFtsBm25(haystack, this._activeFtsQuery);
          });
          this.function('__burnoff_fts_snippet', (haystack, openTag, closeTag, ellipsis, maxTok) => {
            return evaluateFtsSnippet(haystack, this._activeFtsQuery, openTag, closeTag, ellipsis, maxTok);
          });
        }
      } catch {
        // ignore: custom SQL functions unsupported in this sqlite build
      }
    }

    _getTableColumns(tableName) {
      if (this._ftsColsCache.has(tableName)) return this._ftsColsCache.get(tableName);
      try {
        const rows = super.prepare(`PRAGMA table_info(${tableName})`).all();
        const cols = rows.map((r) => r.name).filter(Boolean);
        if (cols.length > 0) {
          this._ftsColsCache.set(tableName, cols);
          return cols;
        }
      } catch {
        // ignore: table_info failed
      }
      return [];
    }

    _buildConcatExpr(tableName) {
      const cols = this._getTableColumns(tableName);
      if (cols.length === 0) return '\'\'';
      return `(${cols.map((c) => `COALESCE(CAST(${tableName}.${c} AS TEXT), '')`).join(" || char(31) || ")})`;
    }

    exec(sql) {
      let rewritten = String(sql || '');
      rewritten = rewritten.replace(
        /INSERT\s+INTO\s+([A-Za-z0-9_]+)\s*\(\s*\1\s*\)\s*VALUES\s*\(\s*'optimize'\s*\)\s*;?/gi,
        ''
      );
      rewritten = rewritten.replace(
        /CREATE\s+VIRTUAL\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)\s+USING\s+fts5\s*\(([\s\S]*?)\)/gi,
        (_, ifNotExists = '', tableName, rawCols) => {
          const cols = rawCols
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part && !part.includes('='))
            .map((part) => part.replace(/\bUNINDEXED\b/gi, '').trim().split(/\s+/)[0])
            .filter(Boolean);
          this._ftsColsCache.set(tableName, cols);
          const colDefs = cols.map((c) => `${c} TEXT`).join(', ');
          return `CREATE TABLE ${ifNotExists}${tableName} (/* fts5 */ ${colDefs})`;
        }
      );
      if (!rewritten.trim()) return;
      return super.exec(rewritten);
    }

    prepare(sql) {
      let rewritten = String(sql || '');
      const hasFtsSyntax = /\bMATCH\s+\?|\bbm25\s*\(|\bsnippet\s*\(/i.test(rewritten);
      if (hasFtsSyntax) {
        rewritten = rewritten.replace(
          /snippet\s*\(\s*([A-Za-z0-9_]+)\s*,\s*(-?\d+)\s*,\s*('[^']*')\s*,\s*('[^']*')\s*,\s*('[^']*')\s*,\s*(\d+)\s*\)/gi,
          (_, tbl, colIdxStr, openTag, closeTag, ellipsis, maxTok) => {
            const colIdx = Number(colIdxStr);
            const cols = this._getTableColumns(tbl);
            const targetExpr = (colIdx >= 0 && cols[colIdx])
              ? `COALESCE(CAST(${tbl}.${cols[colIdx]} AS TEXT), '')`
              : this._buildConcatExpr(tbl);
            return `__burnoff_fts_snippet(${targetExpr}, ${openTag}, ${closeTag}, ${ellipsis}, ${maxTok})`;
          }
        );
        rewritten = rewritten.replace(
          /bm25\s*\(\s*([A-Za-z0-9_]+)\s*\)/gi,
          (_, tbl) => `__burnoff_fts_bm25(${this._buildConcatExpr(tbl)})`
        );
        rewritten = rewritten.replace(
          /([A-Za-z0-9_]+)\s+MATCH\s+\?/gi,
          (_, tbl) => `__burnoff_fts_match(${this._buildConcatExpr(tbl)}, ?)`
        );
      }

      const stmt = super.prepare(rewritten);
      if (!hasFtsSyntax) return stmt;

      const self = this;
      const origAll = stmt.all.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      stmt.all = (...args) => {
        if (args.length > 0) self._activeFtsQuery = String(args[0] ?? '');
        return origAll(...args);
      };
      stmt.get = (...args) => {
        if (args.length > 0) self._activeFtsQuery = String(args[0] ?? '');
        return origGet(...args);
      };
      return stmt;
    }
  };
  Object.defineProperty(Fts5PolyfillDatabaseSync, 'name', { value: 'DatabaseSync' });
  return Fts5PolyfillDatabaseSync;
}

function ensureFts5CapableModule(mod) {
  if (!mod || typeof mod.DatabaseSync !== 'function') return mod;
  const RawDb = mod.DatabaseSync;
  let hasNativeFts5 = false;
  if (typeof process === 'undefined' || process.env?.BURNOFF_FORCE_FTS5_POLYFILL !== '1') {
    try {
      const mem = new RawDb(':memory:');
      mem.exec('CREATE VIRTUAL TABLE __fts5_probe USING fts5(c);');
      mem.close();
      hasNativeFts5 = true;
    } catch {
      hasNativeFts5 = false;
    }
  }
  if (hasNativeFts5) return mod;
  return {
    ...mod,
    DatabaseSync: createFts5PolyfillClass(RawDb)
  };
}

export function probeSqliteBuiltin({ forceFallback = false, getBuiltinModuleOverride = null } = {}) {
  if (
    forceFallback ||
    (typeof process !== 'undefined' && process.env?.BURNOFF_FORCE_NO_SQLITE === '1')
  ) {
    return null;
  }
  if (probedModule !== undefined && !getBuiltinModuleOverride) return probedModule;

  suppressSqliteExperimentalWarning();

  const getBuiltin = getBuiltinModuleOverride ||
    (typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function'
      ? process.getBuiltinModule.bind(process)
      : null);

  if (!getBuiltin) {
    if (!getBuiltinModuleOverride) probedModule = null;
    return null;
  }

  try {
    const rawMod = getBuiltin('node:sqlite');
    if (rawMod && typeof rawMod.DatabaseSync === 'function') {
      const mod = getBuiltinModuleOverride ? rawMod : ensureFts5CapableModule(rawMod);
      if (!getBuiltinModuleOverride) probedModule = mod;
      return mod;
    }
  } catch {
    // ignore: fail-open when node:sqlite unavailable
  }

  if (!getBuiltinModuleOverride) probedModule = null;
  return null;
}

export function getDatabaseSyncClass(options = {}) {
  const mod = probeSqliteBuiltin(options);
  return mod?.DatabaseSync || null;
}

/**
 * Enforces owner-only POSIX permissions (`0700` dir, `0600` DB & WAL/SHM sidecars).
 * No-op on Windows or in-memory/URI databases; never alters permissions outside Burnoff/Claude dirs.
 */
export function enforceOwnerOnlyDbPermissions(filePath = '') {
  if (process.platform === 'win32') return;
  if (!filePath || filePath === ':memory:' || String(filePath).startsWith('file:')) return;
  try {
    const resolved = path.resolve(filePath);
    const parentDir = path.dirname(resolved);
    if (BURNOFF_OWNED_DB_DIR_RE.test(parentDir) && fs.existsSync(parentDir)) {
      fs.chmodSync(parentDir, 0o700);
    }
    for (const candidate of [resolved, `${resolved}-wal`, `${resolved}-shm`]) {
      if (fs.existsSync(candidate)) {
        fs.chmodSync(candidate, 0o600);
      }
    }
  } catch {
    // ignore: chmod may fail on virtual filesystems
  }
}

export function resolveFallbackDbPath(dbPath = '') {
  if (!dbPath || dbPath === ':memory:' || String(dbPath).startsWith('file:')) {
    return dbPath;
  }
  const resolved = path.resolve(dbPath);
  const base = path.basename(resolved);
  if (base.toLowerCase() === 'tool_logs_fts5.db') {
    return path.join(path.dirname(resolved), 'tool_logs_fallback.json');
  }
  if (/\.(?:db|sqlite3?)$/i.test(base)) {
    return path.join(path.dirname(resolved), base.replace(/\.(?:db|sqlite3?)$/i, '_fallback.json'));
  }
  return resolved;
}

function parseSqlValueTokens(valuesList = '') {
  const tokens = [];
  let cur = '';
  let inSingle = false;
  const str = String(valuesList || '');
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inSingle) {
      cur += ch;
      if (ch === '\'') {
        if (str[i + 1] === '\'') {
          cur += str[++i];
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === '\'') {
      inSingle = true;
      cur += ch;
    } else if (ch === ',') {
      tokens.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() || tokens.length > 0) {
    tokens.push(cur.trim());
  }
  return tokens;
}

/**
 * Pure-JS JSON fallback database adapter for Node 20 LTS runtimes (where built-in `node:sqlite`
 * is absent) or when `BURNOFF_FORCE_NO_SQLITE=1` is set.
 */
export class JsonlFallbackDatabaseSync {
  constructor(dbPath = ':memory:', options = {}) {
    this.dbPath = dbPath;
    this.readOnly = Boolean(options.readOnly || options.readonly);
    this.isMemory = !dbPath || dbPath === ':memory:' || String(dbPath).startsWith('file:');
    this.storagePath = this.isMemory ? dbPath : resolveFallbackDbPath(dbPath);
    this.tables = {};
    this._load();
  }

  _load() {
    if (this.isMemory) return;
    const candidatePath = fs.existsSync(this.storagePath)
      ? this.storagePath
      : (this.dbPath !== this.storagePath && fs.existsSync(this.dbPath) ? this.dbPath : null);
    if (!candidatePath) return;
    try {
      const raw = fs.readFileSync(candidatePath, 'utf8').trim();
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.tables === 'object') {
          this.tables = parsed.tables;
        }
      }
    } catch {
      // ignore: binary SQLite file or unreadable file falls back to empty view
    }
  }

  _flushUnlocked() {
    if (this.isMemory || this.readOnly) return;
    fs.mkdirSync(path.dirname(this.storagePath), { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({ fallbackFormat: 'json-v1', tables: this.tables });
    atomicWriteFileSync(this.storagePath, payload, { encoding: 'utf8', mode: 0o600 });
    enforceOwnerOnlyDbPermissions(this.storagePath);
  }

  _flush() {
    if (this.isMemory || this.readOnly) return;
    try {
      withFileLockSync(
        this.storagePath,
        (lockCtx) => {
          lockCtx?.refreshLock?.();
          this._flushUnlocked();
        },
        { onTimeout: 'throw' }
      );
    } catch {
      // ignore: best-effort persistence in fallback mode
    }
  }

  _mutateLocked(mutatorFn) {
    if (this.isMemory || this.readOnly) {
      return mutatorFn();
    }
    let result;
    withFileLockSync(
      this.storagePath,
      (lockCtx) => {
        lockCtx?.refreshLock?.();
        this._load();
        result = mutatorFn();
        this._flushUnlocked();
      },
      { onTimeout: 'throw' }
    );
    return result;
  }

  exec(sql = '') {
    const createMatches = [
      ...String(sql || '').matchAll(
        /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/gi
      )
    ];
    if (createMatches.length === 0) return;
    this._mutateLocked(() => {
      for (const m of createMatches) {
        const tbl = m[1];
        if (tbl && !Array.isArray(this.tables[tbl])) {
          this.tables[tbl] = [];
        }
      }
    });
  }

  prepare(sql = '') {
    const self = this;
    const normSql = String(sql || '').replace(/\s+/g, ' ').trim();

    return {
      run(...args) {
        if (self.readOnly) {
          throw new Error('attempt to write a readonly database');
        }
        const insMatch = normSql.match(
          /^INSERT\s+(?:OR\s+REPLACE\s+)?INTO\s+([A-Za-z0-9_]+)\s*(?:\(([^)]+)\))?\s*VALUES\s*\(([^)]+)\)/i
        );
        if (insMatch) {
          const table = insMatch[1];
          const cols = insMatch[2]
            ? insMatch[2].split(',').map((c) => c.trim())
            : ['session_id', 'turn_id', 'command', 'exit_code', 'raw_output', 'created_at'];
          const valueTokens = parseSqlValueTokens(insMatch[3]);
          const row = {};
          let valArgIdx = 0;
          cols.forEach((c, idx) => {
            const tok = valueTokens[idx];
            if (tok === undefined || tok === '?') {
              row[c] = args[valArgIdx++] ?? null;
            } else if (tok.startsWith('\'') && tok.endsWith('\'') && tok.length >= 2) {
              row[c] = tok.slice(1, -1).replace(/''/g, '\'');
            } else if (/^null$/i.test(tok)) {
              row[c] = null;
            } else if (/^-?\d+(?:\.\d+)?$/.test(tok)) {
              row[c] = Number(tok);
            } else {
              row[c] = tok;
            }
          });
          const pkCol = cols[0];
          const isReplace = /OR\s+REPLACE/i.test(normSql);
          return self._mutateLocked(() => {
            if (!Array.isArray(self.tables[table])) self.tables[table] = [];
            if (isReplace && pkCol) {
              self.tables[table] = self.tables[table].filter((r) => r[pkCol] !== row[pkCol]);
            }
            self.tables[table].push(row);
            return { changes: 1, lastInsertRowid: self.tables[table].length };
          });
        }

        const delMatch = normSql.match(
          /^DELETE\s+FROM\s+([A-Za-z0-9_]+)(?:\s+WHERE\s+([A-Za-z0-9_]+)\s*(=|!=|<|<=|>|>=)\s*\?)?/i
        );
        if (delMatch) {
          const table = delMatch[1];
          const whereCol = delMatch[2];
          const op = delMatch[3] || '=';
          const rhs = args[0];
          return self._mutateLocked(() => {
            if (!Array.isArray(self.tables[table])) {
              return { changes: 0 };
            }
            const before = self.tables[table].length;
            self.tables[table] = whereCol
              ? self.tables[table].filter((r) => {
                  const lhs = r[whereCol];
                  if (op === '=') return lhs !== rhs;
                  if (op === '!=') return lhs === rhs;
                  const a = lhs ?? '';
                  const b = rhs ?? '';
                  if (op === '<') return !(a < b);
                  if (op === '<=') return !(a <= b);
                  if (op === '>') return !(a > b);
                  if (op === '>=') return !(a >= b);
                  return lhs !== rhs;
                })
              : [];
            return { changes: before - self.tables[table].length };
          });
        }

        self._flush();
        return { changes: 1 };
      },

      get(...args) {
        if (/^PRAGMA\s+journal_mode/i.test(normSql)) return { journal_mode: 'wal' };
        if (/^PRAGMA\s+wal_checkpoint/i.test(normSql)) return { busy: 0, log: 0, checkpointed: 0 };
        const rows = this.all(...args);
        return rows[0] ?? undefined;
      },

      all(...args) {
        if (/^PRAGMA\s+journal_mode/i.test(normSql)) return [{ journal_mode: 'wal' }];
        if (/^PRAGMA\s+wal_checkpoint/i.test(normSql)) return [{ busy: 0, log: 0, checkpointed: 0 }];
        const fromMatch = normSql.match(/\bFROM\s+([A-Za-z0-9_]+)/i);
        if (!fromMatch) return [];
        const table = fromMatch[1];
        const sourceRows = Array.isArray(self.tables[table]) ? [...self.tables[table]] : [];

        let filtered = sourceRows;
        let argIdx = 0;

        if (/\bWHERE\b/i.test(normSql)) {
          const eqMatches = [...normSql.matchAll(/\b([A-Za-z0-9_]+)\s*=\s*(?:\?|'((?:[^']|'')*)')/g)];
          for (const m of eqMatches) {
            const col = m[1];
            const val = m[2] !== undefined ? m[2].replace(/''/g, '\'') : args[argIdx++];
            filtered = filtered.filter((r) => String(r[col] ?? '') === String(val ?? ''));
          }
          if (/\bMATCH\s+\?/i.test(normSql)) {
            const matchVal = String(args[argIdx++] || '');
            const terms = matchVal
              .replace(/\b(OR|AND)\b/gi, ' ')
              .replace(/[^A-Za-z0-9_.\s-]/g, ' ')
              .toLowerCase()
              .split(/\s+/)
              .filter(Boolean);
            if (terms.length > 0) {
              filtered = filtered.filter((r) => {
                const hay = Object.values(r).join(' ').toLowerCase();
                return terms.some((t) => hay.includes(t));
              });
            }
          }
        }

        const countMatch = normSql.match(/^SELECT\s+count\(\*\)(?:\s+as\s+([A-Za-z0-9_]+))?/i);
        if (countMatch) {
          const alias = countMatch[1] || 'count';
          const totalBytes = filtered.reduce(
            (sum, r) => sum + Buffer.byteLength(String(r.raw_output || r.rawOutput || ''), 'utf8'),
            0
          );
          return [{ count: filtered.length, [alias]: filtered.length, totalBytes }];
        }

        if (/\bLIMIT\s+\?/i.test(normSql) && argIdx < args.length) {
          const lim = Math.max(1, Number(args[argIdx++]) || 10);
          filtered = filtered.slice(0, lim);
        }

        return filtered.map((r) => ({
          ...r,
          ...(r.session_id !== undefined && r.sessionId === undefined ? { sessionId: r.session_id } : {}),
          ...(r.turn_id !== undefined && r.turnId === undefined ? { turnId: r.turn_id } : {}),
          ...(r.exit_code !== undefined && r.exitCode === undefined ? { exitCode: r.exit_code } : {}),
          ...(r.raw_output !== undefined && r.rawOutput === undefined ? { rawOutput: r.raw_output } : {}),
          ...(r.created_at !== undefined && r.createdAt === undefined ? { createdAt: r.created_at } : {}),
          rank: r.rank ?? 0.0
        }));
      }
    };
  }

  close() {
    this._flush();
  }
}

export function resolveDatabaseSync(overrideCtor = null) {
  if (overrideCtor) return overrideCtor;
  const Ctor = getDatabaseSyncClass();
  if (Ctor) return Ctor;
  return JsonlFallbackDatabaseSync;
}

/**
 * Opens a Burnoff-owned SQLite database with WAL + `busy_timeout = 3000`.
 * Falls back cleanly to `JsonlFallbackDatabaseSync` on Node 20 LTS when `node:sqlite` is absent.
 */
export function openBurnoffDb(dbPath, { readOnly = false, readonly = false, busyTimeoutMs = 3000, DatabaseSync = null } = {}) {
  if (!dbPath || typeof dbPath !== 'string') {
    throw new TypeError('openBurnoffDb requires a non-empty dbPath string');
  }
  const isMemory = dbPath === ':memory:' || dbPath.startsWith('file:');
  const resolvedPath = isMemory ? dbPath : path.resolve(dbPath);
  const isReadOnly = readOnly === true || readonly === true;

  const DbCtor = resolveDatabaseSync(DatabaseSync);
  const timeoutVal = Math.max(100, Number(busyTimeoutMs) || 3000);

  if (isReadOnly) {
    const db = new DbCtor(resolvedPath, { readOnly: true, readonly: true });
    try {
      if (typeof db.exec === 'function') {
        db.exec(`PRAGMA busy_timeout = ${timeoutVal};`);
      }
    } catch {
      // ignore: read-only handles on immutable files may reject pragma writes
    }
    return db;
  }

  if (!isMemory) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
  }
  const db = new DbCtor(resolvedPath);
  try {
    if (typeof db.exec === 'function') {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = ${timeoutVal};
      `);
    }
    if (!isMemory) {
      enforceOwnerOnlyDbPermissions(resolvedPath);
    }
    return db;
  } catch (err) {
    try {
      if (typeof db.close === 'function') db.close();
    } catch {
      // ignore: close cleanup failure
    }
    throw err;
  }
}

export default {
  probeSqliteBuiltin,
  getDatabaseSyncClass,
  resolveFallbackDbPath,
  JsonlFallbackDatabaseSync,
  resolveDatabaseSync,
  enforceOwnerOnlyDbPermissions,
  openBurnoffDb
};
