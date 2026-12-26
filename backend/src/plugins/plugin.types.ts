import type { TypeOrmModuleOptions } from '@nestjs/typeorm'

/** 插件清单（manifest.json） */
export interface PluginManifest {
  id: string
  name: string
  version: string
  apiVersion: string
  engines?: { boki?: string }
  kind?: string
  scopeMode?: 'scoped' | 'global'
  trust?: 'official' | 'verified' | 'community'
  author?: string
  license?: string
  description?: string
  homepage?: string
  icon?: string
  /** 硬依赖：插件代码直接 import 了对方模块，缺了无法加载；安装时自动补齐 */
  dependencies?: Record<string, string>
  /** 软依赖：仅用到对方的数据表或接口，缺了只是相关功能降级；不参与拦截与隐藏 */
  optionalDependencies?: Record<string, string>
  /**
   * 共享运行时依赖：key 为运行时插件 id（如 ai-runtime），value 为语义化版本范围。
   * 运行时提供者必须已安装、已启用且版本满足范围，并在消费者之前加载；
   * 不满足时拒绝加载该插件（错误信息包含「需要 peerRuntime <id> <范围>，实际 <版本>」）。
   */
  peerRuntime?: Record<string, string>
  permissions?: string[]
  contributes?: {
    server?: string
    client?: string
    style?: string
    routes?: PluginRouteContribution[]
    menu?: PluginMenuContribution[]
    slots?: PluginSlotContribution[]
    settings?: Array<Record<string, any>>
    /** 插件自带迁移脚本入口（相对插件目录，默认 migrations/index.js） */
    migrations?: string
  }
  integrity?: string
  signature?: string
  /** 卸载删除数据时的兜底表名（拿不到实体元数据时使用） */
  tables?: string[]
  /** 本插件已吸收并替代的旧插件 id 列表；替代者包在磁盘存在时永久抑制被替代者（含替代者自身处于停用状态） */
  replaces?: string[]
}

export interface PluginRouteContribution {
  path: string
  name?: string
  component?: string
  redirect?: string
  meta?: Record<string, any>
  children?: PluginRouteContribution[]
}

export interface PluginMenuContribution {
  group?: string
  title: string
  icon?: string
  path?: string
  permission?: string | string[]
  children?: PluginMenuContribution[]
}

export interface PluginSlotContribution {
  name: string
  component: string
}

export interface PluginStateEntry {
  enabled: boolean
  version: string
  installedAt: string
  keepData?: boolean
  /** 被哪个插件替代而退役（如 contracts 被 projects 替代） */
  replacedBy?: string
  /** 停用原因说明（供审计展示） */
  disabledReason?: string
}

export interface PluginStateFile {
  version: 1
  plugins: Record<string, PluginStateEntry>
}

/** 插件后端入口导出的契约 */
export interface PluginServerEntry {
  module?: any
  entities?: any[]
  onInstall?: (ctx: any) => Promise<void> | void
  onUninstall?: (ctx: any) => Promise<void> | void
  onEnable?: (ctx: any) => Promise<void> | void
  onDisable?: (ctx: any) => Promise<void> | void
}

export interface LoadedPlugin {
  manifest: PluginManifest
  dir: string
  entry: PluginServerEntry
}

export interface PluginRuntime {
  plugins: LoadedPlugin[]
  modules: any[]
  entities: any[]
  /** 已安装插件（含停用）自带的迁移来源，供启动期迁移执行器按 pluginId+version 记录 */
  pluginMigrations: PluginMigrationSource[]
  errors: Array<{ id: string; message: string }>
}

/** 插件迁移来源：目录 + 版本，执行器据此拼 `pluginId@version` 写入 sys_schema_version */
export interface PluginMigrationSource {
  pluginId: string
  pluginVersion: string
  dir: string
}

export interface InstalledPluginInfo {
  manifest: PluginManifest
  enabled: boolean
  installedAt: string
  dir: string
  /** 是否有更新由远程市场索引比对（前端计算），内核不再持有目录版本 */
  hasUpdate?: boolean
  /** 硬依赖中当前未安装或未启用的项（插件仍可启用，但会从菜单隐藏） */
  missingDependencies?: string[]
}

export type DatabaseOptions = TypeOrmModuleOptions
