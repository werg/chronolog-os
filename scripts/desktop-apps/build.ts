// SPDX-License-Identifier: MIT
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

const names = ['nethack', 'puzzles']

export async function buildApp(root: string, id: string, build: (staging: string) => Promise<unknown>) {
  if (!names.includes(id)) throw Error('Unknown application')
  await mkdir(root, { recursive: true })
  const staging = await mkdtemp(join(root, '.build-'))
  try {
    await build(staging)
    const source = join(staging, id)
    const entry = await stat(join(source, 'index.html'))
    if (!entry.isFile() || !entry.size) throw Error('Missing application entry')
    const destination = join(root, id)
    await rm(destination, { recursive: true, force: true })
    await rename(source, destination)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
