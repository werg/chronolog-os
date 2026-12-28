// SPDX-License-Identifier: MIT
// A log's service in a process of its own (`openJobOs` `apart`): what a page has, whose thread doesn't serve its log too.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createLogIdentity } from '@chronolog/peer-session'
import { createLogServiceHandler, openLogServiceHost } from '@chronolog/peer-session/log-service'
import { MemoryBytesStore } from '@chronolog/records'

const server = createServer((request, response) => {
  void (async () => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(part as Buffer)
    const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, String(value)]))
    const answer = await handle(new Request(origin + (request.url ?? '/'), { method: request.method ?? 'GET', headers, ...(request.method === 'GET' ? {} : { body: Buffer.concat(parts) }) })) ?? new Response(null, { status: 404 })
    response.writeHead(answer.status, Object.fromEntries(answer.headers))
    response.end(Buffer.from(await answer.arrayBuffer()))
  })().catch((error: unknown) => { console.error('log server:', error); response.writeHead(500).end() })
})
await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const host = openLogServiceHost({ identity: createLogIdentity(), store: new MemoryBytesStore(), origins: [origin] })
const handle = createLogServiceHandler(host)
process.on('disconnect', () => { process.exit(0) })
process.send?.({ url: `${origin}/log`, info: host.service.info() })
