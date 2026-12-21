// Names that a build step concatenates in front of a module's source, so the module never
// declares them. Each belongs to one file; they are declared here because a module cannot
// declare a name its own concatenation supplies.

/** doom-engine-runtime.mjs: the Emscripten module factory and emport's build constants. */
declare const createDoomModule: (options?: object) => Promise<any>
declare const doomWasm: Record<string, any>
/** emport's capture of a pinned Emscripten module (scripts/desktop-apps/emport/capture.mjs). */
declare function emscriptenCapture(options: Record<string, any>): any
/** life-engine-runtime.mjs: the engine's Wasm bytes (life-engine.wat), base64. */
declare const lifeWasm: string
