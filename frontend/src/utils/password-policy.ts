/**
 * IC-07 前端密码强度校验（与后端 backend/src/common/utils/password-policy.ts 保持一致）
 * 规则：8-64 位，至少含大写/小写/数字/特殊字符中的 3 类，拒绝常见弱密码，不能与用户名相同或包含用户名
 */
export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 64
export const PASSWORD_MIN_CHAR_CLASSES = 3

const WEAK_PASSWORDS = new Set([
  '123456',
  '12345678',
  '123456789',
  '1234567890',
  '111111',
  '000000',
  '88888888',
  'password',
  'password1',
  'password123',
  'admin123',
  'admin@123',
  'admin888',
  'qwerty',
  'qwerty123',
  'abc123',
  'abc123456',
  'iloveyou',
  'welcome',
  'letmein',
])

const WEAK_FRAGMENTS = ['123456', 'password', 'qwerty', '111111', '000000', 'abc123', 'admin123']

export function validatePasswordStrength(password: string, username?: string): string | null {
  if (typeof password !== 'string') return '密码不能为空'
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    return `密码长度需为 ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} 位`
  }
  const classes = [
    /[A-Z]/.test(password),
    /[a-z]/.test(password),
    /[0-9]/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ].filter(Boolean).length
  if (classes < PASSWORD_MIN_CHAR_CLASSES) {
    return '密码需至少包含大写字母、小写字母、数字、特殊字符中的 3 类'
  }
  const lower = password.toLowerCase()
  if (WEAK_PASSWORDS.has(lower) || WEAK_FRAGMENTS.some((f) => lower.includes(f))) {
    return '密码过于简单，请使用更复杂的密码'
  }
  const name = (username ?? '').trim().toLowerCase()
  if (name && lower.includes(name)) {
    return '密码不能与用户名相同或包含用户名'
  }
  return null
}

export const PASSWORD_RULE_TIP =
  '至少 8 位，包含大写字母、小写字母、数字、特殊字符中的 3 类，不能包含用户名'
