// SPDX-License-Identifier: MIT
// Which PyPI releases an environment needs for a package: the newest pure-Python wheel of it and of
// everything it requires (`chronolog env add pypi:rich`). The answer is exact versions, which the
// manifest then names; packages with compiled extensions are pip's to install, inside the OS.
import { download } from './imports.ts'
import { ASKED } from './package-needs.ts'

export interface PypiChoice {
  name: string
  version: string | null // null for one the environment has already
  requiredBy: string[] // the packages that need it, and ASKED when asked for itself (package-needs.ts)
}
export type PypiFile = { filename: string, packagetype?: string, yanked?: boolean, requires_python?: string | null }

const MAX_PACKAGES = 512
/** The image's Python, as environment markers see it. */
const MARKER_ENV = (Object.freeze({
  python_version: '3.13', python_full_version: '3.13.0', os_name: 'posix', sys_platform: 'wasi', platform_system: 'wasi',
  platform_machine: 'wasm32', platform_release: '', platform_version: '', implementation_name: 'cpython', implementation_version: '3.13.0',
  platform_python_implementation: 'CPython', extra: '',
}) as Readonly<Record<string, string>>)

/** PyPI's own form of a name: `Typing_Extensions` is `typing-extensions`. */
export const normalizePypiName = (name: string) => name.toLowerCase().replace(/[-_.]+/gu, '-')

/** A final or post release as numbers, or null (pre-releases and local versions are never chosen). */
function parseVersion(version: string) {
  const match = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:\.?post(\d+))?$/u.exec(version.trim())
  return match && match[2] !== undefined ? { epoch: Number(match[1] ?? 0), release: match[2].split('.').map(Number), post: match[3] === undefined ? -1 : Number(match[3]) } : null
}

function compareVersions(a: string, b: string) {
  const x = parseVersion(a), y = parseVersion(b)
  if (!x || !y) return a < b ? -1 : a > b ? 1 : 0
  if (x.epoch !== y.epoch) return x.epoch - y.epoch
  for (let i = 0; i < Math.max(x.release.length, y.release.length); i++) {
    const d = (x.release[i] ?? 0) - (y.release[i] ?? 0)
    if (d) return d
  }
  return x.post - y.post
}

/** Whether `version` meets a specifier set (`>=2,<4,!=3.1`). */
export function meetsSpecifiers(version: string, specifiers: string) {
  return specifiers.split(',').map(s => s.trim()).filter(Boolean).every(specifier => {
    const match = /^(===|~=|==|!=|<=|>=|<|>)\s*(.+)$/u.exec(specifier)
    if (!match) throw new Error('PYPI_SPECIFIER_INVALID:' + specifier)
    const [, op, wanted] = match
    if (op === undefined || wanted === undefined) throw new Error('PYPI_SPECIFIER_INVALID:' + specifier)
    const within = (prefix: string) => {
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

/** Whether an environment marker (PEP 508) holds for the image's Python. */
export function markerHolds(marker: string) {
  const tokens = marker.match(/\(|\)|'[^']*'|"[^"]*"|===|~=|==|!=|<=|>=|<|>|[A-Za-z_][\w.]*/gu) ?? []
  let at = 0
  const value = () => {
    const token = tokens[at++]
    if (token === undefined) throw new Error('PYPI_MARKER_INVALID:' + marker)
    if (/^['"]/u.test(token)) return { text: token.slice(1, -1), variable: false }
    if (!Object.hasOwn(MARKER_ENV, token)) throw new Error('PYPI_MARKER_INVALID:' + marker)
    return { text: MARKER_ENV[token], variable: true, version: /python_(?:full_)?version|implementation_version/u.test(token) }
  }
  const comparison = (): boolean => {
    if (tokens[at] === '(') {
      at++
      const inner = any()
      if (tokens[at++] !== ')') throw new Error('PYPI_MARKER_INVALID:' + marker)
      return inner
    }
    const left = value()
    let op = tokens[at++]
    if (op === 'not') { at++; op = 'not in' }
    if (op === undefined) throw new Error('PYPI_MARKER_INVALID:' + marker)
    const right = value()
    const lt = left.text ?? ''
    const rt = right.text ?? ''
    if (op === 'in' || op === 'not in') return rt.split(/[\s,]+/u).includes(lt) || rt.includes(lt) ? op === 'in' : op === 'not in'
    if (left.version || right.version) {
      // `'3.8' <= python_version` reads the other way round
      const flipped = ({ '<': '>', '>': '<', '<=': '>=', '>=': '<=' } as Record<string, string>)
      return left.version ? meetsSpecifiers(lt, op + rt) : meetsSpecifiers(rt, (flipped[op] ?? op) + lt)
    }
    if (op === '==' || op === '===') return lt === rt
    if (op === '!=') return lt !== rt
    return op === '<' ? lt < rt : op === '>' ? lt > rt : op === '<=' ? lt <= rt : lt >= rt
  }
  const all = () => { let held = comparison(); while (tokens[at] === 'and') { at++; held = comparison() && held } return held }
  const any = () => { let held = all(); while (tokens[at] === 'or') { at++; held = all() || held } return held }
  const held = any()
  if (at !== tokens.length) throw new Error('PYPI_MARKER_INVALID:' + marker)
  return held
}

/** A `requires_dist` line that applies here, or null. */
export function parseRequirement(line: string): { name: string, specifiers: string } | null {
  const [head = '', ...marker] = line.split(';')
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*\(?([^()]*)\)?\s*$/u.exec(head)
  if (!match || match[1] === undefined || match[2] === undefined || head.includes('@')) throw new Error('PYPI_REQUIREMENT_UNSUPPORTED:' + line)
  return marker.length && !markerHolds(marker.join(';')) ? null : { name: normalizePypiName(match[1]), specifiers: match[2].trim() }
}

const pure = (file: PypiFile) => !file.yanked && /-(?:py2\.)?py3-none-any\.whl$/u.test(file.filename) &&
  (!file.requires_python || meetsSpecifiers(MARKER_ENV.python_full_version ?? '', file.requires_python))

/** The releases that provide `wanted`, each the newest whose requirements all agree. */
export async function resolvePypi(wanted: readonly { name: string, specifiers?: string }[], { fetchFn, present = new Set() }: { fetchFn: typeof fetch, present?: ReadonlySet<string> }): Promise<PypiChoice[]> {
  const read = async (path: string) => JSON.parse((await download('https://pypi.org/pypi/' + path + '/json', fetchFn, 32 * 1024 * 1024)).toString('utf8'))
  const asked: Map<string, { by: string | null, specifiers: string }[]> = new Map()
  const releases: Map<string, Record<string, PypiFile[]>> = new Map()
  const chosen: Map<string, string> = new Map()
  /** What each chosen release needs. */
  const needs: Map<string, string[]> = new Map()
  const queue: string[] = []
  const ask = (name: string, specifiers: string, by: string | null) => {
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
    const constraints = (asked.get(name) as { by: string | null, specifiers: string }[])
    const matching = Object.entries((releases.get(name) as Record<string, PypiFile[]>))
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
    const own: string[] = []
    for (const line of (await read(`${name}/${version}`)).info?.requires_dist ?? []) {
      const need = parseRequirement(line)
      if (!need) continue
      own.push(need.name)
      ask(need.name, need.specifiers, name)
    }
    needs.set(name, own)
  }
  // Follow the releases finally chosen: one that was replaced may have needed what these do not
  const requiredBy: Map<string, Set<string>> = new Map(wanted.map(({ name }) => [normalizePypiName(name), new Set([ASKED])]))
  for (const [name] of requiredBy) { // (grows as it goes)
    for (const need of needs.get(name) ?? []) requiredBy.set(need, (requiredBy.get(need) ?? new Set()).add(name))
  }
  return [...requiredBy].map(([name, by]) => ({ name, version: chosen.get(name) ?? null, requiredBy: [...by].sort() }))
}
