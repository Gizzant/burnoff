import fs from 'node:fs';
import path from 'node:path';
import { suppressSqliteExperimentalWarning } from '../config/paths.mjs';
import { noteSuppressed } from './diagnostics.mjs';

const BURNOFF_OWNED_DB_DIR_RE = /(?:^|[\\/])(?:\.burnoff|\.claude)(?:[\\/]|$)/i;

let probedModule = undefined;

export function probeSqliteBuiltin({ forceFallback = false, getBuiltinModuleOverride = null } = {}) {
  if (forceFallback || (typeof process !== 'undefined' && process.env?.BURNOFF_FORCE_NO_SQLITE === '1')) {
    return null;
  }
  if (probedModule !== undefined && !getBuiltinModuleOverride) return probedModule;

  suppressSqliteExperimentalWarning();

  const getBuiltin =
    getBuiltinModuleOverride ||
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
      if (!getBuiltinModuleOverride) probedModule = rawMod;
      return rawMod;
    }
  } catch (err) {
    noteSuppressed('sqlite-client:probeBuiltin', err);
  }

  if (!getBuiltinModuleOverride) probedModule = null;
  return null;
}

export function getDatabaseSyncClass(options = {}) {
  const mod = probeSqliteBuiltin(options);
  return mod?.DatabaseSync || null;
}

export function isSqliteUnavailable(db) {
  return Boolean(db && typeof db === 'object' && db.unavailable === true);
}

/**
 * Checks whether a legacy `json-v1` fallback file (`tool_logs_fallback.json`) exists on disk
 * next to `dbPath` so callers can surface a one-time notice without deleting user data.
 */
export function detectLegacyFallbackDb(dbPath = '') {
  if (!dbPath || dbPath === ':memory:' || String(dbPath).startsWith('file:')) {
    return { exists: false, path: null };
  }
  const resolved = path.resolve(dbPath);
  const base = path.basename(resolved);
  const candidate =
    base.toLowerCase() === 'tool_logs_fts5.db'
      ? path.join(path.dirname(resolved), 'tool_logs_fallback.json')
      : path.join(path.dirname(resolved), base.replace(/\.(?:db|sqlite3?)$/i, '_fallback.json'));
  return {
    exists: candidate !== resolved && fs.existsSync(candidate),
    path: candidate
  };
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
  } catch (err) {
    noteSuppressed('sqlite-client:enforcePermissions', err);
  }
}

export function resolveDatabaseSync(overrideCtor = null) {
  if (overrideCtor) return overrideCtor;
  return getDatabaseSyncClass();
}

/**
 * Opens a Burnoff-owned SQLite database with WAL + `busy_timeout = 3000`.
 * Returns `{ unavailable: true, reason: 'sqlite_unavailable', minNodeVersion: '22.13.0' }`
 * when built-in `node:sqlite` is unavailable (e.g. Node < 22.13).
 */
export function openBurnoffDb(
  dbPath,
  { readOnly = false, readonly = false, busyTimeoutMs = 3000, DatabaseSync = null } = {}
) {
  if (!dbPath || typeof dbPath !== 'string') {
    throw new TypeError('openBurnoffDb requires a non-empty dbPath string');
  }
  const DbCtor = resolveDatabaseSync(DatabaseSync);
  if (!DbCtor) {
    return { unavailable: true, reason: 'sqlite_unavailable', minNodeVersion: '22.13.0' };
  }

  const isMemory = dbPath === ':memory:' || dbPath.startsWith('file:');
  const resolvedPath = isMemory ? dbPath : path.resolve(dbPath);
  const isReadOnly = readOnly === true || readonly === true;
  const timeoutVal = Math.max(100, Number(busyTimeoutMs) || 3000);

  if (isReadOnly) {
    const db = new DbCtor(resolvedPath, { readOnly: true, readonly: true });
    try {
      if (typeof db.exec === 'function') {
        db.exec(`PRAGMA busy_timeout = ${timeoutVal};`);
      }
    } catch (err) {
      noteSuppressed('sqlite-client:readOnlyPragma', err);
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
    } catch (closeErr) {
      noteSuppressed('sqlite-client:closeOnInitError', closeErr);
    }
    throw err;
  }
}

export default {
  probeSqliteBuiltin,
  getDatabaseSyncClass,
  isSqliteUnavailable,
  detectLegacyFallbackDb,
  resolveDatabaseSync,
  enforceOwnerOnlyDbPermissions,
  openBurnoffDb
};
