// library.js: loads every module of the library in a second node, and writes the compiled forms that it kept as brotli to its output
const cp=require('child_process'),fs=require('fs');
if(process.argv[2]!=='c'){const r=cp.spawnSync(process.execPath,['--expose-internals','--no-warnings',__filename,'c'],{env:{...process.env,EDGE_BUILTIN_CACHE:'/tmp/lib.qjsb'},encoding:'utf8',maxBuffer:1e8});
 if(r.status!==0)console.error(r.status,r.signal,r.stderr.slice(0,2000));console.error(r.stdout.slice(0,1500));const b=fs.readFileSync('/tmp/lib.qjsb');const z=require('zlib');console.error('size',b.length);fs.writeSync(1,z.brotliCompressSync(b,{params:{[z.constants.BROTLI_PARAM_QUALITY]:9}}))}
else{let bad=[],n=0;for(const id of Object.keys(process.binding('natives')).concat(require('module').builtinModules)){if(/^internal\/(main|bootstrap|per_context|v8_prof|deps\/v8|test\/)|^(repl|inspector|inspector\/promises)$/.test(id))continue;try{require(id);n++}catch(e){bad.push(id+': '+String(e.message).slice(0,60))}}
console.log(n,'loaded',bad.length,'refused',bad.join('\n'));process.exitCode=0;setImmediate(()=>process.exit(0))}
