// Newer than TypeScript 5.9's lib, in Node 24 and current browsers.
//
// Uint8Array base64/hex conversion (ES2026).
// Callers feature-test it (`typeof Uint8Array.fromBase64 === 'function'`) where a runtime may lack it.
interface Uint8ArrayConstructor {
  fromBase64(text: string, options?: { alphabet?: 'base64' | 'base64url', lastChunkHandling?: 'loose' | 'strict' | 'stop-before-partial' }): Uint8Array<ArrayBuffer>
  fromHex(text: string): Uint8Array<ArrayBuffer>
}
interface Uint8Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> {
  toBase64(options?: { alphabet?: 'base64' | 'base64url', omitPadding?: boolean }): string
  toHex(): string
}

// RegExp.escape (ES2026; Node 24); scripts feature-test it.
interface RegExpConstructor {
  escape?(text: string): string
}
