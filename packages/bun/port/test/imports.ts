// Default imports of several modules in one module bind each to its own module. Run with imports-local.ts and
// imports-reversed.ts beside it; the last line counts. (JavaScriptCore on 32 bits once gave every import after the first
// the environment of the first.)
import fs from "node:fs";
import local from "./imports-local.ts";
import path from "node:path";
import os from "node:os";
import reversed from "./imports-reversed.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as paths from "node:path";

let failed = 0, passed = 0;
const check = (name: string, got: unknown, want: unknown) => {
  if (got === want) { passed++; console.log(`ok ${name}`); }
  else { failed++; console.log(`not ok ${name}: ${String(got)}, not ${String(want)}`); }
};
check("fs first", typeof fs.readFileSync, "function");
check("a local default between", local.name, "local");
check("path third", path.join("x", "y"), "x/y");
check("os fourth", os.EOL, "\n");
check("reversed", reversed.join(), "\n,local,x/y,function");
check("named from the first", readFileSync, fs.readFileSync);
check("named from the second", join, path.join);
check("namespace of the second", paths.relative, path.relative);
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
