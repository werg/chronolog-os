// SPDX-License-Identifier: MIT
// Browser-safe: why each package is installed, so that removing one takes along what came only with it.
//
// A manifest, a lock and an OS keep it as `requiredBy`: the names of the packages that need this one,
// with ASKED among them when somebody asked for it. No record means asked for: a package installed
// before there were records, or one that nothing needs. The terminal's `pkg remove` reads the same
// record (crates/chronolog-shell/src/pkg.rs).

/** In `requiredBy`: somebody asked for the package itself. No package can have this name. */
export const ASKED = '*'

/** by name */
export type RecordedPackages = Readonly<Record<string, { readonly requiredBy?: readonly string[] } | undefined>>
export interface PackageRemoval {
  remove: string[] // everything that goes, sorted
  along: string[] // of those, what nobody named: it came only with the named ones
  needed: Record<string, string[]> // named packages that others need which stay, by name. Such a removal would break those
}

const reasons = (requiredBy: readonly string[] | undefined) => requiredBy ?? [ASKED]

/** The record of a package wanted for both reasons, or undefined when that is only that somebody asked. */
export function joinRequiredBy(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined {
  const all = [...new Set([...reasons(a), ...reasons(b)])].sort()
  return all.length === 1 && all[0] === ASKED ? undefined : all
}

/** The packages that stay without `gone`: those asked for, and what they need. */
function staying(packages: RecordedPackages, gone: ReadonlySet<string>) {
  const left = Object.entries(packages).filter(([name]) => !gone.has(name)).map(([name, item]) => ({ name, why: reasons(item?.requiredBy) }))
  const stay = new Set(left.filter(({ why }) => why.includes(ASKED)).map(({ name }) => name))
  // (packages may need each other in a circle: only what something asked for needs is needed)
  for (let size = -1; size !== stay.size;) {
    size = stay.size
    for (const { name, why } of left) if (why.some(by => stay.has(by))) stay.add(name)
  }
  return stay
}

/** What removing `names` takes along. */
export function planRemoval(packages: RecordedPackages, names: Iterable<string>): PackageRemoval {
  const named = new Set(names)
  const before = staying(packages, new Set()), after = staying(packages, named)
  const along = [...before].filter(name => !named.has(name) && !after.has(name)).sort()
  const needed = Object.fromEntries([...named].map(name => ([name, reasons(packages[name]?.requiredBy).filter(by => after.has(by))] as const)).filter(([, by]) => by.length))
  return { remove: [...named, ...along].sort(), along, needed }
}

/** `a`, `a and b`, `a, b and c`. */
const listed = (names: readonly string[]) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

/** One line on what went with a removal, or null when nothing did. */
export function removalNote({ remove, along }: PackageRemoval) {
  return along.length ? `${listed(along)} went with ${listed(remove.filter(name => !along.includes(name)))}: nothing else needs ${along.length > 1 ? 'them' : 'it'}` : null
}

/** Why a removal is refused, or null. */
export function removalRefusal({ needed }: PackageRemoval) {
  const [first] = Object.entries(needed)
  return first ? `${first[0]} stays: ${listed(first[1])} ${first[1].length > 1 ? 'need' : 'needs'} it. Remove ${first[1].length > 1 ? 'those' : 'that'} too, or instead` : null
}
