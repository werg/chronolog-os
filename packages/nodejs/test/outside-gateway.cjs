// lib/outside.js: requests to other hosts become exchanges with /dev/http, for which a server in this program stands in.
// Only this port has the module, so this one does not run on Node as it is: `node --expose-internals outside-gateway.cjs`.
const assert = require('assert'), net = require('net'), https = require('https'), http = require('http');
const outside = require('internal/chronolog/outside');
process.exitCode = 1;
const asked = [];
let closed = 0;
const device = net.createServer((s) => {
  let buffer = Buffer.alloc(0), request, answered = false;
  s.on('close', () => { closed++; });
  s.on('error', () => {});
  s.on('data', (d) => {
    buffer = Buffer.concat([buffer, d]);
    if (!request) {
      const end = buffer.indexOf(10);
      if (end < 0) return;
      request = JSON.parse(buffer.subarray(0, end));
      buffer = buffer.subarray(end + 1);
    }
    if (buffer.length < request.length || answered) return;
    answered = true;
    asked.push(`${request.method} ${request.url} ${request.length}`);
    const { pathname } = new URL(request.url);
    if (pathname === '/no') return s.end(JSON.stringify({ error: 'denied' }) + '\n');
    s.write(JSON.stringify({ status: pathname === '/created' ? 201 : 200, headers: [['content-type', 'text/event-stream'], ['set-cookie', 'a=1'], ['set-cookie', 'b=2']] }) + '\n');
    if (pathname === '/sse') {
      let n = 0;
      const timer = setInterval(() => { s.write(`data: ${++n}\n\n`); if (n === 3) { clearInterval(timer); s.end(); } }, 40);
    } else if (pathname === '/hang') s.write('first');
    else s.end(buffer);
  });
});

device.listen(0, async () => {
  outside.exchange.open = () => net.connect({ port: device.address().port, allowHalfOpen: true });
  device.unref();

  const echo = await fetch('https://api.example.com/echo?a=1', { method: 'POST', headers: { authorization: 'x' }, body: 'hello' });
  assert.deepStrictEqual([echo.status, echo.headers.get('content-type'), await echo.text()], [200, 'text/event-stream', 'hello']);

  const events = await fetch('https://api.example.com/sse'), parts = [];
  for await (const part of events.body) parts.push(Buffer.from(part).toString());
  assert.strictEqual(parts.join(''), 'data: 1\n\ndata: 2\n\ndata: 3\n\n');
  assert.strictEqual(parts.length > 1, true, 'the answer came all at once');

  await new Promise((done) => https.request({ host: 'other.example', port: 8443, path: '/created', method: 'PUT', agent: new https.Agent({ keepAlive: true }) }, (r) => {
    assert.deepStrictEqual([r.statusCode, r.headers['set-cookie'], r.socket.authorized, r.socket.getPeerCertificate().subject.CN], [201, ['a=1', 'b=2'], true, 'other.example']);
    let body = '';
    r.on('data', (d) => { body += d; }).on('end', () => { assert.strictEqual(body, 'put body'); done(); });
  }).end('put body'));

  await assert.rejects(fetch('https://api.example.com/no'), (e) => e.cause.code === 'EACCES' && /was not allowed/.test(e.cause.message));

  const abort = new AbortController(), hanging = await fetch('https://api.example.com/hang', { signal: abort.signal }), reader = hanging.body.getReader();
  assert.strictEqual(Buffer.from((await reader.read()).value).toString(), 'first');
  const before = closed;
  abort.abort();
  await assert.rejects(reader.read(), { name: 'AbortError' });
  while (closed === before) await new Promise((r) => setTimeout(r, 10));

  await new Promise((done) => http.get('http://plain.example/x', (r) => { assert.strictEqual(r.statusCode, 200); r.resume().on('end', done); }));
  const big = await fetch('https://api.example.com/big', { method: 'POST', body: Buffer.alloc(3e6, 'z') });
  assert.strictEqual((await big.arrayBuffer()).byteLength, 3e6);

  await new Promise((done) => {
    const smtp = net.connect(25, 'mail.example');
    smtp.write('HELO x\r\n');
    smtp.on('error', (e) => assert.deepStrictEqual([e.code, /only HTTP/.test(e.message)], ['EINVAL', true]));
    smtp.on('close', done);
  });

  assert.deepStrictEqual(asked, [
    'POST https://api.example.com/echo?a=1 5', 'GET https://api.example.com/sse 0', 'PUT https://other.example:8443/created 8',
    'GET https://api.example.com/no 0', 'GET https://api.example.com/hang 0', 'GET http://plain.example/x 0', 'POST https://api.example.com/big 3000000',
  ]);
  process.exitCode = 0;
  console.log('ok');
});
