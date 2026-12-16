import * as fs from 'node:fs'
import * as path from 'node:path'
import { TypeOrmModuleOptions } from '@nestjs/typeorm'
import { entities as coreEntities } from '../entities'
import { getBootKeyHex } from '../vault/keystore'

/**
 * 解析数据库文件路径（相对 backend 目录）
 */
export function resolveDatabasePath(): string {
  const raw = process.env.DB_DATABASE || './data/financial.db'
  const resolved = path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw)
  const dir = path.dirname(resolved)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  return resolved
}

/**
 * 是否需要执行 schema 同步（**仅空库为 true**）。
 *
 * 存量库的表结构变更一律走 `backend/src/db/migrations/` 的有序迁移脚本
 * （见 `runDatabaseMigrations`），绝不靠 TypeORM synchronize 去 diff 已有表——
 * SQLite 的加列/改列/补外键都会重建整表，一旦中断就是数据丢失。
 *
 * - 库文件不存在 / 大小为 0：全新库，交给 synchronize 一次性建表
 * - 其他情况：一律 false
 * - `DB_SYNCHRONIZE=true` 仍可显式打开（**仅供本地排障**，生产禁用）
 */
export function shouldSynchronize(database: string): boolean {
  if ((process.env.DB_SYNCHRONIZE || '').toLowerCase() === 'true') return true
  if (!fs.existsSync(database)) return true
  try {
    return fs.statSync(database).size === 0
  } catch {
    return true
  }
}

/**
 * TypeORM 数据库配置（SQLite / better-sqlite3）
 *
 * 驱动：`better-sqlite3` 这个包名下装的是 `better-sqlite3-multiple-ciphers`
 * （npm alias，见 package.json）。不设 cipher 时行为与原生 better-sqlite3 完全一致，
 * 因此未启用加密的部署零感知。
 *
 * @param pluginEntities 已安装插件实体（含停用插件，保留其表结构）
 */
export function buildDatabaseOptions(pluginEntities: any[] = []): TypeOrmModuleOptions {
  const database = resolveDatabasePath()
  const entities = [...coreEntities, ...pluginEntities.filter(Boolean)]

  return {
    type: 'better-sqlite3',
    database,
    entities,
    synchronize: shouldSynchronize(database),
    logging: process.env.DB_LOGGING === 'true',
    // WAL 模式提升读写并发能力
    prepareDatabase: (db: any) => {
      applyCipher(db)
      db.pragma('journal_mode = WAL')
      db.pragma('foreign_keys = ON')
      db.pragma('busy_timeout = 5000')
    },
  } as TypeOrmModuleOptions
}

/**
 * 应用 SQLCipher 加密参数。
 *
 * ⚠️ PRAGMA 顺序不可颠倒：`cipher` → `legacy` → `key` → 之后才能 WAL / foreign_keys。
 * 顺序错了 SQLite 会把密文库当成损坏文件。
 *
 * `DB_CIPHER=plain` 可强制走明文（**仅供回归对比**，生产禁用）。
 */
function applyCipher(db: any): void {
  if ((process.env.DB_CIPHER || '').toLowerCase() === 'plain') {
    return
  }
  const key = getBootKeyHex()
  if (!key) {
    // 未加密库：显式声明 plain，避免误用上一次连接的 cipher 设置
    return
  }
  db.pragma("cipher = 'sqlcipher'")
  db.pragma('legacy = 4')
  db.pragma(`key = "x'${key}'"`)
  db.pragma('cipher_memory_security = ON')
}
