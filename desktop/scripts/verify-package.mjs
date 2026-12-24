/**
 * 打包产物端到端验证
 *
 * 直接以打包后的 node.exe + dist 启动后端（与桌面壳的拉起方式一致），
 * 在临时数据目录上复刻**全新安装**：插件目录为空 → 从远程插件市场安装 →
 * 重启后端 → 跑通「静态托管 → 登录 → 建账 → OCR 就绪 → 票据上传识别」。
 *
 * 这一步能拦住「装完才崩」的问题：原生模块缺失、模型未打进包、
 * 前端产物漏拷、JWT/市场地址注入不对。也顺带验证「客户端零插件 +
 * 全靠远程市场」这条新链路是通的。
 *
 * 用法：node scripts/verify-package.mjs
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(desktopDir, '..')

const releaseDir = process.env.RELEASE_DIR
  ? path.resolve(desktopDir, process.env.RELEASE_DIR)
  : path.join(desktopDir, 'release')
// 新安装包不再产出 win-unpacked：轻壳安装目录就是 desktop/stage-shell。
// 两种布局都支持，旧 release/win-unpacked 仍可用于回归旧产物。
const stagedResources = path.join(desktopDir, 'stage-shell', 'resources')
const unpackedResources = path.join(releaseDir, 'win-unpacked', 'resources')
const resources = fs.existsSync(path.join(stagedResources, 'server'))
  ? stagedResources
  : unpackedResources
const serverDir = path.join(resources, 'server')
const PORT = Number(process.env.VERIFY_PORT || 19300)
const BASE = `http://127.0.0.1:${PORT}/api`

/** 出厂必装插件（随包内置）：多公司（建账入口）无需从市场安装 */
const BUNDLED_PLUGIN_IDS = ['iam', 'multi-company', 'banks']
/** 附加验证插件：从市场安装语音助手（带 ai / ocr / hr / ai-runtime）跑 OCR/ASR 全链路 */
const MARKET_INSTALL = ['voice']

// IC-07/SE-06：新库管理员初始密码须满足密码策略（≥8 位、≥3 类字符、不含用户名），
// 首次登录强制改密后才放行业务接口；CORS 须显式白名单（禁止通配符 *）。
const ADMIN_USERNAME = process.env.VERIFY_ADMIN_USERNAME || 'admin'
const ADMIN_PASSWORD_INITIAL = process.env.VERIFY_ADMIN_PASSWORD_INITIAL || 'VerifyInit#9xQ2mZp7'
const ADMIN_PASSWORD = process.env.VERIFY_ADMIN_PASSWORD || 'VerifyDone#7kR4vNt9'

let passed = 0
let failed = 0

function check(name, ok, detail = '') {
  if (ok) {
    passed += 1
    console.log(`  [通过] ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failed += 1
    console.log(`  [失败] ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/**
 * 警告项：计入输出但不影响退出码。
 *
 * 用于「可选组件不在本机」这类情形——例如票据冒烟脚本只存在于打包机，
 * 不该让整条打包流水线红掉；但它同样不该被悄悄吞掉，必须留在输出里。
 */
function warn(name, detail = '') {
  console.log(`  [警告] ${name}${detail ? ` — ${detail}` : ''}`)
}

function request(urlPath, { method = 'GET', body, token } = {}) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null
    const req = http.request(
      `${BASE}${urlPath}`,
      {
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => {
          let json = null
          try {
            json = text ? JSON.parse(text) : null
          } catch {
            json = null
          }
          resolve({ status: res.statusCode, json, text })
        })
      },
    )
    req.on('error', () => resolve({ status: 0, json: null, text: '' }))
    if (payload) req.write(payload)
    req.end()
  })
}

function requestRoot() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/', timeout: 3000 }, (res) => {
      let text = ''
      res.on('data', (c) => (text += c))
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve({ status: 0, text: '' }))
  })
}

function waitReady(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve) => {
    const attempt = () => {
      if (Date.now() > deadline) return resolve(false)
      request('/').then((r) => (r.status ? resolve(true) : setTimeout(attempt, 500)))
    }
    attempt()
  })
}

const unwrap = (b) => (b && typeof b === 'object' && 'data' in b ? b.data : b)

/**
 * 递归复制目录（用于铺内置插件到临时数据目录）。
 */
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const name of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, name.name)
    const dp = path.join(dst, name.name)
    if (name.isDirectory()) { copyDir(sp, dp) } else { fs.copyFileSync(sp, dp) }
  }
}

/**
 * 远程市场可达性前置检查。
 *
 * 插件是唯一来源：市场没起来时，「拉目录 → 安装 → 重启 → 建账 → OCR → 票据」
 * 会连锁报 8 项失败，看起来像打包产物坏了，实际与产物无关。
 * 市场地址指向回环且本机有 boki-market 时，由本脚本临时拉起，验证结束自动关闭；
 * 指向外部市场则只做检查，不擅自启动任何服务。
 */
let marketChild = null
let marketLogs = []

const stopMarket = () =>
  new Promise((resolve) => {
    if (!marketChild || marketChild.exitCode !== null || marketChild.signalCode !== null) return resolve()
    const target = marketChild
    const timer = setTimeout(() => {
      try {
        target.kill('SIGKILL')
      } catch {
        // 已退出
      }
      resolve()
    }, 5000)
    target.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      target.kill()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })

async function marketHealthy(url) {
  try {
    const res = await fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(2000) })
    return res.ok
  } catch {
    return false
  }
}

async function ensureMarket(marketUrl) {
  if (!marketUrl) {
    check('远程插件市场服务可达', false, '未配置 PLUGIN_MARKET_URL')
    throw new Error('未配置 PLUGIN_MARKET_URL')
  }
  if (await marketHealthy(marketUrl)) {
    check('远程插件市场服务可达', true, `${marketUrl}/v1/health`)
    return
  }

  let loopback = false
  try {
    const host = new URL(marketUrl).hostname
    loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)
  } catch {
    // 非法地址按「非本机市场」处理
  }
  const entry = path.join(repoRoot, 'boki-market', 'server', 'src', 'main.mjs')
  if (!loopback || !fs.existsSync(entry)) {
    check('远程插件市场服务可达', false, `${marketUrl} 不可达；请先启动插件市场服务后重新验证`)
    throw new Error(`插件市场不可达：${marketUrl}`)
  }

  console.log(`  [提示] 本地插件市场未运行，临时拉起 boki-market（${entry}）`)
  marketChild = spawn(path.join(serverDir, 'node.exe'), [entry], {
    cwd: path.join(repoRoot, 'boki-market'),
    env: { ...process.env },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  marketChild.stdout.on('data', (d) => marketLogs.push(d.toString()))
  marketChild.stderr.on('data', (d) => marketLogs.push(d.toString()))

  const deadline = Date.now() + 20_000
  let ready = false
  while (Date.now() < deadline && !ready) {
    await new Promise((r) => setTimeout(r, 400))
    ready = await marketHealthy(marketUrl)
  }
  check('本地插件市场服务已就绪', ready,
    ready ? `${marketUrl}（临时拉起，验证结束自动关闭）` : marketLogs.join('').slice(-600))
  if (!ready) throw new Error('插件市场未就绪，后续安装/重启/OCR 检查会连锁失败，已提前中止')
}

/**
 * 首次启动的空库还没有记账公司，业务接口会因缺少公司上下文而拒绝。
 * 这里按前端「创建记账公司」引导补齐：无公司则新建一家并切换令牌；
 * 已有公司则直接切换。
 */
async function ensureCompanyContext(token) {
  const mine = unwrap((await request('/companies', { token })).json)
  let companyId = Array.isArray(mine) && mine.length ? mine[0].id : null
  if (!companyId) {
    const created = await request('/companies', {
      method: 'POST',
      token,
      // taxpayerType 为 DTO 必填项（决定增值税记账口径），缺失会 400
      body: { name: '打包验证公司', taxNo: '91310000MA1FL2KX3T', taxpayerType: 'small_scale' },
    })
    companyId = unwrap(created.json)?.id ?? null
  }
  if (!companyId) return { token, companyId: null }
  const switched = await request('/auth/switch-company', {
    method: 'POST',
    token,
    body: { companyId },
  })
  return { token: unwrap(switched.json)?.accessToken || token, companyId }
}

async function main() {
  if (!fs.existsSync(path.join(serverDir, 'node.exe'))) {
    console.error(`未找到打包产物：${serverDir}\n请先执行 npm run pack（用 RELEASE_DIR 指定其它产物目录）`)
    process.exit(1)
  }

  // PL-06：出厂包随包内置 iam/multi-company/banks 基础功能插件
  const bundledCheck = [
    ...BUNDLED_PLUGIN_IDS.map((id) => path.join(serverDir, 'data', 'plugins', id)),
  ].every((dir) => fs.existsSync(dir))
  check('出厂已内置基础功能插件', bundledCheck, BUNDLED_PLUGIN_IDS.join(', '))
  const leaked = [
    path.join(serverDir, 'marketplace'),
  ].filter((dir) => fs.existsSync(dir))
  check('打包产物不含本地市场目录', leaked.length === 0, leaked.join(', '))

  const marketConfig = require(path.join(desktopDir, 'src', 'marketplace.js'))
  check('出厂已预置远程插件市场地址', Boolean(marketConfig.url), marketConfig.url || '未配置')
  check('出厂已预置插件市场验签公钥', Boolean(marketConfig.publicKeys))
  // 仅验证期可指向本地市场（出厂预置地址仍按上面的断言校验），不改变安装包产物
  const marketUrl = process.env.VERIFY_MARKET_URL || marketConfig.url

  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'financial-verify-'))
  // 全新安装：铺内置插件（iam/multi-company/banks + state.json），与真实安装行为一致
  const seedPluginsDir = path.join(serverDir, 'data', 'plugins')
  const pluginsDir = path.join(dataRoot, 'plugins')
  fs.mkdirSync(pluginsDir, { recursive: true })
  if (fs.existsSync(seedPluginsDir)) {
    for (const id of fs.readdirSync(seedPluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name)) {
      copyDir(path.join(seedPluginsDir, id), path.join(pluginsDir, id))
    }
    const seedState = path.join(seedPluginsDir, 'state.json')
    if (fs.existsSync(seedState)) fs.copyFileSync(seedState, path.join(pluginsDir, 'state.json'))
  }
  console.log(`临时数据目录: ${dataRoot}`)
  console.log(`验证端口: ${PORT}\n`)

  const env = {
    ...process.env,
    NODE_ENV: 'production',
    APP_PORT: String(PORT),
    APP_PREFIX: 'api',
    DB_DATABASE: path.join(dataRoot, 'data', 'financial.db'),
    UPLOAD_DIR: path.join(dataRoot, 'data', 'uploads'),
    WEB_DIST_DIR: path.join(resources, 'web'),
    JWT_SECRET: 'verify-only-secret-not-for-production',
    JWT_EXPIRES_IN: '2h',
    CORS_ORIGIN: `http://127.0.0.1:${PORT},http://localhost:${PORT}`,
    INIT_ADMIN_USERNAME: ADMIN_USERNAME,
    INIT_ADMIN_PASSWORD: ADMIN_PASSWORD_INITIAL,
    // 与 desktop/shell/BackendProcess.cs 的环境变量保持一致：可写插件目录 + 依赖解析链 + 远程市场
    BOKI_PLUGINS_DIR: pluginsDir,
    NODE_PATH: path.join(serverDir, 'node_modules'),
    PLUGIN_MARKET_URL: marketUrl,
    PLUGIN_MARKET_PUBLIC_KEYS: marketConfig.publicKeys,
  }

  let child = null
  let logs = []

  const stop = () =>
    new Promise((resolve) => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return resolve()
      const target = child
      const timer = setTimeout(() => {
        try {
          target.kill('SIGKILL')
        } catch {
          // 已退出
        }
        resolve()
      }, 5000)
      target.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        target.kill()
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })

  async function start(label) {
    logs = []
    child = spawn(path.join(serverDir, 'node.exe'), [path.join(serverDir, 'dist', 'main.js')], {
      cwd: serverDir,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (d) => logs.push(d.toString()))
    child.stderr.on('data', (d) => logs.push(d.toString()))
    const ready = await waitReady(120000)
    check(`后端启动并就绪（${label}）`, ready, ready ? `端口 ${PORT}` : '120 秒内未就绪')
    if (!ready) {
      console.log('\n--- 后端日志 ---\n' + logs.join('').slice(-4000))
      await stop()
      process.exit(1)
    }
  }

  try {
    console.log('[0/6] 插件市场前置检查')
    await ensureMarket(String(marketUrl || ''))

    console.log('\n[1/6] 启动打包后的后端（node.exe + dist/main.js，零插件）')
    await start('首次启动')

    console.log('\n[2/6] 静态托管与 SPA')
    const root = await requestRoot()
    check('根路径返回前端页面', root.status === 200 && root.text.includes('<div id="app">'), `status=${root.status}`)

    console.log('\n[3/6] 认证与种子数据（零插件）')
    const login = await request('/auth/login', { method: 'POST', body: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD_INITIAL } })
    const loginData = unwrap(login.json)
    const initialToken = login.status === 200 || login.status === 201 ? loginData?.accessToken : null
    check('管理员可登录（种子数据已初始化）', Boolean(initialToken), `status=${login.status}`)
    check('首次登录已标记强制改密', loginData?.mustChangePassword === true, `mustChangePassword=${loginData?.mustChangePassword}`)

    const changed = initialToken
      ? await request('/auth/change-password', {
          method: 'POST',
          token: initialToken,
          body: { oldPassword: ADMIN_PASSWORD_INITIAL, newPassword: ADMIN_PASSWORD },
        })
      : { status: 0, json: null }
    check('首次登录强制改密成功', changed.status === 200,
      changed.status === 200 ? '已改为验证专用强密码' : `status=${changed.status} ${(changed.text || '').slice(0, 160)}`)

    const reloginAfterChange = await request('/auth/login', { method: 'POST', body: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } })
    const afterChangeData = unwrap(reloginAfterChange.json)
    const loginToken = reloginAfterChange.status === 200 || reloginAfterChange.status === 201 ? afterChangeData?.accessToken : null
    check('改密后可用新密码登录且不再强制改密', Boolean(loginToken) && afterChangeData?.mustChangePassword === false,
      `status=${reloginAfterChange.status} mustChangePassword=${afterChangeData?.mustChangePassword}`)

    const plugins0 = loginToken ? await request('/plugins', { token: loginToken }) : { status: 0, json: null }
    const plugins0Data = unwrap(plugins0.json) ?? []
    check('新客户端内置插件已加载', plugins0.status === 200 && plugins0Data.length >= BUNDLED_PLUGIN_IDS.length,
      `已安装 ${plugins0Data.length} 个，内置：${BUNDLED_PLUGIN_IDS.join(', ')}`)

    console.log('\n[4/6] 远程插件市场（唯一插件来源）')
    const status = loginToken ? await request('/market/remote/status', { token: loginToken }) : { status: 0, json: null }
    const statusData = unwrap(status.json)
    check('市场地址已注入后端', status.status === 200 && statusData?.enabled === true && !statusData?.error,
      statusData?.error || statusData?.url || '-')
    check('验签公钥已注入后端', statusData?.publicKeysConfigured === true)

    const catalogRes = loginToken ? await request('/market/remote/catalog', { token: loginToken }) : { status: 0, json: null }
    const catalog = unwrap(catalogRes.json)
    check('插件目录可拉取且验签通过', catalogRes.status === 200 && Array.isArray(catalog?.plugins) && catalog.plugins.length > 0,
      catalogRes.status === 200
        ? `${catalog?.plugins?.length ?? 0} 个插件`
        : `status=${catalogRes.status} ${(catalogRes.text || '').slice(0, 200)}`)

    console.log('\n[5/6] 从市场安装插件并重启生效')
    for (const id of MARKET_INSTALL) {
      const res = loginToken
        ? await request(`/market/remote/plugins/${id}/install`, { method: 'POST', token: loginToken, body: {} })
        : { status: 0, json: null }
      const installed = unwrap(res.json)?.installed ?? []
      check(`安装 ${id}（含硬依赖）`, res.status === 200 && installed.includes(id),
        res.status === 200 ? installed.join(', ') : `status=${res.status} ${(res.text || '').slice(0, 200)}`)
    }

    await stop()
    await start('安装插件后')
    const relogin = await request('/auth/login', { method: 'POST', body: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } })
    const token0 = relogin.status === 200 ? unwrap(relogin.json)?.accessToken : null
    const installedNow = token0 ? unwrap((await request('/plugins', { token: token0 })).json) ?? [] : []
    check('重启后插件已加载', new Set(installedNow.map((p) => p.manifest.id)).size >= MARKET_INSTALL.length,
      installedNow.map((p) => p.manifest.id).join(', '))

    const ctx = token0 ? await ensureCompanyContext(token0) : { token: null, companyId: null }
    const token = ctx.token
    check('记账公司上下文就绪（建账入口可用）', Boolean(ctx.companyId), ctx.companyId ? `companyId=${ctx.companyId}` : '未取到公司')

    const accounts = token ? await request('/accounts/tree', { token }) : { status: 0 }
    const accountTree = unwrap(accounts.json)
    check('会计科目种子已就绪', accounts.status === 200 && Array.isArray(accountTree) && accountTree.length > 0,
      `一级科目 ${Array.isArray(accountTree) ? accountTree.length : '-'} 个`)

    console.log('\n[6/6] 离线 OCR / ASR（验证运行时与模型已下沉到插件）')
    const ocr = token ? await request('/ocr/status', { token }) : { status: 0 }
    const ocrData = unwrap(ocr.json)
    check('OCR 状态就绪', ocr.status === 200 && ocrData?.ready === true,
      `ready=${ocrData?.ready} missing=${JSON.stringify(ocrData?.missing ?? [])}`)

    const voice = token ? await request('/voice/status', { token }) : { status: 0 }
    const voiceData = unwrap(voice.json)
    // ASR 模型是懒加载的：status.ready 要等首次识别后才为 true，这里先校验模型文件齐全
    check('ASR 模型已随插件就位', voice.status === 200 && Array.isArray(voiceData?.missing) && voiceData.missing.length === 0,
      `missing=${JSON.stringify(voiceData?.missing ?? [])}`)

    const testWav = path.join(repoRoot, 'backend', 'models', 'asr', 'zipformer-zh-streaming-int8', 'test_wavs', '0.wav')
    if (token && fs.existsSync(testWav)) {
      const form = new FormData()
      form.append('audio', new Blob([fs.readFileSync(testWav)], { type: 'audio/wav' }), '0.wav')
      const res = await fetch(`${BASE}/voice/transcribe`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      })
      const body = await res.json().catch(() => null)
      const text = unwrap(body)?.text ?? ''
      check('语音识别端到端（真实 WAV）', res.status === 200 && text.length > 0,
        res.status === 200 ? `转写「${text}」` : `status=${res.status} ${JSON.stringify(body).slice(0, 200)}`)
    } else {
      warn('语音识别端到端', `未找到测试音频 ${testWav}，本项跳过（生产安装后会做真实语音测试）`)
    }

    const leakedRuntime = ['models', 'node_modules/onnxruntime-node', 'node_modules/sherpa-onnx-node']
      .filter((rel) => fs.existsSync(path.join(serverDir, rel)))
    check('安装包不含 AI 运行时与模型', leakedRuntime.length === 0,
      leakedRuntime.join(', ') || '已全部下沉到插件')

    // 票据冒烟测试原在 backend/test（源码瘦身 307b3f8 时移出仓库），
    // 现仅存于打包机的 desktop/scripts/receipts-verify.mjs（desktop/ 不进库）；
    // 旧路径保留兜底，两处都没有时该项降级为警告而非失败。
    const receiptsTest = path.join(desktopDir, 'scripts', 'receipts-verify.mjs')
    const receiptsTestLegacy = path.join(repoRoot, 'backend', 'test', 'receipts-verify.mjs')
    const receiptsTestPath = fs.existsSync(receiptsTest)
      ? receiptsTest
      : fs.existsSync(receiptsTestLegacy)
        ? receiptsTestLegacy
        : null
    if (receiptsTestPath) {
      const result = spawnSync(process.execPath, [receiptsTestPath, BASE], {
        encoding: 'utf8',
        env: { ...process.env, SMOKE_USERNAME: ADMIN_USERNAME, SMOKE_PASSWORD: ADMIN_PASSWORD },
      })
      const output = `${result.stdout || ''}${result.stderr || ''}`
      const tail = output.split('\n').filter((l) => /通过|失败|PASS|FAIL|✓|✗/.test(l)).slice(-6).join('\n')
      check('票据上传识别端到端', result.status === 0, tail || `退出码 ${result.status}`)
      if (result.status !== 0) {
        console.log('--- 票据验证输出 ---\n' + output.slice(-2000))
      }
    } else {
      // 脚本不在本机（如换台机器打包）→ 只警告，不让整条流水线失败
      warn('票据上传识别端到端', `未找到 ${receiptsTest}（也未找到旧路径 ${receiptsTestLegacy}），本项跳过`)
    }
  } finally {
    await stop()
    await stopMarket()
    // 子进程刚退出时 SQLite 句柄可能尚未释放，临时目录清理失败不影响验证结论
    try {
      fs.rmSync(dataRoot, { recursive: true, force: true })
    } catch {
      // 忽略：系统临时目录会自行回收
    }
  }

  console.log(`\n结果：${passed} 项通过，${failed} 项失败`)
  process.exit(failed ? 1 : 0)
}

main().catch((err) => {
  console.error('验证脚本异常:', err)
  process.exit(1)
})
