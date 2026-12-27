// The generated files of the AOT compiler that the Rust crates include, without configuring a native build:
// the steps of Bun's scripts/build/aot.ts, run directly. `bun gen-aot.ts <bun> <webkit> <codegen dir>`
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
const [bunRoot, webkit, out] = process.argv.slice(2).map((p) => resolve(p)) as [string, string, string];
// Bun's own modules, which are not here to be typed
const { globAllSources } = (await import(`${bunRoot}/scripts/glob-sources.ts`)) as { globAllSources(): { bindgen: string[] } };
const { crateOf } = (await import(`${bunRoot}/scripts/build/codegen.ts`)) as { crateOf(file: string): string };
const sources = globAllSources();
const jsc = `${webkit}/Source/JavaScriptCore`;
const common = [`--engine-directory=${jsc}/aot`, `--javascriptcore=${jsc}`];
const schema = [`--sources=${sources.bindgen.map((s) => `${crateOf(s)}=${s}`).join(",")}`];
const typesOnly = sources.bindgen.filter((s) => s.endsWith("_test.bind.ts")).map((s) => basename(s));
if (typesOnly.length) schema.push(`--types-only=${typesOnly.join(",")}`);
function run(script: string, args: string[]) {
  console.log(basename(script));
  const r = spawnSync(process.execPath, [`${bunRoot}/src/codegen/builtins/${script}`, ...args], { stdio: "inherit", cwd: bunRoot });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
// The compiler's schema, as Bun's side compiles it (the engine's own build writes the C++ half).
const schemaRun = spawnSync(process.execPath, [`${jsc}/aot/ir/generator/index.ts`, "--schema", `${jsc}/aot/ir/AOTSchema.def`, "--rust-out", out as string], { stdio: "inherit" });
if (schemaRun.status !== 0) process.exit(schemaRun.status ?? 1);
run("collect-declarations.ts", [...common, ...schema, `--output=${out}/aot_host_declarations.json`]);
run("collect-syntax-uses.ts", [...common, `--output=${out}/aot_syntax_uses.json`]);
run("index.ts", [...common, ...schema, `--codegen-path=${out}`, "--target=Linux", `--engine-out=${resolve(out, "../aot-engine-generated")}`, `--declarations=${out}/aot_host_declarations.json`, `--syntax-uses=${out}/aot_syntax_uses.json`]);
// `bun_dependency_versions.h`, for `process.versions`: a configured build writes it
const { generateDepVersionsHeader } = (await import(`${bunRoot}/scripts/build/depVersionsHeader.ts`)) as { generateDepVersionsHeader(graph: object, config: object): string };
const { WEBKIT_VERSION } = (await import(`${bunRoot}/scripts/build/deps/webkit.ts`)) as { WEBKIT_VERSION: string };
const head = spawnSync("git", ["-C", bunRoot, "rev-parse", "HEAD"], { encoding: "utf8" });
generateDepVersionsHeader({ file: writeFileSync }, { buildDir: out, revision: process.env.GIT_SHA ?? (head.status === 0 ? head.stdout.trim() : "unknown"), webkitVersion: WEBKIT_VERSION });
