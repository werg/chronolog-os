"""Chronolog from Python: files, SQL, log queries and HTTP.

sql, execute, query and link go through /dev/chronolog, which any program can use: open it
read-write, write one JSON request {"call", "topic", "request"} and a newline, and read the
answer to the end: {"value": ...} or {"error": code} and a newline. Outbound HTTP goes through
/dev/http (docs/PROC_HTTP.md), supporting streaming bodies up to 64 MiB, arbitrary headers,
concurrent open exchanges, vault placeholders, and both resident and one-shot runs.
"""
import os

DEVICE = '/dev/chronolog'
HTTP_DEVICE = '/dev/http'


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


def _write_all(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def _read_http(fd):
    """Read a `/dev/http` head line and streamed body until EOF."""
    import json
    parts = []
    while True:
        try:
            part = os.read(fd, 1 << 20)
        except BlockingIOError:
            continue
        if not part:
            break
        parts.append(part)
    raw = b''.join(parts)
    head, newline, content = raw.partition(b'\n')
    if not newline:
        raise ChronologError('http:truncated')
    reply = json.loads(head)
    if not isinstance(reply, dict):
        raise ChronologError('http:invalid_answer')
    if 'error' in reply:
        raise ChronologError('http:' + str(reply['error']))
    if 'status' not in reply:
        raise ChronologError('http:invalid_answer')
    headers = {}
    for pair in reply.get('headers') or ():
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            headers[str(pair[0])] = str(pair[1])
    return Response(reply['status'], headers, content)


def _open_http(url, method='GET', body=None, headers=None):
    import json
    header_pairs = []
    if isinstance(headers, dict):
        header_pairs = [[str(k), str(v)] for k, v in headers.items()]
    elif headers:
        header_pairs = [[str(k), str(v)] for k, v in headers]
    if body is None:
        body_bytes = b''
    elif isinstance(body, (bytes, bytearray)):
        body_bytes = bytes(body)
    elif isinstance(body, str):
        body_bytes = body.encode('utf-8')
    else:
        body_bytes = json.dumps(body, separators=(',', ':')).encode('utf-8')
        if not any(k.lower() == 'content-type' for k, _ in header_pairs):
            header_pairs.append(['content-type', 'application/json'])
    req = {'method': method, 'url': url, 'headers': header_pairs}
    if body_bytes:
        req['length'] = len(body_bytes)
    line = json.dumps(req, separators=(',', ':')).encode('utf-8') + b'\n'
    try:
        fd = os.open(HTTP_DEVICE, os.O_RDWR)
    except OSError as error:
        raise ChronologError('chronolog:unavailable') from error
    try:
        _write_all(fd, line)
        if body_bytes:
            _write_all(fd, body_bytes)
    except BaseException:
        os.close(fd)
        raise
    return fd


def http(url, method='GET', body=None, headers=None):
    """Fetch through `/dev/http`: the account's device approves the origin once, and the
    delivered parts make every replica read the same bytes. Supports streaming responses,
    arbitrary headers, vault placeholders, and both resident jobs and one-shot runs.
    Raises ChronologError('http:<code>') when the request was denied or failed."""
    fd = _open_http(url, method=method, body=body, headers=headers)
    try:
        return _read_http(fd)
    finally:
        os.close(fd)


# Concurrent `/dev/http` descriptors opened per batch (well below MAX_EXCHANGES = 256).
BATCH_FDS = 64


def http_all(urls):
    """GET many addresses concurrently over `/dev/http`: up to 64 open exchanges at once,
    so the device approves each site once and fetches them in parallel with no batch byte cap.
    Yields (url, Response or ChronologError) for each distinct address."""
    unique = list(dict.fromkeys(urls))
    for start in range(0, len(unique), BATCH_FDS):
        batch = unique[start:start + BATCH_FDS]
        opened = []
        try:
            for url in batch:
                try:
                    opened.append((url, _open_http(url, method='GET'), None))
                except ChronologError as error:
                    opened.append((url, None, error))
            for idx, (url, fd, open_error) in enumerate(opened):
                if open_error is not None:
                    yield url, open_error
                    continue
                try:
                    yield url, _read_http(fd)
                except ChronologError as error:
                    yield url, error
                finally:
                    opened[idx] = (url, None, None)
                    try:
                        os.close(fd)
                    except OSError:
                        pass
        finally:
            for _, fd, _ in opened:
                if fd is not None:
                    try:
                        os.close(fd)
                    except OSError:
                        pass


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
    """Stage a command against any writable topic (e.g. 'wm', 'db', 'source')."""
    call('topic_write', topic, {'command': command, 'arguments': {} if arguments is None else arguments})
    return True


def shown(domain, *path, default=None):
    """What stands at `path` in another domain of this log, or in a log the page names so
    (docs/VERIFIABLE_COMPUTING.md section 2). Its signers signed it and every device checked it before
    this program started. `default` where nothing stands. A map or a list answers how many it holds.

    The first time a program asks, it ends here and is started again with the row, if whoever
    runs it allows that. Nothing it did before applies. To ask for several at once: shown_rows."""
    return shown_rows(domain, [path], default)[0]


def shown_rows(domain, paths, default=None):
    """`shown` for several paths, which are asked for together."""
    import json
    # As the log names a step: bytes by their lowercase hex
    def key(path):
        return tuple(step.hex() if isinstance(step, (bytes, bytearray)) else step for step in path)
    of = ['self', domain]
    rows = {tuple(row['path']): row['value'] if row['found'] else default
            for part in json.loads(os.environ.get('CHRONOLOG_SHOWN', '[]')) if part['of'] in (of, domain)
            for row in part['rows']}
    lacking = [path for path in paths if key(path) not in rows]
    for path in lacking:
        try:
            topic_write('chronolog/shown', 'want', {'domain': domain, 'path': [
                {'hex': step.hex()} if isinstance(step, (bytes, bytearray)) else step for step in path]})
        except ChronologError as error:
            raise ChronologError('shown:not_offered') from error
    if lacking:
        raise SystemExit(1)
    return [rows[key(path)] for path in paths]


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
