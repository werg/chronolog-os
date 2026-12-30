// SPDX-License-Identifier: MIT
// Image-packing helper: start-file prefetch lists for image packages, kept out of `wasi-package.ts`
// so browser/worker bundles never pull the 39 KiB `start-files.generated.ts` table.
import { START_FILES } from './start-files.generated.ts'

/** The file of package `name` of the image that names what its programs read of the library when they start, if that was noted. */
export function startFiles(name: string): Record<string, string> {
  const paths = Object.hasOwn(START_FILES, name) ? START_FILES[name]! : []
  return paths.length === 0 ? {} : { 'start-files': paths.join('\n') + '\n' }
}
