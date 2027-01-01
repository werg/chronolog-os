#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Part 3 — Single-source-of-truth syscall table generator (docs/LINUX_TARGET.md#3-one-table-of-system-calls).
// Reads syscalls.json and emits:
//   - generated/linux_syscalls.h       (C direct-call declarations + __NR_* constants)
//   - generated/linux_syscall_table.c  (numeric syscall() dispatch table, separate TU linked only if syscall() is used)
//   - generated/syscalls_linux_wasm32.go (Go syscall numbers & table)
//   - generated/syscalls.rs            (Rust syscall constants & extern "C" signatures)
//   - generated/SYSCALLS.md            (Markdown documentation table)
//
// Usage:
//   node packages/linux-target/generate.ts          # regenerate all files
//   node packages/linux-target/generate.ts --check  # verify generated files are up to date

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LINUX_ERRNO } from './linux-abi.ts'
import type { LinuxErrnoName } from './linux-abi.ts'

export interface SyscallArg {
  readonly name: string
  readonly cType: string
  readonly rustType: string
  readonly goType: string
  readonly isPointer?: boolean
}

export interface SyscallEntry {
  readonly nr: number
  readonly name: string
  readonly impl: string | null
  /** `planned`: `impl` is the name that its function gets. `implemented` only once that function is there and passes against Linux. */
  readonly status: 'implemented' | 'planned' | 'enosys' | 'refused'
  readonly refusalErrno?: LinuxErrnoName
  readonly refusalReason?: string
  readonly category: string
  readonly args: readonly SyscallArg[]
  readonly notes: string
}

export interface SyscallTable {
  readonly version: number
  readonly abi: string
  readonly sourceOfTruth: boolean
  readonly pageSize: number
  readonly fileMapOffsetGranularity: number
  readonly syscalls: readonly SyscallEntry[]
}

export interface GeneratedFiles {
  readonly 'linux_syscalls.h': string
  readonly 'linux_syscall_table.c': string
  readonly 'syscalls_linux_wasm32.go': string
  readonly 'syscalls.rs': string
  readonly 'SYSCALLS.md': string
}

const PKG_DIR = import.meta.dirname
export const SYSCALLS_JSON_PATH = resolve(PKG_DIR, 'syscalls.json')
export const GENERATED_DIR = resolve(PKG_DIR, 'generated')

export function loadSyscallTable(path: string = SYSCALLS_JSON_PATH): SyscallTable {
  const raw = readFileSync(path, 'utf8')
  const table = JSON.parse(raw) as SyscallTable
  validateSyscallTable(table)
  return table
}

export function validateSyscallTable(table: SyscallTable): void {
  const seenNr = new Set<number>()
  const seenName = new Set<string>()
  for (const sc of table.syscalls) {
    if (!Number.isInteger(sc.nr) || sc.nr < 0) {
      throw new Error(`Invalid syscall number ${sc.nr} for ${sc.name}`)
    }
    if (seenNr.has(sc.nr)) {
      throw new Error(`Duplicate syscall number ${sc.nr} (${sc.name})`)
    }
    if (seenName.has(sc.name)) {
      throw new Error(`Duplicate syscall name "${sc.name}"`)
    }
    seenNr.add(sc.nr)
    seenName.add(sc.name)

    if (sc.status === 'implemented' || sc.status === 'planned') {
      if (!sc.impl) throw new Error(`syscall "${sc.name}" must specify impl symbol`)
    } else if (sc.status === 'enosys') {
      if (sc.impl !== null) throw new Error(`ENOSYS syscall "${sc.name}" must have impl: null`)
      if (sc.refusalErrno !== 'ENOSYS') {
        throw new Error(`ENOSYS syscall "${sc.name}" must have refusalErrno: "ENOSYS"`)
      }
    } else if (sc.status === 'refused') {
      if (sc.impl !== null) throw new Error(`Refused syscall "${sc.name}" must have impl: null`)
      if (!sc.refusalErrno || !(sc.refusalErrno in LINUX_ERRNO)) {
        throw new Error(`Refused syscall "${sc.name}" must declare a valid Linux refusalErrno`)
      }
      if (!sc.refusalReason) {
        throw new Error(`Refused syscall "${sc.name}" must include a refusalReason`)
      }
    }
  }
}

function sortedSyscalls(table: SyscallTable): readonly SyscallEntry[] {
  return [...table.syscalls].sort((a, b) => a.nr - b.nr)
}

function formatCParams(args: readonly SyscallArg[]): string {
  if (args.length === 0) return 'void'
  return args.map((a) => `${a.cType}${a.cType.endsWith('*') ? '' : ' '}${a.name}`).join(', ')
}

function formatCCallArgs(args: readonly SyscallArg[]): string {
  return args.map((a, idx) => `(${a.cType})a${idx}`).join(', ')
}

function generateCHeader(table: SyscallTable): string {
  const entries = sortedSyscalls(table)
  const lines: string[] = [
    '/* SPDX-License-Identifier: MIT */',
    '/* AUTO-GENERATED from packages/linux-target/syscalls.json — DO NOT EDIT BY HAND.',
    ' * Direct calls go straight to __chronolog_sys_<name> without pulling in the numeric',
    ' * syscall() dispatch table (linux_syscall_table.c). */',
    '#ifndef CHRONOLOG_LINUX_SYSCALLS_H',
    '#define CHRONOLOG_LINUX_SYSCALLS_H',
    '',
    '#include <stddef.h>',
    '#include <stdint.h>',
    '',
    '#ifdef __cplusplus',
    'extern "C" {',
    '#endif',
    '',
    '/* Linux asm-generic syscall numbers */',
  ]

  for (const sc of entries) {
    lines.push(`#define __NR_${sc.name} ${sc.nr}`)
  }

  lines.push('', '/* Direct-call kernel implementations (no table pull-in for small programs) */')
  for (const sc of entries) {
    if (sc.status === 'implemented' && sc.impl) {
      lines.push(`long ${sc.impl}(${formatCParams(sc.args)});`)
    }
  }

  lines.push(
    '',
    '/* Numeric dispatch table entry point — resides in linux_syscall_table.c so it is',
    ' * linked ONLY when a program calls syscall() with a runtime number. */',
    'long __chronolog_syscall_dispatch(long nr, long a0, long a1, long a2, long a3, long a4, long a5);',
    '',
    '#ifdef __cplusplus',
    '}',
    '#endif',
    '',
    '#endif /* CHRONOLOG_LINUX_SYSCALLS_H */',
    '',
  )
  return lines.join('\n')
}

function generateCDispatchTable(table: SyscallTable): string {
  const entries = sortedSyscalls(table)
  const lines: string[] = [
    '/* SPDX-License-Identifier: MIT */',
    '/* AUTO-GENERATED from packages/linux-target/syscalls.json — DO NOT EDIT BY HAND.',
    ' * Compile this file as its own archive member so programs that only make direct',
    ' * libc calls never link this dispatch table into their binary. */',
    '#include "linux_syscalls.h"',
    '#include <errno.h>',
    '',
    'long __chronolog_syscall_dispatch(long nr, long a0, long a1, long a2, long a3, long a4, long a5) {',
    '  (void)a0; (void)a1; (void)a2; (void)a3; (void)a4; (void)a5;',
    '  switch (nr) {',
  ]

  for (const sc of entries) {
    if (sc.status === 'implemented' && sc.impl) {
      lines.push(`    case __NR_${sc.name}: return ${sc.impl}(${formatCCallArgs(sc.args)});`)
    } else if (sc.status === 'refused') {
      const errnoVal = sc.refusalErrno ? LINUX_ERRNO[sc.refusalErrno] : LINUX_ERRNO.EPERM
      lines.push(
        `    case __NR_${sc.name}: errno = ${errnoVal} /* ${sc.refusalErrno ?? 'EPERM'} */; return -1;`,
      )
    } else {
      lines.push(`    case __NR_${sc.name}: errno = ${LINUX_ERRNO.ENOSYS} /* ENOSYS */; return -1;`)
    }
  }

  lines.push(
    `    default: errno = ${LINUX_ERRNO.ENOSYS} /* ENOSYS */; return -1;`,
    '  }',
    '}',
    '',
  )
  return lines.join('\n')
}

function generateGoTable(table: SyscallTable): string {
  const entries = sortedSyscalls(table)
  const lines: string[] = [
    '// SPDX-License-Identifier: MIT',
    '// Code generated from packages/linux-target/syscalls.json; DO NOT EDIT.',
    '',
    '//go:build linux && wasm32',
    '',
    'package syscall',
    '',
    'const (',
  ]

  for (const sc of entries) {
    lines.push(`\tSYS_${sc.name.toUpperCase()} = ${sc.nr}`)
  }

  lines.push(
    ')',
    '',
    'type SyscallStatus uint8',
    '',
    'const (',
    '\tSyscallImplemented SyscallStatus = iota',
    '\tSyscallEnosys',
    '\tSyscallRefused',
    ')',
    '',
    'type SyscallDesc struct {',
    '\tNr     int',
    '\tName   string',
    '\tStatus SyscallStatus',
    '\tErrno  int',
    '}',
    '',
    'var LinuxSyscallTable = map[int]SyscallDesc{',
  )

  for (const sc of entries) {
    const goStatus =
      sc.status === 'implemented'
        ? 'SyscallImplemented'
        : sc.status === 'refused'
          ? 'SyscallRefused'
          : 'SyscallEnosys'
    const errnoNum = sc.refusalErrno ? LINUX_ERRNO[sc.refusalErrno] : sc.status === 'implemented' ? 0 : LINUX_ERRNO.ENOSYS
    lines.push(
      `\tSYS_${sc.name.toUpperCase()}: {Nr: ${sc.nr}, Name: "${sc.name}", Status: ${goStatus}, Errno: ${errnoNum}},`,
    )
  }

  lines.push('}', '')
  return lines.join('\n')
}

function generateRustDefs(table: SyscallTable): string {
  const entries = sortedSyscalls(table)
  const lines: string[] = [
    '// SPDX-License-Identifier: MIT',
    '// AUTO-GENERATED from packages/linux-target/syscalls.json — DO NOT EDIT BY HAND.',
    '#![allow(non_upper_case_globals, dead_code)]',
    '',
    '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
    'pub enum SyscallStatus {',
    '    Implemented,',
    '    Enosys,',
    '    Refused(i32),',
    '}',
    '',
  ]

  for (const sc of entries) {
    lines.push(`pub const SYS_${sc.name.toUpperCase()}: i32 = ${sc.nr};`)
  }

  lines.push('', 'pub fn syscall_status(nr: i32) -> SyscallStatus {', '    match nr {')
  for (const sc of entries) {
    if (sc.status === 'implemented') {
      lines.push(`        SYS_${sc.name.toUpperCase()} => SyscallStatus::Implemented,`)
    } else if (sc.status === 'refused') {
      const code = sc.refusalErrno ? LINUX_ERRNO[sc.refusalErrno] : LINUX_ERRNO.EPERM
      lines.push(`        SYS_${sc.name.toUpperCase()} => SyscallStatus::Refused(${code}),`)
    } else {
      lines.push(`        SYS_${sc.name.toUpperCase()} => SyscallStatus::Enosys,`)
    }
  }
  lines.push('        _ => SyscallStatus::Enosys,', '    }', '}', '')

  lines.push('unsafe extern "C" {')
  for (const sc of entries) {
    if (sc.status === 'implemented' && sc.impl) {
      const rustArgs = sc.args.map((a) => `${a.name}: ${a.rustType}`).join(', ')
      lines.push(`    pub fn ${sc.impl}(${rustArgs}) -> isize;`)
    }
  }
  lines.push('}', '')
  return lines.join('\n')
}

function generateMarkdownDoc(table: SyscallTable): string {
  const entries = sortedSyscalls(table)
  const implemented = entries.filter((s) => s.status === 'implemented').length
  const planned = entries.filter((s) => s.status === 'planned').length
  const enosys = entries.filter((s) => s.status === 'enosys').length
  const refused = entries.filter((s) => s.status === 'refused').length

  const lines: string[] = [
    '# Chronolog OS Linux Generic System Call Table',
    '',
    '<!-- AUTO-GENERATED from packages/linux-target/syscalls.json — DO NOT EDIT BY HAND. -->',
    '',
    `- **ABI:** \`${table.abi}\` (Linux \`asm-generic/unistd.h\`)`,
    `- **Page size:** ${table.pageSize} bytes (64 KiB); file map offset granularity: ${table.fileMapOffsetGranularity} bytes (4 KiB)`,
    `- **Summary:** ${entries.length} total (${implemented} implemented, ${planned} planned, ${enosys} \`ENOSYS\` on purpose, ${refused} refused with explicit errno)`,
    '',
    '| Nr | Name | Status | Chronolog Symbol / Errno | Category | Arguments | Notes |',
    '|---:|---|---|---|---|---|---|',
  ]

  for (const sc of entries) {
    const target =
      sc.impl !== null
        ? `\`${sc.impl}\``
        : `\`${sc.refusalErrno ?? 'ENOSYS'}\``
    const args = sc.args.length > 0 ? sc.args.map((a) => `\`${a.name}\``).join(', ') : '—'
    const note = sc.refusalReason ? `${sc.notes}: ${sc.refusalReason}` : sc.notes
    lines.push(
      `| ${sc.nr} | \`${sc.name}\` | ${sc.status} | ${target} | ${sc.category} | ${args} | ${note} |`,
    )
  }

  lines.push('')
  return lines.join('\n')
}

export function generateAllArtifacts(table: SyscallTable): GeneratedFiles {
  validateSyscallTable(table)
  return {
    'linux_syscalls.h': generateCHeader(table),
    'linux_syscall_table.c': generateCDispatchTable(table),
    'syscalls_linux_wasm32.go': generateGoTable(table),
    'syscalls.rs': generateRustDefs(table),
    'SYSCALLS.md': generateMarkdownDoc(table),
  }
}

export function writeGeneratedArtifacts(
  table: SyscallTable,
  outDir: string = GENERATED_DIR,
): readonly string[] {
  const files = generateAllArtifacts(table)
  mkdirSync(outDir, { recursive: true })
  const written: string[] = []
  for (const [name, content] of Object.entries(files)) {
    const abs = resolve(outDir, name)
    writeFileSync(abs, content, 'utf8')
    written.push(abs)
  }
  return written
}

export interface GeneratedCheckResult {
  readonly ok: boolean
  readonly staleFiles: readonly string[]
  readonly checkedFiles: readonly string[]
}

export function checkGeneratedArtifacts(
  table: SyscallTable,
  outDir: string = GENERATED_DIR,
): GeneratedCheckResult {
  const expected = generateAllArtifacts(table)
  const staleFiles: string[] = []
  const checkedFiles: string[] = []
  for (const [name, content] of Object.entries(expected)) {
    const abs = resolve(outDir, name)
    checkedFiles.push(name)
    let actual: string | null = null
    try {
      actual = readFileSync(abs, 'utf8')
    } catch {
      actual = null
    }
    if (actual !== content) {
      staleFiles.push(name)
    }
  }
  return { ok: staleFiles.length === 0, staleFiles, checkedFiles }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const checkOnly = process.argv.includes('--check')
  const table = loadSyscallTable()
  if (checkOnly) {
    const res = checkGeneratedArtifacts(table)
    if (res.ok) {
      console.log(`linux-target generate --check OK (${res.checkedFiles.length} files up to date)`)
    } else {
      console.error(`linux-target generate --check FAILED; stale files: ${res.staleFiles.join(', ')}`)
      process.exitCode = 1
    }
  } else {
    const written = writeGeneratedArtifacts(table)
    console.log(`linux-target generated ${written.length} files in ${GENERATED_DIR}`)
  }
}
