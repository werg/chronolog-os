// SPDX-License-Identifier: MIT
import { join } from 'node:path'
import { buildApp, buildSelection } from './desktop-apps/build.mjs'

const root = join(import.meta.dirname, '../artifacts/desktop')
if (process.argv[2] === 'embed') {
  const { embed } = await import('./desktop-apps/embed.mjs')
  await embed(join(root, 'puzzles'), process.argv[3] || join(root, '../../../tendriller/docs/tutorial/templates/desktop'))
} else {
  for (const id of buildSelection(process.argv.slice(2))) {
    console.log('Preparing', id)
    const { build } = await import('./desktop-apps/' + id + '.mjs')
    await buildApp(root, id, build)
  }
}
