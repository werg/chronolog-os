// Sockets that stay inside the sandbox: a Unix socket, UDP, the name localhost, HTTP/2, and TLS's lists.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), { once } = require('events');
const net = require('net'), dgram = require('dgram'), dns = require('dns'), http2 = require('http2'), tls = require('tls');
process.exitCode = 1;
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sock-')), name = path.join(dir, 's');
  const server = net.createServer((c) => c.pipe(c)).listen(name);
  await once(server, 'listening');
  const client = net.connect(name);
  client.end('ping');
  assert.strictEqual(String((await once(client, 'data'))[0]), 'ping');
  server.close();
  fs.rmSync(dir, { recursive: true });

  const a = dgram.createSocket('udp4'), b = dgram.createSocket('udp4');
  a.bind(0, '127.0.0.1');
  await once(a, 'listening');
  b.send('u', a.address().port, '127.0.0.1');
  assert.strictEqual(String((await once(a, 'message'))[0]), 'u');
  a.close();
  b.close();

  assert.match((await dns.promises.lookup('localhost')).address, /^(127\.0\.0\.1|::1)$/);

  const h2 = http2.createServer((q, r) => r.end('h2 ' + q.url)).listen(0, '127.0.0.1');
  await once(h2, 'listening');
  const session = http2.connect('http://127.0.0.1:' + h2.address().port), request = session.request({ ':path': '/p' });
  request.setEncoding('utf8');
  let body = '';
  for await (const part of request) body += part;
  assert.strictEqual(body, 'h2 /p');
  session.close();
  h2.close();

  assert.strictEqual(tls.getCiphers().length > 10, true);
  assert.strictEqual(tls.rootCertificates.length > 100, true);
  process.exitCode = 0;
  console.log('ok');
})();
