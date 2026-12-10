# Native user reentry source notices

`entry-debug-kernel.patch` and `entry-exec-kernel.patch` modify the Linux/Wasm
source from <https://github.com/tombl/linux> at commit
`9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5`. They include the previously reviewed
`preemption-kernel.patch` changes and retain the Linux source's GPL licensing.
The patches and resulting kernel are GPL-2.0; the original copyright notices
remain in the source files. The source-lock records identify the exact base
tree, resulting tree, patch bytes, and changed files needed to reproduce each
kernel.

The raw C conformance applications and JavaScript build, transformation, host,
and qualification recipes carry their own MIT SPDX headers. The runtime boot
helpers are generated from the independently pinned tombl/distro source;
its `@lowland/bytes` package's license is copied alongside the generated files.
SDK25 and the pinned host tools retain their upstream distribution licenses.

Generated Wasm binaries and complete checkpoint images stay in the selected
work directory. The repository records source recipes and observed results;
it does not relabel the Linux kernel as MIT or ship an opaque replacement
kernel without its corresponding source recipe.
