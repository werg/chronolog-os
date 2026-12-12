// SPDX-License-Identifier: MIT
import { readFile, writeFile } from 'node:fs/promises';
import { inspectPackage } from '../../../tendriller/docs/tutorial/templates/desktop/portable-apps.mjs';

const [manifest, wasm, out] = process.argv.slice(2);
if (!out) throw Error('Expected manifest.json module.wasm output.json');

const metadata = JSON.parse(await readFile(manifest, 'utf8'));
const bytes = Buffer.from(JSON.stringify({ ...metadata, wasm: await readFile(wasm, 'base64') }) + '\n');
const app = await inspectPackage(bytes);
await writeFile(out, bytes);
console.log(app.id, app.build, bytes.length);
