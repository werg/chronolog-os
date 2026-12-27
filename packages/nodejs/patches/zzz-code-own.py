# QuickJS has three functions of its own compiled (builtin-*.h): made again by its compiler, as its Makefile does, for zz-code.py's form
import hashlib
Q='napi/quickjs/deps/quickjs/'
OWN=['array-fromasync','iterator-zip','iterator-zip-keyed']
parts=sorted(n for n in os.listdir(Q) if n.endswith(('.c','.h')) and not n.startswith('builtin-') and os.path.isfile(Q+n))+['builtin-'+n+'.js' for n in OWN]
tag=hashlib.sha256(b''.join(open(Q+n,'rb').read() for n in parts)).hexdigest()[:16]
made=os.path.abspath('../own-functions-'+tag)
if not os.path.isdir(made):
    os.makedirs(made+'.new',exist_ok=True)
    qjsc=made+'.new/qjsc'
    subprocess.run([os.environ.get('HOST_CC','cc'),'-O1','-w','-D_GNU_SOURCE','-o',qjsc,*[Q+n for n in ('qjsc.c','quickjs.c','quickjs-libc.c','libregexp.c','libunicode.c','dtoa.c')],'-lm','-lpthread','-ldl'],check=True)
    for n in OWN: subprocess.run([qjsc,'-C','-ss','-o',f'{made}.new/builtin-{n}.h',f'builtin-{n}.js'],cwd=Q,check=True)
    os.remove(qjsc); os.rename(made+'.new',made)
for n in OWN:
    s=open(f'{made}/builtin-{n}.h').read()
    assert 'qjsc_builtin_'+n.replace('-','_') in s
    open(f'{Q}builtin-{n}.h','w').write(s)
