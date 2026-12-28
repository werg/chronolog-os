// messages.mts: a made-up Messages API, for trying a client of it: every question gets one streamed answer. A line `call Bash {"command":"ls"}`
// in the question is a tool that the model calls; it calls one after the other, and answers with what they said.
type Part = { type: string; text?: string; content?: string | Part[] }
const parts = (content: string | Part[]): Part[] => typeof content === 'string' ? [{ type: 'text', text: content }] : content
const textOf = (content: string | Part[] | undefined): string => parts(content ?? '').map(part => part.text ?? '').join('')
/** Its words, or of many words 20 parts: it takes a tenth of a second for each. */
const inParts = (text: string): string[] => { const words = text.split(/(?<= )/u), size = Math.ceil(words.length / 20); return Array.from({ length: Math.ceil(words.length / size) }, (_, n) => words.slice(n * size, (n + 1) * size).join('')) }
const site: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  const body = init?.body ? await new Response(init.body).text() : ''
  console.error(`-> ${init?.method ?? 'GET'} ${url.href} ${body.length}`)
  if (url.pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
  if (!url.pathname.endsWith('/v1/messages')) return Response.json({ type: 'error', error: { type: 'not_found_error', message: 'no such thing here' } }, { status: 404 })
  const asked = JSON.parse(body) as { model: string; stream?: boolean; messages: { role: string; content: string | Part[] }[] }
  const said = asked.messages.filter(({ role }) => role === 'user').flatMap(({ content }) => parts(content))
  const calls = [...said.map(part => part.text ?? '').join('\n').matchAll(/^call (\w+) (\{.*\})$/gmu)], results = said.filter(({ type }) => type === 'tool_result')
  const next = calls[results.length], tool = next === undefined ? null : { type: 'tool_use', id: `toolu_${results.length + 1}`, name: next[1] ?? '' }, stop = tool === null ? 'end_turn' : 'tool_use'
  const text = tool !== null ? `Call ${results.length + 1}.` : results.length === 0 ? 'Hello from the made-up model.' : results.map(({ content }, n) => `${n + 1}: ${textOf(content)}`).join('\n'), usage = { input_tokens: 10, output_tokens: 7 }
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: asked.model, content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage }
  if (!asked.stream) return Response.json({ ...message, content: [{ type: 'text', text }, ...(tool === null ? [] : [{ ...tool, input: JSON.parse(next?.[2] ?? '{}') as unknown }])], stop_reason: stop })
  const events: { type: string; [key: string]: unknown }[] = [
    { type: 'message_start', message }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...inParts(text).map(part => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } })),
    { type: 'content_block_stop', index: 0 },
    ...(tool === null ? [] : [{ type: 'content_block_start', index: 1, content_block: { ...tool, input: {} } }, { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: next?.[2] ?? '{}' } }, { type: 'content_block_stop', index: 1 }]),
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage }, { type: 'message_stop' }]
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({ async pull(to) {
    const event = events.shift()
    if (!event) { to.close(); return }
    await new Promise(done => setTimeout(done, 100))
    to.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`))
  } }), { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_1' } })
}
export default site
