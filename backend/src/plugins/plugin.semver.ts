/**
 * 轻量语义化版本（SemVer 2.0）解析与范围判定。
 * 仅服务于插件清单校验（apiVersion / dependencies / peerRuntime），不引入第三方依赖。
 */

export interface SemVer {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseSemVer(input: string): SemVer | null {
  if (typeof input !== 'string') return null
  const match = SEMVER_RE.exec(input.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? String(Number(part)) : part)) : [],
  }
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0
  if (!a.prerelease.length) return 1
  if (!b.prerelease.length) return -1
  const max = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < max; i++) {
    const x = a.prerelease[i]
    const y = b.prerelease[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      const diff = Number(x) - Number(y)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (xNum) return -1
    else if (yNum) return 1
    else if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

type Operator = '>=' | '<=' | '>' | '<' | '='

interface Comparator {
  operator: Operator
  version: SemVer
}

/** 解析部分版本（1 / 1.2 / 1.2.3），缺省段用 0 补齐；含通配符时返回 null 表示不限 */
function parsePartial(raw: string): SemVer | null {
  const cleaned = raw.trim().replace(/^v/, '')
  if (!cleaned || cleaned === '*' || cleaned === 'x' || cleaned === 'X') return null
  const parts = cleaned.split('.')
  if (parts.length > 3) return null
  const nums: number[] = []
  for (const part of parts) {
    if (part === '*' || part === 'x' || part === 'X') break
    if (!/^\d+$/.test(part)) return null
    nums.push(Number(part))
  }
  if (!nums.length) return null
  return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, prerelease: [] }
}

function upperBoundExclusive(version: SemVer): SemVer {
  return { major: version.major + 1, minor: 0, patch: 0, prerelease: [] }
}

function caretUpperBound(version: SemVer, specifiedParts: number): SemVer {
  if (version.major > 0) return { major: version.major + 1, minor: 0, patch: 0, prerelease: [] }
  if (specifiedParts <= 1) return { major: 1, minor: 0, patch: 0, prerelease: [] }
  if (version.minor > 0) return { major: 0, minor: version.minor + 1, patch: 0, prerelease: [] }
  if (specifiedParts <= 2) return { major: 0, minor: 1, patch: 0, prerelease: [] }
  return { major: 0, minor: 0, patch: version.patch + 1, prerelease: [] }
}

function parseComparatorToken(token: string): Comparator[] | null {
  if (token === '*' || token === 'x' || token === 'X') return []
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token)
  if (!match) return null
  const op = match[1] || ''
  const value = match[2].trim()
  const version = parsePartial(value)
  if (!version) {
    // 非版本号（如 git URL / npm: 别名）不支持，视为无效范围
    return value === '*' || value === 'x' || value === 'X' ? [] : null
  }
  const specifiedParts = value.replace(/^v/, '').split(/[.+-]/).filter((p) => /^\d+$/.test(p)).length
  if (op === '') {
    if (specifiedParts === 1) {
      return [
        { operator: '>=', version },
        { operator: '<', version: { major: version.major + 1, minor: 0, patch: 0, prerelease: [] } },
      ]
    }
    if (specifiedParts === 2) {
      return [
        { operator: '>=', version },
        { operator: '<', version: { major: version.major, minor: version.minor + 1, patch: 0, prerelease: [] } },
      ]
    }
    return [{ operator: '=', version }]
  }
  if (op === '^') {
    return [
      { operator: '>=', version },
      { operator: '<', version: caretUpperBound(version, specifiedParts) },
    ]
  }
  if (op === '~') {
    const upper =
      specifiedParts <= 1
        ? upperBoundExclusive(version)
        : { major: version.major, minor: version.minor + 1, patch: 0, prerelease: [] }
    return [
      { operator: '>=', version },
      { operator: '<', version: upper },
    ]
  }
  return [{ operator: op as Operator, version }]
}

/** 解析版本范围：空格/逗号分隔为 AND，|| 分隔为 OR；无效语法返回 null */
export function parseRange(range: string): Comparator[][] | null {
  if (typeof range !== 'string' || !range.trim()) return null
  const alternatives = range.split('||')
  const sets: Comparator[][] = []
  for (const alternative of alternatives) {
    const text = alternative.trim()
    if (!text) return null
    // 支持 >=1.0.0 <2.0.0 / ^1.0.0 这类空白或逗号分隔的比较器组合
    const tokens = text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/[\s,]+/).filter(Boolean)
    const comparators: Comparator[] = []
    for (const token of tokens) {
      const parsed = parseComparatorToken(token)
      if (!parsed) return null
      comparators.push(...parsed)
    }
    sets.push(comparators)
  }
  return sets.length ? sets : null
}

export function isValidRange(range: string): boolean {
  return parseRange(range) !== null
}

function testComparator(version: SemVer, comparator: Comparator): boolean {
  const cmp = compareSemVer(version, comparator.version)
  switch (comparator.operator) {
    case '>=': return cmp >= 0
    case '<=': return cmp <= 0
    case '>': return cmp > 0
    case '<': return cmp < 0
    case '=': return cmp === 0
  }
}

export function satisfiesRange(versionInput: string, range: string): boolean {
  const version = parseSemVer(versionInput)
  const sets = parseRange(range)
  if (!version || !sets) return false
  for (const comparators of sets) {
    const ok = comparators.every((comparator) => testComparator(version, comparator))
    if (!ok) continue
    if (version.prerelease.length) {
      // 预发布版本仅当某个比较器显式指向同一 major.minor.patch 的预发布版本时才匹配
      const allowed = comparators.some(
        (comparator) =>
          comparator.version.prerelease.length > 0 &&
          comparator.version.major === version.major &&
          comparator.version.minor === version.minor &&
          comparator.version.patch === version.patch,
      )
      if (!allowed) continue
    }
    return true
  }
  return false
}
