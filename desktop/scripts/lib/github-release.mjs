/**
 * GitHub Release 发布（纯 REST，零依赖，不要求本机安装 gh CLI）。
 *
 * 能力：
 *   - 创建 / 复用指定 tag 的 Release
 *   - 同名附件先删后传（同版本重发不报 422 already_exists）
 *   - 大文件流式上传（走 uploads.github.com，不把安装包读进内存）
 *   - 自动识别 HTTPS_PROXY / HTTP_PROXY / NO_PROXY，支持 CONNECT 隧道（公司网/受限网络）
 *
 * 令牌：调用方传入，或读环境变量 GITHUB_TOKEN / GH_TOKEN。
 * 错误统一 throw Error，由调用方决定打印与退出，便于单测。
 */

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

const normalize = (u) => u.replace(/\/+$/, '')

/** 解析 api / uploads 基址，支持 GITHUB_API_URL（Enterprise）与 GITHUB_UPLOAD_URL 覆盖 */
export function githubEndpoints(env = process.env) {
  const api = normalize(env.GITHUB_API_URL || 'https://api.github.com')
  if (env.GITHUB_UPLOAD_URL) return { api, upload: normalize(env.GITHUB_UPLOAD_URL) }
  const u = new URL(api)
  const upload = u.hostname === 'api.github.com'
    ? 'https://uploads.github.com'
    : `${u.protocol}//uploads.${u.hostname.replace(/^api\./, '')}${normalize(u.pathname)}`
  return { api, upload }
}

/** 令牌解析：显式传入 > GITHUB_TOKEN > GH_TOKEN */
export function resolveGithubToken(explicit, env = process.env) {
  const t = (explicit || env.GITHUB_TOKEN || env.GH_TOKEN || '').trim()
  return t || null
}

function ghHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'boki-release/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra,
  }
}

/** 按 NO_PROXY 规则判断该目标是否要走代理；不需要则返回 null */
function proxyFor(target, env = process.env) {
  const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
  if (!raw) return null
  let proxy
  try { proxy = new URL(raw) } catch { return null }
  const host = new URL(target).hostname.toLowerCase()
  const noProxy = (env.NO_PROXY || env.no_proxy || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  const bypass = noProxy.some(n =>
    n === '*' || host === n || host.endsWith(n.startsWith('.') ? n : `.${n}`))
  return bypass ? null : proxy
}

/** 通过 HTTP 代理建立到目标主机的 CONNECT 隧道，返回 TLS socket */
function tunnelThroughProxy(proxy, hostname, port, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const mod = proxy.protocol === 'https:' ? https : http
    const headers = {}
    if (proxy.username) {
      const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || '')}`
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(cred).toString('base64')}`
    }
    const req = mod.request({
      host: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${hostname}:${port}`,
      headers,
    })
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`代理 CONNECT 失败：HTTP ${res.statusCode}（${proxy.host}）`))
        return
      }
      resolve(tls.connect({ socket, servername: hostname }))
    })
    req.on('error', reject)
    req.setTimeout(timeout, () => req.destroy(new Error(`代理连接超时：${proxy.host}`)))
    req.end()
  })
}

/**
 * GitHub REST 请求，支持流式上传。
 * 返回 { status, json, raw }；网络层失败直接抛异常。
 */
export async function ghRequest(target, {
  method = 'GET',
  headers = {},
  body = null,
  streamPath = null,
  timeout = 120000,
  env = process.env,
} = {}) {
  const u = new URL(target)
  const proxy = proxyFor(target, env)
  const socket = proxy ? await tunnelThroughProxy(proxy, u.hostname, Number(u.port) || 443) : null

  return new Promise((resolve, reject) => {
    const agent = new https.Agent({ keepAlive: false })
    // 隧道已建好：复用该 TLS socket，避免 agent 自己再拨号
    if (socket) agent.createConnection = () => socket
    const req = https.request({
      host: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      headers,
      agent,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = raw.trim() ? JSON.parse(raw) : {} } catch { json = null }
        resolve({ status: res.statusCode, json, raw })
      })
    })
    req.on('error', reject)
    req.setTimeout(timeout, () => req.destroy(new Error(`请求超时：${method} ${u.host}${u.pathname}`)))
    if (streamPath) {
      const rs = fs.createReadStream(streamPath)
      rs.on('error', reject)
      rs.pipe(req)
    } else {
      if (body != null) req.write(body)
      req.end()
    }
  })
}

function httpHint(status, raw, repo) {
  if (status === 401) return '令牌无效或已过期（需 repo 权限）'
  if (status === 403) return '令牌权限不足或触发限流（需 repo 权限）'
  if (status === 404) return `仓库 ${repo} 不存在，或令牌无权访问`
  return (raw || '').slice(0, 300)
}

const NO_TOKEN_MSG =
  '未找到 GitHub 令牌（GITHUB_TOKEN / GH_TOKEN），且本机没有可用的 gh CLI。任选其一：\n' +
  '  - 在 D:\\wwwroot\\push-tools\\.git-tokens.env 写入 GITHUB_TOKEN=xxx\n' +
  '  - 设置环境变量 GITHUB_TOKEN\n' +
  '  - 安装 GitHub CLI 并 gh auth login'

/**
 * 创建（或复用）Release 并上传附件。
 *
 * @param {object} o
 * @param {string} o.repo         "owner/name"
 * @param {string} o.tag          如 v1.2.0
 * @param {string} o.title        如 "BOKI 1.2.0"
 * @param {string} o.notes        发布说明
 * @param {string} o.exePath      安装包绝对路径（文件名即附件名）
 * @param {string} [o.targetCommitish] 新建 Release 时的 target_commitish
 * @param {string} [o.token]
 * @param {boolean}[o.draft]
 * @param {(m:string)=>void} [o.log]
 * @param {object} [o.env]
 * @returns {Promise<{ id:number, reused:boolean, assetUrl?:string, uploadUrl?:string }>}
 */
export async function publishGitHubRelease(o) {
  const {
    repo, tag, title, notes, exePath, targetCommitish,
    draft = false, log = () => {}, env = process.env,
  } = o
  const token = resolveGithubToken(o.token, env)
  if (!token) throw new Error(NO_TOKEN_MSG)
  if (!repo || !/^[^/]+\/[^/]+$/.test(repo)) throw new Error(`GITHUB_REPO 格式应为 owner/name，实际：${repo}`)
  if (!fs.existsSync(exePath)) throw new Error(`安装包不存在：${exePath}`)

  const { api, upload } = githubEndpoints(env)
  const repoPath = `/repos/${repo}`
  const assetName = exePath.split(/[\\/]/).pop()
  const h = (extra) => ghHeaders(token, extra)

  // 1) 查 / 建 Release
  let rel = null
  let reused = false
  const found = await ghRequest(`${api}${repoPath}/releases/tags/${encodeURIComponent(tag)}`, { headers: h() })
  if (found.status === 200 && found.json?.id) {
    rel = found.json
    reused = true
    log(`Release ${tag} 已存在（id=${rel.id}），复用并覆盖附件`)
  } else if (found.status === 404) {
    const payload = { tag_name: tag, name: title, body: notes, draft, prerelease: false }
    if (targetCommitish) payload.target_commitish = targetCommitish
    const createRelease = () => ghRequest(`${api}${repoPath}/releases`, {
      method: 'POST',
      headers: h({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    })
    let created = await createRelease()
    // target_commitish 指向的提交还没推送到远端时会 422：退回默认分支打 tag
    if (!created.json?.id && created.status === 422 && payload.target_commitish) {
      log('⚠️ 提交尚未推送到远端，改由默认分支创建 tag')
      delete payload.target_commitish
      created = await createRelease()
    }
    if (!created.json?.id) {
      throw new Error(`创建 Release 失败：HTTP ${created.status} — ${httpHint(created.status, created.raw, repo)}`)
    }
    rel = created.json
    log(`Release 已创建 id=${rel.id}（${tag} → ${payload.target_commitish ? payload.target_commitish.slice(0, 7) : 'default branch'}）`)
  } else {
    throw new Error(`查询 Release 失败：HTTP ${found.status} — ${httpHint(found.status, found.raw, repo)}`)
  }

  // 2) 同版本重发：同名附件先删，否则 upload 会 422
  const assets = await ghRequest(`${api}${repoPath}/releases/${rel.id}/assets`, { headers: h() })
  for (const a of Array.isArray(assets.json) ? assets.json : []) {
    if (a.name !== assetName) continue
    // 注意：删除附件走 /releases/assets/{id}，不是 /releases/{rid}/assets/{id}
    const del = await ghRequest(`${api}${repoPath}/releases/assets/${a.id}`,
      { method: 'DELETE', headers: h(), timeout: 60000 })
    if (del.status === 204) log(`已删除旧附件 ${a.name}`)
    else log(`⚠️ 删除旧附件失败：HTTP ${del.status}`)
  }

  // 3) 上传（流式）
  const size = fs.statSync(exePath).size
  log(`上传 ${assetName}（${(size / 1024 / 1024).toFixed(1)} MB）…`)
  const up = await ghRequest(
    `${upload}${repoPath}/releases/${rel.id}/assets?name=${encodeURIComponent(assetName)}`, {
      method: 'POST',
      headers: h({
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(size),
      }),
      streamPath: exePath,
      timeout: 30 * 60 * 1000,
    })
  if (up.status !== 201 && up.status !== 200) {
    throw new Error(`附件上传失败：HTTP ${up.status} — ${httpHint(up.status, up.raw, repo)}`)
  }
  if (up.json?.size && up.json.size !== size) {
    log(`⚠️ 附件大小不一致（远端 ${up.json.size} / 本地 ${size}）`)
  } else {
    log(`附件上传完成：${up.json?.browser_download_url || assetName}`)
  }

  return {
    id: rel.id,
    reused,
    assetUrl: up.json?.browser_download_url,
    uploadUrl: up.json?.url,
  }
}
