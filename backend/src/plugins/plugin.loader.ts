import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Logger } from '@nestjs/common'
import {
  coreDistDir,
  ensureDir,
  pluginsRootDir,
  readJson,
  resolveBackendRoot,
} from './plugin.paths'
import { readState, writeState } from './plugin.state'
import { listRetiredPluginMap } from './plugin.replacement'
import { isValidRange, parseSemVer, satisfiesRange } from './plugin.semver'
import type {
  LoadedPlugin,
  PluginManifest,
  PluginMigrationSource,
  PluginRuntime,
  PluginServerEntry,
} from './plugin.types'

const logger = new Logger('PluginLoader')
const ID_RE = /^[a-z0-9][a-z0-9-]*$/

/**
 * 必须与内核共用同一份实例的框架包：Nest 依赖注入的 DataSource/ModuleRef 等以类本身作 token，
 * class-validator / rxjs 也依赖跨模块身份；插件仍须在自身 package.json 声明并自带 node_modules 副本，
 * 加载前先校验自带副本存在，解析阶段显式绑定到内核实例（不再改动 NODE_PATH / _initPaths）。
 */
const KERNEL_SINGLETON_PACKAGES = new Set([
  '@nestjs/common',
  '@nestjs/core',
  '@nestjs/config',
  '@nestjs/jwt',
  '@nestjs/passport',
  '@nestjs/platform-express',
  '@nestjs/throttler',
  '@nestjs/typeorm',
  'class-transformer',
  'class-validator',
  'reflect-metadata',
  'rxjs',
  'typeorm',
])

/** 读取已安装目录中的 manifest */
export function readInstalledManifest(id: string): PluginManifest | null {
  return readJson<PluginManifest>(path.join(pluginsRootDir(), id, 'manifest.json'))
}

function removeDirLink(link: string): void {
  if (process.platform === 'win32') fs.rmdirSync(link)
  else fs.unlinkSync(link)
}

function ensureDirLink(link: string, target: string, label: string): void {
  let stat: fs.Stats | null = null
  try {
    stat = fs.lstatSync(link)
  } catch {
    stat = null
  }
  if (stat) {
    if (!stat.isSymbolicLink()) {
      logger.warn(`${label} 路径已存在且不是链接，跳过：${link}`)
      return
    }
    let current = ''
    try {
      current = fs.realpathSync(link)
    } catch {
      current = ''
    }
    if (current && path.resolve(current).toLowerCase() === path.resolve(target).toLowerCase()) return
    removeDirLink(link)
  }
  if (!fs.existsSync(target)) {
    logger.warn(`链接目标不存在，跳过：${target}`)
    return
  }
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (err) {
    logger.warn(`创建插件依赖链接失败 ${link}: ${(err as Error).message}`)
  }
}

/**
 * 新隔离布局：@core / @plugin 两个链接建在「每个已安装插件」自己的 node_modules 下，
 * 不再在 plugins 根目录共享 node_modules 下建链接。插件其余第三方依赖必须在自身 node_modules 中。
 */
export function ensureRuntimeLinks(): void {
  const installedRoot = pluginsRootDir()
  if (!fs.existsSync(installedRoot)) return
  const ids = fs
    .readdirSync(installedRoot, { withFileTypes: true })
    .filter((dirent) => dirent.isDirectory() && dirent.name !== 'node_modules' && !dirent.name.startsWith('.'))
    .map((dirent) => dirent.name)
  for (const id of ids) {
    const nodeModules = path.join(installedRoot, id, 'node_modules')
    try {
      ensureDir(nodeModules)
    } catch (err) {
      // 典型触发：目录落在 Program Files 等只读位置（未注入 BOKI_PLUGINS_DIR 的桌面部署）。
      // 裸 EPERM 栈对用户不可读，这里翻译成可操作的提示。
      throw new Error(
        `插件运行时目录不可写：${nodeModules}（${(err as NodeJS.ErrnoException).code ?? (err as Error).message}）。` +
          `请设置环境变量 BOKI_PLUGINS_DIR 指向可写目录（桌面版默认应为 ProgramData 下路径）。`,
      )
    }
    ensureDirLink(path.join(nodeModules, '@core'), coreDistDir(), '插件运行时链接 @core')
    ensureDirLink(path.join(nodeModules, '@plugin'), installedRoot, '插件运行时链接 @plugin')
  }
}

const nodeModuleApi = require('node:module') as {
  builtinModules?: string[]
  isBuiltin?: (name: string) => boolean
  createRequire?: (filename: string | URL) => NodeRequire
  registerHooks?: (hooks: { resolve: (specifier: string, context: any, nextResolve: (s: string, c?: any) => any) => any }) => unknown
}
const BUILTINS = new Set(nodeModuleApi.builtinModules ?? [])
const hookedRoots = new Set<string>()

function isBuiltinSpecifier(specifier: string): boolean {
  if (specifier.startsWith('node:')) return true
  if (typeof nodeModuleApi.isBuiltin === 'function') return nodeModuleApi.isBuiltin(specifier)
  return BUILTINS.has(specifier)
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function packageNameOf(specifier: string): string {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

function pluginOwnerOf(filePath: string, root: string): string | null {
  const relative = path.relative(root, filePath)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null
  const segments = relative.split(path.sep)
  const owner = segments[0]
  if (!owner || owner === 'node_modules' || owner.startsWith('.')) return null
  return owner
}

function ownPackageDir(pluginDir: string, packageName: string): string {
  return path.join(pluginDir, 'node_modules', ...packageName.split('/'))
}

function readPackageVersion(packageDir: string): string | null {
  const pkg = readJson<{ version?: string }>(path.join(packageDir, 'package.json'))
  return typeof pkg?.version === 'string' ? pkg.version : null
}

/**
 * 插件依赖隔离钩子：
 * - 插件内代码（含其 node_modules 里的传递依赖）只能解析到本插件目录内；
 * - 解析到别的插件 / plugins 根 / 内核 node_modules 时一律拒绝，并报告「插件 X 缺少依赖 Y」；
 * - 少数需要单实例的框架包在校验插件自带副本后显式解析到内核实例；
 * - @core / @plugin 走插件自身 node_modules 下的 junction，不受限制。
 */
function installIsolationHooks(root: string): void {
  if (typeof nodeModuleApi.registerHooks !== 'function') {
    logger.warn('当前 Node 不支持 module.registerHooks，无法启用插件依赖隔离钩子（需要 Node 24）')
    return
  }
  if (hookedRoots.has(root)) return
  hookedRoots.add(root)
  const kernelParentURL = pathToFileURL(path.join(resolveBackendRoot(), 'package.json')).href
  const missingDependency = (pluginId: string, specifier: string, detail?: string): Error => {
    const error = new Error(`插件 ${pluginId} 缺少依赖 ${specifier}${detail ? `（${detail}）` : ''}`)
    ;(error as NodeJS.ErrnoException).code = 'BOKI_PLUGIN_MISSING_DEPENDENCY'
    return error
  }
  nodeModuleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parentURL: string | undefined = context?.parentURL
      if (!parentURL || !parentURL.startsWith('file:')) return nextResolve(specifier, context)
      let parentPath: string
      try {
        parentPath = fileURLToPath(parentURL)
      } catch {
        return nextResolve(specifier, context)
      }
      const owner = pluginOwnerOf(parentPath, root)
      if (!owner) return nextResolve(specifier, context)
      if (
        specifier.startsWith('.') ||
        specifier.startsWith('/') ||
        specifier.startsWith('file:') ||
        path.isAbsolute(specifier) ||
        isBuiltinSpecifier(specifier) ||
        specifier === '@core' ||
        specifier.startsWith('@core/') ||
        specifier === '@plugin' ||
        specifier.startsWith('@plugin/')
      ) {
        return nextResolve(specifier, context)
      }
      const ownerDir = path.join(root, owner)
      const packageName = packageNameOf(specifier)
      if (KERNEL_SINGLETON_PACKAGES.has(packageName)) {
        if (!fs.existsSync(path.join(ownPackageDir(ownerDir, packageName), 'package.json'))) {
          throw missingDependency(owner, specifier, '未在插件自身 node_modules 中找到')
        }
        try {
          const kernelRequire = nodeModuleApi.createRequire?.(kernelParentURL)
          if (!kernelRequire) throw new Error('当前 Node 不支持 createRequire')
          const kernelResolved = kernelRequire.resolve(specifier)
          return { url: pathToFileURL(kernelResolved).href, shortCircuit: true }
        } catch (err) {
          throw missingDependency(owner, specifier, `内核单例解析失败：${(err as Error).message}`)
        }
      }
      let resolved: any
      try {
        resolved = nextResolve(specifier, context)
      } catch (err) {
        throw missingDependency(owner, specifier)
      }
      if (resolved && typeof resolved.url === 'string' && resolved.url.startsWith('file:')) {
        let resolvedPath: string
        try {
          resolvedPath = fileURLToPath(resolved.url)
        } catch {
          return resolved
        }
        if (!isInside(ownerDir, resolvedPath)) {
          const other = pluginOwnerOf(resolvedPath, root)
          const where = other ? `插件 ${other} 的 node_modules` : '插件目录之外的共享 node_modules / 内核依赖'
          throw missingDependency(owner, specifier, `拒绝解析到${where}`)
        }
      }
      return resolved
    },
  })
}

function validateRangeMap(label: string, map: unknown, errors: string[], allowSelfId?: string): void {
  if (map === undefined) return
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    errors.push(`${label} 必须是对象`)
    return
  }
  for (const [key, range] of Object.entries(map as Record<string, unknown>)) {
    if (!ID_RE.test(key)) errors.push(`${label} 的键 ${key} 不是合法的插件 id`)
    if (allowSelfId && key === allowSelfId) errors.push(`${label} 不能指向自身`)
    if (typeof range !== 'string' || !isValidRange(range)) {
      errors.push(`${label}.${key} 的版本范围无效：${String(range)}`)
    }
  }
}

function validateManifest(manifest: PluginManifest): string[] {
  const errors: string[] = []
  if (!manifest.id || !ID_RE.test(manifest.id)) {
    errors.push('id 必须是小写字母/数字/连字符')
  }
  if (!manifest.version) errors.push('缺少 version')
  else if (!parseSemVer(manifest.version)) errors.push(`version ${manifest.version} 不是合法的语义化版本`)
  if (!manifest.apiVersion) errors.push('缺少 apiVersion')
  else if (!/^\^?1(\.|$)/.test(manifest.apiVersion)) {
    errors.push(`apiVersion ${manifest.apiVersion} 与内核 1.x 不兼容`)
  }
  validateRangeMap('dependencies', manifest.dependencies, errors)
  validateRangeMap('optionalDependencies', manifest.optionalDependencies, errors)
  validateRangeMap('peerRuntime', manifest.peerRuntime, errors, manifest.id)
  return errors
}

interface Candidate {
  id: string
  dir: string
  manifest: PluginManifest
}

interface EntryResult {
  entry: PluginServerEntry | null
  error?: string
}

function requireEntry(dir: string, manifest: PluginManifest): EntryResult {
  const relative = manifest.contributes?.server || 'server/index.js'
  const entryPath = path.resolve(dir, relative)
  if (!fs.existsSync(entryPath)) {
    logger.warn(`插件 ${manifest.id} 缺少后端入口：${relative}`)
    return { entry: null, error: `缺少后端入口：${relative}` }
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const loaded = require(entryPath)
    return {
      entry: (loaded?.default && !loaded.module ? loaded.default : loaded) as PluginServerEntry,
    }
  } catch (err) {
    const message = (err as Error)?.message || String(err)
    logger.error(`加载插件 ${manifest.id} 失败：${message}`)
    return { entry: null, error: message }
  }
}

/**
 * 校验插件自带的 package.json 依赖：必须在插件自身 node_modules 中有真实副本，
 * 且版本满足声明的语义化范围。缺一个即报告「插件 X 缺少依赖 Y」并拒绝加载。
 */
function checkOwnPackageDependencies(dir: string, id: string): string[] {
  const pkg = readJson<{ dependencies?: Record<string, string> }>(path.join(dir, 'package.json'))
  const errors: string[] = []
  if (!pkg?.dependencies) return errors
  for (const [name, range] of Object.entries(pkg.dependencies)) {
    const installed = readPackageVersion(ownPackageDir(dir, name))
    if (!installed) {
      errors.push(`插件 ${id} 缺少依赖 ${name}`)
      continue
    }
    if (isValidRange(range) && !satisfiesRange(installed, range)) {
      errors.push(`插件 ${id} 的依赖 ${name}@${range} 版本不满足，实际 ${installed}`)
    }
  }
  return errors
}

/** 读取插件直接第三方依赖的真实安装版本清单（启动日志用，不硬编码） */
function readDirectPackageVersions(dir: string): string[] {
  const pkg = readJson<{ dependencies?: Record<string, string> }>(path.join(dir, 'package.json'))
  if (!pkg?.dependencies) return []
  return Object.keys(pkg.dependencies)
    .sort()
    .map((name) => `${name}@${readPackageVersion(ownPackageDir(dir, name)) ?? '未安装'}`)
}

function logPluginInventory(plugins: Candidate[], candidates: Map<string, Candidate>): void {
  for (const plugin of plugins) {
    const manifest = plugin.manifest
    const depVersions = Object.entries(manifest.dependencies ?? {}).map(([dep, range]) => {
      const actual = candidates.get(dep)?.manifest.version ?? '未加载'
      return `${dep}@${actual}（要求 ${range}）`
    })
    const peerVersions = Object.entries(manifest.peerRuntime ?? {}).map(([runtimeId, range]) => {
      const actual = candidates.get(runtimeId)?.manifest.version ?? '未加载'
      return `${runtimeId}@${actual}（要求 ${range}）`
    })
    const thirdParty = readDirectPackageVersions(plugin.dir)
    logger.log(
      `插件版本清单 ${manifest.id}@${manifest.version}` +
        ` | 依赖: ${depVersions.length ? depVersions.join(', ') : '无'}` +
        ` | peerRuntime: ${peerVersions.length ? peerVersions.join(', ') : '无'}` +
        ` | 第三方依赖: ${thirdParty.length ? thirdParty.join(', ') : '无'}`,
    )
  }
}

/** 拓扑排序：依赖与 peerRuntime 提供者都必须先于消费者；ai-runtime 保持最先加载 */
function orderPlugins(active: Candidate[]): Candidate[] {
  const byId = new Map(active.map((p) => [p.id, p]))
  const ordered: Candidate[] = []
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const compareId = (a: string, b: string) => (a === 'ai-runtime' ? -1 : b === 'ai-runtime' ? 1 : a.localeCompare(b))

  const visit = (id: string) => {
    if (visited.has(id) || visiting.has(id)) return
    const plugin = byId.get(id)
    if (!plugin) return
    visiting.add(id)
    const providers = [
      ...Object.keys(plugin.manifest.dependencies ?? {}),
      ...Object.keys(plugin.manifest.peerRuntime ?? {}),
    ]
    providers.sort(compareId)
    for (const dep of providers) {
      if (dep !== id && byId.has(dep)) visit(dep)
    }
    visiting.delete(id)
    visited.add(id)
    ordered.push(plugin)
  }

  const ids = [...byId.keys()].sort(compareId)
  for (const id of ids) visit(id)
  return ordered
}

/** 在候选启用插件中查找所有环，返回环路径（形如 a -> b -> a，节点不重复） */
function detectCycles(ids: string[], candidateSet: Set<string>, depsOf: (id: string) => string[]): string[][] {
  const color = new Map<string, number>()
  const stack: string[] = []
  const cycles: string[][] = []
  const visit = (id: string) => {
    color.set(id, 1)
    stack.push(id)
    for (const dep of depsOf(id)) {
      if (!candidateSet.has(dep)) continue
      const state = color.get(dep) ?? 0
      if (state === 1) {
        const start = stack.indexOf(dep)
        const cycle = [...stack.slice(start), dep]
        cycles.push(cycle)
        logger.warn(`检测到插件循环依赖：${cycle.join(' -> ')}`)
      } else if (state === 0) {
        visit(dep)
      }
    }
    stack.pop()
    color.set(id, 2)
  }
  for (const id of ids) if ((color.get(id) ?? 0) === 0) visit(id)
  return cycles
}

/**
 * 加载已安装插件。
 *
 * - 实体：读取所有已安装插件（含已停用），避免启停时表结构被误判
 * - 模块：只加载已启用且依赖已启用的插件
 * - 依赖隔离：取消 NODE_PATH / _initPaths 共享，插件只能解析自身 node_modules 与 @core/@plugin
 * - 循环依赖 / 缺依赖 / peerRuntime 不匹配：拒绝涉及插件并记录到 errors，不影响其他插件与内核
 */
export function loadPluginRuntime(): PluginRuntime {
  const installedRoot = pluginsRootDir()
  ensureRuntimeLinks()
  installIsolationHooks(installedRoot)
  const state = readState()
  const candidates = new Map<string, Candidate>()
  const invalidIds = new Set<string>()
  const errors: Array<{ id: string; message: string }> = []

  if (fs.existsSync(installedRoot)) {
    const ids = fs
      .readdirSync(installedRoot, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory() && dirent.name !== 'node_modules' && !dirent.name.startsWith('.'))
      .map((dirent) => dirent.name)
    // ai-runtime 必须最先加载：它负责抢在 sherpa 之前把 ONNX Runtime DLL 载入进程，
    // 不能依赖目录枚举顺序（Windows 下同名 DLL 先加载者胜）。
    ids.sort((a, b) => (a === 'ai-runtime' ? -1 : b === 'ai-runtime' ? 1 : 0))

    for (const id of ids) {
      const dir = path.join(installedRoot, id)
      const manifest = readJson<PluginManifest>(path.join(dir, 'manifest.json'))
      if (!manifest) {
        errors.push({ id, message: '缺少 manifest.json' })
        invalidIds.add(id)
        continue
      }
      const validation = validateManifest(manifest)
      if (manifest.id !== id) validation.push(`manifest.id ${manifest.id} 与插件目录名 ${id} 不一致`)
      if (validation.length) {
        errors.push({ id, message: validation.join('; ') })
        invalidIds.add(id)
        continue
      }
      candidates.set(id, { id, dir, manifest })
    }
  }

  // 插件替代（退役）处理：必须在任何 requireEntry、依赖拓扑排序与硬依赖检查之前完成。
  // 判定统一走 listRetiredPluginMap(installedRoot)（与 service 层同源，扫磁盘 manifest，
  // 即使替代者自身在 state.json 中为停用、或替代者清单有其它非关键校验告警，只要包在磁盘即抑制旧插件），
  // 防止旧插件实体（如 Contract）与新插件实体双类冲突。
  const retiredMap = listRetiredPluginMap(installedRoot)
  if (retiredMap.size) {
    let stateChanged = false
    for (const [retiredId, info] of retiredMap) {
      const existing = state.plugins[retiredId]
      const disabledReason =
        existing?.disabledReason ||
        (retiredId === 'contracts'
          ? '合同管理已并入项目管理插件，历史数据保留'
          : `已并入「${info.replacedBy}」插件，历史数据保留`)
      if (
        !existing ||
        existing.enabled !== false ||
        existing.replacedBy !== info.replacedBy ||
        existing.disabledReason !== disabledReason
      ) {
        state.plugins[retiredId] = {
          version: existing?.version ?? '0.0.0',
          installedAt: existing?.installedAt ?? new Date().toISOString(),
          ...existing,
          enabled: false,
          replacedBy: info.replacedBy,
          disabledReason,
        }
        stateChanged = true
      }
      // 从候选集合彻底移除：后续 activeIds、停用/启用 requireEntry、loadedEntries、
      // entities、pluginMigrations、modules、plugins 均不会再触达该插件。
      candidates.delete(retiredId)
      invalidIds.delete(retiredId)
      logger.log(
        `插件 ${retiredId} 已并入 ${info.replacedBy}@${info.version}，自动停用并跳过旧插件包加载，历史数据保留`,
      )
    }
    // 清掉候选扫描阶段可能已为被替代插件记录的清单错误，避免前端/启动日志误报
    for (let i = errors.length - 1; i >= 0; i--) {
      if (retiredMap.has(errors[i].id)) errors.splice(i, 1)
    }
    if (stateChanged) {
      try {
        writeState(state)
      } catch (err) {
        logger.warn(`更新插件退役状态到 state.json 失败：${(err as Error).message}`)
      }
    }
  }

  const isActive = (id: string) => state.plugins[id]?.enabled === true
  const activeIds = new Set([...candidates.keys()].filter(isActive))
  const rejected = new Map<string, string>()
  const reject = (id: string, message: string) => {
    if (!rejected.has(id)) rejected.set(id, message)
  }

  // 1) 插件硬依赖：必须已安装、清单有效、已启用且版本满足范围；缺一个报「插件 X 缺少依赖 Y」
  for (const id of activeIds) {
    const manifest = candidates.get(id)!.manifest
    for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
      if (!isActive(dep)) {
        const suffix = invalidIds.has(dep) ? '（依赖插件清单无效）' : candidates.has(dep) ? '（依赖未启用）' : '（未安装）'
        reject(id, `插件 ${id} 缺少依赖 ${dep}${suffix}`)
        break
      }
      const depCandidate = candidates.get(dep)
      if (!depCandidate) {
        reject(id, `插件 ${id} 缺少依赖 ${dep}（依赖插件不可用）`)
        break
      }
      if (isValidRange(range) && !satisfiesRange(depCandidate.manifest.version, range)) {
        reject(id, `插件 ${id} 需要依赖 ${dep} ${range}，实际 ${depCandidate.manifest.version}`)
        break
      }
    }
  }

  // 依赖被拒绝的插件递归失效
  const propagateRejections = () => {
    let changed = true
    while (changed) {
      changed = false
      for (const id of activeIds) {
        if (rejected.has(id)) continue
        const manifest = candidates.get(id)!.manifest
        for (const dep of Object.keys(manifest.dependencies ?? {})) {
          if (rejected.has(dep)) {
            reject(id, `插件 ${id} 缺少依赖 ${dep}（${rejected.get(dep)}）`)
            changed = true
            break
          }
        }
      }
    }
  }
  propagateRejections()

  // 2) 循环依赖：拒绝环上所有插件（错误含完整环路径），依赖它们的插件一并失效
  const pendingIds = [...activeIds].filter((id) => !rejected.has(id))
  const pendingSet = new Set(pendingIds)
  const cycles = detectCycles(
    pendingIds,
    pendingSet,
    (id) => Object.keys(candidates.get(id)!.manifest.dependencies ?? {}),
  )
  for (const cycle of cycles) {
    const cyclePath = cycle.join(' -> ')
    for (const node of new Set(cycle)) {
      reject(node, `检测到插件循环依赖：${cyclePath}`)
    }
  }
  propagateRejections()

  // 3) peerRuntime：运行前校验提供者的实际版本满足语义化范围
  for (const id of activeIds) {
    if (rejected.has(id)) continue
    const manifest = candidates.get(id)!.manifest
    for (const [runtimeId, range] of Object.entries(manifest.peerRuntime ?? {})) {
      const provider = candidates.get(runtimeId)
      if (!isActive(runtimeId) || !provider || rejected.has(runtimeId)) {
        reject(id, `插件 ${id} 需要 peerRuntime ${runtimeId} ${range}，实际未加载`)
        break
      }
      const actual = provider.manifest.version
      if (!satisfiesRange(actual, range)) {
        reject(id, `插件 ${id} 需要 peerRuntime ${runtimeId} ${range}，实际 ${actual}`)
        break
      }
    }
  }
  propagateRejections()

  const loadedEntries = new Map<string, LoadedPlugin>()
  // 4) 停用插件（含有效清单）仍加载入口以收集实体/迁移来源，保持表结构判断稳定
  for (const candidate of candidates.values()) {
    if (activeIds.has(candidate.id)) continue
    const ownErrors = checkOwnPackageDependencies(candidate.dir, candidate.id)
    if (ownErrors.length) {
      for (const message of ownErrors) errors.push({ id: candidate.id, message })
      continue
    }
    const { entry, error } = requireEntry(candidate.dir, candidate.manifest)
    if (!entry) {
      errors.push({ id: candidate.id, message: `后端入口加载失败：${error ?? '未知错误'}` })
      continue
    }
    loadedEntries.set(candidate.id, { manifest: candidate.manifest, dir: candidate.dir, entry })
  }

  // 5) 启用插件按「依赖 → 消费者」顺序加载；入口加载失败或缺自带依赖时拒绝并影响依赖方
  const activeCandidates = activeIds.size ? orderPlugins([...activeIds].map((id) => candidates.get(id)!)) : []
  const rejectedProviderMessage = (plugin: Candidate): string | null => {
    for (const dep of Object.keys(plugin.manifest.dependencies ?? {})) {
      if (rejected.has(dep)) return `插件 ${plugin.id} 缺少依赖 ${dep}（${rejected.get(dep)}）`
    }
    for (const [runtimeId, range] of Object.entries(plugin.manifest.peerRuntime ?? {})) {
      if (rejected.has(runtimeId)) {
        return `插件 ${plugin.id} 需要 peerRuntime ${runtimeId} ${range}，实际未加载（${rejected.get(runtimeId)}）`
      }
    }
    return null
  }
  for (const candidate of activeCandidates) {
    if (rejected.has(candidate.id)) continue
    const providerError = rejectedProviderMessage(candidate)
    if (providerError) {
      reject(candidate.id, providerError)
      continue
    }
    const ownErrors = checkOwnPackageDependencies(candidate.dir, candidate.id)
    if (ownErrors.length) {
      reject(candidate.id, ownErrors[0])
      continue
    }
    const { entry, error } = requireEntry(candidate.dir, candidate.manifest)
    if (!entry) {
      const message = error && error.includes('缺少依赖') ? error : `后端入口加载失败：${error ?? '未知错误'}`
      reject(candidate.id, message)
      continue
    }
    loadedEntries.set(candidate.id, { manifest: candidate.manifest, dir: candidate.dir, entry })
  }

  for (const id of [...rejected.keys()].sort()) {
    errors.push({ id, message: rejected.get(id)! })
  }

  const acceptedActive = activeCandidates.filter((c) => !rejected.has(c.id) && loadedEntries.has(c.id))
  const entities: any[] = []
  const pluginMigrations: PluginMigrationSource[] = []
  for (const plugin of loadedEntries.values()) {
    if (Array.isArray(plugin.entry.entities)) entities.push(...plugin.entry.entities)
    // 迁移来源按「所有已安装插件（含停用）」收集：停用插件的表结构必须保留，
    // 重新启用时迁移脚本才能对上版本号，不会重跑或漏跑。
    const relative = plugin.manifest.contributes?.migrations || 'migrations/index.js'
    const migrationsDir = path.dirname(path.join(plugin.dir, relative))
    if (fs.existsSync(path.join(plugin.dir, relative))) {
      pluginMigrations.push({
        pluginId: plugin.manifest.id,
        pluginVersion: plugin.manifest.version,
        dir: migrationsDir,
      })
    }
  }

  logPluginInventory(acceptedActive, candidates)

  return {
    plugins: acceptedActive.map((c) => loadedEntries.get(c.id)!),
    modules: acceptedActive.map((c) => loadedEntries.get(c.id)!.entry.module).filter(Boolean),
    entities,
    pluginMigrations,
    errors,
  }
}
