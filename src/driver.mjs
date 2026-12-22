import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleepAsync } from 'node:timers/promises';
import { SlipdexError } from './contracts.mjs';

const IS_BUN = typeof globalThis.Bun !== 'undefined';
let SqliteCtor;

if (IS_BUN) {
  const mod = await import('bun:sqlite');
  SqliteCtor = mod.Database;
} else {
  const mod = await import('node:sqlite');
  SqliteCtor = mod.DatabaseSync;
}

const WAL_RESET_BUGGY_VERSIONS = new Set(['3.50.3', '3.50.4']);
const busyWait = new Int32Array(new SharedArrayBuffer(4));

export function isSqliteBusyError(error) {
  // Node exposes the numeric SQLite code; Bun exposes the symbolic (possibly extended) code.
  return /^SQLITE_BUSY(?:_|$)/.test(error?.code ?? '') ||
    (Number.isInteger(error?.errcode) && (error.errcode & 0xff) === 5);
}

function* busyRetryDelays({ maxRetries = 6, baseDelayMs = 25, maxDelayMs = 600 } = {}) {
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    yield Math.floor(cap * (0.5 + Math.random() / 2));
  }
}

export function withBusyRetrySync(fn, opts) {
  const delays = busyRetryDelays(opts);
  for (;;) {
    try {
      return fn();
    } catch (error) {
      if (!isSqliteBusyError(error)) throw error;
      const delay = delays.next();
      if (delay.done) throw error;
      Atomics.wait(busyWait, 0, 0, delay.value);
    }
  }
}

export const withBusyRetry = withBusyRetrySync;

export async function withBusyRetryAsync(fn, opts) {
  const delays = busyRetryDelays(opts);
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!isSqliteBusyError(error)) throw error;
      const delay = delays.next();
      if (delay.done) throw error;
      await sleepAsync(delay.value);
    }
  }
}

function sanitizeBusyTimeout(raw) {
  const num = Math.trunc(Number(raw));
  if (!Number.isFinite(num) || num < 100) return 5000;
  return Math.min(60000, num);
}

function wrapStatement(stmt) {
  return {
    get(...params) {
      return stmt.get(...params);
    },
    all(...params) {
      return stmt.all(...params);
    },
    run(...params) {
      const res = stmt.run(...params);
      if (!res || typeof res !== 'object') {
        return { changes: 0, lastInsertRowid: 0 };
      }
      return {
        changes: Number(res.changes ?? 0),
        lastInsertRowid: Number(res.lastInsertRowid ?? 0),
      };
    },
  };
}

/**
 * Open a SQLite database using bun:sqlite (on Bun) or node:sqlite (on Node >=22.5).
 * When readOnly is true, fails closed if missing and performs zero filesystem or WAL writes.
 *
 * @param {string} filePath
 * @param {{ readOnly?: boolean, busyTimeoutMs?: number }} [opts]
 */
export function openSqlite(filePath, { readOnly = false, busyTimeoutMs = 5000 } = {}) {
  const isMemory = filePath === ':memory:';
  const resolvedPath = isMemory ? ':memory:' : path.resolve(String(filePath));
  const timeoutMs = sanitizeBusyTimeout(busyTimeoutMs);

  if (readOnly) {
    if (!isMemory && !fs.existsSync(resolvedPath)) {
      throw new SlipdexError('DB_NOT_FOUND', `Database file does not exist: ${resolvedPath}`, {
        status: 404,
        exitCode: 1,
      });
    }
  } else if (!isMemory) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
  }

  let rawDb;
  try {
    if (IS_BUN) {
      rawDb = readOnly
        ? new SqliteCtor(resolvedPath, { readonly: true, create: false })
        : new SqliteCtor(resolvedPath, { create: true });
    } else {
      rawDb = new SqliteCtor(resolvedPath, {
        readOnly: Boolean(readOnly),
        timeout: timeoutMs,
      });
    }
  } catch (err) {
    throw new SlipdexError('DB_OPEN_FAILED', `Failed to open SQLite database: ${err.message}`, {
      status: 500,
      exitCode: 1,
    });
  }

  let versionRow;
  try {
    rawDb.exec(`PRAGMA busy_timeout = ${timeoutMs};`);
    if (!readOnly) {
      withBusyRetrySync(() => rawDb.exec('PRAGMA journal_mode = WAL;'));
      withBusyRetrySync(() => rawDb.exec('PRAGMA synchronous = NORMAL;'));
      rawDb.exec('PRAGMA foreign_keys = ON;');
    }
    versionRow = rawDb.prepare('SELECT sqlite_version() AS version').get();
  } catch (error) {
    rawDb.close();
    throw error;
  }
  const sqliteVersion = String(versionRow?.version || '0.0.0');
  const isWalResetBuggy = WAL_RESET_BUGGY_VERSIONS.has(sqliteVersion);

  let closed = false;
  let txDepth = 0;

  function runSqlBatch(sql) {
    if (closed) {
      throw new SlipdexError('DB_CLOSED', 'Cannot execute SQL on closed database handle', { status: 500 });
    }
    return rawDb.exec(sql);
  }

  return {
    filePath: resolvedPath,
    readOnly: Boolean(readOnly),
    engine: IS_BUN ? 'bun:sqlite' : 'node:sqlite',
    sqliteVersion,
    isWalResetBuggy,
    get _txDepth() {
      return txDepth;
    },
    set _txDepth(val) {
      txDepth = val;
    },
    exec: runSqlBatch,
    prepare(sql) {
      if (closed) {
        throw new SlipdexError('DB_CLOSED', 'Cannot prepare SQL on closed database handle', { status: 500 });
      }
      const stmt = IS_BUN ? rawDb.query(sql) : rawDb.prepare(sql);
      return wrapStatement(stmt);
    },
    close() {
      if (closed) return;
      closed = true;
      rawDb.close();
    },
  };
}

function tryRollbackTx(db, nested, spName) {
  try {
    if (nested) {
      db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
    } else {
      db.exec('ROLLBACK;');
    }
    return true;
  } catch (rollbackErr) {
    return rollbackErr == null;
  }
}

function tryUnlinkTempFile(filePath) {
  if (!fs.existsSync(filePath)) return false;
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (unlinkErr) {
    return unlinkErr == null;
  }
}

/**
 * Execute fn inside a serialized BEGIN IMMEDIATE transaction (or nested SAVEPOINT).
 *
 * @template T
 * @param {ReturnType<typeof openSqlite>} db
 * @param {(db: ReturnType<typeof openSqlite>) => T} fn
 * @returns {T}
 */
export function withImmediateTx(db, fn) {
  if (db.readOnly) {
    throw new SlipdexError('READ_ONLY_DB', 'Cannot execute write transaction on a read-only database', {
      status: 403,
      exitCode: 1,
    });
  }
  const nested = db._txDepth > 0;
  const spName = nested ? `sp_slipdex_${db._txDepth}` : null;

  if (nested) {
    db.exec(`SAVEPOINT ${spName};`);
  } else {
    withBusyRetrySync(() => db.exec('BEGIN IMMEDIATE;'));
  }
  db._txDepth += 1;

  try {
    const result = fn(db);
    if (nested) {
      db.exec(`RELEASE SAVEPOINT ${spName};`);
    } else {
      db.exec('COMMIT;');
    }
    return result;
  } catch (err) {
    tryRollbackTx(db, nested, spName);
    throw err;
  } finally {
    db._txDepth = Math.max(0, db._txDepth - 1);
  }
}

/**
 * Open a transaction that stays open across several calls. Everything that runs on this connection until
 * then, including withImmediateTx, becomes part of it.
 */
export function holdImmediateTx(db) {
  withBusyRetrySync(() => db.exec('BEGIN IMMEDIATE;'));
  db._txDepth += 1;
  const release = () => { db._txDepth = Math.max(0, db._txDepth - 1); };
  return {
    commit() {
      db.exec('COMMIT;');
      release();
    },
    rollback() {
      tryRollbackTx(db, false, null);
      release();
    },
  };
}

/**
 * Atomically snapshot sourceDbPath (including committed WAL frames) into destDbPath via VACUUM INTO.
 * Never mutates sourceDbPath and never issues wal_checkpoint(TRUNCATE|RESTART).
 *
 * @param {string} sourceDbPath
 * @param {string} destDbPath
 * @returns {{ destDbPath: string, bytes: number, sqliteVersion: string }}
 */
export function onlineBackup(sourceDbPath, destDbPath) {
  const absSource = path.resolve(String(sourceDbPath));
  const absDest = path.resolve(String(destDbPath));

  if (!fs.existsSync(absSource)) {
    throw new SlipdexError('DB_NOT_FOUND', `Backup source database not found: ${absSource}`, {
      status: 404,
      exitCode: 1,
    });
  }
  if (absSource.toLowerCase() === absDest.toLowerCase()) {
    throw new SlipdexError('INVALID_BACKUP_TARGET', 'Backup destination must differ from source database path', {
      status: 422,
      exitCode: 2,
    });
  }

  fs.mkdirSync(path.dirname(absDest), { recursive: true, mode: 0o700 });
  const tmpDest = `${absDest}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;

  const srcDb = openSqlite(absSource, { readOnly: true });
  try {
    withBusyRetrySync(() => {
      try {
        srcDb.prepare('VACUUM INTO ?').run(tmpDest);
      } catch (error) {
        if (isSqliteBusyError(error)) tryUnlinkTempFile(tmpDest);
        throw error;
      }
    });
    try {
      fs.linkSync(tmpDest, absDest);
    } catch (linkErr) {
      if (linkErr && linkErr.code === 'EEXIST') {
        throw new SlipdexError('BACKUP_CONFLICT', `Backup destination already exists: ${absDest}`, {
          status: 409,
          exitCode: 1,
        });
      }
      throw linkErr;
    } finally {
      tryUnlinkTempFile(tmpDest);
    }
    const bytes = fs.statSync(absDest).size;
    return {
      destDbPath: absDest,
      bytes,
      sqliteVersion: srcDb.sqliteVersion,
    };
  } catch (err) {
    tryUnlinkTempFile(tmpDest);
    if (err instanceof SlipdexError) throw err;
    throw new SlipdexError('BACKUP_FAILED', `Online backup failed: ${err.message}`, {
      status: 500,
      exitCode: 1,
    });
  } finally {
    srcDb.close();
  }
}
