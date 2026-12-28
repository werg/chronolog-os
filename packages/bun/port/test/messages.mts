// messages.mts: a made-up Messages API, for trying a client of it: every question gets one streamed answer
const site: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  const body = init?.body ? await new Response(init.body).text() : ''
  console.error(`-> ${init?.method ?? 'GET'} ${url.href} ${body.length}`)
  if (url.pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
  if (!url.pathname.endsWith('/v1/messages')) return Response.json({ type: 'error', error: { type: 'not_found_error', message: 'no such thing here' } }, { status: 404 })
  const asked = JSON.parse(body) as { model: string; stream?: boolean }
  const text = 'Hello from the made-up model.', usage = { input_tokens: 10, output_tokens: 7 }
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: asked.model, content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage }
  if (!asked.stream) return Response.json({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn' })
  const events: { type: string; [key: string]: unknown }[] = [
    { type: 'message_start', message }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...text.split(/(?<= )/u).map(part => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } })),
    { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage }, { type: 'message_stop' }]
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({ async pull(to) {
    const event = events.shift()
    if (!event) { to.close(); return }
    await new Promise(done => setTimeout(done, 100))
    to.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`))
  } }), { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_1' } })
}
export default site
