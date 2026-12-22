// The parts of `semver` this repository calls; the package ships no declarations.
declare module 'semver' {
  const semver: {
    valid(version: string): string | null
    validRange(range: string): string | null
    satisfies(version: string, range: string): boolean
    rcompare(a: string, b: string): number
    maxSatisfying(versions: readonly string[], range: string): string | null
  }
  export default semver
}
