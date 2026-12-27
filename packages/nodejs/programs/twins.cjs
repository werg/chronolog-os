// Packages whose native part has no build for this processor, though the same people publish the same version with WebAssembly in its place.
// npm unpacks that one under the name that was asked for: package.json and the lock file stay as on any other machine. A list, for a name such as
// "<package>-wasm" may be anybody's. What needs no entry: a package that names a wasm32 build itself (npm takes it), @swc/core (its install script) and
// esbuild (ESBUILD_BINARY_PATH).
'use strict';
const TWINS = { rollup: '@rollup/wasm-node', lightningcss: 'lightningcss-wasm' };
const { readFile, writeFile } = require('node:fs/promises'), { join } = require('node:path');

/** Unpacks a package at `dir` by `original()`, or its twin. `extract(spec, dir, options)` empties `dir` but for its node_modules, which others may be filling. */
module.exports = async function unpack(dir, original, { extract, options, warn }) {
  await original();
  if (process.arch !== 'wasm32') return;
  const read = async () => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')), { name, version } = await read().catch(() => ({}));
  if (!Object.hasOwn(TWINS, name ?? '')) return;
  // The lock file speaks of the package itself; the twin is checked against the registry's digest
  const spec = `${TWINS[name]}@${version}`, plain = { ...options, resolved: undefined, integrity: undefined };
  try {
    await extract(spec, dir, plain);
    const found = await read();
    // What only the twin depends on goes into it, unseen by the tree
    for (const [need, range] of Object.entries(found.dependencies ?? {})) await extract(`${need}@${range}`, join(dir, 'node_modules', need), plain);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ ...found, name }, null, 2) + '\n');
  } catch (error) {
    warn(`${name} has no native part for this system, and ${spec} could not be taken in its place: ${error.message}`);
    await original();
  }
};
