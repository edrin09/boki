import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * 网络监听、CORS 与局域网 HTTPS 配置解析。
 *
 * 默认仅本机回环监听与默认本机 CORS 白名单；只有显式 LAN_ACCESS=true 才允许
 * 非回环监听，并强制要求：显式非通配 CORS 白名单 + 可读 HTTPS 证书/私钥。
 */
export interface NetworkConfig {
  host: string
  port: number
  lanAccess: boolean
  corsOrigins: string[]
  https: { key: Buffer; cert: Buffer } | null
}

export const DEFAULT_CORS_ORIGINS = [
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://localhost:3000',
]

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

function isTrue(value: string | undefined): boolean {
  return (value ?? '').trim().toLowerCase() === 'true'
}

function readHttpsFile(file: string, label: string): Buffer {
  try {
    return fs.readFileSync(path.resolve(file))
  } catch (error) {
    throw new Error(
      `LAN_ACCESS=true 时需要可读的 ${label}：${file} 读取失败（${(error as Error).message}）。` +
        '请配置有效的 HTTPS_CERT_FILE 与 HTTPS_KEY_FILE 后重试。',
    )
  }
}

export function resolveNetworkConfig(env: NodeJS.ProcessEnv = process.env): NetworkConfig {
  const lanAccess = isTrue(env.LAN_ACCESS)
  const rawHost = (env.APP_HOST ?? '').trim()
  const host = rawHost || (lanAccess ? '0.0.0.0' : '127.0.0.1')

  if (!lanAccess && !LOOPBACK_HOSTS.has(host.toLowerCase())) {
    throw new Error(
      `APP_HOST=${host} 为非回环地址。默认仅允许监听本机（127.0.0.1 / ::1 / localhost）；` +
        '如需局域网访问，请显式设置 LAN_ACCESS=true，并同时配置 CORS_ORIGIN 白名单与 HTTPS 证书/私钥。',
    )
  }

  const rawCors = (env.CORS_ORIGIN ?? '').trim()
  if (rawCors.includes('*')) {
    throw new Error(
      'CORS_ORIGIN 不允许出现通配符 *（credentials=true 下反射任意来源等同于放开跨域）；' +
        '请改为显式来源白名单，多个来源用逗号分隔。',
    )
  }

  let corsOrigins: string[]
  let corsExplicit = false
  if (rawCors) {
    corsExplicit = true
    corsOrigins = Array.from(
      new Set(
        rawCors
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    )
    if (!corsOrigins.length) {
      throw new Error('CORS_ORIGIN 已设置但白名单为空；请填写显式来源列表。')
    }
  } else {
    corsOrigins = [...DEFAULT_CORS_ORIGINS]
  }

  if (lanAccess && !corsExplicit) {
    throw new Error(
      'LAN_ACCESS=true 时必须显式配置 CORS_ORIGIN 来源白名单（禁止依赖默认值或通配符）。',
    )
  }

  let https: NetworkConfig['https'] = null
  if (lanAccess) {
    const certFile = (env.HTTPS_CERT_FILE ?? '').trim()
    const keyFile = (env.HTTPS_KEY_FILE ?? '').trim()
    if (!certFile || !keyFile) {
      throw new Error(
        'LAN_ACCESS=true 时必须同时配置 HTTPS_CERT_FILE 与 HTTPS_KEY_FILE，并在同一端口启用 HTTPS。',
      )
    }
    const cert = readHttpsFile(certFile, 'HTTPS_CERT_FILE')
    const key = readHttpsFile(keyFile, 'HTTPS_KEY_FILE')
    https = { key, cert }
  }

  const port = Number(env.APP_PORT || 3000)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`APP_PORT 无效：${env.APP_PORT ?? ''}`)
  }

  return { host, port, lanAccess, corsOrigins, https }
}
