// SPDX-License-Identifier: MIT
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The sibling Tendriller checkout validates the package. Imported by path, not by a relative
// specifier, so that checking this repository needs no sibling checkout.
const tendriller = resolve(import.meta.dirname, '../../../tendriller');
/** @type {{ inspectPackage(bytes: Uint8Array): Promise<{ id: string, build: string }> }} */
const { inspectPackage } = await import(pathToFileURL(join(tendriller, 'docs/tutorial/templates/desktop/portable-apps.mjs')).href);

const [manifest, wasm, out] = process.argv.slice(2);
if (!out) throw Error('Expected manifest.json module.wasm output.json');

const metadata = JSON.parse(await readFile(manifest, 'utf8'));
const bytes = Buffer.from(JSON.stringify({ ...metadata, wasm: await readFile(wasm, 'base64') }) + '\n');
const app = await inspectPackage(bytes);
await writeFile(out, bytes);
console.log(app.id, app.build, bytes.length);
