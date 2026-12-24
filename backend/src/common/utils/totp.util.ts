import { createHmac, randomBytes, timingSafeEqual } from 'crypto'

/** RFC 6238 TOTP 参数（HMAC-SHA1 / 6 位 / 30 秒 / ±1 步） */
export const TOTP_ALGORITHM = 'SHA1'
export const TOTP_DIGITS = 6
export const TOTP_PERIOD_SECONDS = 30
export const TOTP_WINDOW_STEPS = 1
export const TOTP_ISSUER = 'BOKI财务'

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** RFC 4648 Base32 编码（无填充，大写），用于 TOTP 密钥 */
export function base32Encode(input: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of input) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  }
  return out
}

/** RFC 4648 Base32 解码（容忍空格与 = 填充，大小写不敏感） */
export function base32Decode(input: string): Buffer {
  const cleaned = String(input ?? '').toUpperCase().replace(/[\s=]/g, '')
  if (!cleaned) throw new Error('TOTP 密钥为空')
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch)
    if (idx < 0) throw new Error('TOTP 密钥包含非法 Base32 字符')
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** 生成 160 位随机 TOTP 密钥（Base32 编码） */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20))
}

/** RFC 4226 HOTP：HMAC-SHA1 + 动态截断 */
export function hotp(secret: Buffer | string, counter: number, digits: number = TOTP_DIGITS): string {
  const key = typeof secret === 'string' ? base32Decode(secret) : secret
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error('TOTP 计数器非法')
  if (!Number.isInteger(digits) || digits < 6 || digits > 10) throw new Error('TOTP 位数非法')
  const counterBuf = Buffer.alloc(8)
  counterBuf.writeBigUInt64BE(BigInt(counter))
  const digest = createHmac('sha1', key).update(counterBuf).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff)
  return String(binary % 10 ** digits).padStart(digits, '0')
}

/** 当前时间对应的 TOTP 步长（30 秒一步） */
export function totpStepAt(timeMs: number = Date.now()): number {
  return Math.floor(timeMs / 1000 / TOTP_PERIOD_SECONDS)
}

/** 生成指定时间的 TOTP 验证码 */
export function generateTotp(
  secret: Buffer | string,
  timeMs: number = Date.now(),
  digits: number = TOTP_DIGITS,
): string {
  return hotp(secret, totpStepAt(timeMs), digits)
}

export interface TotpVerifyOptions {
  timeMs?: number
  window?: number
  digits?: number
  /** 上一次已使用步长；仅接受严格更大的步长（防重放） */
  lastUsedStep?: number | null
}

/**
 * 校验 TOTP 验证码：±window 步（默认 ±1），常量时间比较。
 * 当提供 lastUsedStep 时只接受 step > lastUsedStep；返回命中的最大步长供持久化。
 */
export function verifyTotpCode(
  secret: Buffer | string,
  code: string,
  options: TotpVerifyOptions = {},
): { valid: boolean; step: number | null } {
  const digits = options.digits ?? TOTP_DIGITS
  const normalized = String(code ?? '').trim()
  if (!new RegExp('^\\d{' + digits + '}$').test(normalized)) return { valid: false, step: null }
  const window = options.window ?? TOTP_WINDOW_STEPS
  const current = totpStepAt(options.timeMs ?? Date.now())
  const lastUsed = options.lastUsedStep
  const provided = Buffer.from(normalized, 'utf8')
  let matched: number | null = null
  try {
    for (let delta = -window; delta <= window; delta++) {
      const step = current + delta
      if (step < 0) continue
      if (lastUsed !== null && lastUsed !== undefined && step <= lastUsed) continue
      const expected = Buffer.from(hotp(secret, step, digits), 'utf8')
      if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
        if (matched === null || step > matched) matched = step
      }
    }
  } catch {
    return { valid: false, step: null }
  }
  return { valid: matched !== null, step: matched }
}

/** 生成 otpauth:// URI，供认证器手动录入或复制 */
export function buildOtpAuthUri(
  secret: string,
  accountName: string,
  issuer: string = TOTP_ISSUER,
): string {
  const label = encodeURIComponent(issuer) + ':' + encodeURIComponent(accountName)
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: TOTP_ALGORITHM,
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  })
  return 'otpauth://totp/' + label + '?' + params.toString()
}
