// SPDX-License-Identifier: MIT
// node:constants: those of os, fs and crypto in one object.
const { signals, errno, priority } = load('os').constants
Object.assign(exports, errno, signals, priority, load('fs').constants, load('crypto').constants)
