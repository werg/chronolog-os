#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Note which files of the image's libraries its programs read when they start:
//   node scripts/note-start-files.ts [--check]
// It runs what `STARTS` lists in the image, each once to load what it needs and once to see what it reads, and writes the files it
// read or sized of each package's library to packages/wasm-os/src/start-files.generated.ts. A device that lacks a library brings those files first and
// the rest only for a program that reads another. Run it after a change of the image's interpreters, libraries or compiler. --check says
// how much of what the programs read is in the list, and fails below nine tenths: a list a little out of date costs little.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { ContentAddressedStore, decodePackageNode, decodeTreeNode, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { PYTHON_FUEL, pythonEnv } from '../packages/wasm-os/src/jobs.ts'
import { encodeKernelRequest, KERNEL_ARGS } from '../packages/wasm-os/src/notebook-kernel.ts'
import { preinstalledPackages } from '../packages/wasm-os/src/os.ts'
import { START_FILES } from '../packages/wasm-os/src/start-files.generated.ts'

const OUT = fileURLToPath(new URL('../packages/wasm-os/src/start-files.generated.ts', import.meta.url))
/** The modules that most scripts import. */
const PYTHON_USUAL = 'argparse, asyncio, base64, collections, contextlib, csv, dataclasses, datetime, decimal, enum, functools, glob, hashlib, io, itertools, json, logging, math, os, pathlib, random, re, shutil, string, subprocess, sys, tempfile, textwrap, time, typing, urllib.parse, urllib.request, uuid'
const C = '#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n#include <stdint.h>\n#include <stdbool.h>\n#include <math.h>\nint main(void) { char *s = malloc(8); strcpy(s, "hi"); printf("%s %f\\n", s, sqrt(2.0)); free(s); return 0; }\n'
const TERMINAL = { FORCE_COLOR: '1', TERM: 'xterm-256color' }
/** `start`: the command line of a program of the image, by its command. `says`: what it writes if it did start. `needs`: another command. */
const STARTS: readonly { readonly start: readonly string[]; readonly stdin?: string; readonly env?: Record<string, string>; readonly says: RegExp; readonly needs?: string }[] = [
  { start: ['python3', '-c', 'print("started")'], says: /started/u },
  { start: ['python3', '-c', `import ${PYTHON_USUAL}\nprint("started")`], says: /started/u },
  { start: ['python3', '-i', '-q'], stdin: 'import sys\nprint("started")\n', says: /started/u },
  { start: KERNEL_ARGS, stdin: encodeKernelRequest({ id: 'a', cell: 'c', source: 'print("started")\n1 + 1' }), env: { PYTHONUNBUFFERED: '1' }, says: /started/u },
  { start: ['perl', '-e', 'use strict; use warnings; use utf8; use List::Util; use Data::Dumper; use POSIX; use File::Basename; use File::Spec; use Getopt::Long; print "started"'], says: /started/u },
  { start: ['node', '-e', 'require("fs"); require("path"); console.log("started")'], says: /started/u },
  // As a terminal runs it, which reads more (colours, the line editor)
  { start: ['node', '-e', 'console.log({ started: [1, "a"] })'], env: TERMINAL, says: /started/u },
  { start: ['node', '-i'], stdin: 'console.log("start" + "ed")\n.exit\n', env: TERMINAL, says: /started/u },
  { start: ['npm', '--version'], says: /^\d+\./u },
  { start: ['gawk', 'BEGIN { print "started" }'], says: /started/u },
  { start: ['figlet', 'a'], says: /\S/u },
  { start: ['sh', '-c', `printf '%s' "$SOURCE" > /tmp/a.c && cc -O2 /tmp/a.c -o /tmp/a.wasm -lm && echo started`], env: { SOURCE: C }, says: /started/u, needs: 'cc' },
]

const { values } = parseArgs({ options: { check: { type: 'boolean', default: false } } })
const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 4 * 1024 ** 3 })
const packages = await preinstalledPackages(cas)
const nodeAt = async (ref: string) => (await cas.get(ref.slice('cas:sha256-'.length), 'public'))!

/** By the content of a library's file: the package's name in the lists (the first of those that share the library), and its path. */
const files = new Map<string, { readonly name: string; readonly path: string }[]>(), libraries = new Map<string, string>()
/** All empty files are one, so nobody can tell which of them was read. */
const EMPTY = await cas.put(new Uint8Array(), [], 'public')
const named = new Set(['python3', 'node', 'cc', 'perl', 'gawk', 'figlet'])
for (const [mount, ref] of Object.entries(packages).sort(([a], [b]) => Number(named.has(b)) - Number(named.has(a)))) {
  const { bytes } = await nodeAt(ref)
  let libRoot: string | undefined
  try { libRoot = decodePackageNode(bytes).tool?.libRoot } catch { continue }
  if (libRoot === undefined || libraries.has(libRoot)) continue
  libraries.set(libRoot, mount)
  for (const [path, file] of Object.entries(decodeTreeNode((await nodeAt(libRoot)).bytes).entries)) {
    const hash = file.slice('cas:sha256-'.length)
    if (hash === EMPTY) continue
    files.set(hash, [...files.get(hash) ?? [], { name: mount, path }])
  }
}

let seen: Set<string> | null = null
const look = cas.getSyncView.bind(cas)
cas.getSyncView = (...asked: Parameters<typeof look>) => { seen?.add(asked[0]); return look(...asked) }

const read = new Map<string, Set<string>>()
for (const { start, stdin = '', env = {}, says, needs = start[0]!.replace(/^.*\/|\.wasm$/gu, '') } of STARTS) {
  const program = packages[start[0]!.replace(/^.*\/|\.wasm$/gu, '')]
  if (program === undefined || packages[needs] === undefined) { console.log(`not in this image: ${needs}`); continue }
  const run = (timeMs: number) => executeWasiProcV3({
    cas, partition: 'public', context: {},
    inputs: { packageInodes: 'path-v1', args: [...start], stdin, env: { ...pythonEnv(), HOME: '/tmp', ...env }, timeMs },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program, packages, processes: 'posix-processes-v1', maxMemoryBytes: 2 * 1024 ** 3, maxFuel: PYTHON_FUEL * 4 },
  } as unknown as Parameters<typeof executeWasiProcV3>[0])
  await run(1_765_720_000_000)
  seen = new Set()
  const { output } = await run(1_765_720_001_000) as { output: { stdout?: string; stderr?: string; exitCode?: number } }
  const looked = seen
  seen = null
  if (output.exitCode !== 0 || !says.test(output.stdout ?? '')) throw new Error(`START_FAILED:${start.join(' ').slice(0, 80)}\n${JSON.stringify(output).slice(-2000)}`)
  let count = 0
  for (const hash of looked) {
    // A file whose size alone was asked counts: a device that lacks it asks for the whole library
    const at = files.get(hash)
    if (at === undefined) continue
    count += 1
    for (const { name, path } of at) read.set(name, (read.get(name) ?? new Set<string>()).add(path))
  }
  console.log(`${String(count).padStart(5)} files  ${start.join(' ').slice(0, 70).replaceAll('\n', ' ')}`)
}

const size = async (hash: string): Promise<number> => { const { bytes, links } = await nodeAt(`cas:sha256-${hash}`); return links.length === 0 ? bytes.length : (await Promise.all(links.map(size))).reduce((n, m) => n + m, 0) }
const paths = new Map([...files].flatMap(([hash, at]) => at.map(({ name, path }) => [`${name}/${path}`, hash] as const)))
const sum = async (name: string, all: Iterable<string>) => { let n = 0; for (const path of all) n += await size(paths.get(`${name}/${path}`)!); return n }
let listed = 0, wanted = 0
for (const [name, all] of read) {
  const whole = [...files.values()].flat().filter(file => file.name === name).map(file => file.path)
  console.log(`${name}: ${all.size} of ${whole.length} files, ${await sum(name, all)} of ${await sum(name, whole)} bytes`)
  wanted += all.size
  listed += [...all].filter(path => START_FILES[name]?.includes(path)).length
}
if (values.check) {
  console.log(`${listed} of ${wanted} are in the list`)
  if (listed < wanted * 0.9) throw new Error('START_FILES_OUT_OF_DATE: run node scripts/note-start-files.ts')
} else {
  const head = readFileSync(OUT, 'utf8').split('export const')[0]!
  // (What this checkout's image lacks, such as the compiler, keeps its list)
  for (const [name, all] of Object.entries(START_FILES)) if (packages[name] === undefined) read.set(name, new Set(all))
  const lists = [...read].sort(([a], [b]) => a < b ? -1 : 1).map(([name, all]) => `  ${JSON.stringify(name)}: [\n${[...all].sort().map(path => `    ${JSON.stringify(path)},\n`).join('')}  ],\n`)
  writeFileSync(OUT, `${head}export const START_FILES: Readonly<Record<string, readonly string[]>> = {\n${lists.join('')}}\n`)
}
