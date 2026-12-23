// SPDX-License-Identifier: MIT
// Which PyPI releases `chronolog env add pypi:<name>` picks, against a small index, and what
// `env remove` takes along again.
import assert from 'node:assert/strict'
import test from 'node:test'
import { addPackages, removePackages } from '../packages/wasm-os/src/env-edit.mjs'
import { markerHolds, meetsSpecifiers, parseRequirement, resolvePypi } from '../packages/wasm-os/src/pypi-resolve.mjs'

/** @param {Record<string, Record<string, { needs?: string[], native?: boolean, yanked?: boolean }>>} index */
const pypi = index => /** @type {typeof fetch} */ (async url => {
  const [name, version] = String(url).replace('https://pypi.org/pypi/', '').replace(/\/json$/u, '').split('/')
  const project = index[name]
  if (!project) return new Response('', { status: 404 })
  return Response.json({
    info: { requires_dist: version ? project[version].needs ?? null : null },
    releases: Object.fromEntries(Object.entries(project).map(([v, { native, yanked }]) =>
      [v, [{ filename: `${name}-${v}-${native ? 'cp313-cp313-manylinux' : 'py3-none-any'}.whl`, yanked: yanked === true }]])),
  })
})

test('the newest pure wheels that agree are chosen, with everything they need', async () => {
  const fetchFn = pypi({
    app: { '1.0': {}, '2.0': { needs: ['Lib_A>=1', 'lib-b', 'extra-only; extra == "full"', 'win; sys_platform == "win32"', 'held'] }, '3.0rc1': {}, '2.5': { yanked: true } },
    'lib-a': { '1.0': {}, '1.9': {}, '2.0': {} },
    'lib-b': { '1.0': { needs: ['lib-a<2'] } },
  })
  const chosen = await resolvePypi([{ name: 'App' }], { fetchFn, present: new Set(['held']) })
  assert.deepEqual(chosen, [
    { name: 'app', version: '2.0', requiredBy: ['*'] }, { name: 'lib-a', version: '1.9', requiredBy: ['app', 'lib-b'] },
    { name: 'lib-b', version: '1.0', requiredBy: ['app'] }, { name: 'held', version: null, requiredBy: ['app'] }])
})

test('removing a package takes along what came only with it', async () => {
  const fetchFn = pypi({
    rich: { '15.0.0': { needs: ['markdown-it-py>=2.2'] } }, 'markdown-it-py': { '4.4.0': { needs: ['mdurl~=0.1'] } }, mdurl: { '0.1.2': {} },
    other: { '1.0': { needs: ['mdurl'] } },
  })
  const add = async (/** @type {Parameters<typeof addPackages>[0]} */ before, /** @type {string[]} */ ...specs) => (await addPackages(before, specs, { fetchFn })).manifest
  const names = (/** @type {Awaited<ReturnType<typeof add>>} */ manifest) => Object.keys(manifest.packages ?? {})
  const rich = await add(null, 'pypi:rich')
  assert.deepEqual(names(rich), ['markdown-it-py', 'mdurl', 'rich'])
  const gone = removePackages(rich, ['rich'])
  assert.deepEqual([names(gone.manifest), gone.manifest.requiredBy], [[], undefined])
  assert.equal(gone.note, 'markdown-it-py and mdurl went with rich: nothing else needs them')

  // Asked for as well, before or after, it stays; so does what another package needs
  for (const both of [await add(rich, 'pypi:mdurl'), await add(await add(null, 'pypi:mdurl'), 'pypi:rich'), await add(null, 'pypi:rich', 'pypi:mdurl')]) {
    assert.deepEqual(names(removePackages(both, ['rich']).manifest), ['mdurl'])
  }
  assert.deepEqual(names(removePackages(await add(rich, 'pypi:other'), ['rich']).manifest), ['mdurl', 'other'])
  assert.throws(() => removePackages(rich, ['mdurl']), /ENV_PACKAGE_NEEDED:mdurl stays: markdown-it-py needs it/u)

  // A manifest without records asked for all it lists
  const { requiredBy: _, ...older } = rich
  assert.deepEqual(names(removePackages(older, ['rich']).manifest), ['markdown-it-py', 'mdurl'])
})

test('what cannot be satisfied says why', async () => {
  const fetchFn = pypi({ fast: { '1.0': { native: true } }, a: { '1.0': { needs: ['b<1'] } }, b: { '1.0': {} } })
  await assert.rejects(resolvePypi([{ name: 'fast' }], { fetchFn }), /PYPI_PURE_WHEEL_MISSING:fast.*pip install fast/u)
  await assert.rejects(resolvePypi([{ name: 'a' }], { fetchFn }), /PYPI_VERSION_MISSING:b.*a asked for b<1/u)
  await assert.rejects(resolvePypi([{ name: 'none' }], { fetchFn }), /PYPI_PACKAGE_UNKNOWN:none/u)
})

test('specifiers and markers follow PEP 440 and PEP 508', () => {
  for (const [version, specifiers, met] of /** @type {const} */ ([
    ['2.10', '>=2.9', true], ['2.1', '~=2.1', true], ['3.0', '~=2.1', false], ['2.1.5', '~=2.1.2', true], ['2.2.0', '~=2.1.2', false],
    ['1.4.7', '==1.4.*', true], ['1.4.7', '!=1.4.*,>1', false], ['1.0', '==1.0.0', true], ['1.0.post1', '>1.0', true]])) {
    assert.equal(meetsSpecifiers(version, specifiers), met, `${version} ${specifiers}`)
  }
  assert.equal(markerHolds('python_version < "3.11" or (os_name == "posix" and sys_platform != "win32")'), true)
  assert.equal(markerHolds("'3.8' <= python_version and platform_python_implementation == 'PyPy'"), false)
  assert.deepEqual(parseRequirement('Foo.Bar[fast] (>=1.2,<2) ; python_version >= "3.8"'), { name: 'foo-bar', specifiers: '>=1.2,<2' })
  assert.throws(() => markerHolds('nonsense == 1'), /PYPI_MARKER_INVALID/u)
})
