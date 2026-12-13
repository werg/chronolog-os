// SPDX-License-Identifier: MIT
// Browser-safe: the `chronolog-pkg/v1` form of one WASI command.
import { casRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'

/**
 * Package a `wasm32-wasip1` tool binary (and optional read-only library tree `libFiles` / `libRoot`)
 * as a canonical `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) DAG in `cas`.
 */
export async function putWasiToolPackage(cas, {
  name,
  version = '1.0.0',
  wasmBytes = null,
  wasmRef = null,
  binName = null,
  libFiles = null,
  libRoot = null,
  env = null,
  description = null,
  schema = null,
} = {}) {
  const entryPath = `bin/${binName ?? name}.wasm`
  let binRef = wasmRef
  if (binRef === null) {
    if (!(wasmBytes instanceof Uint8Array)) throw new Error('WASI_TOOL_WASM_REQUIRED')
    const { hash } = await putBlobDag(cas, wasmBytes, 'public')
    binRef = casRef(hash)
  }
  let resolvedLibRoot = libRoot
  if (resolvedLibRoot === null && libFiles !== null && Object.keys(libFiles).length > 0) {
    const tree = await putTreeDag(cas, libFiles, 'public')
    resolvedLibRoot = tree.ref
  }
  return putPackageDag(cas, {
    name,
    version,
    runtime: 'wasi-proc-v3',
    fileRefs: { [entryPath]: binRef },
    wasm: { entry: entryPath, abi: 'wasi-proc-v3' },
    tool: {
      bin: { [binName ?? name]: entryPath },
      ...(resolvedLibRoot !== null ? { libRoot: resolvedLibRoot } : {}),
      ...(env !== null && Object.keys(env).length > 0 ? { env } : {}),
      ...(schema !== null ? { schema } : {}),
      ...(description !== null ? { description } : {}),
    },
  }, 'public')
}
