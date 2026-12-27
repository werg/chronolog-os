// The imports of imports.ts the other way round
import os from "node:os";
import local from "./imports-local.ts";
import path from "node:path";
import fs from "node:fs";

export default [os.EOL, local.name, path.join("x", "y"), typeof fs.readFileSync];
