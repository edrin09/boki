import * as fs from 'node:fs'
import * as path from 'node:path'
import { Logger } from '@nestjs/common'
import { DataSource, Table } from 'typeorm'
import { buildDatabaseOptions, resolveDatabasePath } from '../../config/database.config'
import { syncRequiredMarker } from '../../plugins/plugin.paths'
import { openDatabase } from '../../vault/db-open'
import { getBootKeyHex } from '../../vault/keystore'
import { createBackupSnapshot } from '../../vault/vault-backup'
import { CORE_MIGRATIONS } from './index'
import type { MigrationContext, MigrationScript, PluginMigrationSource } from './types'

/** 版本记录表（不建实体，避免与 TypeORM synchronize 互相干扰） */
export const SCHEMA_VERSION_TABLE = 'sys_schema_version'

const CREATE_VERSION_TABLE_SQL = `CREATE TABLE IF NOT EXISTS "${SCHEMA_VERSION_TABLE}" (` +
  '"version" varchar PRIMARY KEY NOT NULL, ' +
  '"kind" varchar NOT NULL DEFAULT (\'core\'), ' +
  '"plugin_id" varchar, ' +
  '"note" varchar, ' +
  '"applied_at" varchar NOT NULL' +
  ')'

export interface MigrationRunResult {
  /** 本次实际执行的脚本版本号 */
  applied: string[]
  createdTables: string[]
  createdIndices: string[]
  /** 迁移前备份文件（无结构变更时为 null） */
  backupPath: string | null
  /** 是否需要补表/补索引（插件安装或新增实体） */
  reconciled: boolean
}

export interface RunMigrationsOptions {
  logger?: Logger
  /** 插件自带迁移目录 */
  pluginSources?: PluginMigrationSource[]
  /**
   * 已安装插件（含停用）的实体类。
   *
   * 插件表结构不能靠 TypeORM synchronize 建 —— 生产环境 synchronize 恒为 false，
   * 必须由这里带着插件实体一起补表，否则装完插件重启仍然「表不存在」。
   */
  pluginEntities?: any[]
}

function localStamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`
}

/** 迁移前备份目录：与 system.service 的 backup 目录保持一致 */
export function migrationBackupDir(dbPath: string): string {
  const dir = path.join(path.dirname(dbPath), 'backup')
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 读取已应用的版本号（只读打开，不触碰 WAL 之外的任何东西）。
 *
 * `initialized` 为 false 表示版本表还不存在 —— 这是「老库首次接入迁移机制」的标志，
 * 必须先补表补版本表，不能因为「没有待执行脚本」就跳过。
 */
function readAppliedVersions(dbPath: string): { versions: string[]; initialized: boolean } {
  if (!fs.existsSync(dbPath)) return { versions: [], initialized: false }
  try {
    if (fs.statSync(dbPath).size === 0) return { versions: [], initialized: false }
  } catch {
    return { versions: [], initialized: false }
  }
  const keyHex = getBootKeyHex() || undefined
  const db = openDatabase(dbPath, { readonly: true, keyHex })
  try {
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(SCHEMA_VERSION_TABLE)
    if (!hasTable) return { versions: [], initialized: false }
    const rows = db.prepare(`SELECT version FROM "${SCHEMA_VERSION_TABLE}"`).all() as Array<{ version: string }>
    return { versions: rows.map((r) => r.version), initialized: true }
  } finally {
    db.close()
  }
}

/** 一次结构核对的结果：缺哪些表、哪些表缺哪些索引 */
interface SchemaPlan {
  tables: Array<{ path: string; table: Table }>
  indices: Array<{ path: string; table: Table; indices: TableIndexLike[] }>
}

type TableIndexLike = { name?: string; columnNames: string[]; where?: string }

/**
 * 扫描实体元数据与实际库结构的差异：只读，不改库。
 *
 * 只认「缺表 / 缺索引」两种差异；已有表**绝不**做 addColumns / createForeignKeys ——
 * SQLite 下那两条都会走 recreateTable（DROP + 建临时表 + 搬数据），存量库风险不可接受。
 * 加字段必须由迁移脚本用 `ctx.addColumn()`（ALTER TABLE ADD COLUMN 原地追加）。
 */
async function planEntitySchema(dataSource: DataSource): Promise<SchemaPlan> {
  const plan: SchemaPlan = { tables: [], indices: [] }
  const runner = dataSource.createQueryRunner()
  try {
    for (const metadata of dataSource.entityMetadatas) {
      if (metadata.tableType === 'view' || metadata.tableType === 'entity-child') continue
      const tablePath = metadata.tablePath
      const table = Table.create(metadata, dataSource.driver)
      if (!(await runner.hasTable(tablePath))) {
        plan.tables.push({ path: tablePath, table })
        continue
      }
      const rows = (await runner.query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?",
        [tablePath],
      )) as Array<{ name: string }>
      const existing = new Set(rows.map((r) => r.name))
      // 只在实体元数据里出现、但存量表还没加上的列对应的索引：先跳过，
      // 由后续迁移用 addColumn 补列后在其 reconcileEntitySchema 里再创建，
      // 避免较早的迁移 reconcile 时为不存在的列建索引导致整个升级失败。
      const columnRows = (await runner.query(`PRAGMA table_info("${tablePath}")`)) as Array<{ name: string }>
      const existingColumns = new Set(columnRows.map((c) => c.name))
      const missing = (table.indices as TableIndexLike[]).filter((index) => {
        const name = index.name || dataSource.namingStrategy.indexName(table, index.columnNames, index.where)
        if (existing.has(name)) return false
        return index.columnNames.every((col) => existingColumns.has(col))
      })
      if (missing.length) plan.indices.push({ path: tablePath, table, indices: missing })
    }
  } finally {
    await runner.release()
  }
  return plan
}

/** 落实结构核对结果：建缺失表、补缺失索引（幂等，已有的一律跳过） */
async function applyEntitySchema(dataSource: DataSource, plan: SchemaPlan, logger: Logger) {
  const createdTables: string[] = []
  const createdIndices: string[] = []
  const runner = dataSource.createQueryRunner()
  try {
    for (const item of plan.tables) {
      // createForeignKeys=true：SQLite 的外键必须写进 CREATE TABLE，事后补会触发整表重建
      await runner.createTable(item.table, false, true, true)
      createdTables.push(item.path)
    }
    for (const item of plan.indices) {
      await runner.createIndices(item.table, item.indices as any)
      createdIndices.push(...item.indices.map((i) => i.name || `${item.path}(${i.columnNames.join(',')})`))
    }
  } finally {
    await runner.release()
  }
  if (createdTables.length) logger.log(`补齐数据表 ${createdTables.length} 张：${createdTables.join(', ')}`)
  if (createdIndices.length) logger.log(`补齐索引 ${createdIndices.length} 个：${createdIndices.join(', ')}`)
  return { createdTables, createdIndices }
}

/** 从插件目录加载自带迁移 */
function loadPluginMigrations(
  sources: PluginMigrationSource[],
  logger: Logger,
): Array<{ script: MigrationScript; pluginId: string; pluginVersion: string }> {
  const list: Array<{ script: MigrationScript; pluginId: string; pluginVersion: string }> = []
  for (const source of sources) {
    const entry = path.join(source.dir, 'index.js')
    if (!fs.existsSync(entry)) continue
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const loaded = require(entry)
      const mod = loaded && loaded.migrations ? loaded : loaded?.default
      const migrations: MigrationScript[] = Array.isArray(mod?.migrations) ? mod.migrations : []
      for (const script of migrations) {
        if (!script || typeof script.up !== 'function' || !script.version) {
          logger.warn(`插件 ${source.pluginId} 迁移脚本无效，已跳过`)
          continue
        }
        list.push({ script, pluginId: source.pluginId, pluginVersion: source.pluginVersion })
      }
    } catch (error: any) {
      logger.warn(`插件 ${source.pluginId} 迁移加载失败：${error?.message || error}`)
    }
  }
  return list
}

function makeContext(
  dataSource: DataSource,
  logger: Logger,
  reconcile: () => Promise<{ createdTables: string[]; createdIndices: string[] }>,
): MigrationContext {
  const queryRunner = dataSource.createQueryRunner()
  return {
    dataSource,
    queryRunner,
    logger,
    async execute(sql: string, params?: unknown[]) {
      await queryRunner.query(sql, params as any[])
    },
    async hasTable(name: string) {
      return queryRunner.hasTable(name)
    },
    async hasColumn(table: string, column: string) {
      return queryRunner.hasColumn(table, column)
    },
    async addColumn(table: string, column: string, definition: string) {
      if (await queryRunner.hasColumn(table, column)) return false
      // ALTER TABLE ADD COLUMN 在 SQLite 里是原地追加，不重建表，存量数据零风险
      await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`)
      return true
    },
    reconcileEntitySchema: reconcile,
  }
}

/**
 * 启动期迁移执行器（必须跑在 Nest / TypeORM 建连之前）。
 *
 * 顺序：只读探测已应用版本 → 打开独立连接扫描结构差异 → 有任何变更（待执行脚本 /
 * 缺表缺索引 / 版本表尚未建立）时先 createBackupSnapshot 备份 → 建版本表 → 逐脚本
 * 事务执行并记录版本 → 补齐缺失表/索引 → 关闭连接。
 * 失败则回滚当前脚本并保留备份，抛出异常中止启动；重复启动幂等。
 */
export async function runDatabaseMigrations(options: RunMigrationsOptions = {}): Promise<MigrationRunResult> {
  const logger = options.logger || new Logger('Migration')
  const dbPath = resolveDatabasePath()
  const applied = readAppliedVersions(dbPath)
  const appliedSet = new Set(applied.versions)

  const pluginMigrations = loadPluginMigrations(options.pluginSources || [], logger)
  const pendingCore = CORE_MIGRATIONS.filter((m) => !appliedSet.has(m.version))
  const pendingPlugin = pluginMigrations.filter((m) => !appliedSet.has(`${m.pluginId}@${m.script.version}`))

  const result: MigrationRunResult = {
    applied: [],
    createdTables: [],
    createdIndices: [],
    backupPath: null,
    reconciled: false,
  }

  // ============ 打开独立连接（synchronize 恒为 false，只跑脚本 + 补表） ============
  const baseOptions = buildDatabaseOptions(options.pluginEntities || []) as any
  const dataSource = new DataSource({
    ...baseOptions,
    // 迁移期间绝不能开 synchronize：它的 addColumns / createForeignKeys 会重建整表
    synchronize: false,
    entities: [...baseOptions.entities],
  })
  await dataSource.initialize()

  const versionRunner = dataSource.createQueryRunner()
  try {
    // 先只读扫描：既决定要不要备份，也保证「没有待执行脚本但有缺表」时同样补表
    const plan = await planEntitySchema(dataSource)
    const needsSchemaWork =
      !applied.initialized || pendingCore.length > 0 || pendingPlugin.length > 0 || plan.tables.length > 0 || plan.indices.length > 0
    if (!needsSchemaWork) return result

    // ============ 变更前备份（存量库才需要） ============
    const hasExistingDb = (() => {
      try {
        return fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0
      } catch {
        return false
      }
    })()
    if (hasExistingDb) {
      const target = path.join(migrationBackupDir(dbPath), `pre-migrate-${localStamp()}.db`)
      try {
        await createBackupSnapshot(dbPath, target)
        result.backupPath = target
        logger.log(`迁移前已备份：${target}`)
      } catch (error: any) {
        throw new Error(`迁移前备份失败，已中止迁移：${error?.message || error}`)
      }
    }

    await versionRunner.query(CREATE_VERSION_TABLE_SQL)

    const recordVersion = async (version: string, kind: string, pluginId: string | null, note: string) => {
      await versionRunner.query(
        `INSERT INTO "${SCHEMA_VERSION_TABLE}" (version, kind, plugin_id, note, applied_at) VALUES (?, ?, ?, ?, ?)`,
        [version, kind, pluginId, note, new Date().toISOString()],
      )
    }

    const reconcile = async () => {
      const current = await planEntitySchema(dataSource)
      const r = await applyEntitySchema(dataSource, current, logger)
      result.createdTables = r.createdTables
      result.createdIndices = r.createdIndices
      result.reconciled = true
      return r
    }

    for (const script of pendingCore) {
      await versionRunner.startTransaction()
      try {
        const ctx = makeContext(dataSource, logger, reconcile)
        await script.up(ctx)
        await ctx.queryRunner.release()
        await recordVersion(script.version, 'core', null, script.description)
        await versionRunner.commitTransaction()
        result.applied.push(script.version)
        logger.log(`迁移已应用：${script.version} ${script.description}`)
      } catch (error: any) {
        await versionRunner.rollbackTransaction().catch(() => undefined)
        const hint = result.backupPath ? `；迁移前备份：${result.backupPath}` : ''
        throw new Error(`迁移 ${script.version} 执行失败，已回滚${hint}：${error?.message || error}`)
      }
    }

    for (const item of pendingPlugin) {
      const version = `${item.pluginId}@${item.script.version}`
      await versionRunner.startTransaction()
      try {
        const ctx = makeContext(dataSource, logger, reconcile)
        await item.script.up(ctx)
        await ctx.queryRunner.release()
        await recordVersion(version, 'plugin', item.pluginId, item.script.description || '')
        await versionRunner.commitTransaction()
        result.applied.push(version)
        logger.log(`插件迁移已应用：${version}`)
      } catch (error: any) {
        await versionRunner.rollbackTransaction().catch(() => undefined)
        const hint = result.backupPath ? `；迁移前备份：${result.backupPath}` : ''
        throw new Error(`插件迁移 ${version} 执行失败，已回滚${hint}：${error?.message || error}`)
      }
    }

    // 插件安装 / 新增实体：补表补索引（幂等）
    // 重新扫描：脚本里可能已经建了部分表，用旧 plan 会重复 createTable 报错
    const finalPlan = await planEntitySchema(dataSource)
    if (finalPlan.tables.length || finalPlan.indices.length) {
      const r = await applyEntitySchema(dataSource, finalPlan, logger)
      result.createdTables = r.createdTables
      result.createdIndices = r.createdIndices
      result.reconciled = true
    }

    return result
  } finally {
    await versionRunner.release()
    await dataSource.destroy()
  }
}
