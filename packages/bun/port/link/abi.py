# abi.py <linked module with names> <object or archive>...: fails on a function that an object declares with another
# signature than the one it is linked with. wasm-ld says so for direct calls only: where just the address is taken,
# the call through it traps. (`JSC::JSValue` by value is a pointer in C++ and an i64 for Rust: take `EncodedJSValue`.)
# A declaration of `()->` with a different definition only keeps the symbol and is never called.
import sys
V={0x7f:'i32',0x7e:'i64',0x7d:'f32',0x7c:'f64',0x7b:'v128',0x70:'funcref',0x6f:'externref',0x69:'exnref'}
def parse(d,defs):
    if d[:4]!=b'\0asm': return []
    i=8
    def u():
        nonlocal i
        r=s=0
        while True:
            c=d[i];i+=1;r|=(c&127)<<s;s+=7
            if c<128:return r
    types=[];funcs=[];names={};imports=[];nimp=0
    while i<len(d):
        t=d[i];i+=1;n=u();e=i+n
        if t==1:
            for _ in range(u()):
                assert d[i]==0x60;i+=1
                np_=u();p=[V[d[i+k]] for k in range(np_)];i+=np_
                nr=u();r=[V[d[i+k]] for k in range(nr)];i+=nr
                types.append('(%s)->%s'%(','.join(p),','.join(r)))
        elif t==2:
            for _ in range(u()):
                m=u();i+=m;l=u();field=d[i:i+l].decode();i+=l
                k=d[i];i+=1
                if k==0:x=u();funcs.append(x);imports.append((field,types[x]))
                elif k==1:
                    i+=1;f=u();u()
                    if f&1:u()
                elif k==2:
                    f=u();u()
                    if f&1:u()
                elif k==3:i+=2
                else:u();u()
        elif t==3 and defs is not None:
            for _ in range(u()):funcs.append(u())
        elif t==0 and defs is not None:
            l=u();nm=d[i:i+l];i+=l
            if nm==b'name':
                while i<e:
                    sub=d[i];i+=1;sl=u();se=i+sl
                    if sub==1:
                        for _ in range(u()):
                            x=u();l=u();names[x]=d[i:i+l].decode(errors='replace');i+=l
                    i=se
        i=e
    if defs is not None:
        for x,n in names.items():
            if x<len(funcs): defs[n]=types[funcs[x]]
    return imports
def members(d):
    if d[:8]!=b'!<arch>\n': yield d; return
    i=8
    while i<len(d):
        h=d[i:i+60];size=int(h[48:58]);yield d[i+60:i+60+size];i+=60+size+(size&1)
defs={}
parse(open(sys.argv[1],'rb').read(),defs)
bad={};seen=0
for p in sys.argv[2:]:
    for m in members(open(p,'rb').read()):
        imps=parse(m,None);seen+=1
        for name,t in imps:
            if name in defs and t!='()->' and defs[name]!=t: bad.setdefault((name,t,defs[name]),p)
print(seen,'objects,',len(bad),'mismatches')
for (n,t,dt),p in sorted(bad.items()):
    print(n,'declared',t,'is',dt,'in',p.rsplit('/',1)[-1])
sys.exit(1 if bad else 0)
