"""Chronolog from Python: files, SQL, log queries and HTTP.

sql, execute, query, http and link go through /dev/chronolog, which any program can use: open it
read-write, write one JSON request {"call", "topic", "request"} and a newline, and read the
answer to the end: {"value": ...} or {"error": code} and a newline (for http, the line and
then the response bytes). Each call opens the device anew. The calls are charged and
permitted as the chronolog_proc imports are.
"""
import os

DEVICE = '/dev/chronolog'


class ChronologError(RuntimeError):
    """A refused call; args[0] is its code (for example db:invalid_topic or http:denied)."""


def _exchange(payload):
    """Write one request to a newly opened device and read its whole answer."""
    import json
    data = json.dumps(payload, separators=(',', ':')).encode('utf-8') + b'\n'
    fd = os.open(DEVICE, os.O_RDWR)
    try:
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view):]
        parts = []
        while True:
            try:
                part = os.read(fd, 1 << 20)
            except BlockingIOError:
                # An http answer before its receipt: the process waits here and reads again.
                continue
            if not part:
                break
            parts.append(part)
    finally:
        os.close(fd)
    return b''.join(parts)


def _value(line):
    import json
    reply = json.loads(line)
    if not isinstance(reply, dict) or ('error' in reply) == ('value' in reply):
        raise ChronologError('chronolog:invalid_answer')
    if 'error' in reply:
        raise ChronologError(reply['error'])
    return reply['value']


def call(name, topic, request=None):
    """One call, as its import makes it: the answer's value, or ChronologError(code)."""
    return _value(_exchange({'call': name, 'topic': topic, 'request': request}))


class Response:
    """An HTTP response from the receipt the owner's device recorded."""

    def __init__(self, status, headers, content):
        self.status, self.headers, self.content = status, headers, content

    def __repr__(self):
        return f'<chronolog.Response {self.status} {len(self.content)} bytes>'


def http(url, method='GET', body=None):
    """Fetch through the owner's HTTP egress: the owner approves the origin once, and the
    receipt makes every replica read the same bytes. Only https, at most 8 MiB. A process
    waits for the receipt; a one-shot run cannot (chronolog:unavailable). Raises
    ChronologError('http:<code>') when the request was denied or failed."""
    request = {'method': method, 'url': url}
    if body is not None:
        request['body'] = body
    raw = _exchange({'call': 'http', 'request': request})
    head, newline, content = raw.partition(b'\n')
    value = _value(head)
    if not newline or not isinstance(value, dict) or len(content) != value.get('length'):
        raise ChronologError('http:truncated')
    return Response(value['status'], value.get('headers') or {}, content)


# The addresses one request names at most, and the bytes they take in it.
BATCH = (64, 7500)


def http_all(urls):
    """GET many addresses, those of one site in one request: the owner's device fetches them
    beside each other, and one receipt has every answer. Yields (url, Response or
    ChronologError) for each distinct address, site by site."""
    sites = {}
    for url in dict.fromkeys(urls):
        sites.setdefault('/'.join(url.split('/', 3)[:3]), []).append(url)
    batches = []
    for asked in sites.values():
        size = BATCH[1]
        for url in asked:
            if size + len(url) + 3 > BATCH[1] or len(batches[-1]) == BATCH[0]:
                batches.append([])
                size = 0
            size += len(url) + 3
            batches[-1].append(url)
    batches.reverse()
    while batches:
        batch = batches.pop()
        if len(batch) == 1:
            try:
                yield batch[0], http(batch[0])
            except ChronologError as error:
                yield batch[0], error
            continue
        raw = _exchange({'call': 'http', 'request': {'method': 'GET', 'url': batch[0], 'also': batch[1:]}})
        head, _, content = raw.partition(b'\n')
        del raw
        try:
            value = _value(head)
        except ChronologError as error:
            if error.args[0] == 'http:undeliverable':
                # A step could not take in all of them; it may take half
                half = len(batch) // 2
                batches += [batch[half:], batch[:half]]
            else:
                for url in batch:
                    yield url, error
            continue
        if len(value['parts']) != len(batch) or len(content) != value['length']:
            raise ChronologError('http:truncated')
        at, left = 0, []
        for url, part in zip(batch, value['parts']):
            if part.get('error') == 'http:deferred':
                left.append(url)  # the body of the receipt was full
            elif 'error' in part:
                yield url, ChronologError(part['error'])
            else:
                end = at + part['length']
                yield url, Response(part['status'], part.get('headers') or {}, content[at:end])
                at = end
        if left:
            batches.append(left)


def link(source, target):
    """Make every file below the package directory source (/pkg/<package>/<dir>) a file below
    the drive directory target (/mnt/<dir>) without copying it: the drive names each file's
    blob, and a step stages those it links as one command. A later write of the same path wins. Only a
    process can (chronolog:unavailable in a one-shot run). Returns the number of files."""
    files = 0
    while True:
        # A step links no more files than it may change; the next one goes on from there.
        part = call('link', None, {'from': source, 'to': target, **({'skip': files} if files else {})})
        files += part['files']
        if not part.get('left'):
            return files


def sql(query, params=(), topic='db'):
    """Read: the result of one SQL query, {"columns": [...], "rows": [[...], ...]}."""
    return call('sql_query', topic, {'sql': query, 'params': list(params)})


def execute(query, params=(), topic='db'):
    """Write: stage one SQL statement; it applies with the command's fact."""
    call('sql_exec', topic, {'statements': [{'sql': query, 'params': list(params)}]})
    return True


def query(topic, request=None):
    """A query of any topic, as the topic answers it."""
    return call('log_query', topic, request)


def topic_write(topic, command, arguments=None):
    """Stage a command against any writable topic (e.g. 'wm', 'db', 'source', 'ledger')."""
    call('topic_write', topic, {'command': command, 'arguments': {} if arguments is None else arguments})
    return True


def ledger_query(request=None, topic='ledger'):
    """Query a Chronolog ledger topic."""
    return call('log_query', topic, request)


def ledger_balance(account, asset=None, topic='ledger'):
    """Query an account's balance on a Chronolog ledger topic."""
    args = {'account': account}
    if asset is not None:
        args['asset'] = asset
    return ledger_query({'query': 'balance', 'arguments': args}, topic=topic)


def ledger_verify_postings(postings):
    """Validate integer minor-unit postings and enforce double-entry conservation per asset."""
    if not isinstance(postings, (list, tuple)) or len(postings) == 0:
        raise ValueError('LEDGER_UNBALANCED:empty')
    totals = {}
    verified = []
    for entry in postings:
        if not isinstance(entry, dict):
            raise ValueError('LEDGER_INVALID_POSTING:expected dict')
        account = entry.get('account')
        asset = entry.get('asset')
        delta = entry.get('delta')
        if not isinstance(account, str) or not account:
            raise ValueError('LEDGER_INVALID_POSTING:account')
        if not isinstance(asset, str) or not asset:
            raise ValueError('LEDGER_INVALID_POSTING:asset')
        if not isinstance(delta, int) or isinstance(delta, bool):
            raise ValueError(f'LEDGER_INVALID_POSTING:delta:{asset}')
        totals[asset] = totals.get(asset, 0) + delta
        verified.append({'account': account, 'asset': asset, 'delta': str(delta)})
    for asset in sorted(totals):
        if totals[asset] != 0:
            raise ValueError(f'LEDGER_UNBALANCED:{asset}:{totals[asset]}')
    return verified


def ledger_post(postings, memo=None, proof_ref=None, topic='ledger'):
    """Verify double-entry conservation and stage an atomic ledger posting."""
    verified = ledger_verify_postings(postings)
    args = {'postings': verified}
    if memo is not None:
        args['memo'] = memo
    if proof_ref is not None:
        args['proofRef'] = proof_ref
    return topic_write(topic, 'post', args)


def source_query(request=None, topic='source'):
    """Query the page's Git source repository (`chronolog/source`)."""
    return call('source_query', topic, {'kind': 'summary'} if request is None else request)


def source_push(request, topic='source'):
    """Stage a commit/ref push to the page's Git source repository (`chronolog/source`)."""
    call('source_push', topic, request)
    return True


def read_file(path):
    with open(path, 'rb') as source:
        return source.read()


def write_file(path, data):
    if isinstance(data, str):
        data = data.encode('utf-8')
    with open(path, 'wb') as target:
        return target.write(data)


def sha256(data):
    import hashlib
    return hashlib.sha256(data.encode('utf-8') if isinstance(data, str) else data).hexdigest()


listdir = os.listdir
exists = os.path.exists
