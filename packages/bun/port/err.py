# err.py meta check.json check.err: how far the check got, and what fails
import json,re,sys,collections
m=json.load(open(sys.argv[1])); ws=set(m['workspace_members']); name={p['id']:p['name'] for p in m['packages']}
deps={n['id']:[d['pkg'] for d in n['deps'] if any(k['kind']!='dev' for k in d['dep_kinds'])] for n in m['resolve']['nodes']}
def closure(i,seen):
    for d in deps.get(i,[]):
        if d not in seen: seen.add(d); closure(d,seen)
    return seen
ok=set(); bad=collections.defaultdict(list)
for l in open(sys.argv[2]):
    j=json.loads(l)
    if j.get('reason')=='compiler-artifact' and j['target']['kind'][0] in ('lib','rlib','proc-macro','staticlib'): ok.add(j['package_id'])
    if j.get('reason')=='compiler-message' and j['message']['level']=='error': bad[j['package_id']].append(j['message'])
for i in re.findall(r'custom build command for `(\w+) v',open(sys.argv[3]).read()):
    for k in ws:
        if name[k]==i: bad[k].append({'message':'build script failed','spans':[]})
clean=ws&ok-set(bad)
print('workspace',len(ws),'| check',len(clean),'| fail',len(set(bad)&ws),'| blocked',len(ws)-len(clean)-len(set(bad)&ws))
for i,v in sorted(bad.items(), key=lambda kv:-len(kv[1])):
    print('##',name[i],len(v),'errors; blocks',sum(1 for w in ws if i in closure(w,set())))
def span(msg):
    s=[x for x in msg['spans'] if x['is_primary']]; return f"{s[0]['file_name']}:{s[0]['line_start']}" if s else ''
if len(sys.argv)>4:
    for i,v in bad.items():
        if name[i]==sys.argv[4] or sys.argv[4]=='all':
            for msg in v[:int(sys.argv[5])]: print(span(msg), msg['message'][:150])
