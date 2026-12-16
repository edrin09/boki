import type { MigrationScript } from './types'
import { migration20261215P2Period } from './20261215-01-p2-period'

/**
 * 内核迁移脚本清单（按 version 升序执行）。
 *
 * 约定：
 * - version 一旦发布不得修改，只追加新脚本；
 * - up() 必须幂等，重复执行不得报错；
 * - 表结构以实体定义为准时，直接调用 ctx.reconcileEntitySchema() 补表，不要在脚本里手写 CREATE TABLE；
 * - 已执行过的 version 记录在 sys_schema_version，重跑不会再执行。
 */
export const CORE_MIGRATIONS: MigrationScript[] = [migration20261215P2Period]

export type { MigrationContext, MigrationScript, PluginMigrationSource } from './types'
export { runDatabaseMigrations, SCHEMA_VERSION_TABLE, migrationBackupDir } from './runner'
