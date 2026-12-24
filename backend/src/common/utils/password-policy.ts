import { randomInt } from 'crypto'

/**
 * 统一密码策略（IC-07）
 * - 长度 8–64 位
 * - 至少包含大写字母 / 小写字母 / 数字 / 特殊字符 中的 3 类
 * - 拒绝常见弱密码与可预测组合
 * - 不得与用户名相同或包含用户名（忽略大小写）
 */
export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 64
export const PASSWORD_MIN_CHAR_CLASSES = 3

/** 常见弱密码（小写精确匹配） */
export const WEAK_PASSWORDS: ReadonlySet<string> = new Set([
  '123456', '1234567', '12345678', '123456789', '1234567890', '12345678910',
  '111111', '11111111', '000000', '00000000', '888888', '88888888', '666666', '66666666',
  'password', 'password1', 'password123', 'passw0rd', 'p@ssw0rd',
  'admin', 'admin123', 'admin1234', 'admin@123', 'admin123456', 'admin888',
  'qwerty', 'qwerty123', 'qwertyuiop', '1qaz2wsx', '1q2w3e4r', 'q1w2e3r4',
  'abc123', 'abc123456', 'a123456', 'a12345678', '123456a', '123456abc', '123qwe',
  '123123', '123123123', 'iloveyou', 'letmein', 'welcome', 'welcome1', 'changeme',
  'change-me', 'test1234', 'test@123', 'root1234', 'user1234', 'zxcvbnm', 'asdfghjk',
  'woaini', '5201314', '520520520', 'a123456789', 'aa123456', 'zhang123', 'wang123',
])

/** 常见弱密码片段（小写包含匹配） */
const WEAK_FRAGMENTS = ['123456', 'password', 'qwerty', '111111', '000000', 'abc123', 'admin123']

export interface PasswordPolicySubject {
  username?: string | null
}

/** 返回具体失败原因；符合策略时返回 null */
export function validatePasswordStrength(
  password: string | null | undefined,
  username?: string | null,
): string | null {
  const value = typeof password === 'string' ? password : ''
  if (value.length < PASSWORD_MIN_LENGTH || value.length > PASSWORD_MAX_LENGTH) {
    return `密码长度需为 ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} 位`
  }
  let classes = 0
  if (/[A-Z]/.test(value)) classes++
  if (/[a-z]/.test(value)) classes++
  if (/[0-9]/.test(value)) classes++
  if (/[^A-Za-z0-9]/.test(value)) classes++
  if (classes < PASSWORD_MIN_CHAR_CLASSES) {
    return '密码需至少包含大写字母、小写字母、数字、特殊字符中的 3 类'
  }
  const lower = value.toLowerCase()
  if (WEAK_PASSWORDS.has(lower) || WEAK_FRAGMENTS.some((frag) => lower.includes(frag))) {
    return '密码过于简单，请使用更复杂的密码'
  }
  const uname = (username ?? '').trim().toLowerCase()
  if (uname && (lower === uname || lower.includes(uname))) {
    return '密码不能与用户名相同或包含用户名'
  }
  return null
}

/** 是否符合策略 */
export function isPasswordStrong(password: string | null | undefined, username?: string | null): boolean {
  return validatePasswordStrength(password, username) === null
}

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const LOWER = 'abcdefghijkmnpqrstuvwxyz'
const DIGITS = '23456789'
const SPECIAL = '!@#$%^&*-_=+'

/** 生成加密安全的随机强密码（默认 16 位，满足密码策略且不包含用户名） */
export function generateStrongPassword(length = 16, username?: string | null): string {
  const size = Math.max(Math.max(PASSWORD_MIN_LENGTH, 12), Math.min(length, PASSWORD_MAX_LENGTH))
  for (let attempt = 0; attempt < 50; attempt++) {
    const chars: string[] = [
      UPPER[randomInt(UPPER.length)],
      LOWER[randomInt(LOWER.length)],
      DIGITS[randomInt(DIGITS.length)],
      SPECIAL[randomInt(SPECIAL.length)],
    ]
    const pool = UPPER + LOWER + DIGITS + SPECIAL
    while (chars.length < size) chars.push(pool[randomInt(pool.length)])
    for (let i = chars.length - 1; i > 0; i--) {
      const j = randomInt(i + 1)
      ;[chars[i], chars[j]] = [chars[j], chars[i]]
    }
    const candidate = chars.join('')
    if (isPasswordStrong(candidate, username)) return candidate
  }
  throw new Error('无法生成符合密码策略的随机密码')
}
