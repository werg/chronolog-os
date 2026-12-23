// SPDX-License-Identifier: MIT
// Which PyPI releases an environment needs for a package: the newest pure-Python wheel of it and of
// everything it requires (`chronolog env add pypi:rich`). The answer is exact versions, which the
// manifest then names; packages with compiled extensions are pip's to install, inside the OS.
import { download } from './imports.mjs'
import { ASKED } from './package-needs.mjs'

/**
 * @typedef {object} PypiChoice
 * @property {string} name
 * @property {string | null} version null for one the environment has already
 * @property {string[]} requiredBy the packages that need it, and ASKED when asked for itself (package-needs.mjs)
 */
/** @typedef {{ filename: string, packagetype?: string, yanked?: boolean, requires_python?: string | null }} PypiFile */

const MAX_PACKAGES = 512
/** The image's Python, as environment markers see it. */
const MARKER_ENV = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({
  python_version: '3.13', python_full_version: '3.13.0', os_name: 'posix', sys_platform: 'wasi', platform_system: 'wasi',
  platform_machine: 'wasm32', platform_release: '', platform_version: '', implementation_name: 'cpython', implementation_version: '3.13.0',
  platform_python_implementation: 'CPython', extra: '',
}))

/** PyPI's own form of a name: `Typing_Extensions` is `typing-extensions`. @param {string} name */
export const normalizePypiName = name => name.toLowerCase().replace(/[-_.]+/gu, '-')

/** A final or post release as numbers, or null (pre-releases and local versions are never chosen). @param {string} version */
function parseVersion(version) {
  const match = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:\.?post(\d+))?$/u.exec(version.trim())
  return match ? { epoch: Number(match[1] ?? 0), release: match[2].split('.').map(Number), post: match[3] === undefined ? -1 : Number(match[3]) } : null
}

/** @param {string} a @param {string} b */
function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b)
  if (!x || !y) return a < b ? -1 : a > b ? 1 : 0
  if (x.epoch !== y.epoch) return x.epoch - y.epoch
  for (let i = 0; i < Math.max(x.release.length, y.release.length); i++) {
    const d = (x.release[i] ?? 0) - (y.release[i] ?? 0)
    if (d) return d
  }
  return x.post - y.post
}

/** Whether `version` meets a specifier set (`>=2,<4,!=3.1`). @param {string} version @param {string} specifiers */
export function meetsSpecifiers(version, specifiers) {
  return specifiers.split(',').map(s => s.trim()).filter(Boolean).every(specifier => {
    const match = /^(===|~=|==|!=|<=|>=|<|>)\s*(.+)$/u.exec(specifier)
    if (!match) throw new Error('PYPI_SPECIFIER_INVALID:' + specifier)
    const [, op, wanted] = match
    const within = (/** @type {string} */ prefix) => {
      const parts = prefix.split('.').map(Number), own = parseVersion(version)?.release ?? []
      return parts.every((part, i) => part === (own[i] ?? 0))
    }
    if (op === '==' || op === '!=') return (wanted.endsWith('.*') ? within(wanted.slice(0, -2)) : compareVersions(version, wanted) === 0) === (op === '==')
    const order = compareVersions(version, wanted)
    if (op === '===') return version === wanted
    if (op === '~=') return order >= 0 && within(wanted.split('.').slice(0, -1).join('.'))
    return op === '>=' ? order >= 0 : op === '<=' ? order <= 0 : op === '>' ? order > 0 : order < 0
  })
}

/** Whether an environment marker (PEP 508) holds for the image's Python. @param {string} marker */
export function markerHolds(marker) {
  const tokens = marker.match(/\(|\)|'[^']*'|"[^"]*"|===|~=|==|!=|<=|>=|<|>|[A-Za-z_][\w.]*/gu) ?? []
  let at = 0
  const value = () => {
    const token = tokens[at++]
    if (token === undefined) throw new Error('PYPI_MARKER_INVALID:' + marker)
    if (/^['"]/u.test(token)) return { text: token.slice(1, -1), variable: false }
    if (!Object.hasOwn(MARKER_ENV, token)) throw new Error('PYPI_MARKER_INVALID:' + marker)
    return { text: MARKER_ENV[token], variable: true, version: /python_(?:full_)?version|implementation_version/u.test(token) }
  }
  /** @returns {boolean} */
  const comparison = () => {
    if (tokens[at] === '(') {
      at++
      const inner = any()
      if (tokens[at++] !== ')') throw new Error('PYPI_MARKER_INVALID:' + marker)
      return inner
    }
    const left = value()
    let op = tokens[at++]
    if (op === 'not') { at++; op = 'not in' }
    const right = value()
    if (op === 'in' || op === 'not in') return right.text.split(/[\s,]+/u).includes(left.text) || right.text.includes(left.text) ? op === 'in' : op === 'not in'
    if (left.version || right.version) {
      // `'3.8' <= python_version` reads the other way round
      const flipped = /** @type {Record<string, string>} */ ({ '<': '>', '>': '<', '<=': '>=', '>=': '<=' })
      return left.version ? meetsSpecifiers(left.text, op + right.text) : meetsSpecifiers(right.text, (flipped[op] ?? op) + left.text)
    }
    if (op === '==' || op === '===') return left.text === right.text
    if (op === '!=') return left.text !== right.text
    return op === '<' ? left.text < right.text : op === '>' ? left.text > right.text : op === '<=' ? left.text <= right.text : left.text >= right.text
  }
  const all = () => { let held = comparison(); while (tokens[at] === 'and') { at++; held = comparison() && held } return held }
  const any = () => { let held = all(); while (tokens[at] === 'or') { at++; held = all() || held } return held }
  const held = any()
  if (at !== tokens.length) throw new Error('PYPI_MARKER_INVALID:' + marker)
  return held
}

/** A `requires_dist` line that applies here, or null. @param {string} line @returns {{ name: string, specifiers: string } | null} */
export function parseRequirement(line) {
  const [head, ...marker] = line.split(';')
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*\(?([^()]*)\)?\s*$/u.exec(head)
  if (!match || head.includes('@')) throw new Error('PYPI_REQUIREMENT_UNSUPPORTED:' + line)
  return marker.length && !markerHolds(marker.join(';')) ? null : { name: normalizePypiName(match[1]), specifiers: match[2].trim() }
}

const pure = (/** @type {PypiFile} */ file) => !file.yanked && /-(?:py2\.)?py3-none-any\.whl$/u.test(file.filename) &&
  (!file.requires_python || meetsSpecifiers(MARKER_ENV.python_full_version, file.requires_python))

/**
 * The releases that provide `wanted`, each the newest whose requirements all agree.
 * @param {readonly { name: string, specifiers?: string }[]} wanted
 * @param {{ fetchFn: typeof fetch, present?: ReadonlySet<string> }} options `present`: names the environment has already, taken as they are
 * @returns {Promise<PypiChoice[]>} what was asked for, then what that needs
 */
export async function resolvePypi(wanted, { fetchFn, present = new Set() }) {
  const read = async (/** @type {string} */ path) => JSON.parse((await download('https://pypi.org/pypi/' + path + '/json', fetchFn, 32 * 1024 * 1024)).toString('utf8'))
  /** @type {Map<string, { by: string | null, specifiers: string }[]>} */
  const asked = new Map()
  /** @type {Map<string, Record<string, PypiFile[]>>} */
  const releases = new Map()
  /** @type {Map<string, string>} */
  const chosen = new Map()
  /** What each chosen release needs. @type {Map<string, string[]>} */
  const needs = new Map()
  /** @type {string[]} */
  const queue = []
  const ask = (/** @type {string} */ name, /** @type {string} */ specifiers, /** @type {string | null} */ by) => {
    if (by !== null && present.has(name) && !asked.has(name)) return
    const own = (asked.get(name) ?? []).filter(a => a.by !== by)
    asked.set(name, [...own, { by, specifiers }])
    if (asked.size > MAX_PACKAGES) throw new Error('PYPI_GRAPH_LIMIT')
    const current = chosen.get(name)
    if (current === undefined || !meetsSpecifiers(current, specifiers)) queue.push(name)
  }
  for (const { name, specifiers = '' } of wanted) ask(normalizePypiName(name), specifiers, null)
  for (let steps = 0, name = queue.shift(); name !== undefined; name = queue.shift()) {
    if (++steps > 4 * MAX_PACKAGES) throw new Error('PYPI_GRAPH_LIMIT')
    if (!releases.has(name)) {
      releases.set(name, (await read(name).catch(error => {
        throw error.message === 'IMPORT_HTTP_404' ? new Error(`PYPI_PACKAGE_UNKNOWN:${name}: PyPI has no package of this name`) : error
      })).releases)
    }
    const constraints = /** @type {{ by: string | null, specifiers: string }[]} */ (asked.get(name))
    const matching = Object.entries(/** @type {Record<string, PypiFile[]>} */ (releases.get(name)))
      .filter(([version, files]) => files.length && parseVersion(version) && constraints.every(c => meetsSpecifiers(version, c.specifiers)))
      .sort(([a], [b]) => compareVersions(b, a))
    const best = matching.find(([, files]) => files.some(pure))
    if (!best) {
      const needs = constraints.map(c => `${c.by ?? 'you'} asked for ${name}${c.specifiers}`).join(', ')
      throw new Error(matching.length
        ? `PYPI_PURE_WHEEL_MISSING:${name}: it has no pure-Python wheel (${needs}). Compiled packages install inside the OS: pip install ${name}`
        : `PYPI_VERSION_MISSING:${name}: no release fits (${needs})`)
    }
    const [version] = best
    if (chosen.get(name) === version) continue
    chosen.set(name, version)
    /** @type {string[]} */
    const own = []
    for (const line of (await read(`${name}/${version}`)).info?.requires_dist ?? []) {
      const need = parseRequirement(line)
      if (!need) continue
      own.push(need.name)
      ask(need.name, need.specifiers, name)
    }
    needs.set(name, own)
  }
  // Follow the releases finally chosen: one that was replaced may have needed what these do not
  /** @type {Map<string, Set<string>>} */
  const requiredBy = new Map(wanted.map(({ name }) => [normalizePypiName(name), new Set([ASKED])]))
  for (const [name] of requiredBy) { // (grows as it goes)
    for (const need of needs.get(name) ?? []) requiredBy.set(need, (requiredBy.get(need) ?? new Set()).add(name))
  }
  return [...requiredBy].map(([name, by]) => ({ name, version: chosen.get(name) ?? null, requiredBy: [...by].sort() }))
}
