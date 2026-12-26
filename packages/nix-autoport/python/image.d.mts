// Handwritten because packages/nix-autoport/python/image.mjs is hashed into the published Python/Clang image recipe.
export declare const IMAGE_FORMAT: 'chronolog-python-image/v1'
export declare const GUEST_PREFIX: '/pkg/python3'
export declare const DL_IMPORTS: readonly string[]
export declare const DYNAMIC_EXPORTS: readonly string[]
export declare function exportNames(
  nmLines: readonly string[],
  replacementArchive: string | null | undefined,
): { names: string[]; dropped: string[] }
