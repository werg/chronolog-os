/** The block of `text` from `/* <mark>:begin` to `/* <mark>:end *\/`, both lines included. */
export function excerptOf(text: string, mark: string): string {
  const begin = text.indexOf(`/* ${mark}:begin`)
  const close = `/* ${mark}:end */`
  const end = begin < 0 ? -1 : text.indexOf(close, begin)
  if (end < 0) throw Error(`No ${mark} block to copy`)
  return text.slice(begin, end + close.length)
}
