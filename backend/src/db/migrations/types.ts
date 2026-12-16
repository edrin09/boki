import type { DataSource, QueryRunner } from 'typeorm'
import type { Logger } from '@nestjs/common'

/** 迁移脚本执行上下文 */
export interface MigrationContext {
  dataSource: DataSource
  queryRunner: QueryRunner
  logger: Logger
  /** 直接执行 SQL（参数化） */
  execute(sql: string, params?: unknown[]): Promise<void>
  hasTable(name: string): Promise<boolean>
  hasColumn(table: string, column: string): Promise<boolean>
  /**
   * 幂等加列：列已存在则跳过。
   *
   * SQLite 的 `ALTER TABLE ADD COLUMN` 不会重建表，是存量库加字段的唯一安全方式；
   * TypeORM 的 addColumns 会走 recreateTable（DROP + 建临时表 + 搬数据），迁移脚本里禁用。
   */
  addColumn(table: string, column: string, definition: string): Promise<boolean>
  /** 依据实体元数据补齐缺失的表与索引（只增不改，幂等） */
  reconcileEntitySchema(): Promise<{ createdTables: string[]; createdIndices: string[] }>
}

/** 一条迁移脚本 */
export interface MigrationScript {
  /** 全局唯一版本号（建议 YYYYMMDD-序号-说明），写入 sys_schema_version.version，发布后不得修改 */
  version: string
  description: string
  up(ctx: MigrationContext): Promise<void> | void
}

/** 插件自带迁移（插件 migrations/index.js 导出的形状） */
export interface PluginMigrationModule {
  migrations?: MigrationScript[]
}

/** 待执行的插件迁移来源 */
export interface PluginMigrationSource {
  pluginId: string
  pluginVersion: string
  /** 插件 migrations 目录绝对路径 */
  dir: string
}
