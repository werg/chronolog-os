import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** @param {string} companion @param {string} file */
export function optionalArtifactPath(companion, file) {
  try {
    return fileURLToPath(import.meta.resolve(`@chronolog/${companion}/${file}`))
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error).code !== 'ERR_MODULE_NOT_FOUND') throw error
    // Checkout builds keep the artifacts in their sibling package before npm packing.
    return resolve(import.meta.dirname, '..', '..', companion, 'artifacts', file)
  }
}

/** The job program of a coding tool (scripts/build-tools-job.mjs) and its manifest, or null where they are not installed. @param {string} program */
export function toolJobFiles(program) {
  const wasm = optionalArtifactPath('wasm-os-tools', `${program}.continuation.wasm`)
  const json = optionalArtifactPath('wasm-os-tools', `${program}.continuation.json`)
  return existsSync(wasm) && existsSync(json) ? { wasm, json } : null
}

/** @param {string} path @param {string} companion */
export function requireOptionalArtifact(path, companion) {
  if (!existsSync(path)) throw new Error(`Missing ${path}; install @chronolog/${companion} (npm install @chronolog/${companion})`)
  return path
}
