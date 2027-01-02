// SPDX-License-Identifier: MIT
// Browser-safe cohesive entrypoint for replayable NatLang execution on Chronolog OS:
// `/dev/http` local NatLang service, installable `/pkg/natlang` CLI package, and O(1)
// fork-and-verify / branch-and-select combinators.

export * from './natlang-service.ts'
export * from './natlang-package.ts'
export * from './fork-verify.ts'
