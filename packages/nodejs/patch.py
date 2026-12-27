# patch.py <edgejs>: our changes to Edge.js, on its files as they were fetched
import subprocess,sys,os,shutil
R=sys.argv[1]; os.chdir(R)
def git(d,*a): subprocess.run(['git','-C',d,*a],check=True)
# Sources without a history (packages/nodejs/default.nix) are fresh
REPOSITORIES=[d for d in ('.','napi','deps/libuv-wasix','napi/quickjs/deps/quickjs') if os.path.exists(os.path.join(d,'.git'))]
# A file that ends as it was keeps its time, so that only what changed is compiled again
names=set(os.path.join(d,n) for d in REPOSITORIES for n in subprocess.run(['git','-C',d,'diff','--name-only','--relative'],check=True,capture_output=True,text=True).stdout.split('\n') if n and os.path.isfile(os.path.join(d,n)))
was={n:(open(n,'rb').read(),os.stat(n)) for n in names}
for d in REPOSITORIES: git(d,'checkout','-q','--','.')
def sub(path,*pairs):
    s=open(path).read()
    for a,b in pairs:
        assert s.count(a)>=1,(path,a); s=s.replace(a,b)
    open(path,'w').write(s)
# Puts a file there. One that is the same already keeps its time, and what is built of it
def same(to, data):
    os.makedirs(os.path.dirname(to),exist_ok=True)
    if not os.path.isfile(to) or open(to).read()!=data: open(to,'w').write(data)
sub('deps/ncrypto/ncrypto.cc',('#include "ncrypto.h"\n','#include "ncrypto.h"\n#include <vector>\n'))
HERE=os.path.dirname(os.path.abspath(__file__))
import glob
for part in [*sorted(glob.glob(os.path.join(HERE,'patches','*.py'))),os.path.join(HERE,'webassembly/edge-patch.py')]: exec(compile(open(part).read(),part,'exec'))

for n,(b,t) in was.items():
    if os.path.isfile(n) and open(n,'rb').read()==b: os.utime(n,ns=(t.st_atime_ns,t.st_mtime_ns))
