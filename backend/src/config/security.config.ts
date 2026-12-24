/** SE-03 安全配置：全部支持环境变量覆盖，非法值回退默认值 */
function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const parsed = Number(String(raw).trim())
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(Math.floor(parsed), max)
}

/** 仅显式 TRUST_PROXY=true 才信任 X-Forwarded-For（默认只信 req.ip） */
export function isTrustProxyEnabled(): boolean {
  return String(process.env.TRUST_PROXY ?? '').trim().toLowerCase() === 'true'
}

export function getThrottleTtlMs(): number {
  return positiveInt(process.env.THROTTLE_TTL_MS, 60_000, 86_400_000)
}

export function getThrottleLimit(): number {
  return positiveInt(process.env.THROTTLE_LIMIT, 300, 1_000_000)
}

export function getAuthThrottleTtlMs(): number {
  return positiveInt(process.env.AUTH_THROTTLE_TTL_MS ?? process.env.THROTTLE_TTL_MS, 60_000, 86_400_000)
}

export function getAuthThrottleLimit(): number {
  return positiveInt(process.env.AUTH_THROTTLE_LIMIT, 30, 1_000_000)
}

export function getUploadMaxConcurrent(): number {
  return positiveInt(process.env.UPLOAD_MAX_CONCURRENT, 2, 1000)
}

export function getUploadWindowMs(): number {
  return positiveInt(process.env.UPLOAD_WINDOW_MS, 60_000, 86_400_000)
}

export function getUploadWindowMaxBytes(): number {
  const mb = positiveInt(process.env.UPLOAD_WINDOW_MAX_MB, 1024, 1024 * 1024)
  return mb * 1024 * 1024
}
