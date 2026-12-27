// An HTTP server in the program, asked by http.get and by fetch: the answer comes in parts.
const assert = require('assert'), http = require('http');
process.exitCode = 1;
const server = http.createServer((q, r) => {
  let body = '';
  q.on('data', (d) => { body += d; }).on('end', () => {
    r.setHeader('x-a', '1');
    r.write('one ');
    setTimeout(() => r.end(q.method + q.url + body), 20);
  });
}).listen(0, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + server.address().port;
  http.get(url + '/g', (r) => {
    const parts = [];
    r.on('data', (d) => parts.push(String(d))).on('end', async () => {
      assert.strictEqual(parts.length > 1, true);
      assert.strictEqual(parts.join(''), 'one GET/g');
      const f = await fetch(url + '/f', { method: 'POST', body: 'body' });
      assert.deepStrictEqual([f.status, f.headers.get('x-a'), await f.text()], [200, '1', 'one POST/fbody']);
      server.close(() => { process.exitCode = 0; console.log('ok'); });
      server.closeAllConnections();
    });
  });
});
