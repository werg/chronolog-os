// OpenSSL through node:crypto and Web Crypto: hashes, an EC signature, scrypt and AES-GCM.
const assert = require('assert'), c = require('crypto');
process.exitCode = 1;
assert.strictEqual(c.createHash('sha256').update('a').digest('hex').slice(0, 16), 'ca978112ca1bbdca');
assert.strictEqual(c.randomUUID().length, 36);
assert.strictEqual(c.createHmac('sha1', 'key').update('The quick brown fox jumps over the lazy dog').digest('hex'), 'de7c9b85b8b78aa6bc8a7a36f70a90701c9db4d9');
const { publicKey, privateKey } = c.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const signature = c.sign('sha256', Buffer.from('m'), privateKey);
assert.strictEqual(c.verify('sha256', Buffer.from('m'), publicKey, signature), true);
assert.strictEqual(c.verify('sha256', Buffer.from('n'), publicKey, signature), false);
const key = c.scryptSync('p', 's', 32), iv = c.randomBytes(12);
assert.strictEqual(key.toString('hex').slice(0, 16), '4329787752e75d1d');
assert.strictEqual(c.pbkdf2Sync('p', 's', 1000, 32, 'sha256').toString('hex').slice(0, 16), '07f5f5e23e40846c');
const enc = c.createCipheriv('aes-256-gcm', key, iv);
const sealed = Buffer.concat([enc.update('secret'), enc.final()]);
const dec = c.createDecipheriv('aes-256-gcm', key, iv);
dec.setAuthTag(enc.getAuthTag());
assert.strictEqual(String(Buffer.concat([dec.update(sealed), dec.final()])), 'secret');
// What is listed can be used, also by its older names
for (const name of ['RSA-SHA256', 'RSA-SHA512', 'sha256WithRSAEncryption', 'sha256', 'sha3-256', 'md5']) assert(c.getHashes().includes(name), name);
for (const name of c.getHashes()) c.createHash(name);
crypto.subtle.digest('SHA-512', new Uint8Array(3)).then((r) => {
  assert.strictEqual(r.byteLength, 64);
  process.exitCode = 0;
  console.log('ok');
});
