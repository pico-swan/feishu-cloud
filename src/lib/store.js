import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createLogger } from './logger.js';

const log = createLogger('store');
const require_ = createRequire(import.meta.url);

/**
 * 持久化层。
 *
 * 只有四个方法：get / set / delete / entries。调用方（auth / docs / im）不关心底下是
 * 文件还是数据库，所以换实现不用改任何业务代码。
 *
 * 两种实现：
 *  - JsonStore   ：一个名字一个 JSON 文件，全量写盘（原来的实现，保留作兜底）
 *  - SqliteStore ：一个 db 文件，每类数据一张表，单条 upsert 落库
 *
 * 为什么选 node:sqlite 而不是 better-sqlite3：零依赖、同步 API、Node 22 内置。
 * 它是实验特性（启动会打一条 ExperimentalWarning），所以 Node < 22.5 时自动回退 JSON。
 */

/* ------------------------------ JsonStore ------------------------------ */

/**
 * 极简 JSON 持久化。登录态必须落盘，否则中继重启用户就得重新扫码。
 * 全量重写：数据量小（几十条会话），但并发写多实例时会互相覆盖——这正是要换库的原因。
 */
export class JsonStore {
  constructor(filePath, { flushDelayMs = 200 } = {}) {
    this.filePath = filePath;
    this.flushDelayMs = flushDelayMs;
    this.data = {};
    this.timer = null;
    this.load();
  }

  get kind() {
    return 'json';
  }

  load() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    try {
      if (fs.existsSync(this.filePath)) {
        this.data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        return;
      }
    } catch (err) {
      log.warn(`读取 ${this.filePath} 失败，按空库启动`, err.message);
    }
    this.data = {};
  }

  get(key, fallback = undefined) {
    return Object.hasOwn(this.data, key) ? this.data[key] : fallback;
  }

  set(key, value) {
    this.data[key] = value;
    this.scheduleFlush();
  }

  delete(key) {
    if (Object.hasOwn(this.data, key)) {
      delete this.data[key];
      this.scheduleFlush();
    }
  }

  entries() {
    return Object.entries(this.data);
  }

  scheduleFlush() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.flushDelayMs);
    this.timer.unref?.();
  }

  flush() {
    const tmp = `${this.filePath}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      log.error('持久化失败', err.message);
    }
  }

  close() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.flush();
  }
}

/* ----------------------------- SqliteStore ----------------------------- */

const SQLITE_TABLES = {
  'sessions-live': 'sessions_live',
  'sessions-store': 'sessions_store',
  'docs-pins': 'docs_pins',
  'im-read': 'im_read',
  'im-scheduled': 'im_scheduled',
};

function initializeTables(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name));
  const stores = Object.entries(SQLITE_TABLES);
  if (!tables.has('kv') && !tables.has('sessions_mock') && stores.every(([, table]) => tables.has(table))) return;

  // Move the old records and create their new tables in one transaction.
  db.exec('BEGIN IMMEDIATE');
  try {
    const legacyTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'kv'").get();
    db.exec('DROP TABLE IF EXISTS sessions_mock');
    if (legacyTable) db.prepare('DELETE FROM kv WHERE store = ?').run('sessions-mock');
    for (const [store, table] of stores) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ${table} (
          key        TEXT    NOT NULL PRIMARY KEY,
          value      TEXT    NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      if (legacyTable) {
        db.prepare(`
          INSERT OR IGNORE INTO ${table} (key, value, updated_at)
          SELECT key, value, updated_at FROM kv WHERE store = ?
        `).run(store);
        db.prepare('DELETE FROM kv WHERE store = ?').run(store);
      }
    }
    if (legacyTable && !db.prepare('SELECT 1 FROM kv LIMIT 1').get()) db.exec('DROP TABLE kv');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * SQLite 版：每次 set 立即 upsert（同步 API，几十微秒），不再靠定时全量刷盘。
 *
 * 与 JsonStore 的差别只在「怎么写」：读写接口一模一样，所以业务代码零改动。
 * 多实例共用一个 db 文件时开 WAL，读不阻塞写；跨机器共享仍要换 Postgres，
 * 但那一层只要再写一个实现，调用方照样不用动。
 */
export class SqliteStore {
  constructor({ dbPath, name, legacyFile, DatabaseSync }) {
    if (!Object.hasOwn(SQLITE_TABLES, name)) throw new Error(`未知的 SQLite 存储：${name}`);
    const table = SQLITE_TABLES[name];
    this.name = name;
    this.dbPath = dbPath;
    this.legacyFile = legacyFile;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    try {
      // WAL：多进程同时读 + 单写，比默认的 rollback journal 更适合服务端
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA journal_mode = WAL;');
      initializeTables(this.db);
      this.stmtGet = this.db.prepare(`SELECT value FROM ${table} WHERE key = ?`);
      this.stmtSet = this.db.prepare(
        `INSERT INTO ${table} (key, value, updated_at) VALUES (?, ?, ?) ` +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      );
      this.stmtDelete = this.db.prepare(`DELETE FROM ${table} WHERE key = ?`);
      this.stmtEntries = this.db.prepare(`SELECT key, value FROM ${table} ORDER BY key`);
      this.stmtCount = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`);
      this.#migrateLegacy();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  get kind() {
    return 'sqlite';
  }

  /**
   * 一次性把旧的 JSON 文件导进来。
   *
   * 只在「库里这个 store 还完全为空」且「JSON 文件存在」时做——否则每次启动都会把
   * 已经被删除的会话又灌回去。导完把文件改名成 .json.migrated 留档，不删数据。
   */
  #migrateLegacy() {
    if (!this.legacyFile || !fs.existsSync(this.legacyFile)) return;
    const count = Number(this.stmtCount.get()?.n ?? 0);
    if (count > 0) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.legacyFile, 'utf8'));
      const rows = Object.entries(data ?? {});
      if (!rows.length) return;
      // 一个事务写完，避免导一半断电留下半截数据
      this.db.exec('BEGIN');
      try {
        for (const [k, v] of rows) this.stmtSet.run(k, JSON.stringify(v), Date.now());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
      fs.renameSync(this.legacyFile, `${this.legacyFile}.migrated`);
      log.info(`${this.name}: 已从 ${path.basename(this.legacyFile)} 迁移 ${rows.length} 条到 SQLite`);
    } catch (err) {
      log.warn(`${this.name}: 迁移 ${this.legacyFile} 失败（忽略，按库里的数据继续）`, err.message);
    }
  }

  get(key, fallback = undefined) {
    const row = this.stmtGet.get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      // 值是坏 JSON 时不炸整个请求：按没有处理，调用方会走「无登录态」分支
      log.warn(`${this.name}/${key} 的值不是合法 JSON，按缺失处理`);
      return fallback;
    }
  }

  set(key, value) {
    this.stmtSet.run(key, JSON.stringify(value), Date.now());
  }

  delete(key) {
    this.stmtDelete.run(key);
  }

  entries() {
    return this.stmtEntries.all().map((row) => {
      try {
        return [row.key, JSON.parse(row.value)];
      } catch {
        return [row.key, null];
      }
    });
  }

  /** 已同步落库，没有待刷缓冲；保留方法是为了和 JsonStore 同形 */
  flush() {}

  close() {
    try {
      this.db.close();
    } catch (err) {
      log.warn('关闭 SQLite 失败', err.message);
    }
  }
}

/* ------------------------------- 工厂 ------------------------------- */

/** 探测 node:sqlite。Node < 22.5 没有这个内置模块，取到 null 就回退 JSON。 */
function loadSqlite() {
  try {
    return require_('node:sqlite');
  } catch {
    return null;
  }
}

/**
 * 按配置创建存储。
 *
 * @param {string} name     逻辑库名（sessions-live / sessions-mock / docs-pins / im-read / im-scheduled）
 * @param {object} opts
 * @param {object} opts.cfg    config；用 storeDriver / storeDbPath / dataDir
 * @param {string} [opts.file] 旧 JSON 文件路径（默认 ${dataDir}/${name}.json，用于一次性迁移）
 */
export function createStore(name, { cfg, file } = {}) {
  const legacyFile = file ?? path.join(cfg.dataDir, `${name}.json`);
  if (name === 'sessions-mock') return new JsonStore(legacyFile);
  if (cfg.storeDriver === 'sqlite') {
    const sqlite = loadSqlite();
    if (!sqlite) {
      log.warn('当前 Node 没有内置 node:sqlite（需 >= 22.5），回退 JSON 存储');
    } else {
      try {
        const openPath = cfg.storeDbPath ?? path.join(cfg.dataDir, 'relay.db');
        const store = new SqliteStore({
          dbPath: openPath,
          name,
          legacyFile,
          DatabaseSync: sqlite.DatabaseSync,
        });
        log.info(`存储 ${name} → SQLite ${openPath}`);
        return store;
      } catch (err) {
        log.warn(`打开 SQLite 失败（${err.message}），回退 JSON 存储`);
      }
    }
  }
  return new JsonStore(legacyFile);
}
