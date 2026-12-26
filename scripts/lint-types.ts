#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Zero-dependency TypeScript Compiler API type-aware linter for shipped packages.
// Checks `tsconfig.strict.json` shipped packages (`packages/{wasm-os/src,core,nix-autoport,nix-eval}`) for:
//   - no-floating-promises
//   - await-thenable
//   - no-base-to-string
//   - no-explicit-any
//   - no-suppression (ts-ignore / ts-nocheck directives)
import { relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

export type LintRule =
  | 'no-floating-promises'
  | 'await-thenable'
  | 'no-base-to-string'
  | 'no-explicit-any'
  | 'no-suppression'

export interface LintViolation {
  readonly file: string
  readonly line: number
  readonly column: number
  readonly rule: LintRule
  readonly message: string
}

const ROOT = resolve(import.meta.dirname, '..')
const SHIPPED_PREFIXES = [
  'packages/wasm-os/src/',
  'packages/core/',
  'packages/nix-autoport/',
  'packages/nix-eval/',
] as const

const SUPPRESSION_RE = /@ts-(?:ignore|nocheck)\b/u

function toPosix(filePath: string): string {
  return sep === '/' ? filePath : filePath.split(sep).join('/')
}

function isShippedSourceFile(filePath: string, rootDir: string): boolean {
  if (filePath.endsWith('.d.ts') || filePath.endsWith('.d.mts') || filePath.endsWith('.d.cts')) return false
  const rel = toPosix(relative(rootDir, filePath))
  if (rel.startsWith('..') || rel.includes('/node_modules/')) return false
  return SHIPPED_PREFIXES.some(prefix => rel.startsWith(prefix))
}

function isObjectPrototypeDeclaration(decl: ts.Declaration): boolean {
  if (!ts.isMethodSignature(decl) && !ts.isPropertySignature(decl) && !ts.isMethodDeclaration(decl)) return false
  const parent = decl.parent
  return ts.isInterfaceDeclaration(parent) && parent.name.text === 'Object'
}

function isCallableType(type: ts.Type): boolean {
  if (type.getCallSignatures().length > 0) return true
  if (type.isUnion()) return type.types.some(isCallableType)
  if (type.isIntersection()) return type.types.some(isCallableType)
  return false
}

function isSingleThenableType(checker: ts.TypeChecker, type: ts.Type, node: ts.Node): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void)) return false
  const sym = type.getSymbol()
  if (sym && (sym.name === 'Promise' || sym.name === 'PromiseLike')) return true
  const thenProp = type.getProperty('then')
  if (!thenProp) return false
  const thenType = checker.getTypeOfSymbolAtLocation(thenProp, node)
  return isCallableType(thenType)
}

function isPromiseLikeType(checker: ts.TypeChecker, type: ts.Type, node: ts.Node): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false
  if (type.isUnion()) return type.types.some(t => isPromiseLikeType(checker, t, node))
  if (type.isIntersection()) return type.types.some(t => isPromiseLikeType(checker, t, node))
  return isSingleThenableType(checker, type, node)
}

function isPotentiallyThenableForAwait(checker: ts.TypeChecker, type: ts.Type, node: ts.Node): boolean {
  if (type.flags & (
    ts.TypeFlags.Any
    | ts.TypeFlags.Unknown
    | ts.TypeFlags.Never
    | ts.TypeFlags.TypeParameter
    | ts.TypeFlags.IndexedAccess
    | ts.TypeFlags.Conditional
    | ts.TypeFlags.Substitution
  )) {
    return true
  }
  if (type.isUnion()) return type.types.some(t => isPotentiallyThenableForAwait(checker, t, node))
  if (type.isIntersection()) return type.types.some(t => isPotentiallyThenableForAwait(checker, t, node))
  return isSingleThenableType(checker, type, node)
}

const SAFE_TO_STRING_TYPES = new Set(['RegExp', 'URL', 'Date', 'Error'])

function isSafeToStringSingleType(checker: ts.TypeChecker, type: ts.Type): boolean {
  const safeFlags =
    ts.TypeFlags.Any
    | ts.TypeFlags.Unknown
    | ts.TypeFlags.Never
    | ts.TypeFlags.Void
    | ts.TypeFlags.Undefined
    | ts.TypeFlags.Null
    | ts.TypeFlags.StringLike
    | ts.TypeFlags.NumberLike
    | ts.TypeFlags.BooleanLike
    | ts.TypeFlags.BigIntLike
    | ts.TypeFlags.ESSymbolLike
    | ts.TypeFlags.EnumLike
    | ts.TypeFlags.TypeParameter
    | ts.TypeFlags.IndexedAccess
    | ts.TypeFlags.Conditional
    | ts.TypeFlags.Substitution
  if ((type.flags & safeFlags) !== 0) return true
  if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return true
  if (checker.isArrayType(type) || checker.isTupleType(type)) return true

  const sym = type.getSymbol()
  if (sym && SAFE_TO_STRING_TYPES.has(sym.name)) return true
  if (type.isClassOrInterface()) {
    const baseTypes = checker.getBaseTypes(type)
    if (baseTypes.some(base => isSafeToStringSingleType(checker, base))) return true
  }

  const toStringSym = type.getProperty('toString')
  if (!toStringSym) return false
  const decls = toStringSym.getDeclarations()
  if (!decls || decls.length === 0) return true
  return !decls.every(isObjectPrototypeDeclaration)
}

function usesObjectBaseToString(checker: ts.TypeChecker, type: ts.Type): boolean {
  if (type.isUnion()) {
    return type.types.some(t => usesObjectBaseToString(checker, t))
  }
  if (type.isIntersection()) {
    return type.types.every(t => usesObjectBaseToString(checker, t))
  }
  return !isSafeToStringSingleType(checker, type)
}

const ASSIGNMENT_OPERATORS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
])

function isHandledPromiseExpression(expr: ts.Expression): boolean {
  let current = expr
  while (ts.isParenthesizedExpression(current)) current = current.expression
  if (ts.isVoidExpression(current) || ts.isAwaitExpression(current)) return true
  if (ts.isBinaryExpression(current) && ASSIGNMENT_OPERATORS.has(current.operatorToken.kind)) return true
  if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
    const method = current.expression.name.text
    if (method === 'catch' && current.arguments.length >= 1) return true
    if (method === 'then' && current.arguments.length >= 2) return true
  }
  return false
}

function isStringType(type: ts.Type): boolean {
  if ((type.flags & ts.TypeFlags.StringLike) !== 0) return true
  if (type.isUnion()) return type.types.every(isStringType)
  return false
}

function lintSourceFile(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  rootDir: string,
): LintViolation[] {
  const violations: LintViolation[] = []
  const file = toPosix(relative(rootDir, sourceFile.fileName))

  const report = (pos: number, rule: LintRule, message: string) => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos)
    violations.push({ file, line: line + 1, column: character + 1, rule, message })
  }

  // 1. Scan comments for @ts-ignore / @ts-nocheck (no-suppression)
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sourceFile.text)
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const text = scanner.getTokenText()
      if (SUPPRESSION_RE.test(text)) {
        report(scanner.getTokenPos(), 'no-suppression', 'Disallowed TypeScript suppression comment (@ts-ignore / @ts-nocheck)')
      }
    }
  }

  // 2. Walk AST for type-aware and syntax rules
  const visit = (node: ts.Node) => {
    // no-explicit-any
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      report(node.getStart(sourceFile), 'no-explicit-any', 'Unexpected explicit `any` type; use `unknown` or a concrete type')
    }

    // no-floating-promises
    if (ts.isExpressionStatement(node)) {
      const expr = node.expression
      if (!isHandledPromiseExpression(expr)) {
        const type = checker.getTypeAtLocation(expr)
        if (isPromiseLikeType(checker, type, expr)) {
          report(
            expr.getStart(sourceFile),
            'no-floating-promises',
            'Promises must be awaited, returned, handled with `.catch(...)`, or explicitly marked with `void`',
          )
        }
      }
    }

    // await-thenable
    if (ts.isAwaitExpression(node)) {
      const type = checker.getTypeAtLocation(node.expression)
      if (!isPotentiallyThenableForAwait(checker, type, node.expression)) {
        report(
          node.getStart(sourceFile),
          'await-thenable',
          `Unexpected \`await\` of a non-thenable value (${checker.typeToString(type)})`,
        )
      }
    }

    // no-base-to-string: template literals
    if (ts.isTemplateSpan(node)) {
      const type = checker.getTypeAtLocation(node.expression)
      if (usesObjectBaseToString(checker, type)) {
        report(
          node.expression.getStart(sourceFile),
          'no-base-to-string',
          `Template expression (${checker.typeToString(type)}) uses Object.prototype.toString ("[object Object]")`,
        )
      }
    }

    // no-base-to-string: String(x) and x.toString()
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'String' && node.arguments.length === 1) {
        const arg = node.arguments[0]
        if (arg) {
          const type = checker.getTypeAtLocation(arg)
          if (usesObjectBaseToString(checker, type)) {
            report(
              arg.getStart(sourceFile),
              'no-base-to-string',
              `String(...) argument (${checker.typeToString(type)}) uses Object.prototype.toString ("[object Object]")`,
            )
          }
        }
      } else if (
        ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'toString'
        && node.arguments.length === 0
      ) {
        const target = node.expression.expression
        const type = checker.getTypeAtLocation(target)
        if (usesObjectBaseToString(checker, type)) {
          report(
            node.getStart(sourceFile),
            'no-base-to-string',
            `Calling .toString() on (${checker.typeToString(type)}) produces "[object Object]"`,
          )
        }
      }
    }

    // no-base-to-string: string + object
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const leftType = checker.getTypeAtLocation(node.left)
      const rightType = checker.getTypeAtLocation(node.right)
      if (isStringType(leftType) && usesObjectBaseToString(checker, rightType)) {
        report(
          node.right.getStart(sourceFile),
          'no-base-to-string',
          `String concatenation with (${checker.typeToString(rightType)}) produces "[object Object]"`,
        )
      } else if (isStringType(rightType) && usesObjectBaseToString(checker, leftType)) {
        report(
          node.left.getStart(sourceFile),
          'no-base-to-string',
          `String concatenation with (${checker.typeToString(leftType)}) produces "[object Object]"`,
        )
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

export function lintTypes(tsconfigPath: string = resolve(ROOT, 'tsconfig.strict.json')): {
  readonly filesChecked: number
  readonly violations: readonly LintViolation[]
} {
  const absConfig = resolve(tsconfigPath)
  const readResult = ts.readConfigFile(absConfig, ts.sys.readFile)
  if (readResult.error) {
    throw new Error(ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n'))
  }
  const configDir = resolve(absConfig, '..')
  const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, configDir)
  if (parsed.errors.length > 0) {
    const messages = parsed.errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')
    throw new Error(`Failed to parse ${absConfig}:\n${messages}`)
  }

  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
  const checker = program.getTypeChecker()
  const violations: LintViolation[] = []
  let filesChecked = 0

  for (const sourceFile of program.getSourceFiles()) {
    if (!isShippedSourceFile(sourceFile.fileName, ROOT)) continue
    filesChecked++
    violations.push(...lintSourceFile(sourceFile, checker, ROOT))
  }

  violations.sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1
    : a.line !== b.line ? a.line - b.line
    : a.column - b.column)

  return { filesChecked, violations }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const projectIdx = process.argv.indexOf('--project')
  const projectPath = projectIdx >= 0 ? process.argv[projectIdx + 1] : undefined
  const jsonOutput = process.argv.includes('--json')
  const { filesChecked, violations } = lintTypes(projectPath ?? resolve(ROOT, 'tsconfig.strict.json'))
  if (jsonOutput) {
    console.log(JSON.stringify({ filesChecked, violations }, null, 2))
  } else if (violations.length === 0) {
    console.log(`lint:types OK: 0 issues across ${filesChecked} shipped files`)
  } else {
    for (const v of violations) {
      console.error(`${v.file}:${v.line}:${v.column} [${v.rule}] ${v.message}`)
    }
    console.error(`\nlint:types failed: ${violations.length} issue(s) across ${filesChecked} shipped files`)
  }
  if (violations.length > 0) process.exitCode = 1
}
