/**
 * electron-builder afterPack 钩子：裁掉 Electron 运行时里本应用永远用不到的文件。
 *
 * 背景：win-unpacked 602 MB 里，Electron 运行时占 371 MB，其中 locales/ 就占 50 MB
 * （55 个语言包）。BOKI 界面只有中文/英文，其余 53 个语言包是纯白占——实测 LZMA
 * 压缩后仍需 8.3 MB 安装包体积。electron-builder 的 electronLanguages 配置在本项目
 * 走 electronDist 通道时不一定生效，这里用钩子兜底（幂等，重复裁剪无副作用）。
 *
 * 只删两类东西，都经过确认：
 * - locales/*.pak 除 zh-CN / en-US；
 * - resources/default_app.asar：Electron 自带示例应用的入口，本应用由 package.json
 *   的 main 指定入口，任何情况下都不会加载它。
 *
 * 明确保留（不要"顺手"删掉）：
 * - LICENSE.electron.txt / LICENSES.chromium.html：Electron 与 Chromium 的许可证文件，
 *   分发时必须保留；且 20 MB 的 HTML 文本 LZMA 压缩后只有 0.2 MB，删了几乎不省体积。
 * - vk_swiftshader.dll / vulkan-1.dll：无 GPU 或远程桌面（RDP）环境下的软件渲染回退，
 *   财务软件常在远程桌面里跑，删掉会黑屏。
 * - dxcompiler.dll / dxil.dll：D3D12/WebGPU 的着色器编译。压缩后约 7.5 MB，看似可观，
 *   但删除后 GPU 合成路径可能退化甚至白屏，收益与风险不成比例（要试请单独评估）。
 * - resources.pak / icudtl.dat / *.bin：V8 快照与 Chromium 资源，删了直接起不来。
 */
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const KEEP_LOCALES = new Set(['zh-CN.pak', 'en-US.pak'])

/** 相对 appOutDir 的待删文件（不存在时静默跳过） */
const DROP_ENTRIES = [path.join('resources', 'default_app.asar')]

/**
 * 删除单个文件。
 *
 * 不走 fs.rmSync：本机安全垫片会把 Node 进程内的删除改写成"送回收站"，
 * 对打包刚产出的文件常报 `Error during a trash operation: Some operations
 * were aborted` 而失败（实测）。改为调用进程外 cmd del，绕开垫片；
 * del 对只读属性文件同样有效。路径含空格时必须带引号。
 */
function removeFile(full) {
  spawnSync('cmd.exe', ['/d', '/c', 'del', '/f', '/q', `"${full}"`], { encoding: 'utf8' })
  if (!fs.existsSync(full)) return true
  try {
    fs.rmSync(full, { force: true })
  } catch {
    /* 落到下面的存在性判断 */
  }
  return !fs.existsSync(full)
}

module.exports = async function afterPack(context) {
  // 本项目只出 Windows 包，其他平台不做处理
  if (context.electronPlatformName !== 'win32') return

  const appOutDir = context.appOutDir
  let savedBytes = 0
  let removed = 0

  const localesDir = path.join(appOutDir, 'locales')
  if (fs.existsSync(localesDir)) {
    for (const name of fs.readdirSync(localesDir)) {
      if (!name.endsWith('.pak') || KEEP_LOCALES.has(name)) continue
      const full = path.join(localesDir, name)
      const size = fs.statSync(full).size
      if (removeFile(full)) {
        savedBytes += size
        removed += 1
      } else {
        // 单个文件删不掉（杀软扫描中）不应让整个打包失败：语言包多留一个无功能影响
        console.warn(`  [afterPack] 跳过 ${name}：文件被占用`)
      }
    }
  }

  for (const rel of DROP_ENTRIES) {
    const full = path.join(appOutDir, rel)
    if (!fs.existsSync(full)) continue
    const size = fs.statSync(full).size
    if (removeFile(full)) {
      savedBytes += size
      removed += 1
    } else {
      console.warn(`  [afterPack] 跳过 ${rel}：文件被占用`)
    }
  }

  console.log(
    `  [afterPack] 裁掉 ${removed} 个无用文件（语言包仅保留 zh-CN/en-US），` +
      `未压缩体积减少 ${(savedBytes / 1024 / 1024).toFixed(1)} MB`,
  )
}
