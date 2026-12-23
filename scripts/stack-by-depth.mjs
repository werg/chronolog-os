// SPDX-License-Identifier: MIT
// Chronolog ends a program whose calls nest deeper than WASM_MAX_CALL_DEPTH, which no program can catch.
// A language engine in C guards against endless recursion by how much of its own stack is used, and that
// says little about the depth: a parser nests in small frames, an interpreter in large ones. Here each
// function that calls others also takes UNIT_BYTES of the C stack for each unit of depth it counts for,
// so one limit on the stack is a limit on the depth, whichever way the program nests.
import { WASM_MAX_CALL_DEPTH } from '@chronolog/materializer'

/** Large beside what the functions keep on that stack themselves, so that the depth decides. */
const UNIT_BYTES = 512
/** The units left for what runs between two looks at the limit, and for making the error. */
const SPARE = 60
/** The largest limit on the stack that always comes before the depth's. */
export const STACK_LIMIT = UNIT_BYTES * (WASM_MAX_CALL_DEPTH - SPARE)

/** `bytes` with each function's depth taken from the C stack. @param {Uint8Array} bytes @returns {Promise<Uint8Array>} */
export async function stackByDepth(bytes) {
  const { default: binaryen } = await import('binaryen')
  /** What each function counts for, known once it has its locals: the second round finds it as the first one left it. */
  let weights = new Map()
  for (;;) {
    const module = binaryen.readBinary(bytes)
    try {
      module.setFeatures(binaryen.Features.All)
      // As Chronolog's metering counts: one unit, and one for each 16 locals, three of them its own.
      // A function that became part of its only caller counts there.
      const weightOf = name => {
        if (!module.getFunction(name)) return 0
        const { params, vars } = binaryen.getFunctionInfo(module.getFunction(name))
        return 1 + Math.floor((binaryen.expandType(params).length + vars.length + 3) / 16)
      }
      const mutable = []
      for (let i = 0; i < module.getNumGlobals(); i++) {
        const global = binaryen.getGlobalInfo(module.getGlobalByIndex(i))
        if (global.mutable && global.type === binaryen.i32) mutable.push(global.name)
      }
      if (mutable.length !== 1) throw new Error('STACK_POINTER_NOT_FOUND')
      const pointer = by => module.global.set(mutable[0], module.i32.add(module.global.get(mutable[0], binaryen.i32), module.i32.const(by)))
      const callers = Array.from({ length: module.getNumFunctions() }, (_, i) => binaryen.getFunctionInfo(module.getFunctionByIndex(i)))
        .filter(info => !info.module && /\(call(_indirect)? /.test(binaryen.emitText(info.body)))
      for (const { name, params, results, vars, body } of callers) {
        const inner = `${name}~body`, types = binaryen.expandType(params)
        const taken = UNIT_BYTES * (weights.get(name) ?? 1)
        module.addFunction(inner, params, results, vars, module.copyExpression(body))
        module.removeFunction(name)
        const call = module.call(inner, types.map((type, i) => module.local.get(i, type)), results)
        module.addFunction(name, params, results, results === binaryen.none ? [] : [results], module.block(null, results === binaryen.none
          ? [pointer(-taken), call, pointer(taken)]
          : [pointer(-taken), module.local.set(types.length, call), pointer(taken), module.local.get(types.length, results)], results))
      }
      // Each body goes back into its function: one call and one frame, as before
      binaryen.setOptimizeLevel(2)
      binaryen.setShrinkLevel(0)
      binaryen.setAlwaysInlineMaxSize(0)
      binaryen.setOneCallerInlineMaxSize(2 ** 31 - 1)
      module.runPasses(['inlining', 'remove-unused-names', 'merge-blocks', 'simplify-locals-nostructure', 'vacuum', 'coalesce-locals', 'reorder-locals', 'vacuum'])
      const found = new Map(callers.map(({ name }) => [name, weightOf(name)]))
      const same = callers.every(({ name }) => found.get(name) === weights.get(name))
      weights = found
      if (!same) continue
      return module.emitBinary()
    } finally {
      module.dispose()
    }
  }
}
