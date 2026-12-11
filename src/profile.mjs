import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SlipdexError,
  VALID_PROFILE_FIELDS,
  findSecretFingerprints,
  resolveDataPaths,
} from './contracts.mjs';
import {
  decryptAead,
  derivePassphraseKey,
  encryptAead,
  zeroBuffer,
} from './crypto.mjs';
import { refreshHooklessIdentityLine } from './packs.mjs';

const IS_BUN = Boolean(globalThis.Bun);
const sqliteMod = IS_BUN ? await import('bun:sqlite') : await import('node:sqlite');

const PROFILE_CHECK_PLAINTEXT = 'slipdex-profile-key-check-v1';
const PROFILE_CHECK_AAD = Buffer.from('slipdex-profile-meta-v1', 'utf8');
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_FIELD_SET = new Set(VALID_PROFILE_FIELDS);

const PROFILE_DDL = `
CREATE TABLE IF NOT EXISTS profile_settings (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  card_enabled INTEGER NOT NULL DEFAULT 0 CHECK (card_enabled IN (0,1)),
  updated_at   INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS profile_fields (
  field             TEXT PRIMARY KEY NOT NULL CHECK (field IN
    ('name','role','routine','focus','email','age','timezone','location','handles','languages','hardware')),
  value_ciphertext  BLOB,
  shared_json       TEXT CHECK (shared_json IS NULL OR json_valid(shared_json)),
  share_with_agents INTEGER NOT NULL DEFAULT 0 CHECK (share_with_agents IN (0,1)),
  version           INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at        INTEGER NOT NULL,
  CHECK ((share_with_agents = 1) = (shared_json IS NOT NULL))
) STRICT;

CREATE TABLE IF NOT EXISTS profile_candidates (
  candidate_id        TEXT PRIMARY KEY NOT NULL,
  field               TEXT NOT NULL,
  proposed_json       TEXT NOT NULL CHECK (json_valid(proposed_json)),
  proposed_ciphertext BLOB,
  source_session_id   TEXT,
  source_harness      TEXT,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at          INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS profile_crypto_meta (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  mode            TEXT NOT NULL CHECK (mode IN ('local-key','passphrase')),
  kdf_params_json TEXT NOT NULL CHECK (json_valid(kdf_params_json)),
  key_check       BLOB NOT NULL,
  updated_at      INTEGER NOT NULL
) STRICT;
`;

function openSqliteHandle(filePath, { readOnly = false } = {}) {
  if (readOnly) {
    if (!fs.existsSync(filePath)) return null;
    if (IS_BUN) {
      const db = new sqliteMod.Database(filePath, { readonly: true, create: false });
      db.exec('PRAGMA busy_timeout = 5000;');
      return db;
    }
    return new sqliteMod.DatabaseSync(filePath, { readOnly: true, timeout: 5000 });
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const db = IS_BUN
    ? new sqliteMod.Database(filePath, { create: true })
    : new sqliteMod.DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  return db;
}

function withImmediateTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch (rbErr) {
      if (err && typeof err === 'object') {
        err.rollbackCause = rbErr;
      }
      throw err;
    }
    throw err;
  }
}

function shredFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const stat = fs.statSync(filePath);
  const size = Math.max(stat.size, 32);
  const zeroes = Buffer.alloc(size, 0);
  const noise = crypto.randomBytes(size);
  try {
    fs.writeFileSync(filePath, noise, { mode: 0o600 });
    fs.writeFileSync(filePath, zeroes, { mode: 0o600 });
  } finally {
    zeroBuffer(noise);
    fs.unlinkSync(filePath);
  }
}

function safeJsonParse(raw, fallback = null) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function fieldAad(field) {
  return Buffer.from(`slipdex-profile-field-v1:${field}`, 'utf8');
}

function candidateAad(candidateId, field) {
  return Buffer.from(`slipdex-profile-cand-v1:${candidateId}:${field}`, 'utf8');
}

function ensureExclusive32ByteKeyFile(filePath, missingCode, corruptCode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(filePath)) {
    const generated = crypto.randomBytes(32);
    try {
      fs.writeFileSync(filePath, generated, { mode: 0o600, flag: 'wx' });
      return generated;
    } catch (err) {
      zeroBuffer(generated);
      if (!err || err.code !== 'EEXIST') throw err;
    }
  }
  if (!fs.existsSync(filePath)) {
    throw new SlipdexError(missingCode, 'Profile key file is missing', { status: 401 });
  }
  const key = fs.readFileSync(filePath);
  if (key.byteLength !== 32) {
    zeroBuffer(key);
    throw new SlipdexError(corruptCode, 'Profile key file has invalid length', { status: 500 });
  }
  return key;
}

function assertHumanActor(actor, action) {
  if (actor !== 'human') {
    throw new SlipdexError('FORBIDDEN_ACTOR', `Only human actors may ${action}`, {
      status: 403,
      exitCode: 1,
    });
  }
}

function assertBoundedString(value, field, maxLen = 160) {
  if (typeof value !== 'string') {
    throw new SlipdexError('INVALID_PROFILE_VALUE', `${field} must be a string`, { status: 422, exitCode: 2 });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new SlipdexError(
      'INVALID_PROFILE_VALUE',
      `${field} must be a non-empty printable string (<= ${maxLen} chars)`,
      { status: 422, exitCode: 2 }
    );
  }
  return trimmed;
}

function isValidIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function assertPlainObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SlipdexError('INVALID_PROFILE_VALUE', `${field} must be a plain object`, { status: 422, exitCode: 2 });
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new SlipdexError('INVALID_PROFILE_VALUE', `${field} must be a plain JSON object`, { status: 422, exitCode: 2 });
  }
}

/**
 * Validate and normalize one of the 11 strict profile card fields.
 * @param {string} field
 * @param {any} value
 */
export function validateProfileFieldValue(field, value) {
  if (!VALID_FIELD_SET.has(field)) {
    throw new SlipdexError('INVALID_PROFILE_FIELD', `Unsupported profile field: "${field}"`, {
      status: 422,
      exitCode: 2,
    });
  }

  let normalized;
  switch (field) {
    case 'name':
    case 'location': {
      normalized = assertBoundedString(value, field, 160);
      break;
    }
    case 'role':
    case 'routine':
    case 'focus': {
      normalized = assertBoundedString(value, field, 320);
      break;
    }
    case 'email': {
      const cleaned = assertBoundedString(value, 'email', 160);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleaned)) {
        throw new SlipdexError('INVALID_PROFILE_VALUE', 'email must be a valid email address', {
          status: 422,
          exitCode: 2,
        });
      }
      normalized = cleaned;
      break;
    }
    case 'timezone': {
      const tz = assertBoundedString(value, 'timezone', 160);
      if (!/^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+){0,3}$/.test(tz)) {
        throw new SlipdexError('INVALID_PROFILE_VALUE', 'timezone must be a valid IANA or UTC identifier', {
          status: 422,
          exitCode: 2,
        });
      }
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
      } catch {
        throw new SlipdexError('INVALID_PROFILE_VALUE', `Unrecognized IANA timezone: "${tz}"`, {
          status: 422,
          exitCode: 2,
        });
      }
      normalized = tz;
      break;
    }
    case 'age': {
      assertPlainObject(value, 'age');
      const keys = Object.keys(value);
      for (const k of keys) {
        if (k !== 'value' && k !== 'asOf') {
          throw new SlipdexError('INVALID_PROFILE_VALUE', `Unexpected key "${k}" in age object`, {
            status: 422,
            exitCode: 2,
          });
        }
      }
      if (!Number.isInteger(value.value) || value.value < 0 || value.value > 150) {
        throw new SlipdexError('INVALID_PROFILE_VALUE', 'age.value must be an integer in [0, 150]', {
          status: 422,
          exitCode: 2,
        });
      }
      if (!isValidIsoDate(value.asOf)) {
        throw new SlipdexError('INVALID_PROFILE_VALUE', 'age.asOf must be a valid ISO YYYY-MM-DD date', {
          status: 422,
          exitCode: 2,
        });
      }
      normalized = { value: value.value, asOf: value.asOf };
      break;
    }
    case 'languages': {
      if (!Array.isArray(value) || value.length === 0 || value.length > 16) {
        throw new SlipdexError('INVALID_PROFILE_VALUE', 'languages must be a non-empty array (1..16 BCP-47 tags)', {
          status: 422,
          exitCode: 2,
        });
      }
      const seen = new Set();
      const list = [];
      for (const item of value) {
        const tag = assertBoundedString(item, 'languages[]', 35);
        if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(tag)) {
          throw new SlipdexError('INVALID_PROFILE_VALUE', `Invalid BCP-47 language tag: "${tag}"`, {
            status: 422,
            exitCode: 2,
          });
        }
        const canonical = tag.toLowerCase();
        if (!seen.has(canonical)) {
          seen.add(canonical);
          list.push(tag);
        }
      }
      normalized = list;
      break;
    }
    case 'handles': {
      assertPlainObject(value, 'handles');
      const entries = Object.entries(value);
      if (entries.length === 0 || entries.length > 24) {
        throw new SlipdexError('INVALID_PROFILE_VALUE', 'handles must contain 1..24 platform entries', {
          status: 422,
          exitCode: 2,
        });
      }
      const out = {};
      for (const [platformRaw, handleRaw] of entries) {
        if (FORBIDDEN_KEYS.has(platformRaw)) {
          throw new SlipdexError('INVALID_PROFILE_VALUE', `Disallowed key "${platformRaw}" in handles`, {
            status: 422,
            exitCode: 2,
          });
        }
        const platform = platformRaw.trim().toLowerCase();
        if (!/^[a-z0-9._-]{1,32}$/.test(platform)) {
          throw new SlipdexError('INVALID_PROFILE_VALUE', `Invalid handle platform key: "${platformRaw}"`, {
            status: 422,
            exitCode: 2,
          });
        }
        out[platform] = assertBoundedString(handleRaw, `handles.${platform}`, 160);
      }
      normalized = out;
      break;
    }
    case 'hardware': {
      assertPlainObject(value, 'hardware');
      const entries = Object.entries(value);
      if (entries.length === 0 || entries.length > 24) {
        throw new SlipdexError('INVALID_PROFILE_VALUE', 'hardware must contain 1..24 key/value entries', {
          status: 422,
          exitCode: 2,
        });
      }
      const out = {};
      for (const [k, v] of entries) {
        if (FORBIDDEN_KEYS.has(k) || !/^[A-Za-z0-9._-]{1,40}$/.test(k)) {
          throw new SlipdexError('INVALID_PROFILE_VALUE', `Invalid hardware key: "${k}"`, {
            status: 422,
            exitCode: 2,
          });
        }
        if (typeof v === 'string') {
          out[k] = assertBoundedString(v, `hardware.${k}`, 160);
        } else if (typeof v === 'number' && Number.isFinite(v)) {
          out[k] = v;
        } else if (typeof v === 'boolean') {
          out[k] = v;
        } else if (Array.isArray(v) && v.length <= 16) {
          out[k] = v.map((item, idx) => {
            if (typeof item === 'string') return assertBoundedString(item, `hardware.${k}[${idx}]`, 120);
            if (typeof item === 'number' && Number.isFinite(item)) return item;
            if (typeof item === 'boolean') return item;
            throw new SlipdexError('INVALID_PROFILE_VALUE', `hardware.${k}[${idx}] must be primitive`, {
              status: 422,
              exitCode: 2,
            });
          });
        } else {
          throw new SlipdexError('INVALID_PROFILE_VALUE', `hardware.${k} must be a string, finite number, boolean, or primitive array`, {
            status: 422,
            exitCode: 2,
          });
        }
      }
      normalized = out;
      break;
    }
    default:
      throw new SlipdexError('INVALID_PROFILE_FIELD', `Unsupported profile field: "${field}"`, {
        status: 422,
        exitCode: 2,
      });
  }

  const serialized = JSON.stringify(normalized);
  const secretHits = findSecretFingerprints(serialized);
  if (secretHits.length > 0) {
    throw new SlipdexError(
      'BRAIN_001_SECRET_BLOCKED',
      `Refused secret material in profile field "${field}" (${secretHits.map((h) => `${h.rule}:${h.sha256Prefix}`).join(', ')})`,
      { status: 422, exitCode: 1 }
    );
  }

  return normalized;
}

/**
 * Create the double-locked, encrypted Personal Identity Card controller.
 * @param {{ dataDir?: string, dbPath?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
export function createProfileStore(opts = {}) {
  const paths = resolveDataPaths(opts);
  const baseEnv = opts.env || process.env;
  const leaseManager = opts.leaseManager || null;
  const dbFilePath = path.join(paths.profileDir, 'personal-profile.db');
  const localKeyPath = path.join(paths.profileDir, '.profile.key');
  const candidateKeyPath = path.join(paths.profileDir, '.candidate.key');

  let rwDb = null;

  function isOtrActive(flags) {
    const rawEnv = String(baseEnv.SLIPDEX_OFF_THE_RECORD || '').trim().toLowerCase();
    if (rawEnv === '1' || rawEnv === 'true' || rawEnv === 'yes') return true;
    if (flags?.offTheRecord === true) return true;
    if (leaseManager && typeof leaseManager.isOffTheRecord === 'function') {
      return Boolean(leaseManager.isOffTheRecord(baseEnv, flags));
    }
    return false;
  }

  function assertProfileWritable(writeOpts) {
    if (isOtrActive(writeOpts)) {
      throw new SlipdexError(
        'OFF_THE_RECORD_ACTIVE',
        'Personal profile mutations are blocked while off-the-record mode is active',
        { status: 403, exitCode: 1 }
      );
    }
  }

  function initSchema(db) {
    const now = Date.now();
    const existingPf = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'profile_fields'")
      .get();
    if (existingPf && typeof existingPf.sql === 'string' && !existingPf.sql.includes("'routine'")) {
      withImmediateTx(db, () => {
        db.exec(`
          CREATE TABLE profile_fields_v2 (
            field             TEXT PRIMARY KEY NOT NULL CHECK (field IN
              ('name','role','routine','focus','email','age','timezone','location','handles','languages','hardware')),
            value_ciphertext  BLOB,
            shared_json       TEXT CHECK (shared_json IS NULL OR json_valid(shared_json)),
            share_with_agents INTEGER NOT NULL DEFAULT 0 CHECK (share_with_agents IN (0,1)),
            version           INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
            updated_at        INTEGER NOT NULL,
            CHECK ((share_with_agents = 1) = (shared_json IS NOT NULL))
          ) STRICT;
          INSERT INTO profile_fields_v2 (field, value_ciphertext, shared_json, share_with_agents, version, updated_at)
          SELECT field, value_ciphertext, shared_json, share_with_agents, version, updated_at FROM profile_fields;
          DROP TABLE profile_fields;
          ALTER TABLE profile_fields_v2 RENAME TO profile_fields;
        `);
      });
    }

    withImmediateTx(db, () => {
      db.exec(PROFILE_DDL);
      const cols = db.prepare('PRAGMA table_info(profile_candidates)').all();
      if (!cols.some((c) => c.name === 'proposed_ciphertext')) {
        db.exec('ALTER TABLE profile_candidates ADD COLUMN proposed_ciphertext BLOB');
      }
      db.prepare('INSERT OR IGNORE INTO profile_settings (id, card_enabled, updated_at) VALUES (1, 0, ?)').run(now);
      db.prepare(
        "UPDATE profile_candidates SET proposed_json = 'null', proposed_ciphertext = NULL WHERE status IN ('approved','rejected') AND (proposed_json <> 'null' OR proposed_ciphertext IS NOT NULL)"
      ).run();
      const legacyPending = db
        .prepare(
          "SELECT candidate_id, field, proposed_json FROM profile_candidates WHERE status = 'pending' AND proposed_ciphertext IS NULL AND proposed_json <> 'null'"
        )
        .all();
      if (legacyPending.length > 0) {
        const candKey = ensureExclusive32ByteKeyFile(candidateKeyPath, 'PROFILE_KEY_MISSING', 'PROFILE_KEY_CORRUPT');
        try {
          const upd = db.prepare(
            "UPDATE profile_candidates SET proposed_ciphertext = ?, proposed_json = 'null' WHERE candidate_id = ?"
          );
          for (const row of legacyPending) {
            const cipher = encryptAead(
              Buffer.from(String(row.proposed_json), 'utf8'),
              candKey,
              candidateAad(row.candidate_id, row.field)
            );
            upd.run(cipher, row.candidate_id);
          }
        } finally {
          zeroBuffer(candKey);
        }
      }
    });
  }

  function closeQuietly(handle) {
    try {
      handle?.close?.();
      return true;
    } catch {
      return false;
    }
  }

  function ensureWritableDb() {
    if (!rwDb) {
      const candidateDb = openSqliteHandle(dbFilePath, { readOnly: false });
      try {
        initSchema(candidateDb);
        rwDb = candidateDb;
      } catch (err) {
        closeQuietly(candidateDb);
        throw err;
      }
    }
    return rwDb;
  }

  function getCryptoMode() {
    const mode = withReadDb((db) => {
      try {
        return db.prepare('SELECT mode FROM profile_crypto_meta WHERE id = 1').get()?.mode || 'local-key';
      } catch {
        return 'local-key';
      }
    }, { skipUpgrade: true });
    return mode || 'local-key';
  }

  function needsCandidateUpgrade() {
    if (!fs.existsSync(dbFilePath)) return false;
    const ro = openSqliteHandle(dbFilePath, { readOnly: true });
    if (!ro) return false;
    try {
      const pfRow = ro
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'profile_fields'")
        .get();
      if (pfRow && typeof pfRow.sql === 'string' && !pfRow.sql.includes("'routine'")) {
        return true;
      }
      const cols = ro.prepare('PRAGMA table_info(profile_candidates)').all();
      if (cols.length === 0) return false;
      if (!cols.some((c) => c.name === 'proposed_ciphertext')) return true;
      const legacyRow = ro
        .prepare(
          "SELECT 1 FROM profile_candidates WHERE proposed_json <> 'null' OR (status IN ('approved','rejected') AND proposed_ciphertext IS NOT NULL) LIMIT 1"
        )
        .get();
      return Boolean(legacyRow);
    } catch {
      return false;
    } finally {
      ro.close();
    }
  }

  function withReadDb(fn, readOpts = {}) {
    const otr = isOtrActive(readOpts);
    if (!rwDb && !otr && !readOpts.skipUpgrade && needsCandidateUpgrade()) {
      ensureWritableDb();
    }
    if (!otr && rwDb) return fn(rwDb);
    const ro = openSqliteHandle(dbFilePath, { readOnly: true });
    if (!ro) return null;
    try {
      return fn(ro);
    } finally {
      ro.close();
    }
  }

  function ensureCryptoMeta(db) {
    let meta = db.prepare('SELECT mode, kdf_params_json, key_check FROM profile_crypto_meta WHERE id = 1').get();
    if (meta) return meta;

    const key = ensureExclusive32ByteKeyFile(localKeyPath, 'PROFILE_KEY_MISSING', 'PROFILE_KEY_CORRUPT');
    try {
      const keyCheck = encryptAead(Buffer.from(PROFILE_CHECK_PLAINTEXT, 'utf8'), key, PROFILE_CHECK_AAD);
      const kdfJson = JSON.stringify({ kdf: 'local-key', version: 1 });
      const now = Date.now();
      db.prepare(
        'INSERT OR IGNORE INTO profile_crypto_meta (id, mode, kdf_params_json, key_check, updated_at) VALUES (1, ?, ?, ?, ?)'
      ).run('local-key', kdfJson, keyCheck, now);
      meta = db.prepare('SELECT mode, kdf_params_json, key_check FROM profile_crypto_meta WHERE id = 1').get();
      return meta;
    } finally {
      zeroBuffer(key);
    }
  }

  function verifyKeyAgainstMeta(keyBuf, meta) {
    const checkBuf = decryptAead(Buffer.from(meta.key_check), keyBuf, PROFILE_CHECK_AAD);
    try {
      const expected = Buffer.from(PROFILE_CHECK_PLAINTEXT, 'utf8');
      if (checkBuf.byteLength !== expected.byteLength || !crypto.timingSafeEqual(checkBuf, expected)) {
        throw new SlipdexError('DECRYPT_FAILED', 'Profile key verification failed', { status: 401 });
      }
    } finally {
      zeroBuffer(checkBuf);
    }
  }

  function resolveActiveKey(db, passphrase, { createMetaIfMissing = true } = {}) {
    const meta = createMetaIfMissing
      ? ensureCryptoMeta(db)
      : db.prepare('SELECT mode, kdf_params_json, key_check FROM profile_crypto_meta WHERE id = 1').get();

    if (!meta) {
      return { mode: 'local-key', key: null };
    }

    if (meta.mode === 'local-key') {
      if (!fs.existsSync(localKeyPath)) {
        throw new SlipdexError('PROFILE_KEY_MISSING', 'Local profile encryption key is missing', { status: 401 });
      }
      const key = fs.readFileSync(localKeyPath);
      if (key.byteLength !== 32) {
        zeroBuffer(key);
        throw new SlipdexError('PROFILE_KEY_CORRUPT', 'Local profile encryption key has invalid length', { status: 500 });
      }
      try {
        verifyKeyAgainstMeta(key, meta);
      } catch (err) {
        zeroBuffer(key);
        throw err;
      }
      return { mode: 'local-key', key };
    }

    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      return { mode: 'passphrase', key: null };
    }

    let params;
    try {
      params = JSON.parse(meta.kdf_params_json);
    } catch {
      throw new SlipdexError('DECRYPT_FAILED', 'Corrupted profile KDF metadata', { status: 401 });
    }
    const { key } = derivePassphraseKey(passphrase, Buffer.from(params.saltHex, 'hex'), params);
    try {
      verifyKeyAgainstMeta(key, meta);
      return { mode: 'passphrase', key };
    } catch (err) {
      zeroBuffer(key);
      throw err;
    }
  }

  function decryptFieldRow(row, keyBuf) {
    if (!row || !row.value_ciphertext || !keyBuf) return null;
    const pt = decryptAead(Buffer.from(row.value_ciphertext), keyBuf, fieldAad(row.field));
    try {
      try {
        return JSON.parse(pt.toString('utf8'));
      } catch {
        // JSON.parse errors quote the offending input, so never surface or chain them:
        // that would leak decrypted profile plaintext into logs, CLI output, or HTTP problems.
        throw new SlipdexError('PROFILE_FIELD_CORRUPT', `Profile field "${row.field}" could not be decoded`, {
          status: 500,
        });
      }
    } finally {
      zeroBuffer(pt);
    }
  }

  function decryptCandidateRow(row) {
    if (!row) return undefined;
    if (row.proposed_ciphertext) {
      if (!fs.existsSync(candidateKeyPath)) return undefined;
      const candKey = fs.readFileSync(candidateKeyPath);
      if (candKey.byteLength !== 32) {
        zeroBuffer(candKey);
        return undefined;
      }
      try {
        const pt = decryptAead(
          Buffer.from(row.proposed_ciphertext),
          candKey,
          candidateAad(row.candidate_id, row.field)
        );
        try {
          return JSON.parse(pt.toString('utf8'));
        } finally {
          zeroBuffer(pt);
        }
      } catch {
        return undefined;
      } finally {
        zeroBuffer(candKey);
      }
    }
    return safeJsonParse(row.proposed_json, undefined);
  }

  function getAgentProjection(projOpts = {}) {
    const projected = withReadDb((db) => {
      let rows;
      try {
        rows = db
          .prepare(
            `SELECT f.field, f.shared_json
             FROM profile_fields f
             JOIN profile_settings s ON s.id = 1
             WHERE s.card_enabled = 1 AND f.share_with_agents = 1 AND f.shared_json IS NOT NULL
             ORDER BY f.field ASC`
          )
          .all();
      } catch {
        return null;
      }
      if (!rows || rows.length === 0) return null;

      const out = {};
      for (const row of rows) {
        if (!VALID_FIELD_SET.has(row.field)) continue;
        const parsed = safeJsonParse(row.shared_json, undefined);
        if (parsed !== undefined) {
          out[row.field] = parsed;
        }
      }
      return Object.keys(out).length > 0 ? out : null;
    }, projOpts);

    return projected ?? null;
  }

  function formatMarkdownProjection(projOpts = {}) {
    const proj = getAgentProjection(projOpts);
    if (!proj) return '';
    return `## Shared profile\n${JSON.stringify(proj)}`;
  }

  /**
   * Refresh the consented identity line in hookless client files. The profile change is
   * already committed, so failures do not throw; they come back as warnings that callers
   * attach to their result, so an incomplete revocation is never reported as plain success.
   * @returns {{ identitySyncWarnings?: string[] }}
   */
  function syncHooklessIdentityQuietly(options = {}) {
    let warnings;
    try {
      const { incomplete = [] } = refreshHooklessIdentityLine({
        dataDir: paths.dataRoot,
        env: baseEnv,
        offTheRecord: Boolean(options?.offTheRecord),
        sessionId: options?.sessionId,
      });
      warnings = incomplete.map(
        (file) => `Consented identity line not updated in ${file}: unmatched slipdex:packs markers. Fix or remove them.`
      );
    } catch (err) {
      warnings = [`Consented identity line sync failed (${err?.code || 'error'}); hookless client files may be stale.`];
    }
    return warnings.length > 0 ? { identitySyncWarnings: warnings } : {};
  }

  function setCardEnabled(enabled, options = {}) {
    const { actor = 'human' } = options || {};
    assertHumanActor(actor, 'toggle the personal identity card');
    assertProfileWritable(options);
    const db = ensureWritableDb();
    const flag = enabled ? 1 : 0;
    const now = Date.now();
    withImmediateTx(db, () => {
      db.prepare(
        'INSERT INTO profile_settings (id, card_enabled, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET card_enabled = excluded.card_enabled, updated_at = excluded.updated_at'
      ).run(flag, now);
    });
    return { cardEnabled: flag === 1, ...syncHooklessIdentityQuietly(options) };
  }

  function applyFieldWriteInTx(db, field, validated, { shareWithAgents, confirmShare = false, passphrase, actor = 'human' }) {
    const canonicalJson = JSON.stringify(validated);
    const resolved = resolveActiveKey(db, passphrase, { createMetaIfMissing: true });
    if (!resolved.key) {
      throw new SlipdexError('PROFILE_LOCKED', 'Passphrase required to update encrypted profile fields', {
        status: 401,
      });
    }

    try {
      const existing = db
        .prepare('SELECT field, value_ciphertext, shared_json, share_with_agents, version FROM profile_fields WHERE field = ?')
        .get(field);

      let valueChanged = true;
      if (existing) {
        const previousVal = decryptFieldRow(existing, resolved.key);
        valueChanged = JSON.stringify(previousVal) !== canonicalJson;
      }

      let nextShare = 0;
      if (!existing) {
        nextShare = shareWithAgents === true ? 1 : 0;
      } else if (valueChanged) {
        // Re-Consent Law: changing an existing field resets sharing unless human explicitly confirms in the same action
        if (confirmShare === true && actor === 'human' && shareWithAgents !== false) {
          nextShare = shareWithAgents === true || existing.share_with_agents === 1 ? 1 : 0;
        } else {
          nextShare = 0;
        }
      } else if (typeof shareWithAgents === 'boolean') {
        nextShare = shareWithAgents ? 1 : 0;
      } else {
        nextShare = existing.share_with_agents;
      }

      const ciphertext = encryptAead(Buffer.from(canonicalJson, 'utf8'), resolved.key, fieldAad(field));
      const sharedJson = nextShare === 1 ? canonicalJson : null;
      const nextVersion = existing ? existing.version + 1 : 1;
      const now = Date.now();

      if (existing) {
        db.prepare(
          'UPDATE profile_fields SET value_ciphertext = ?, shared_json = ?, share_with_agents = ?, version = ?, updated_at = ? WHERE field = ?'
        ).run(ciphertext, sharedJson, nextShare, nextVersion, now, field);
      } else {
        db.prepare(
          'INSERT INTO profile_fields (field, value_ciphertext, shared_json, share_with_agents, version, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(field, ciphertext, sharedJson, nextShare, nextVersion, now);
      }

      return {
        field,
        value: validated,
        shareWithAgents: nextShare === 1,
        version: nextVersion,
        updatedAt: now,
      };
    } finally {
      zeroBuffer(resolved.key);
    }
  }

  function setField(field, value, options = {}) {
    const { shareWithAgents, confirmShare = false, passphrase, actor = 'human' } = options || {};
    assertHumanActor(actor, 'edit profile fields');
    assertProfileWritable(options);
    const validated = validateProfileFieldValue(field, value);
    const db = ensureWritableDb();
    const out = withImmediateTx(db, () =>
      applyFieldWriteInTx(db, field, validated, { shareWithAgents, confirmShare, passphrase, actor })
    );
    return { ...out, ...syncHooklessIdentityQuietly(options) };
  }

  function setFieldShare(field, shareWithAgents, options = {}) {
    const { passphrase, expectedVersion, actor = 'human' } = options || {};
    assertHumanActor(actor, 'toggle profile field sharing');
    assertProfileWritable(options);
    if (!VALID_FIELD_SET.has(field)) {
      throw new SlipdexError('INVALID_PROFILE_FIELD', `Unsupported profile field: "${field}"`, {
        status: 422,
        exitCode: 2,
      });
    }

    const db = ensureWritableDb();
    const out = withImmediateTx(db, () => {
      const existing = db
        .prepare('SELECT field, value_ciphertext, shared_json, share_with_agents, version FROM profile_fields WHERE field = ?')
        .get(field);
      if (!existing) {
        throw new SlipdexError('PROFILE_FIELD_NOT_FOUND', `Profile field "${field}" has not been set yet`, {
          status: 404,
        });
      }
      if (expectedVersion !== undefined && Number(existing.version) !== Number(expectedVersion)) {
        throw new SlipdexError(
          'PROFILE_VERSION_CONFLICT',
          `Profile field "${field}" changed concurrently (expected v${expectedVersion}, found v${existing.version})`,
          { status: 409 }
        );
      }

      const nextShare = shareWithAgents ? 1 : 0;
      const now = Date.now();
      const nextVersion = existing.version + 1;

      if (nextShare === 0) {
        db.prepare(
          'UPDATE profile_fields SET share_with_agents = 0, shared_json = NULL, version = ?, updated_at = ? WHERE field = ? AND version = ?'
        ).run(nextVersion, now, field, existing.version);
        return { field, shareWithAgents: false, version: nextVersion, updatedAt: now };
      }

      const resolved = resolveActiveKey(db, passphrase, { createMetaIfMissing: true });
      if (!resolved.key) {
        throw new SlipdexError('PROFILE_LOCKED', 'Passphrase required to materialize encrypted field for sharing', {
          status: 401,
        });
      }

      try {
        const value = decryptFieldRow(existing, resolved.key);
        const validated = validateProfileFieldValue(field, value);
        const sharedJson = JSON.stringify(validated);
        db.prepare(
          'UPDATE profile_fields SET share_with_agents = 1, shared_json = ?, version = ?, updated_at = ? WHERE field = ? AND version = ?'
        ).run(sharedJson, nextVersion, now, field, existing.version);
        return { field, shareWithAgents: true, version: nextVersion, updatedAt: now };
      } finally {
        zeroBuffer(resolved.key);
      }
    });
    return { ...out, ...syncHooklessIdentityQuietly(options) };
  }

  function setProfilePassphrase(passphrase, options = {}) {
    const { currentPassphrase, actor = 'human' } = options || {};
    assertHumanActor(actor, 'change profile encryption passphrase');
    assertProfileWritable(options);
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new SlipdexError('INVALID_PASSPHRASE', 'New profile passphrase must be non-empty', {
        status: 422,
        exitCode: 2,
      });
    }

    const db = ensureWritableDb();
    const derived = derivePassphraseKey(passphrase);
    let shouldShredLocalKey = false;
    try {
      const reencryptedFields = withImmediateTx(db, () => {
        const current = resolveActiveKey(db, currentPassphrase, { createMetaIfMissing: true });
        if (!current.key) {
          throw new SlipdexError('PROFILE_LOCKED', 'Current passphrase required before rotating profile passphrase', {
            status: 401,
          });
        }
        const decryptedPairs = [];
        try {
          const rows = db.prepare('SELECT field, value_ciphertext FROM profile_fields').all();
          for (const row of rows) {
            if (!row.value_ciphertext) continue;
            const pt = decryptAead(Buffer.from(row.value_ciphertext), current.key, fieldAad(row.field));
            decryptedPairs.push({ field: row.field, pt });
          }

          const keyCheck = encryptAead(Buffer.from(PROFILE_CHECK_PLAINTEXT, 'utf8'), derived.key, PROFILE_CHECK_AAD);
          const now = Date.now();

          for (const pair of decryptedPairs) {
            const reencrypted = encryptAead(pair.pt, derived.key, fieldAad(pair.field));
            db.prepare('UPDATE profile_fields SET value_ciphertext = ?, updated_at = ? WHERE field = ?').run(
              reencrypted,
              now,
              pair.field
            );
          }
          db.prepare(
            'UPDATE profile_crypto_meta SET mode = ?, kdf_params_json = ?, key_check = ?, updated_at = ? WHERE id = 1'
          ).run('passphrase', JSON.stringify(derived.params), keyCheck, now);

          shouldShredLocalKey = current.mode === 'local-key';
          return decryptedPairs.length;
        } finally {
          zeroBuffer(current.key);
          for (const pair of decryptedPairs) {
            zeroBuffer(pair.pt);
          }
        }
      });

      if (shouldShredLocalKey) {
        shredFile(localKeyPath);
      }
      return { mode: 'passphrase', reencryptedFields };
    } finally {
      zeroBuffer(derived.key);
    }
  }

  function queueCandidate(candOpts = {}) {
    const { field, proposedValue, sourceSessionId = null, sourceHarness = null, offTheRecord, sessionId } = candOpts;
    assertProfileWritable({ offTheRecord, sessionId: sessionId || sourceSessionId || undefined });
    const validated = validateProfileFieldValue(field, proposedValue);
    const db = ensureWritableDb();
    const candidateId = `cand_${crypto.randomBytes(10).toString('hex')}`;
    const now = Date.now();
    const candKey = ensureExclusive32ByteKeyFile(candidateKeyPath, 'PROFILE_KEY_MISSING', 'PROFILE_KEY_CORRUPT');
    try {
      const ciphertext = encryptAead(
        Buffer.from(JSON.stringify(validated), 'utf8'),
        candKey,
        candidateAad(candidateId, field)
      );
      withImmediateTx(db, () => {
        db.prepare(
          'INSERT INTO profile_candidates (candidate_id, field, proposed_json, proposed_ciphertext, source_session_id, source_harness, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
          candidateId,
          field,
          'null',
          ciphertext,
          sourceSessionId ? String(sourceSessionId).slice(0, 128) : null,
          sourceHarness ? String(sourceHarness).slice(0, 48) : null,
          'pending',
          now
        );
      });
    } finally {
      zeroBuffer(candKey);
    }
    return { candidateId, field, status: 'pending' };
  }

  function decideCandidate(candidateId, options = {}) {
    const { outcome, shareWithAgents = false, confirmShare = false, passphrase, actor = 'human' } = options || {};
    assertHumanActor(actor, 'decide profile candidates');
    assertProfileWritable(options);
    if (outcome !== 'approved' && outcome !== 'rejected') {
      throw new SlipdexError('INVALID_OUTCOME', 'Candidate decision outcome must be "approved" or "rejected"', {
        status: 422,
        exitCode: 2,
      });
    }

    const db = ensureWritableDb();
    const out = withImmediateTx(db, () => {
      const row = db
        .prepare('SELECT candidate_id, field, proposed_json, proposed_ciphertext, status FROM profile_candidates WHERE candidate_id = ?')
        .get(candidateId);
      if (!row) {
        throw new SlipdexError('CANDIDATE_NOT_FOUND', `Profile candidate "${candidateId}" not found`, { status: 404 });
      }
      if (row.status !== 'pending') {
        throw new SlipdexError('CANDIDATE_ALREADY_DECIDED', `Candidate "${candidateId}" is already ${row.status}`, {
          status: 409,
        });
      }

      if (outcome === 'rejected') {
        const upd = db
          .prepare("UPDATE profile_candidates SET status = 'rejected', proposed_json = 'null', proposed_ciphertext = NULL WHERE candidate_id = ? AND status = 'pending'")
          .run(candidateId);
        if (upd.changes !== 1) {
          throw new SlipdexError('CANDIDATE_ALREADY_DECIDED', `Candidate "${candidateId}" was concurrently decided`, { status: 409 });
        }
        return { candidateId, field: row.field, status: 'rejected', applied: false };
      }

      const proposed = decryptCandidateRow(row);
      if (proposed === undefined || proposed === null) {
        throw new SlipdexError('CANDIDATE_CORRUPT', `Profile candidate "${candidateId}" has invalid or unreadable payload`, {
          status: 500,
        });
      }
      const validated = validateProfileFieldValue(row.field, proposed);
      const fieldState = applyFieldWriteInTx(db, row.field, validated, {
        shareWithAgents,
        confirmShare: shareWithAgents ? true : confirmShare,
        passphrase,
        actor: 'human',
      });

      const upd = db
        .prepare("UPDATE profile_candidates SET status = 'approved', proposed_json = 'null', proposed_ciphertext = NULL WHERE candidate_id = ? AND status = 'pending'")
        .run(candidateId);
      if (upd.changes !== 1) {
        throw new SlipdexError('CANDIDATE_ALREADY_DECIDED', `Candidate "${candidateId}" was concurrently decided`, { status: 409 });
      }

      return {
        candidateId,
        field: row.field,
        status: 'approved',
        applied: true,
        fieldState,
      };
    });
    return { ...out, ...syncHooklessIdentityQuietly(options) };
  }

  function getHumanView({ passphrase, offTheRecord, sessionId } = {}) {
    const previewJson = getAgentProjection({ offTheRecord, sessionId });
    const previewMarkdown = previewJson ? `## Shared profile\n${JSON.stringify(previewJson)}` : '';

    const view = withReadDb((db) => {
      let settings = null;
      let fieldRows = [];
      let candidateRows = [];
      try {
        settings = db.prepare('SELECT card_enabled FROM profile_settings WHERE id = 1').get();
        fieldRows = db
          .prepare('SELECT field, value_ciphertext, shared_json, share_with_agents, version, updated_at FROM profile_fields ORDER BY field ASC')
          .all();
        const cols = db.prepare('PRAGMA table_info(profile_candidates)').all();
        const hasCipherCol = cols.some((c) => c.name === 'proposed_ciphertext');
        candidateRows = db
          .prepare(
            hasCipherCol
              ? "SELECT candidate_id, field, proposed_json, proposed_ciphertext, source_session_id, source_harness, status, created_at FROM profile_candidates ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 100"
              : "SELECT candidate_id, field, proposed_json, NULL AS proposed_ciphertext, source_session_id, source_harness, status, created_at FROM profile_candidates ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 100"
          )
          .all();
      } catch {
        return null;
      }

      const resolved = resolveActiveKey(db, passphrase, { createMetaIfMissing: false });
      const encryptedLocked = resolved.mode === 'passphrase' && !resolved.key;
      const fields = {};

      try {
        for (const row of fieldRows) {
          const isShared = row.share_with_agents === 1;
          if (resolved.key) {
            fields[row.field] = {
              shareWithAgents: isShared,
              value: decryptFieldRow(row, resolved.key),
              locked: false,
              version: row.version,
              updatedAt: row.updated_at,
            };
          } else if (isShared && row.shared_json) {
            fields[row.field] = {
              shareWithAgents: true,
              value: safeJsonParse(row.shared_json, null),
              locked: false,
              version: row.version,
              updatedAt: row.updated_at,
            };
          } else {
            fields[row.field] = {
              shareWithAgents: false,
              value: null,
              locked: true,
              version: row.version,
              updatedAt: row.updated_at,
            };
          }
        }
      } finally {
        zeroBuffer(resolved.key);
      }

      const candidates = candidateRows.map((c) => ({
        candidateId: c.candidate_id,
        field: c.field,
        proposedValue: c.status === 'pending' && !encryptedLocked ? (decryptCandidateRow(c) ?? null) : null,
        sourceSessionId: c.source_session_id,
        sourceHarness: c.source_harness,
        status: c.status,
        createdAt: c.created_at,
      }));

      return {
        cardEnabled: Boolean(settings && settings.card_enabled === 1),
        cryptoMode: resolved.mode,
        encryptedLocked,
        fields,
        candidates,
        agentPreviewMarkdown: previewMarkdown,
        agentPreviewJson: previewJson,
      };
    }, { offTheRecord, sessionId });

    return (
      view ?? {
        cardEnabled: false,
        cryptoMode: 'keyfile',
        encryptedLocked: false,
        fields: {},
        candidates: [],
        agentPreviewMarkdown: '',
        agentPreviewJson: null,
      }
    );
  }

  function close() {
    if (rwDb) {
      rwDb.close();
      rwDb = null;
    }
  }

  return {
    dbPath: dbFilePath,
    getCryptoMode,
    getAgentProjection,
    formatMarkdownProjection,
    getHumanView,
    setCardEnabled,
    setField,
    setFieldShare,
    setProfilePassphrase,
    queueCandidate,
    decideCandidate,
    close,
  };
}
