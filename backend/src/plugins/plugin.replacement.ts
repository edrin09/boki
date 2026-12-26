import * as fs from 'node:fs'
import * as path from 'node:path'
import { pluginsRootDir } from './plugin.paths'
import { compareSemVer, parseSemVer } from './plugin.semver'
import type { PluginManifest } from './plugin.types'

export interface RetiredPluginInfo {
  retiredId: string
  replacedBy: string
  version: string
}

type ReplacementManifest = Pick<PluginManifest, 'id' | 'version'> & { replaces?: string[] }

/** 与 plugin.loader.ts / plugins.service.ts 一致的插件 id 规则 */
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]*$/

/** 比较两个版本号：优先按 SemVer 2.0，非法版本号退化为数字段比较 */
function compareVersions(a: string, b: string): number {
  const left = parseSemVer(String(a ?? ''))
  const right = parseSemVer(String(b ?? ''))
  if (left && right) return compareSemVer(left, right)
  if (left) return 1
  if (right) return -1
  const seg = (value: string) => String(value ?? '').split(/[.+-]/).map((s) => Number.parseInt(s, 10) || 0)
  const l = seg(a)
  const r = seg(b)
  const len = Math.max(l.length, r.length, 3)
  for (let i = 0; i < len; i++) {
    if ((l[i] ?? 0) !== (r[i] ?? 0)) return (l[i] ?? 0) < (r[i] ?? 0) ? -1 : 1
  }
  return 0
}

/**
 * 汇总所有 manifest 的 `replaces` 声明，得到「旧插件 id → 替代者信息」映射。
 *
 * 同一个旧插件被多个插件声明替代时取 version 最高者，并打印冲突告警。
 * 纯函数，不访问磁盘、不加载插件代码。
 */
export function computeRetiredMap(manifests: Array<Pick<PluginManifest, 'id' | 'version'> & { replaces?: string[] }>): Map<string, RetiredPluginInfo> {
  const retired = new Map<string, RetiredPluginInfo>()
  if (!Array.isArray(manifests)) return retired

  for (const manifest of manifests) {
    if (!manifest || typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id)) continue
    if (!Array.isArray(manifest.replaces)) continue
    for (const rawId of manifest.replaces) {
      if (typeof rawId !== 'string') continue
      const retiredId = rawId.trim()
      if (!PLUGIN_ID_RE.test(retiredId) || retiredId === manifest.id) continue

      const next: RetiredPluginInfo = {
        retiredId,
        replacedBy: manifest.id,
        version: manifest.version,
      }
      const existing = retired.get(retiredId)
      if (!existing) {
        retired.set(retiredId, next)
        continue
      }
      if (existing.replacedBy === next.replacedBy && existing.version === next.version) continue

      const cmp = compareVersions(next.version, existing.version)
      if (cmp > 0) {
        console.warn(
          `插件替代声明冲突：${retiredId} 同时被 ${existing.replacedBy}@${existing.version} 与 ${next.replacedBy}@${next.version} 声明替代，采用版本更高者 ${next.replacedBy}@${next.version}`,
        )
        retired.set(retiredId, next)
      } else {
        console.warn(
          `插件替代声明冲突：${retiredId} 同时被 ${existing.replacedBy}@${existing.version} 与 ${next.replacedBy}@${next.version} 声明替代，保留 ${existing.replacedBy}@${existing.version}`,
        )
      }
    }
  }
  return retired
}

/** 只读扫描插件根目录下各子目录的 manifest.json（只读 JSON，绝不 require 插件入口） */
function readDiskManifests(baseDir?: string): ReplacementManifest[] {
  const root = baseDir || pluginsRootDir()
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }

  const manifests: ReplacementManifest[] = []
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    try {
      const raw = fs.readFileSync(path.join(root, entry.name, 'manifest.json'), 'utf8')
      const parsed = JSON.parse(raw) as Partial<ReplacementManifest> | null
      if (!parsed || typeof parsed !== 'object') continue
      if (typeof parsed.id !== 'string' || typeof parsed.version !== 'string') continue
      manifests.push({
        id: parsed.id,
        version: parsed.version,
        replaces: Array.isArray(parsed.replaces) ? parsed.replaces : undefined,
      })
    } catch {
      // 忽略读不到的目录、权限错误或损坏的 JSON
    }
  }
  return manifests
}

/** 从磁盘已安装插件清单中计算退役插件映射（一次扫描，供批量过滤复用） */
export function listRetiredPluginMap(baseDir?: string): Map<string, RetiredPluginInfo> {
  return computeRetiredMap(readDiskManifests(baseDir))
}

/** 查询某个插件 id 是否已被磁盘上其它插件声明替代 */
export function findRetiredPluginInfo(retiredId: string, baseDir?: string): RetiredPluginInfo | null {
  if (typeof retiredId !== 'string' || !PLUGIN_ID_RE.test(retiredId)) return null
  return listRetiredPluginMap(baseDir).get(retiredId) ?? null
}

/** 已被替代的旧插件 id 集合 */
export function listRetiredPluginIds(baseDir?: string): Set<string> {
  return new Set(listRetiredPluginMap(baseDir).keys())
}
