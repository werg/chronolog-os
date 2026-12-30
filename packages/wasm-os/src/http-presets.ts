// SPDX-License-Identifier: MIT
// Portable zero-dep leaf: curated owner-approval HTTP egress origin presets, shared by `network.ts`
// and `friendly-errors.ts` so `network.ts` never pulls the 66 KiB error catalogue.

/** Curated owner-approval HTTP egress origin presets for common agent coding workflows. */
export const HTTP_EGRESS_PRESETS = Object.freeze({
  'dev-registries': Object.freeze(['https://registry.npmjs.org', 'https://api.npmjs.org', 'https://pypi.org', 'https://files.pythonhosted.org', 'https://github.com', 'https://codeload.github.com']),
  // The second one names the versions of a package whose listing in the first is too large to record
  npm: Object.freeze(['https://registry.npmjs.org', 'https://api.npmjs.org']),
  pypi: Object.freeze(['https://pypi.org', 'https://files.pythonhosted.org']),
  github: Object.freeze(['https://github.com', 'https://api.github.com', 'https://codeload.github.com']),
})
