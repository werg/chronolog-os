"""pip on Chronolog OS.

The image ships pip itself (/pkg/pip/lib). When pip loads, sitecustomize hands its modules to
`patch`, which configures it (all of pip's settings are here, in DEFAULTS) and changes these
things:

- HTTP goes through /dev/chronolog (chronolog.http): the owner's device approves each origin,
  fetches, and records the response in a signed receipt that every replica replays. There are
  no sockets and no TLS here (the owner's browser does it). pip checks hashes on the bytes as
  they arrive. A response is at most 8 MiB.
- What pip will ask for is asked for together (`_look_ahead`, `_patch_download`): each wait for
  the owner's device is a turn of the page, and pip by itself waits for one address at a time.
- The image's own wheels come first: a project with wheels in the wheelhouse (/pkg/wheels, a
  flat directory of wasm32-wasi and pure wheels) installs from there, offline, and PyPI is not
  asked about it. Every other project comes from PyPI.
- A wheel from the wheelhouse is linked, not written: the image also has each of its wheels
  unpacked (/pkg/wheel-files/<wheel>/), and pip links those files into site-packages
  (chronolog.link) and writes only what it makes itself (RECORD, INSTALLER, REQUESTED, scripts).
  The drive names the image's blobs, so no peer unpacks the wheel again and the step stages one
  command. Where linking is refused (a one-shot run) pip writes every file, as anywhere.
- Only wheels this Python can load install: pure-Python (py3-none-any) and wasm32-wasi builds
  (cp313-cp313-wasi_0_0_0_wasm32), from the wheelhouse or PyPI. A project with only other
  platforms' wheels fails with a message that says so.
- A source distribution builds here when everything a build needs is in the OS (`source_builds`):
  an interpreter that loads extension modules (the image's dynamic CPython), its C headers
  (/pkg/python3/include/python3.13), processes for the build backend, and the image's C compiler
  (/pkg/cc). pip then builds it as anywhere else: build isolation installs the build requirements
  in a temporary environment (offline, from the wheelhouse: a child process cannot wait for the
  owner's approval), the backend runs as a child process, and setuptools compiles with cc and links
  a side module with `cc -shared` (BUILD_ENV). The wheel is tagged cp313-cp313-wasi_0_0_0_wasm32 and
  installs like any other. Wheels still come first (--prefer-binary). Without one of those, pip runs
  with --only-binary :all:, and a source-only project fails with a message that names what is
  missing.

Packages go to the user site, PYTHONUSERBASE (/mnt/shared/.venv in pythonEnv):
lib/python3.13/site-packages with dist-info, so pip list, freeze, show and uninstall work and
every Python on the drive imports them. `main(args)` runs pip in this process, for IPython's
%pip, which would otherwise start `python -m pip` as a subprocess.
"""
import os
import sys

MAX_RESPONSE_BYTES = 8 * 1024 * 1024
WHEELHOUSE = '/pkg/wheels'
WHEEL_FILES = '/pkg/wheel-files'
DRIVE = '/mnt/'
# pip's configuration, as environment defaults a user's own PIP_* settings override.
DEFAULTS = {
    'PIP_ONLY_BINARY': ':all:',            # no source builds, unless source_builds() says they work
    'PIP_NO_CACHE_DIR': '1',               # the receipts are the record; keep the drive clean
    'PIP_DISABLE_PIP_VERSION_CHECK': '1',  # pip is the image's
    'PIP_PROGRESS_BAR': 'off',             # live progress needs a thread
    # pip compiles nothing: wheels ship their bytecode (the wheelhouse's do). pip reads a setting
    # as the value of its option's destination, so PIP_NO_COMPILE=1 would turn compiling on.
    'PIP_COMPILE': '0',
}
# What a source build sees, as defaults a user's own settings override: the OS's compiler for
# setuptools (sysconfig names the build machine's), no debug info in the side modules (sysconfig's
# CFLAGS have -g), position-independent objects for wasm-ld -shared, and fixed wheel timestamps.
BUILD_ENV = {
    'CC': 'cc', 'CXX': 'c++', 'LDSHARED': 'cc -shared', 'LDCXXSHARED': 'c++ -shared', 'AR': 'ar',
    'CFLAGS': '-g0 -fPIC', 'SOURCE_DATE_EPOCH': '315532800',
}
COMPILER = '/pkg/cc'
# What this module imports while pip installs, which pip imports before it starts.
EAGER_IMPORTS = ('chronolog', 'json')
_skipped = {}
_wheelhouse = None
_source_builds = False
# Who hears about each request: a notebook kernel shows them while the cell runs. Called with
# {'event': 'fetch', 'url'} before the request (the process may then wait for the owner) and
# {'event': 'fetched', 'url', 'status', 'bytes'} once the receipt answered it.
reporter = None


def report(**event):
    if reporter is not None:
        try:
            reporter(event)
        except Exception:
            pass


def patch(name, module):
    if name == 'pip':
        # pip computes its cache directory at import; a process may have no HOME.
        os.environ.setdefault('HOME', '/tmp')
        # pip refuses any import once it starts installing (for its command line, until the
        # process exits): the link (chronolog, which reads its answers with json) is imported first.
        module._EAGER_IMPORTS.update(EAGER_IMPORTS)
        defaults = dict(DEFAULTS)
        if source_builds() is None:
            del defaults['PIP_ONLY_BINARY']
            defaults['PIP_PREFER_BINARY'] = '1'
            defaults.update(BUILD_ENV)
        for key, value in defaults.items():
            os.environ.setdefault(key, value)
        if 'PIP_FIND_LINKS' not in os.environ and wheelhouse():
            os.environ['PIP_FIND_LINKS'] = WHEELHOUSE
    elif name == 'pip._internal.cli.index_command':
        # TLS is the owner's browser's: this Python needs no SSL context and has no ssl module.
        module._create_truststore_ssl_context = lambda: None
    elif name == 'pip._internal.models.search_scope':
        module.has_tls = lambda: True
    elif name == 'pip._internal.commands.install':
        _patch_install(module)
    elif name == 'pip._internal.network.session':
        _patch_session(module)
    elif name == 'pip._internal.network.download':
        _patch_download(module)
    elif name == 'pip._internal.resolution.resolvelib.resolver':
        _patch_resolver(module)
    elif name == 'pip._internal.index.collector':
        _patch_collector(module)
    elif name == 'pip._internal.index.package_finder':
        _patch_finder(module)
    elif name == 'pip._internal.operations.install.wheel':
        _patch_wheel(module)


def source_builds():
    """Why this OS cannot build a source distribution, as the rest of a sentence that starts
    "Building it ...", or None when it can."""
    global _source_builds
    if _source_builds is False:
        _source_builds = _missing_for_builds()
    return _source_builds


def _missing_for_builds():
    import importlib.machinery
    import sysconfig
    if not importlib.machinery.EXTENSION_SUFFIXES:
        return 'makes a compiled module, which this Python cannot load (it has no dlopen)'
    if not os.path.isfile(os.path.join(sysconfig.get_path('include'), 'Python.h')):
        return "needs Python's C headers, which this Python does not have"
    try:
        import _posixsubprocess  # noqa: F401
    except ImportError:
        return 'runs its build backend in a separate process, which this Python cannot start'
    if not os.path.exists(COMPILER):
        return 'needs a C compiler, and this OS has none (the image\'s clang adds cc)'
    return None


def wheelhouse():
    """The projects (canonical names) the image's wheelhouse has wheels of."""
    global _wheelhouse
    if _wheelhouse is None:
        from pip._vendor.packaging.utils import canonicalize_name
        try:
            names = os.listdir(WHEELHOUSE)
        except OSError:
            names = []
        _wheelhouse = frozenset(canonicalize_name(name.split('-')[0]) for name in names if name.endswith('.whl'))
    return _wheelhouse


def _patch_install(module):
    decide_user_install = module.decide_user_install

    def chronolog_decide_user_install(use_user_site, prefix_path=None, target_dir=None, root_path=None, isolated_mode=False):
        # The user site on the shared drive is where packages go (the image's site-packages is
        # read-only), unless the command names another place. A setting, not PIP_USER, which
        # would also make `pip list` and `freeze` show the user site alone.
        if use_user_site is None and not (prefix_path or target_dir or root_path):
            use_user_site = True
        return decide_user_install(use_user_site, prefix_path, target_dir, root_path, isolated_mode)

    module.decide_user_install = chronolog_decide_user_install


def _patch_wheel(module):
    install_wheel = module.install_wheel
    save = module.ZipBackedFile.save
    linked = {}  # wheel path -> (site-packages, the wheel's paths the drive has from the link)

    def chronolog_install_wheel(name, wheel_path, scheme, *args, **kwargs):
        tree = _link_wheel(wheel_path, scheme)
        if tree is None:
            return install_wheel(name, wheel_path, scheme, *args, **kwargs)
        module.logger.info('Linking %s from the image (%d files)', os.path.basename(wheel_path), len(tree[1]))
        linked[wheel_path] = tree
        try:
            return install_wheel(name, wheel_path, scheme, *args, **kwargs)
        finally:
            del linked[wheel_path]

    def chronolog_save(self):
        tree = linked.get(self._zip_file.filename)
        if (tree is not None and self.src_record_path in tree[1]
                and os.path.normpath(self.dest_path) == os.path.join(tree[0], os.path.normpath(self.src_record_path))
                and not module.zip_item_is_executable(self._getinfo())):
            # The link put this file here, with the wheel's bytes; pip records it as installed.
            self.written = True
            return
        save(self)

    module.install_wheel = chronolog_install_wheel
    module.ZipBackedFile.save = chronolog_save


def _link_wheel(wheel_path, scheme):
    """Link the files of an image's wheel into site-packages: (site-packages, the wheel paths
    linked), or None when pip must write them (another wheel, scheme or drive, or a refusal)."""
    path = os.path.abspath(wheel_path)
    source = WHEEL_FILES + '/' + os.path.basename(path)
    target = os.path.normpath(scheme.purelib)
    if (os.path.dirname(path) != WHEELHOUSE or os.path.normpath(scheme.platlib) != target
            or not target.startswith(DRIVE) or not os.path.isdir(source)):
        return None
    import chronolog
    try:
        chronolog.link(source, target)
    except (chronolog.ChronologError, OSError):
        # A one-shot run, a Chronolog without the call, or a place this process may not write.
        return None
    paths = set()
    for root, _dirs, names in os.walk(source):
        for name in names:
            paths.add(os.path.relpath(os.path.join(root, name), source).replace(os.sep, '/'))
    return target, paths


def _patch_collector(module):
    from pip._vendor.packaging.utils import canonicalize_name
    collect_sources = module.LinkCollector.collect_sources

    def chronolog_collect_sources(self, project_name, candidates_from_page):
        sources = collect_sources(self, project_name, candidates_from_page)
        if WHEELHOUSE in self.find_links and canonicalize_name(project_name) in wheelhouse():
            # The image's build of this project; asking PyPI would only wait for the owner.
            return module.CollectedSources(find_links=sources.find_links, index_urls=[])
        return sources

    module.LinkCollector.collect_sources = chronolog_collect_sources


def _explain(code, url):
    from urllib.parse import urlsplit
    origin = '%s://%s' % urlsplit(url)[:2]
    if code == 'chronolog:unavailable':
        return ('pip fetches through the owner\'s approval, which a one-shot command cannot wait for: '
                'run pip in a terminal (pip, python -m pip) or a notebook (%pip)')
    if code == 'chronolog:unauthorized':
        return 'this process may not make HTTP requests (%s)' % url
    if code == 'http:denied':
        return 'the owner did not allow requests to %s' % origin
    if code == 'http:too_large':
        return '%s is larger than %d MiB, the most one response may be' % (url, MAX_RESPONSE_BYTES >> 20)
    if code == 'http:redirect':
        return '%s answered with a redirect, which the OS does not follow' % url
    return '%s: %s' % (url, code)


class _Ahead:
    """Answers asked for before pip wants them, by address. pip takes each once."""

    def __init__(self):
        self.coming, self.waiting, self.ready = iter(()), set(), {}

    def ask(self, urls):
        import chronolog
        self.ready.update(self.coming)  # what an earlier question still brings
        urls = [url for url in dict.fromkeys(urls) if url[:8].lower() == 'https://' and url not in self.ready]
        self.coming, self.waiting = chronolog.http_all(urls), set(urls)

    def see(self, url):
        """The answer to an address, or None when it was not asked for."""
        while url in self.waiting and url not in self.ready:
            got, answer = next(self.coming)
            self.ready[got] = answer
        return self.ready.get(url)

    def take(self, url):
        answer = self.see(url)
        self.ready.pop(url, None)
        self.waiting.discard(url)
        return answer


_ahead = _Ahead()


def _patch_download(module):
    batch = module.Downloader.batch

    def chronolog_batch(self, links, location):
        links = list(links)
        _ahead.ask(link.url_without_fragment for link in links)
        return batch(self, links, location)

    module.Downloader.batch = chronolog_batch


def _patch_resolver(module):
    resolve = module.Resolver.resolve

    def chronolog_resolve(self, root_reqs, check_supported_wheels):
        _look_ahead(self, [req.req for req in root_reqs if req.req and not req.link and not req.constraint])
        return resolve(self, root_reqs, check_supported_wheels)

    module.Resolver.resolve = chronolog_resolve


def _look_ahead(resolver, wanted):
    """Ask for the index pages and the metadata pip is about to read: those of everything `wanted`,
    then of all that needs, and so on. pip decides as it always does, from the same answers; what
    is missed here it asks for itself."""
    from email.parser import BytesHeaderParser
    from pip._internal.exceptions import PipError
    from pip._vendor.packaging.requirements import InvalidRequirement, Requirement
    from pip._vendor.packaging.utils import canonicalize_name
    factory, finder = resolver.factory, resolver.factory._finder
    seen = set()
    while wanted:
        asked = []
        for req in wanted:
            name = canonicalize_name(req.name)
            installed = factory._installed_dists.get(name)
            if (name, *sorted(req.extras)) in seen or req.url or name in wheelhouse():
                continue
            if installed and not factory.force_reinstall and req.specifier.contains(installed.version, prereleases=True):
                continue
            seen.add((name, *sorted(req.extras)))
            asked.append(req)
        _ahead.ask(url for req in asked if req.name not in finder._all_candidates
                   for url in finder.search_scope.get_index_urls_locations(req.name))
        found = []
        for req in asked:
            try:
                best = finder.find_best_candidate(req.name, req.specifier).best_candidate
            except PipError:
                continue  # pip meets it too, if it gets there, and says so
            about = best and best.link.metadata_link()
            if about:
                found.append((req, about.url_without_fragment))
        _ahead.ask(url for _, url in found)
        wanted = []
        for req, url in found:
            answer = _ahead.see(url)
            if resolver.ignore_dependencies or getattr(answer, 'status', None) != 200:
                continue
            for line in BytesHeaderParser().parsebytes(answer.content).get_all('Requires-Dist', ()):
                try:
                    need = Requirement(line)
                except InvalidRequirement:
                    continue
                if need.marker is None or any(need.marker.evaluate({'extra': extra}) for extra in ('', *req.extras)):
                    wanted.append(need)


def _patch_session(module):
    import io
    from http.client import responses
    from pip._internal.exceptions import InstallationError
    from pip._vendor.requests.adapters import BaseAdapter
    from pip._vendor.requests.models import Response
    from pip._vendor.requests.structures import CaseInsensitiveDict
    from pip._vendor.requests.utils import get_encoding_from_headers

    class ChronologAdapter(BaseAdapter):
        """Each request is one /dev/chronolog http call; the receipt is the response."""

        def send(self, request, stream=False, timeout=None, verify=True, cert=None, proxies=None):
            import chronolog
            if request.body is not None:
                raise InstallationError('pip sends no request bodies here (%s %s)' % (request.method, request.url))
            report(event='fetch', url=request.url)
            try:
                answer = (_ahead.take(request.url) if request.method == 'GET' else None) or chronolog.http(request.url, request.method)
                if isinstance(answer, chronolog.ChronologError):
                    raise answer
            except chronolog.ChronologError as error:
                report(event='failed', url=request.url, error=error.args[0])
                raise InstallationError(_explain(error.args[0], request.url)) from None
            report(event='fetched', url=request.url, status=answer.status, bytes=len(answer.content))
            if len(answer.content) > MAX_RESPONSE_BYTES:
                raise InstallationError(_explain('http:too_large', request.url))
            response = Response()
            response.status_code = answer.status
            response.reason = responses.get(answer.status, '')
            response.headers = CaseInsensitiveDict(answer.headers)
            # The owner's browser has already undone any content encoding.
            response.headers.pop('content-encoding', None)
            response.headers['content-length'] = str(len(answer.content))
            response.encoding = get_encoding_from_headers(response.headers)
            response.raw = io.BytesIO(answer.content)
            response.url = request.url
            response.request = request
            response.connection = self
            return response

        def close(self):
            pass

    adapter = ChronologAdapter()
    get_adapter = module.PipSession.get_adapter

    def chronolog_get_adapter(self, url):
        # Every http(s) URL, including a trusted host's, goes to the device; file:// stays local.
        if url[:8].lower() == 'https://' or url[:7].lower() == 'http://':
            return adapter
        return get_adapter(self, url)

    module.PipSession.get_adapter = chronolog_get_adapter


def _patch_finder(module):
    from pip._internal.exceptions import InstallationError
    from pip._vendor.packaging.utils import canonicalize_name
    LinkType = module.LinkType
    evaluate_link = module.LinkEvaluator.evaluate_link
    find_best_candidate = module.PackageFinder.find_best_candidate

    def chronolog_evaluate_link(self, link):
        result = evaluate_link(self, link)
        kind = None
        if result[0] == LinkType.platform_mismatch and link.is_wheel:
            kind = 'wheel'
        elif result[0] == LinkType.format_unsupported and not link.is_wheel and 'sources' in result[1]:
            kind = 'sdist'
        if kind:
            _skipped.setdefault(self._canonical_name, []).append((kind, link.filename))
        return result

    def chronolog_find_best_candidate(self, project_name, specifier=None, hashes=None):
        result = find_best_candidate(self, project_name, specifier, hashes)
        if result.best_candidate is None:
            message = refusal(canonicalize_name(project_name), specifier)
            if message:
                raise InstallationError(message)
        return result

    module.LinkEvaluator.evaluate_link = chronolog_evaluate_link
    module.PackageFinder.find_best_candidate = chronolog_find_best_candidate


def refusal(name, specifier=None):
    """Why `name` cannot install here, or None: it has no wheel this Python loads, only other
    platforms' wheels or a source distribution. Nothing when an installed distribution satisfies
    the request."""
    skipped = _skipped.get(name)
    if not skipped:
        return None
    from importlib import metadata
    try:
        installed = metadata.distribution(name)
    except metadata.PackageNotFoundError:
        installed = None
    if installed is not None and (specifier is None or specifier.contains(installed.version, prereleases=True)):
        return None
    wanted = '%s%s' % (name, specifier or '')
    wheels = [filename for kind, filename in skipped if kind == 'wheel']
    if wheels:
        tag = '-'.join(wheels[0][:-4].split('-')[-3:])
        message = ('There is no wasm32-wasi build of %s: its wheels are for other platforms (such as %s). '
                   'Pure-Python wheels install from PyPI' % (wanted, tag))
        built = sorted(wheelhouse())
        message += ', and the image has wasm32-wasi builds of %s.' % ', '.join(built) if built else '.'
    else:
        message = ('%s has only a source distribution. Building it %s, so only wheels install here.'
                   % (wanted, source_builds() or 'was turned off (PIP_ONLY_BINARY)'))
    if installed is not None and str(installed.locate_file('')).startswith('/pkg/'):
        message += ' %s %s is preinstalled.' % (installed.metadata['Name'], installed.version)
    return message


def _refresh_paths():
    """Make what pip just installed importable in this process."""
    import importlib
    import site
    user_site = site.getusersitepackages()
    if os.path.isdir(user_site) and user_site not in sys.path:
        # Ahead of the image's site-packages, where site puts it at start.
        system = [i for i, path in enumerate(sys.path) if path in site.getsitepackages()]
        before = list(sys.path)
        site.addsitedir(user_site)
        added = [path for path in sys.path if path not in before]
        if system:
            sys.path[:] = before[:system[0]] + added + before[system[0]:]
    importlib.invalidate_caches()


def main(args):
    """Run pip in this process with `args` (as after `pip`); returns its exit status."""
    from pip._internal.cli.main import main as pip_main
    _skipped.clear()
    try:
        status = pip_main(list(args))
    except SystemExit as exit:
        status = exit.code if isinstance(exit.code, int) else 1
    finally:
        _refresh_paths()
        # pip warns about every import after an install in its own process, since a module may
        # have changed under it. Here that is the point: %pip install x, then import x.
        install = sys.modules.get('pip._internal.commands.install')
        if install is not None:
            install._warn_unsafe_import = lambda module: None
    return status


def magic(line):
    """IPython's %pip, in this process: `%pip install x`, then `import x` in the next cell."""
    import shlex
    status = main(shlex.split(line))
    if status:
        print('pip exited with status %d' % status, file=sys.stderr)
