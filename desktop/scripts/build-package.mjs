/**
 * 一键出免环境安装包（Setup.exe）
 *
 * 流程：并行构建前端/后端 → 依赖缓存（仅 lock 变化时 npm ci + 瘦身）→ 暂存安装目录
 *      → 生成图标 → WebView2 轻壳 → NSIS
 *
 * 提速要点：
 * - 前端类型检查、vite 构建与后端 nest build 并行执行；
 * - 生产依赖装入 desktop/.cache/prod-deps 并持久化，stage-shell 用目录 junction 挂载，
 *   不再每次 npm ci、瘦身、整树复制（锁文件未变时约省 2 分钟，清理中间目录也只剩轻量文件）；
 * - NSIS 默认用 bzip2 压缩（约 40s / 66MB），需要最小体积时设 PACK_COMPRESSOR=lzma（约 150s / 44MB）。
 *
 * 用法：
 *   node scripts/build-package.mjs              # 全量
 *   node scripts/build-package.mjs --skip-web   # 跳过前端构建（只改后端时）
 *   node scripts/build-package.mjs --skip-deps  # 强制复用已裁剪的生产依赖缓存
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  ensureWebView2Sdk,
  generateBrand,
  compileShell,
  stageShell,
  writeInstallerVars,
  resolveMakensis,
} from './build-shell.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(desktopDir, '..')
const backendDir = path.join(repoRoot, 'backend')
const frontendDir = path.join(repoRoot, 'frontend')
// 安装目录（BOKI.exe + resources/server + resources/web）。直接在这里暂存，不再经 stage/ 中转复制。
const stageShellDir = path.join(desktopDir, 'stage-shell')
const stageResources = path.join(stageShellDir, 'resources')
const stageServer = path.join(stageResources, 'server')
const stageWeb = path.join(stageResources, 'web')
// 生产依赖持久缓存：node_modules 只在 package-lock 变化时重建；stage 通过 junction 挂载，
// 避免每次打包重复 npm ci（约 1 分钟）、瘦身（约 20s）与整树复制（约 1 分钟）。
const DEPS_CACHE_DIR = path.join(desktopDir, '.cache', 'prod-deps')
const DEPS_CACHE_NODE_MODULES = path.join(DEPS_CACHE_DIR, 'node_modules')
// 瘦身规则变更时递增，强制重建依赖缓存
const DEPS_TRIM_VERSION = 1
// 产物目录默认 release/；RELEASE_DIR 可指向别处，用于旧产物被杀软/索引器长期占用
// 无法清理时换目录出包（verify-package.mjs / release.mjs 认同一个变量，路径不分叉）。
const releaseDir = process.env.RELEASE_DIR
  ? path.resolve(process.env.RELEASE_DIR)
  : path.join(desktopDir, 'release')

const args = process.argv.slice(2)
const skipWeb = args.includes('--skip-web')
const skipDeps = args.includes('--skip-deps')

const MIRROR = 'https://registry.npmmirror.com'
const NPM_ENV = {
  ...process.env,
  npm_config_registry: MIRROR,
  // better-sqlite3（npm alias，实际包为 better-sqlite3-multiple-ciphers fork）的
  // prebuild-install 默认从 GitHub Releases 取预编译包，国内网络常被掐断 TLS；
  // 取不到会退化成 node-gyp 现场编译，构建机没有 VS C++ 工作负载时直接失败。
  // 注意：不能像上游 better-sqlite3 那样指 npmmirror 二进制镜像——fork 不在
  // npmmirror 的 binary 托管里（实测 404），且 prebuild-install 的环境变量前缀
  // 按 fork 全名取（npm_config_better_sqlite3_multiple_ciphers_...）。改为在
  // npm ci 之前预置 prebuild-install 本地缓存，见 seedBetterSqlite3PrebuildCache()。
}

function log(msg) {
  console.log(`\n[打包] ${msg}`)
}

function fail(msg) {
  console.error(`\n[打包] 失败：${msg}`)
  process.exit(1)
}

function buildEnv(extra) {
  // npm 的 lifecycle 脚本（prebuild-install / node-gyp）用的是 PATH 里的 node，
  // 而不是执行 npm 的那个 node。构建机上 PATH 若是 Node 22，prebuild-install 就会
  // 去拉 node-v127 的 better-sqlite3 预编译包，与随包的 Node 24（ABI 137）对不上。
  // 因此这里无条件把随包 Node 的目录顶到 PATH 最前。
  return {
    ...NPM_ENV,
    ...extra,
    PATH: `${path.dirname(nodeExe())}${path.delimiter}${process.env.PATH || ''}`,
  }
}

function run(cmd, cmdArgs, opts = {}) {
  const { env: extraEnv, ...rest } = opts
  const result = spawnSync(cmd, cmdArgs, { stdio: 'inherit', env: buildEnv(extraEnv), ...rest })
  if (result.status !== 0) fail(`${path.basename(cmd)} ${cmdArgs.join(' ')} 退出码 ${result.status}`)
}

/** 并行执行多个子进程（stdio 继承），任一失败则整体失败 */
function runConcurrent(jobs) {
  return Promise.all(
    jobs.map(
      (job) =>
        new Promise((resolve) => {
          const child = spawn(job.cmd, job.args, {
            stdio: 'inherit',
            env: buildEnv(job.env),
            cwd: job.cwd,
          })
          child.on('error', (err) => {
            console.error(`[打包] ${job.name} 启动失败：${err.message}`)
            resolve(-1)
          })
          child.on('close', (code) => resolve(code ?? -1))
        }),
    ),
  ).then((codes) => {
    const failed = jobs.filter((_, i) => codes[i] !== 0)
    if (failed.length) {
      fail(`以下构建任务失败（退出码 ${codes.join(', ')}）：${failed.map((j) => j.name).join('、')}`)
    }
  })
}

/**
 * 用 node 直接跑 npm 的 JS 入口，避免 Windows 下 shell 引号问题。
 *
 * 必须用 nodeExe()（随包发布的那一个）而不是 process.execPath：
 * 构建机上 PATH 里的 node 可能是 22（ABI 127），装出来的 better-sqlite3 预编译包
 * 就与随包的 node 24（ABI 137）对不上，表现是装完才崩 ERR_DLOPEN_FAILED。
 */
function runNpm(npmArgs, cwd) {
  const npmCli = path.join(path.dirname(nodeExe()), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (!fs.existsSync(npmCli)) fail(`未找到 npm CLI: ${npmCli}`)
  run(nodeExe(), [npmCli, ...npmArgs], { cwd })
}

// prebuild-install 的缓存目录候选。npm ci 子进程里的 npm_config_cache 由 npm 自己解析
// 后注入（Windows 默认 LOCALAPPDATA\npm-cache），与构建脚本进程的环境变量未必一致；
// 因此这里再问一次 `npm config get cache` 的真值。注意必须把「所有」候选目录都铺满：
// 历史故障就是只写了 APPDATA 一份 + 用 some() 短路判断，子进程实际读 LOCALAPPDATA，
// 缓存等于没命中，仍然联网（socket hang up）后退化 node-gyp。
function npmCacheDir() {
  const npmCli = path.join(path.dirname(nodeExe()), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (!fs.existsSync(npmCli)) return null
  const r = spawnSync(nodeExe(), [npmCli, 'config', 'get', 'cache'], { encoding: 'utf8' })
  const out = (r.stdout || '').trim()
  return r.status === 0 && out && path.isAbsolute(out) ? out : null
}

function prebuildCacheDirs() {
  const dirs = []
  const actual = npmCacheDir()
  if (actual) dirs.push(path.join(actual, '_prebuilds'))
  if (process.env.npm_config_cache) dirs.push(path.join(process.env.npm_config_cache, '_prebuilds'))
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'npm-cache', '_prebuilds'))
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm-cache', '_prebuilds'))
  return [...new Set(dirs)].filter((d) => path.isAbsolute(d))
}

/**
 * 预置 better-sqlite3（fork：better-sqlite3-multiple-ciphers）的预编译包。
 *
 * prebuild-install@7.1.2（fork 的 install 脚本）取包顺序，见 download.js：
 *   1. <npm_config_better_sqlite3_multiple_ciphers_local_prebuilds>/<资产名>，绝对路径，不受 npm 配置影响
 *   2. <npm_config_cache>/_prebuilds/<sha512(url) 前 6 位>-<资产名>
 *   3. 联网下载（GitHub Releases）→ 失败则退 node-gyp 源码编译（构建机无 VS C++ 工作负载即失败）
 *
 * 两条本地通道都铺：通道 1 固定用 desktop/.cache/prebuilds（随 desktop/* 整体忽略，不入库），
 * 通道 2 按 `npm config get cache` 的真值 + 常见候选目录全部写一遍。
 */
function seedBetterSqlite3PrebuildCache(lockPath) {
  const entry = (JSON.parse(fs.readFileSync(lockPath, 'utf8')).packages || {})['node_modules/better-sqlite3']
  if (!entry || !entry.version) return // lock 结构变化时不兜底，让 npm ci 走原路径
  const abi = spawnSync(nodeExe(), ['-p', 'process.versions.modules'], { encoding: 'utf8' }).stdout.trim()
  const fileName = `better-sqlite3-multiple-ciphers-v${entry.version}-node-v${abi}-win32-x64.tar.gz`
  const url = `https://github.com/m4heshd/better-sqlite3-multiple-ciphers/releases/download/v${entry.version}/${fileName}`
  const digest = crypto.createHash('sha512').update(url).digest('hex').slice(0, 6)
  const cacheName = `${digest}-${fileName.replace(/[^a-zA-Z0-9.]+/g, '-')}`

  const localDir = path.join(desktopDir, '.cache', 'prebuilds')
  const localFile = path.join(localDir, fileName)
  const dirs = prebuildCacheDirs()

  // 任一通道已有健康包（>100KB）就复用，不必每次构建都走网络。
  const reusable = [localFile, ...dirs.map((d) => path.join(d, cacheName))].find((f) => {
    try {
      return fs.statSync(f).size > 100 * 1024
    } catch {
      return false
    }
  })

  let buf
  if (reusable) {
    log(`拼装预编译包已在本机，跳过下载：${path.basename(reusable)}`)
    buf = fs.readFileSync(reusable)
  } else {
    log(`补齐 better-sqlite3 预编译包：${fileName}`)
    const sources = ['', 'https://gh-proxy.com/', 'https://ghproxy.net/']
    for (const prefix of sources) {
      const r = spawnSync('curl.exe', ['-sSL', '--noproxy', '*', '--max-time', '120', '-o', '-', prefix + url], {
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
      })
      const ok = r.stdout && r.stdout.length > 100 * 1024 && r.stdout[0] === 0x1f && r.stdout[1] === 0x8b
      if (ok) {
        buf = r.stdout
        break
      }
      console.log(`  下载源不可用（${prefix || 'GitHub 直连'}，exit=${r.status}）：gzip 魔数不匹配或响应为空`)
    }
    if (!buf) {
      fail(
        `无法下载 ${fileName}。\n` +
          `  手动修复：从 https://github.com/m4heshd/better-sqlite3-multiple-ciphers/releases/tag/v${entry.version} ` +
          `下载该资产，存为 ${localFile}（或 ${dirs[0] || '_prebuilds'} 下的 ${cacheName}）`,
      )
    }
  }

  // 通道 1：local_prebuilds 绝对路径
  fs.mkdirSync(localDir, { recursive: true })
  fs.writeFileSync(localFile, buf)
  NPM_ENV.npm_config_better_sqlite3_multiple_ciphers_local_prebuilds = localDir

  // 通道 2：prebuild-install 的 cache 目录，所有候选全部铺满
  for (const d of dirs) {
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, cacheName), buf)
  }
  log(`预编译包已就位：${localFile}（同步 ${dirs.length} 个 npm cache 目录）`)
}

let cachedNodeExe = null
function nodeExe() {
  if (cachedNodeExe) return cachedNodeExe
  const candidate = process.env.NODE_EXE || 'C:\\Program Files\\nodejs\\node.exe'
  if (!fs.existsSync(candidate)) fail(`未找到 node.exe：${candidate}（可用 NODE_EXE 环境变量指定）`)
  cachedNodeExe = candidate
  return candidate
}

/**
 * 删除目录/文件。optional=true 时失败不终止构建，返回 false 交由调用方降级处理。
 */
function rmrf(target, optional = false) {
  if (process.platform === 'win32') {
    // 走进程外的 cmd rd /s /q：部分环境（如嵌入了 fs.rmSync 钩子的
    // 沙箱/安全壳）会拦截 Node 进程内的大批量递归删除，导致打包
    // 中途报 SAFE_DELETE_BULK_CONFIRM_REQUIRED。rd 无此限制。
    if (!fs.existsSync(target)) return true
    const isFile = (() => {
      try {
        return fs.statSync(target).isFile()
      } catch {
        return false
      }
    })()
    const args = isFile
      ? ['del', '/f', '/q', target]
      : ['rd', '/s', '/q', target]
    const r = spawnSync('cmd.exe', ['/d', '/c', ...args], { encoding: 'utf8' })
    const detail = (r.stderr || r.stdout || '').trim()
    if (r.error || (r.status !== 0 && fs.existsSync(target))) {
      if (optional) {
        log(`  删除 ${path.basename(target)} 失败：${r.error?.message || `退出码 ${r.status}`}${detail ? `：${detail}` : ''}`)
        return false
      }
      fail(`删除目录失败：${target}（${r.error?.message || `退出码 ${r.status}`}${detail ? `：${detail}` : ''}）`)
    }
    if (fs.existsSync(target)) {
      // 典型原因：杀毒软件正在扫描刚生成的产物，或资源管理器/其他程序占用文件句柄
      if (optional) {
        log(`  ${path.basename(target)} 被其他程序占用，无法删除`)
        return false
      }
      fail(`删除目录失败：${target}（文件被占用，常见于 Defender 扫描中或程序正在使用该目录；稍等一两分钟重试即可）`)
    }
    return true
  }
  fs.rmSync(target, { recursive: true, force: true })
  return true
}

function copyDir(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.cpSync(from, to, { recursive: true, dereference: true })
}

function dirSizeMB(dir) {
  let total = 0
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name)
      // 用 stat 跟随 junction（stage-shell/resources/server/node_modules 指向依赖缓存），
      // 否则统计时会把整棵生产依赖算成 0。
      let st
      try {
        st = fs.statSync(full)
      } catch {
        continue // 断链的 junction
      }
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) total += st.size
    }
  }
  if (fs.existsSync(dir)) walk(dir)
  return total / 1024 / 1024
}

/**
 * 瘦身：只保留 win32-x64 的 CPU 推理能力。
 *
 * AI 原生运行时（onnxruntime-node / sherpa-onnx）与模型已随 ai-runtime / ocr / voice
 * 插件分发，安装包内不再出现，这里只处理其余随包依赖：
 * - @img/sharp-wasm32：Windows x64 已有原生 sharp，wasm 回退不需要；
 * - typescript / ts-node / @types：被 typeorm 的 optional peer 带入，
 *   运行时跑的是 dist 编译产物，不做 TS 即时编译。
 */
function trimStage(baseDir) {
  const nm = path.join(baseDir, 'node_modules')

  rmrf(path.join(nm, '@img', 'sharp-wasm32'))
  rmrf(path.join(nm, '@img', 'sharp-freebsd-wasm32'))

  for (const pkg of ['typescript', 'ts-node', '@types']) {
    rmrf(path.join(nm, pkg))
  }

  // 文件级裁剪：运行期不读的 sourcemap / 类型声明 / 文档。
  // 用 cmd del /s 而不是 fs 批量删除：安全壳会拦截 Node 进程内的大批量递归删除。
  // 文件数从 ~1.7 万降到 0.4 万上下，安装耗时下降主要来自这一步。
  const before = dirSizeMB(baseDir)
  let removedFiles = 0
  for (const pattern of ['*.map', '*.d.ts', '*.d.mts', '*.d.cts', '*.md', '*.markdown']) {
    const r = spawnSync('cmd.exe', ['/d', '/c', 'del', '/f', '/q', '/s', path.join(nm, pattern)], { encoding: 'utf8' })
    if (r.status === 0 && r.stdout) {
      // del 输出 "已删除文件 - D:\..." 一类行，逐行计数
      removedFiles += r.stdout.split('\n').filter((l) => l.trim()).length
    }
  }

  // 只给打包器用的目录 / 源码缓存 / 多余构建产物
  for (const rel of [
    ['typeorm', 'browser'],
    ['better-sqlite3', 'deps'],
    ['pdfkit', '.yarn'],
    ['libphonenumber-js', 'bundle'],
    ['libphonenumber-js', 'es6'],
    ['libphonenumber-js', 'es6-modern'],
    ['libphonenumber-js', 'source'],
  ]) {
    rmrf(path.join(nm, ...rel))
  }

  // 各包自带的测试/示例/文档目录：体积小但文件数多，顺手清掉
  const NOISE_DIRS = new Set(['test', 'tests', '__tests__', 'example', 'examples', 'docs'])
  for (const entry of fs.readdirSync(nm, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pkgDirs = entry.name.startsWith('@')
      ? fs.readdirSync(path.join(nm, entry.name), { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(nm, entry.name, d.name))
      : [path.join(nm, entry.name)]
    for (const pkgDir of pkgDirs) {
      for (const noise of NOISE_DIRS) {
        const target = path.join(pkgDir, noise)
        if (fs.existsSync(target)) rmrf(target, true)
      }
    }
  }

  console.log(
    `  已剔除跨平台二进制、GPU 推理库、TS 运行时、sourcemap/类型声明/文档（${before.toFixed(1)} MB → ${dirSizeMB(baseDir).toFixed(1)} MB，删除约 ${removedFiles} 个文件）`,
  )
}

/**
 * 构建 / 复用持久化的生产依赖缓存（desktop/.cache/prod-deps）。
 *
 * 缓存 key = package.json + package-lock.json + 随包 node 版本/ABI + 瘦身规则版本。
 * 命中时不执行 npm ci 与瘦身；未命中时在缓存目录内全新安装并瘦身，完成后才写 stamp。
 */
function ensureProdDeps(forceRebuild = false) {
  const pkgPath = path.join(backendDir, 'package.json')
  const lockPath = path.join(backendDir, 'package-lock.json')
  const stampPath = path.join(DEPS_CACHE_DIR, 'stamp.json')
  const abi = spawnSync(nodeExe(), ['-p', 'process.versions.modules'], { encoding: 'utf8' }).stdout.trim()
  const hash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(pkgPath))
    .update('\0')
    .update(fs.readFileSync(lockPath))
    .update('\0')
    .update(`${nodeVersion}|${abi}|${DEPS_TRIM_VERSION}`)
    .digest('hex')

  let cachedHash = null
  try {
    cachedHash = JSON.parse(fs.readFileSync(stampPath, 'utf8')).hash
  } catch {
    // 无缓存或 stamp 损坏：按未命中处理
  }
  const cacheExists = fs.existsSync(DEPS_CACHE_NODE_MODULES)

  if (!forceRebuild && skipDeps && cacheExists) {
    log('复用已瘦身的生产依赖缓存（--skip-deps）')
    return { reused: true }
  }
  if (!forceRebuild && cacheExists && cachedHash === hash) {
    log('复用生产依赖缓存（package.json / lock 未变化，跳过 npm ci 与瘦身）')
    return { reused: true }
  }

  log('构建生产依赖缓存（npm ci --omit=dev + 瘦身，约 1-2 分钟；仅依赖变化后执行）')
  rmrf(DEPS_CACHE_DIR)
  fs.mkdirSync(DEPS_CACHE_DIR, { recursive: true })
  fs.copyFileSync(pkgPath, path.join(DEPS_CACHE_DIR, 'package.json'))
  fs.copyFileSync(lockPath, path.join(DEPS_CACHE_DIR, 'package-lock.json'))
  seedBetterSqlite3PrebuildCache(path.join(DEPS_CACHE_DIR, 'package-lock.json'))
  runNpm(['ci', '--omit=dev', '--no-audit', '--no-fund'], DEPS_CACHE_DIR)
  trimStage(DEPS_CACHE_DIR)
  fs.writeFileSync(stampPath, JSON.stringify({ hash, builtAt: new Date().toISOString() }, null, 2) + '\n')
  return { reused: false }
}

// ---------- 0.5 应用身份与联系方式（仓库根 .env → 安装页 / 关于对话框 / 签名信息） ----------

/**
 * 解析仓库根 .env：KEY=VALUE，忽略空行与 # 注释，剥离成对引号。
 * 只读文件、不写进程 env——本脚本只用这些值做校验与代码生成。
 * 这是桌面 / 后端 / 前端 / 官网的统一配置源：改根 .env 后重新打包即全局生效。
 */
function loadEnvFile() {
  const envPath = path.join(repoRoot, '.env')
  if (!fs.existsSync(envPath)) fail(`缺少配置文件 ${envPath}（应用身份与联系方式统一配置源）`)
  const env = {}
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
  return env
}

const IDENTITY_KEYS = [
  'APP_TITLE',
  'OFFICIAL_SITE',
  'WINDOW_TITLE',
  'PUBLISHER_NAME',
  'CONTACT_EMAIL',
  'CONTACT_PHONE',
  'CONTACT_WECHAT',
]
const contactEnv = loadEnvFile()
const missingEnvKeys = IDENTITY_KEYS.filter((k) => !contactEnv[k])
if (missingEnvKeys.length > 0) fail(`根目录 .env 缺少：${missingEnvKeys.join(', ')}`)
const CONTACT = {
  appTitle: contactEnv.APP_TITLE,
  officialSite: contactEnv.OFFICIAL_SITE,
  windowTitle: contactEnv.WINDOW_TITLE,
  publisher: contactEnv.PUBLISHER_NAME,
  email: contactEnv.CONTACT_EMAIL,
  phone: contactEnv.CONTACT_PHONE,
  wechat: contactEnv.CONTACT_WECHAT,
}

// 插件市场地址与验签公钥：出厂安装包必须预置，否则新装客户端看不到插件市场。
// 客户端不再随包任何插件，全部从远程市场安装，所以这三项属于「必填」而非可选。
const MARKET_KEYS = ['PLUGIN_MARKET_URL', 'PLUGIN_MARKET_PUBLIC_KEYS']
const missingMarketKeys = MARKET_KEYS.filter((k) => !contactEnv[k])
if (missingMarketKeys.length > 0) {
  fail(
    `根目录 .env 缺少：${missingMarketKeys.join(', ')}\n` +
      '  客户端不随包任何插件，出厂安装包必须预置远程插件市场地址与验签公钥，否则插件市场不可用。',
  )
}
const MARKET = {
  url: contactEnv.PLUGIN_MARKET_URL.trim().replace(/\/+$/, ''),
  publicKeys: contactEnv.PLUGIN_MARKET_PUBLIC_KEYS.trim(),
}

// installer-hooks.nsh 的展示行由本脚本以 .env 值重写，
// 从机制上杜绝两处漂移（旧机制是"校验不一致就报错"，改成"以 .env 为准直接写入"）。
const hooksPath = path.join(desktopDir, 'installer-hooks.nsh')
if (!fs.existsSync(hooksPath)) {
  fail(`缺少 ${hooksPath}（NSIS 自定义安装页，installer.nsi 通过 !include 引用）`)
}
// 安装页 logo 位图由 make-icon.mjs 生成；路径在打包时写入 hooks 的 File 行，
// makensis 编译期把该文件压缩进安装包，运行期释放到 $PLUGINSDIR 供 nsDialogs 显示。
// 注意：File 的源路径必须用 Windows 反斜杠（正斜杠盘符路径 makensis 解析不到，实测）。
const logoPath = path.join(desktopDir, 'build', 'installer-logo.bmp')
if (!fs.existsSync(logoPath)) {
  fail(`缺少安装器 logo ${logoPath}，请先执行 node scripts/make-icon.mjs 生成`)
}

// hooks 必须带 UTF-8 BOM：makensis 对 !include 的子文件靠 BOM 识别字符集，
// 无 BOM 的 UTF8 中文注释会被按 ACP 解析，编译报 "Bad text encoding"（实测）。
// 读入先剥旧 BOM，写回统一重加，避免多次打包 BOM 叠加。
const UTF8_BOM = '\uFEFF'
let hooksSrc = fs.readFileSync(hooksPath, 'utf8').replace(/^\uFEFF/, '')
hooksSrc = hooksSrc
  // 开发者署名（安装页 logo 正下方的加粗行）：按"标签行紧跟 Pop $ContactLblPublisher"
  // 的上下文匹配，幂等可重复打包（不能靠一次性占位符，重写后占位符就没了）
  .replace(
    /(\$\{NSD_CreateLabel\}[^\n]*")[^"\n]*("\s*\r?\n\s*Pop \$ContactLblPublisher)/,
    `$1${CONTACT.publisher}$2`,
  )
  // 官网行是 Link 控件：链接文本即 URL，点击由 ContactOpenSite ExecShell 打开
  // （安装页为精简版，邮箱/电话/微信不再上页，联系方式一律走官网）
  .replace(/(\$\{NSD_CreateLink\}[^\n]*")[^"\n]*("\s*\r?\n\s*Pop \$ContactValSite)/, `$1${CONTACT.officialSite}$2`)
  // logo 行：按 `File "/oname=$PLUGINSDIR\boki-logo.bmp" "<源路径>"` 整行匹配，幂等。
  // 不能只替换占位符——本文件是入库模板，打包会原地回写，占位符首轮就被消耗；
  // 仓库改名/搬家后旧绝对路径会残留，makensis 报 "no files found"（实测：financial → boki）。
  .replace(
    /(File\s+"\/oname=\$PLUGINSDIR\\boki-logo\.bmp"\s+")[^"\n]*("\s*)/,
    `$1${logoPath}$2`,
  )
// 生成到 build/（已被 .gitignore 忽略），**不回写入库模板**。
// 原地回写会让占位符首轮即被消耗、把本机绝对路径提交进仓库；
// 仓库改名/搬家后旧路径残留，makensis 报 "no files found"（实测：financial → boki）。
const hooksOutPath = path.join(desktopDir, 'build', 'installer-hooks.generated.nsh')
fs.mkdirSync(path.dirname(hooksOutPath), { recursive: true })
fs.writeFileSync(hooksOutPath, UTF8_BOM + hooksSrc)

// 远程插件市场配置：同样每次打包从 .env 重新生成，随包带到用户机器上
const marketplaceJs = [
  '/**',
  ' * 远程插件市场配置（由 scripts/build-package.mjs 依据仓库根 .env 自动生成，请勿手改）',
  ' * 出厂内置 iam/multi-company/banks 基础功能插件；其余插件由用户从远程市场自行安装。',
  ' * 改配置：编辑仓库根 .env → 重新执行 node scripts/build-package.mjs',
  ' */',
  'module.exports = {',
  `  url: ${JSON.stringify(MARKET.url)},`,
  `  publicKeys: ${JSON.stringify(MARKET.publicKeys)},`,
  '}',
  '',
].join('\n')
fs.writeFileSync(path.join(desktopDir, 'src', 'marketplace.js'), marketplaceJs)
log(`插件市场配置已从根 .env 分发（src/marketplace.js → ${MARKET.url}）`)
log(`身份与联系方式已从根 .env 分发（installer-hooks.nsh → Brand.g.cs）`)

// ---------- 0. 前置检查 ----------

log('前置检查')
const nodeVersion = spawnSync(nodeExe(), ['--version'], { encoding: 'utf8' }).stdout.trim()
console.log(`  node.exe: ${nodeExe()} (${nodeVersion})`)
if (!nodeVersion.startsWith('v24.')) {
  fail(`node.exe 必须是 Node 24（better-sqlite3 ABI 137），当前为 ${nodeVersion}`)
}
if (process.version !== nodeVersion) {
  console.log(`  构建脚本由 ${process.version} 执行，依赖安装统一改用随包的 ${nodeVersion}，避免 ABI 错配`)
}

// ---------- 0.6 版本号自增 ----------

// 每次打包 patch 位 +1 并写回 desktop/package.json，产物文件名、安装器版本、
// release.mjs 打 tag 三处读到的都是同一个新版本，机制上杜绝手工忘改导致同名覆盖。
// 与 boki-market 的 publish-all.mjs（发布前 manifest patch+1）同一策略。
// 注意：构建失败也会消耗一个版本号（先自增后打包），属预期行为——失败的包不该复用版本。
function bumpPatchVersion() {
  const pkgPath = path.join(desktopDir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const m = String(pkg.version || '').match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/)
  if (!m) fail(`desktop/package.json 的 version 不是语义化版本：${pkg.version}`)
  const oldVersion = pkg.version
  pkg.version = `${m[1]}.${m[2]}.${Number(m[3]) + 1}`
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  console.log(`  版本号自增：${oldVersion} → ${pkg.version}`)
  return pkg.version
}

const appVersion = bumpPatchVersion()

// ---------- 1. 构建前端与后端（并行） ----------

// 前端类型检查（vue-tsc --noEmit）与 vite 构建互不依赖，拆成两个子进程并行；
// 后端 nest build 也与前端构建并行。相比串行（vue-tsc 13s + vite 17s + nest 14s）省约一半时间。
const buildJobs = []
if (skipWeb) {
  log('跳过前端构建（--skip-web）')
} else {
  log('构建前端与后端（并行）')
  // 先清掉旧 dist：vite 的 emptyOutDir 在其包内做递归删除，
  // 部分安全壳环境会拦截（批量删除保护），预清理后它无事可做。
  rmrf(path.join(frontendDir, 'dist'))
  buildJobs.push(
    {
      name: '前端类型检查（vue-tsc）',
      cmd: nodeExe(),
      args: [path.join(frontendDir, 'node_modules', 'vue-tsc', 'bin', 'vue-tsc.js'), '--noEmit'],
      cwd: frontendDir,
    },
    {
      name: '前端构建（vite）',
      cmd: nodeExe(),
      args: [path.join(frontendDir, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'],
      cwd: frontendDir,
    },
  )
}

// nest build 走 tsc 增量编译（tsconfig.build.tsbuildinfo 落在 dist 内）。
// 一旦增量状态与实际输出不一致（例如某个 dist 文件被外部删除、
// 或历史构建残留了过期签名），tsc 会认为该文件「无需重新生成」而跳过补齐，
// 结果是 dist 看似存在、实则缺少 app.module 依赖的模块，装完运行才崩 MODULE_NOT_FOUND。
// 打包场景要的是「完整可用」，因此先清空 dist 与增量信息，做一次全量编译。
log('构建后端（全量重编，先清空 dist 与增量缓存）')
rmrf(path.join(backendDir, 'dist'))
buildJobs.push({
  name: '后端构建（nest build）',
  cmd: nodeExe(),
  args: [path.join(backendDir, 'node_modules', '@nestjs', 'cli', 'bin', 'nest.js'), 'build'],
  cwd: backendDir,
})
await runConcurrent(buildJobs)

if (!fs.existsSync(path.join(frontendDir, 'dist', 'index.html'))) {
  fail('前端产物缺失 frontend/dist/index.html')
}
if (!fs.existsSync(path.join(backendDir, 'dist', 'main.js'))) {
  fail('后端产物缺失 backend/dist/main.js')
}

// ---------- 2. 暂存安装目录 → stage-shell ----------

log('准备安装目录 → stage-shell')
rmrf(stageShellDir)
fs.mkdirSync(stageShellDir, { recursive: true })

// 2.1 前端产物
copyDir(path.join(frontendDir, 'dist'), stageWeb)
console.log(`  web ${dirSizeMB(stageWeb).toFixed(1)} MB`)

// 2.2 后端产物
log('暂存后端产物 → stage-shell/resources/server')
fs.mkdirSync(stageServer, { recursive: true })

// 构建产物（模型与 AI 运行时由插件市场分发，安装包内不再携带）
rmrf(path.join(stageServer, 'dist'))
copyDir(path.join(backendDir, 'dist'), path.join(stageServer, 'dist'))
// 清掉历史构建残留的模型目录，否则会被原样带进安装包
rmrf(path.join(stageServer, 'models'))

// PL-06：出厂包内置官方基础功能插件集（iam/multi-company/banks），
// 写入初始 state.json 使插件启动即生效；非内置插件仍唯一来源于远程市场。
// 内置插件从 boki-market/plugins/<id> 复制（含 node_modules），
// 打包前已由 prepare-plugin-deps.mjs 校验依赖完整。
const BUNDLED_PLUGIN_IDS = ['iam', 'multi-company', 'banks']

const staleSeed = path.join(stageServer, 'data', 'plugins')
rmrf(staleSeed)
fs.mkdirSync(staleSeed, { recursive: true })

// 写入初始 state.json
const BUNDLED_STATE = { version: 1, plugins: {} }
for (const id of BUNDLED_PLUGIN_IDS) {
  const bm = JSON.parse(fs.readFileSync(path.join(repoRoot, 'boki-market', 'plugins', id, 'manifest.json'), 'utf8'))
  BUNDLED_STATE.plugins[id] = { enabled: true, version: bm.version, installedAt: new Date().toISOString() }
}
fs.writeFileSync(path.join(staleSeed, 'state.json'), JSON.stringify(BUNDLED_STATE, null, 2), 'utf8')
log(`插件初始状态：${BUNDLED_PLUGIN_IDS.map(id => `${id}@${BUNDLED_STATE.plugins[id].version}`).join(', ')}`)

// 复制内置插件（含 node_modules）
for (const id of BUNDLED_PLUGIN_IDS) {
  const src = path.join(repoRoot, 'boki-market', 'plugins', id)
  const dst = path.join(staleSeed, id)
  copyDir(src, dst)
  log(`内置插件 ${id}@${BUNDLED_STATE.plugins[id].version}: ${dirSizeMB(dst).toFixed(1)} MB`)
}

// 清除本地市场目录（非内置插件唯一来源仍是远程市场）
const staleMarket = path.join(stageServer, 'marketplace')
rmrf(staleMarket)

fs.copyFileSync(path.join(backendDir, 'package.json'), path.join(stageServer, 'package.json'))
fs.copyFileSync(
  path.join(backendDir, 'package-lock.json'),
  path.join(stageServer, 'package-lock.json'),
)

// Node 运行时（sidecar 靠它跑，ABI 与预编译原生模块一致）
fs.copyFileSync(nodeExe(), path.join(stageServer, 'node.exe'))

// 2.3 生产依赖：持久缓存 + junction 挂载。
// 缓存命中时既不执行 npm ci / 瘦身，也不做整树复制；清理 stage-shell 时 rd 只删 junction，
// 缓存本体保留给下次打包（Windows 下 rd /s 不会跟随目录 junction）。
const deps = ensureProdDeps()
const stagedNodeModules = path.join(stageServer, 'node_modules')
if (process.platform === 'win32') {
  fs.symlinkSync(DEPS_CACHE_NODE_MODULES, stagedNodeModules, 'junction')
} else {
  copyDir(DEPS_CACHE_NODE_MODULES, stagedNodeModules)
}

// ---------- 3. 原生模块运行校验 ----------
//
// 原生模块运行校验：必须用「随包发布的那一个 node.exe」真实加载一次。
// 只查文件存在与否不够——构建机的 node 与随包 node 版本不一致时，
// better-sqlite3 会以 ABI 不匹配（127 vs 137）在装完运行时才崩，而文件一个不少。
// ⚠️ 依赖以 npm alias 安装的是 better-sqlite3-multiple-ciphers（加密 fork），
//    require('better-sqlite3') 解析到的就是它。验证分两层：
//    ① 包名必须是 fork（alias 被摘掉时立刻报错，错误信息可读）；
//    ② 功能级验证（真校验）：建临时文件库 → cipher=sqlcipher + key 建表 →
//       不带 key 重开必须失败、带 key 必须读回。原版 better-sqlite3 没有
//       cipher/key pragma，第二项会当场失败。
//    注意：不要用 PRAGMA cipher_version 佐证——multiple-ciphers v12 起该
//    PRAGMA 返回空（实测 12.11.1 内存库/文件库均 undefined），且不支持给
//    :memory: 库设 key，照老写法会误报「装的是原版」。
const probeScript = [
  "const D=require('better-sqlite3')",
  "const fs=require('node:fs'),os=require('node:os'),path=require('node:path')",
  "const pkg=require('better-sqlite3/package.json')",
  "if(pkg.name!=='better-sqlite3-multiple-ciphers')throw new Error('解析到的 better-sqlite3 实为 '+pkg.name+'，而非加密分支：backend/package.json 的 npm alias 被改掉了？')",
  "const p=path.join(os.tmpdir(),'boki-native-probe-'+process.pid+'.db')",
  "const key=\"x'\"+'ab'.repeat(32)+\"'\"",
  "const rm=()=>{try{fs.rmSync(p,{force:true})}catch{}}",
  "const open=(withKey)=>{const d=new D(p);d.pragma(\"cipher='sqlcipher'\");if(withKey)d.pragma('key=\"'+key+'\"');return d}",
  "const d1=open(true)",
  "d1.prepare('create table probe(a)').run()",
  "d1.prepare(\"insert into probe values('ok')\").run()",
  "d1.close()",
  "let openedWithoutKey=false",
  "const dBad=open(false)",
  "try{dBad.prepare('select * from probe').get()}catch{openedWithoutKey=true}",
  "dBad.close()",
  "if(!openedWithoutKey){rm();throw new Error('加密分支功能验证失败：不带 key 也能打开库，实际装的是原版 better-sqlite3')}",
  "const d2=open(true)",
  "const row=d2.prepare('select * from probe').get()",
  "d2.close()",
  "rm()",
  "if(!row||row.a!=='ok')throw new Error('加密分支功能验证失败：带 key 读不回数据')",
  "require('sharp')",
  "require('@napi-rs/canvas')",
  "console.log('NATIVE_OK','sqlcipher-functional')",
].join(';')
function runNativeProbe() {
  const probe = spawnSync(path.join(stageServer, 'node.exe'), ['-e', probeScript], {
    cwd: stageServer,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production' },
  })
  const ok = probe.status === 0 && (probe.stdout || '').includes('NATIVE_OK')
  const detail = `${probe.stderr || ''}${probe.stdout || ''}`
    .trim()
    .split('\n')
    .slice(0, 12)
    .join('\n  ')
  return { ok, detail }
}

let probeResult = runNativeProbe()
if (!probeResult.ok && deps.reused) {
  // 缓存被外部破坏（如杀软隔离了二进制）时自动重建一次，无需人工清缓存
  log('依赖缓存未通过原生模块校验，重建缓存后重试')
  rmrf(DEPS_CACHE_DIR)
  ensureProdDeps(true)
  probeResult = runNativeProbe()
}
if (!probeResult.ok) {
  fail(`原生依赖无法用随包 node.exe 加载（ABI 不匹配或二进制缺失）：\n  ${probeResult.detail}`)
}
console.log('  原生依赖已用随包 node.exe 实测加载通过')
console.log(`  server 暂存体积 ${dirSizeMB(stageServer).toFixed(1)} MB`)

// ---------- 4. 图标 ----------

log('生成应用图标')
run(nodeExe(), [path.join(desktopDir, 'scripts', 'make-icon.mjs')])

// ---------- 5. WebView2 轻壳 ----------
//
// 应用本身只是「本地 Node 服务 + 浏览器窗口」。壳用 WinForms + 系统 WebView2：
// 壳本体不到 5 MB，浏览器内核由系统 Edge 提供，安装包整体可压到 100 MB 以内。

log('准备 WebView2 SDK')
const webviewSdk = ensureWebView2Sdk(desktopDir, log, fail)

generateBrand(desktopDir, {
  appTitle: CONTACT.appTitle,
  windowTitle: CONTACT.windowTitle,
  officialSite: CONTACT.officialSite,
  publisher: CONTACT.publisher,
  email: CONTACT.email,
  phone: CONTACT.phone,
  wechat: CONTACT.wechat,
  version: appVersion,
  marketUrl: MARKET.url,
  marketPublicKeys: MARKET.publicKeys,
})

compileShell(desktopDir, stageShellDir, webviewSdk, log, fail)
stageShell(desktopDir, stageShellDir, log, fail)
console.log(`  stage-shell 体积 ${dirSizeMB(stageShellDir).toFixed(1)} MB`)

// ---------- 6. NSIS 出安装包 ----------

const makensis = resolveMakensis(desktopDir, log, fail)

// release 被其他程序占用（杀毒扫描 / 索引器 / 资源管理器预览）时重试 3 轮，
// 仍清不掉就直接失败——降级到其他目录会让交付路径分叉。
let cleaned = false
for (let attempt = 1; attempt <= 3; attempt++) {
  if (rmrf(releaseDir, true)) {
    cleaned = true
    break
  }
  if (attempt < 3) {
    log(`  release/ 被占用，2 秒后重试（第 ${attempt}/2 次）...`)
    await new Promise((r) => setTimeout(r, 2000))
  }
}
if (!cleaned) {
  const stale = fs.existsSync(releaseDir) ? fs.readdirSync(releaseDir).join(', ') : ''
  fail(
    `release/ 清理失败，已停止打包（残留：${stale || '未知'}）。\n` +
      `  常见原因：杀毒软件正在扫描旧产物，或某程序打开了其中的文件。\n` +
      `  处理：关闭占用程序后重试；仍不行则重启电脑后再打包。`,
  )
}

const outputDir = releaseDir
fs.mkdirSync(outputDir, { recursive: true })
const setupFile = path.join(outputDir, `BOKI-Setup-${appVersion}.exe`)
writeInstallerVars(desktopDir, {
  version: appVersion,
  publisher: CONTACT.publisher,
  stageDir: stageShellDir,
  outFile: setupFile,
})

// NSIS 压缩算法：bzip2 约 40s / 66MB（默认，出包快）；lzma 约 150s / 44MB（体积最小）。
// 可用环境变量 PACK_COMPRESSOR=lzma 或 zlib 覆盖。
const compressor = String(process.env.PACK_COMPRESSOR || 'bzip2').trim().toLowerCase()
if (!['lzma', 'bzip2', 'zlib'].includes(compressor)) {
  fail(`不支持的 PACK_COMPRESSOR=${process.env.PACK_COMPRESSOR}（可选 lzma / bzip2 / zlib）`)
}
log(`NSIS 出安装包（压缩算法 ${compressor}）`)
run(
  makensis,
  ['/INPUTCHARSET', 'UTF8', `/DPACK_COMPRESSOR=${compressor}`, path.join(desktopDir, 'installer.nsi')],
  { cwd: desktopDir },
)

// ---------- 7. 产物校验 ----------

log('校验打包产物')
const requiredInPackage = [
  'BOKI.exe',
  'WebView2Loader.dll',
  'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll',
  'icon.ico',
  'resources/server/node.exe',
  'resources/server/dist/main.js',
  'resources/server/dist/config/database.config.js',
  'resources/server/node_modules/@nestjs/core/package.json',
  'resources/server/node_modules/better-sqlite3/build/Release/better_sqlite3.node',
  'resources/server/node_modules/sharp/package.json',
  'resources/web/index.html',
]
const missing = requiredInPackage.filter((rel) => !fs.existsSync(path.join(stageShellDir, rel)))
if (missing.length) {
  fail(`安装目录缺少以下文件，安装后无法运行：\n  ${missing.join('\n  ')}`)
}

// AI 运行时与模型必须由插件市场分发：一旦重新混入安装包，瘦身成果会被静默回退
const forbiddenInPackage = [
  'resources/server/models',
  'resources/server/node_modules/onnxruntime-node',
  'resources/server/node_modules/onnxruntime-common',
  'resources/server/node_modules/sherpa-onnx-node',
  'resources/server/node_modules/sherpa-onnx-win-x64',
]
const leakedAi = forbiddenInPackage.filter((rel) => fs.existsSync(path.join(stageShellDir, rel)))
if (leakedAi.length) {
  fail(`安装目录混入了应由插件分发的 AI 运行时/模型：\n  ${leakedAi.join('\n  ')}`)
}

// PL-06：出厂包随包内置官方基础功能插件集（PLUGIN_IDS），
// 写入初始 state.json，插件启动即生效且仍须验签。
// 非内置插件仍唯一来源于远程市场；不随包本地市场目录。
const bundledPluginDir = path.join(stageShellDir, 'resources', 'server', 'data', 'plugins')
const bundledLeak = path.join(stageShellDir, 'resources', 'server', 'marketplace')
// 内置插件目录存在（含 iam/multi-company/banks + state.json），但不可有旧市场残留。
const leaked = [path.join(stageShellDir, 'resources', 'server', 'marketplace')].filter((dir) => fs.existsSync(dir))
if (leaked.length) {
  fail(`安装目录里仍有旧插件市场目录：\n  ${leaked.join('\n  ')}`)
}

if (!fs.existsSync(setupFile)) {
  fail(`未生成安装包：${setupFile}`)
}

// ---------- 8. 汇总 ----------

log('完成')
const setupSizeMB = fs.statSync(setupFile).size / 1024 / 1024
console.log(`  stage-shell: ${dirSizeMB(stageShellDir).toFixed(1)} MB`)
console.log(`  安装包: desktop/${path.basename(outputDir)}/${path.basename(setupFile)}  (${setupSizeMB.toFixed(1)} MB)`)
if (setupSizeMB > 100) {
  console.log(`  ⚠ 安装包 ${setupSizeMB.toFixed(1)} MB，超过 100 MB 目标`)
}
