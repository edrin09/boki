import { Logger } from '@nestjs/common'
import { deriveSubKey } from '../sdk/vault-kdf'
import { readVaultKeyFile, vaultKeyFilePath } from '../vault/key-file'

/**
 * JWT 配置读取。
 *
 * 必须通过函数在运行时读取，避免 .env 尚未加载导致密钥与签发时不一致。
 * 不再提供任何硬编码开发兜底密钥：
 * - 显式配置 JWT_SECRET 时必须 >= 32 字节；
 * - 未配置时从 vault.key 经 HKDF-SHA256(Info='boki/jwt/v1') 确定性派生；
 * - 两者均不可用时启动失败。
 */

export const INFO_JWT = 'boki/jwt/v1'

export type JwtSecretSource = 'env' | 'vault.key-derived'

export interface ResolvedJwtSecret {
  secret: string
  source: JwtSecretSource
}

let resolvedSecret: ResolvedJwtSecret | null = null

/** 解析 JWT 密钥（显式 env 或 vault.key HKDF 派生），无效时抛出明确错误 */
export function resolveJwtSecret(): ResolvedJwtSecret {
  const explicit = process.env.JWT_SECRET
  if (explicit !== undefined && explicit !== '') {
    if (Buffer.byteLength(explicit, 'utf8') < 32) {
      throw new Error(
        'JWT_SECRET 长度不足：必须至少 32 字节（UTF-8）。请配置足够长的随机密钥后重试（错误信息不回显密钥内容）。',
      )
    }
    return { secret: explicit, source: 'env' }
  }

  const keyFile = vaultKeyFilePath()
  let masterKey: Buffer | null = null
  try {
    masterKey = readVaultKeyFile(keyFile)
  } catch (error) {
    throw new Error(
      `JWT 密钥不可用：未设置 JWT_SECRET，且 vault.key 无效（${(error as Error).message}）。` +
        '请设置 JWT_SECRET（至少 32 字节），或提供有效的 vault.key（64 位 hex）。',
    )
  }
  if (!masterKey) {
    throw new Error(
      `JWT 密钥不可用：未设置 JWT_SECRET，且未找到有效的 vault.key（${keyFile}）。` +
        '请设置 JWT_SECRET（至少 32 字节），或提供有效的 vault.key（64 位 hex）。',
    )
  }
  return { secret: deriveSubKey(masterKey, INFO_JWT).toString('hex'), source: 'vault.key-derived' }
}

/** 启动早期调用：校验并固定本次启动使用的 JWT 密钥 */
export function initJwtSecret(logger?: Logger): ResolvedJwtSecret {
  resolvedSecret = resolveJwtSecret()
  if (logger) {
    const sourceLabel =
      resolvedSecret.source === 'env' ? '环境变量 JWT_SECRET' : 'vault.key HKDF-SHA256 派生'
    logger.log(`JWT 密钥来源：${sourceLabel}`)
  }
  return resolvedSecret
}

export function getJwtSecretSource(): JwtSecretSource | null {
  return resolvedSecret?.source ?? null
}

export function getJwtSecret(): string {
  if (!resolvedSecret) resolvedSecret = resolveJwtSecret()
  return resolvedSecret.secret
}

export function getJwtExpiresIn(): string {
  return process.env.JWT_EXPIRES_IN || '30m'
}

export function getJwtRefreshExpiresIn(): string {
  return process.env.JWT_REFRESH_EXPIRES_IN || '14d'
}

/** SE-04：两步验证登录 challenge（totpToken）有效期，默认 5 分钟 */
export function getTotpChallengeExpiresIn(): string {
  return process.env.TOTP_CHALLENGE_EXPIRES_IN || '5m'
}

/** 将 30m / 14d / 12h / 3600s 等时长表达式转换为毫秒（非法值返回 0） */
export function parseDurationMs(value: string): number {
  const matched = /^(\d+)\s*([smhd]?)$/i.exec((value ?? '').trim())
  if (!matched) return 0
  const amount = Number(matched[1])
  if (!Number.isFinite(amount) || amount <= 0) return 0
  const unit = matched[2].toLowerCase()
  if (unit === 'd') return amount * 24 * 60 * 60 * 1000
  if (unit === 'h') return amount * 60 * 60 * 1000
  if (unit === 'm') return amount * 60 * 1000
  return amount * 1000
}
