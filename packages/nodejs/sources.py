# sources.py <folder>: fetches what sources.json names, each folder at its commit. A changed commit is fetched, and a folder that is right is left alone.
import base64, hashlib, json, os, subprocess, sys, urllib.request
here, to = os.path.dirname(os.path.abspath(__file__)), sys.argv[1]
wanted = json.load(open(os.path.join(here, 'sources.json')))
def git(folder, *args, **options): return subprocess.run(['git', '-C', folder, *args], check=True, text=True, **options)
for name, source in {**wanted['folders'], **wanted['tests']}.items():
    folder, patch = os.path.join(to, name), source.get('patch')
    # A patched folder has a commit of its own on top
    at = json.dumps([source['rev'], patch and hashlib.sha256(open(os.path.join(here, patch), 'rb').read()).hexdigest()])
    mark = os.path.join(folder, '.git', 'chronolog-source')
    if os.path.isfile(mark) and open(mark).read() == at: continue
    os.makedirs(folder, exist_ok=True)
    git(folder, 'init', '-q')
    if 'only' in source: git(folder, 'sparse-checkout', 'set', '--no-cone', *source['only'])
    git(folder, 'fetch', '-q', '--depth', '1', *(['--filter=blob:none'] if 'only' in source else []), source['url'], source['rev'])
    git(folder, 'checkout', '-q', '-f', 'FETCH_HEAD')
    if patch:
        git(folder, 'apply', os.path.join(here, patch))
        git(folder, '-c', 'user.name=build', '-c', 'user.email=build', 'commit', '-qam', patch)
    open(mark, 'w').write(at)
for name, source in wanted['archives'].items():
    archive = os.path.join(to, name + '-' + source['version'] + os.path.splitext(source['url'])[1])
    if not os.path.isfile(archive): urllib.request.urlretrieve(source['url'], archive)
    if 'sha256-' + base64.b64encode(hashlib.sha256(open(archive, 'rb').read()).digest()).decode() != source['hash']: sys.exit(f'{archive} is another file than sources.json names')
