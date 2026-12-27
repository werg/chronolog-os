# SPDX-License-Identifier: MIT
"""crates.py <port> <out>: Bun's crates that can hold a JavaScript value, one in a line, for spill.py.

A crate can if its source names one of the engine's types or if it depends on a crate that can: any other has no type for a value."""
import glob, os, re, sys, tomllib

port, out = sys.argv[1:]
where, needs = {}, {}
for path in glob.glob(f'{port}/src/**/Cargo.toml', recursive=True):
    with open(path, 'rb') as file: crate = tomllib.load(file)
    if 'package' not in crate: continue
    name = crate['package']['name'].replace('-', '_')
    where[name] = os.path.dirname(path)
    needs[name] = {need.replace('-', '_') for part in [crate, *crate.get('target', {}).values()] for need in part.get('dependencies', {})}
roots = {folder: name for name, folder in where.items()}
def owner(path):
    while path not in roots: path = os.path.dirname(path)
    return roots[path]
holds = set()
for path in glob.glob(f'{port}/src/**/*.rs', recursive=True):
    with open(path, encoding='utf8', errors='replace') as file: text = re.sub(r'//[^\n]*', '', file.read())
    if re.search(r'\b(JSValue|EncodedJSValue|JSCell|JSGlobalObject)\b', text) and any(path.startswith(folder + '/') for folder in roots):
        holds.add(owner(os.path.dirname(path)))
assert 'bun_jsc' in holds and len(holds) < len(where), 'the crates of the engine\'s interface were not found'
while more := {name for name in where if name not in holds and needs[name] & holds}: holds |= more
with open(out, 'w') as file: file.writelines(f'{name}\n' for name in sorted(holds))
print(f'crates.py: {len(holds)} of {len(where)} crates can hold a JavaScript value')
