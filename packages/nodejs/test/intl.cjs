// Intl with ICU's data: collation, dates in a time zone, segmentation, plurals, relative times and lists.
const assert = require('assert');
const collator = new Intl.Collator('en', { numeric: true });
assert.deepStrictEqual(['a10', 'a2'].sort(collator.compare), ['a2', 'a10']);
assert.strictEqual('ä'.localeCompare('z', 'de'), -1);
assert.strictEqual(new Date(0).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }), '1.1.1970, 01:00:00');
assert.strictEqual(new Intl.Segmenter('en', { granularity: 'grapheme' }).segment('👨‍👩‍👧x')[Symbol.iterator]().next().value.segment.length, 8);
assert.strictEqual(typeof Intl.DateTimeFormat().resolvedOptions().timeZone, 'string');
assert.strictEqual(new Intl.PluralRules('en').select(1), 'one');
assert.strictEqual(new Intl.RelativeTimeFormat('en').format(-1, 'day'), '1 day ago');
assert.strictEqual(new Intl.ListFormat('en').format(['a', 'b']), 'a and b');
assert.strictEqual(new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'America/New_York' }).format(0), 'Wednesday, December 31, 1969');
console.log('ok');
