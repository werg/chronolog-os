# Linux preemption patch license

`preemption-kernel.patch` contains changes to the Linux kernel from
[Tombl/Linux commit 9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5](https://github.com/tombl/linux/tree/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5).
The patch and its added kernel source are provided under the GNU General Public
License version 2 only, following that kernel's licensing terms. The repository's
MIT license does not replace the Linux license for these kernel changes.

The following files are copied verbatim from that exact source commit:

| Local file | Source file | SHA-256 |
| --- | --- | --- |
| `licenses/LINUX-COPYING` | `COPYING` | `fb5a425bd3b3cd6071a3a9aff9909a859e7c1158d54d32e07658398cd67eb6a0` |
| `licenses/GPL-2.0` | `LICENSES/preferred/GPL-2.0` | `8780e78a1a737e127f25a65f6d95269bffd36158dc261114de7859b490bfc5aa` |
| `licenses/Linux-syscall-note` | `LICENSES/exceptions/Linux-syscall-note` | `8e378ab93586eb55135d3bc119cce787f7324f48394777d00c34fa3d0be3303f` |

The complete base source, exact patch hash, per-file hashes, and resulting source
tree are recorded in `preemption-source-lock.json`. The separate build recipe
materializes and verifies that source before compilation. Generated third-party
kernel binaries and full source checkouts are not checked into this repository.
The JavaScript build recipe and the project's original raw C application fixtures
retain their own SPDX license declarations.
