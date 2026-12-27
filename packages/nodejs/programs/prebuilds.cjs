// Whether a package has native parts, all for other machines: `*.node` files, and none that names wasm32. Such a package may tell npm not to build it
// (`"gypfile": false`), for it expects one of them to fit. Here none does, so npm builds it from its binding.gyp like any other (build.sh, npm).
'use strict';
const { readdir } = require('node:fs/promises');
module.exports = async function foreign(dir) {
  if (process.arch !== 'wasm32') return false;
  const parts = [], look = async (at, depth) => {
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      const path = `${at}/${entry.name}`;
      if (entry.isDirectory()) { if (depth < 4 && entry.name !== 'node_modules') await look(path, depth + 1); }
      else if (entry.name.endsWith('.node')) parts.push(path.slice(dir.length));
    }
  };
  await look(dir, 0);
  return parts.length > 0 && !parts.some((path) => path.includes('wasm32'));
};
