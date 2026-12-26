// SPDX-License-Identifier: MIT
// Where a Tendriller checkout keeps what the Desktop template ships. Two directories, and a bundle
// belongs in exactly one of them:
//   inline    docs/tutorial/templates/desktop         shipped in the kit: fifteen, notebook, life
//                                                     and the modules the builders generate
//   external  docs/tutorial/templates/desktop-assets  too big for the kit, served by sha256: chess,
//                                                     excalidraw, nethack, the puzzles, Freedoom, Doom
// Tendriller's scripts/build.ts pins everything in `external` in `manifest` (sha256, size, md5).
// A builder that writes to the wrong one changes nothing the page loads; the build command checks.
import { join, resolve } from 'node:path'

/** This checkout. */
export const repo = resolve(import.meta.dirname, '../..')

/** Tendriller as a sibling of this checkout, unless told otherwise. */
export const defaultTendriller = resolve(repo, '../tendriller')

export function templateDirs(tendriller: string) {
  const templates = join(resolve(tendriller), 'docs/tutorial/templates')
  return Object.freeze({
    inline: join(templates, 'desktop'),
    external: join(templates, 'desktop-assets'),
    manifest: join(templates, 'desktop/desktop-assets.mjs'),
  })
}
