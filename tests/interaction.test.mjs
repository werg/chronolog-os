// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { replayableProcess, joinTrials, interactionLearner, interaction, observe, reconcileInteractions, joinEvidence, evidenceProbes, reconcileHistory } from '../packages/wasm-os/src/interaction.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const initial = { n: 1, hidden: 0 }
const observer = state => observe({ exact:digest(state), visual:digest(state.n) })
const task = (id, intent) => interaction({ id, scope:'room', build:'build1', basis:observer(initial).exact, intent })
const left = task('A','add'), right = task('B','inc')
const input = { initial, observer, left, right, step }
function step(state, command) {
  if (command === 'double') state.n *= 2
  else if (command === 'hide') state.hidden = state.n
  else if (command === 'show') state.n = state.hidden
  else state.n++
  return { state, effects:[], fuel:1, rest:true }
}

test('disposable order probes distinguish full state, projections and future behavior', async () => {
  const match = await reconcileInteractions(input)
  assert.equal(match.exact, true)
  assert.deepEqual(initial, { n:1, hidden:0 })
  assert.equal(match.forward.exact, digest({ n:3, hidden:0 }))
  assert.equal(match.cost, 4)
  assert.equal((await reconcileInteractions({...input, right:task('B','double')})).exact, false)
  const hidden = await reconcileInteractions({...input, right:task('B','hide'), successors:['inc','show']})
  assert.equal(hidden.exact, false, 'visual agreement cannot authorize a different state')
  assert.deepEqual(hidden.equal, ['visual'])
  assert.equal(hidden.mismatch.index, 1)
  assert.equal(hidden.checked, 1)
  assert.deepEqual(initial, { n:1, hidden:0 })
})

test('speculative inputs require the same build and basis, rest, no effects and a live caller', async () => {
  for (const patch of [{ build:'b' }, { basis:digest(8) }, { scope:'room2' }, { id:left.id }])
    await assert.rejects(reconcileInteractions({...input, right:{...right,...patch}}), /incompatible/)
  for (const patch of [{rest:false},{effects:undefined},{effects:['mail']},{fuel:Infinity}])
    await assert.rejects(reconcileInteractions({...input, step:(...args)=>({...step(...args),...patch})}), /impure|rest|fuel/, 'effects and unfinished steps must stop speculation')
  await assert.rejects(reconcileInteractions({...input, maxFuel:3}), /fuel/, 'aggregate fuel must be bounded')
  const controller = new AbortController()
  let observed = 0
  await assert.rejects(reconcileInteractions({...input, signal:controller.signal, observer(state) {
    if (++observed === 5) controller.abort()
    return observer(state)
  }}), {name:'AbortError'}, 'cancelled results must be discarded')
})

test('evidence joins preserve contradictions and complete witnesses across replicas', () => {
  const empty = joinEvidence({ build:'build1', descriptor:'abi1', controls:4 })
  const fact = (...row) => ({...empty, rows:[row]})
  const a = fact(1,2,1,[]), b = fact(2,1,2,[3,3,1]), c = fact(1,2,2,[4,4,1])
  const merged = joinEvidence(empty, a, b, c)
  assert.deepEqual(merged.rows, [[1,2,3,[3,3,1]]], 'conflicts must survive positive evidence')
  assert.deepEqual(joinEvidence(empty, joinEvidence(empty,c,b), a, b, c), merged)
  assert.deepEqual(joinEvidence(empty, merged, merged), merged)
  assert.deepEqual(evidenceProbes(JSON.parse(JSON.stringify(merged)),2,1), [3,3,1,2,4])
  assert.deepEqual(joinEvidence(empty, merged, fact(1,2,2,[4])).rows, [[1,2,3,[4]]])
  assert.throws(()=>joinEvidence(empty, {...merged,descriptor:'other'}), /incompatible/, 'descriptor must match')
  assert.throws(()=>joinEvidence(empty, {...merged,build:'other'}), /incompatible/, 'build must match')
  for (const path of [[-1],[0],[5],Array(9).fill(1),[[1,2,3]]])
    assert.throws(()=>joinEvidence(empty, fact(-1,1,2,path)), /invalid/, 'only bounded public controls can be shared')
})

test('history admission checks every predecessor, intermediate result and total charge', async () => {
  const entry = (n, intent, end) => ({ state:{n,hidden:0}, digest:digest({n:end,hidden:0}),
    operation:{...left, basis:digest({n,hidden:0}), intent, id:'edit'+n} })
  const history = [entry(1,'inc',2),entry(2,'inc',3)]
  const opts = { history, load:e=>e.state, observer, proposal:right, step }
  const ok = await reconcileHistory(opts)
  assert.equal(ok.forward.exact, digest({n:4,hidden:0}))
  assert.equal(ok.cost, 8)
  await assert.rejects(reconcileHistory({...opts,maxFuel:7}), /fuel/, 'all swaps share one budget')
  await assert.rejects(reconcileHistory({...opts,history:[{...history[0],digest:digest(0)}]}), /reproduce/, 'signed checkpoint must match')
  let count = 0
  await assert.rejects(reconcileHistory({...opts,step(state,command) {
    if (++count === 6) state.n++
    return step(state,command)
  }}), /reproduce/, 'adjacent swaps must agree on their shared result')
  const conflict = await reconcileHistory({...opts,history:[...history,{...entry(3,'hide',3),digest:digest({n:3,hidden:3})},null],
    probes:()=>['inc','show'],load:e=>e.state})
  assert.equal(conflict.exact,false)
  assert.deepEqual(conflict.swaps.at(-1).witness,['inc','show'])
})

test('automatic learning bounds background work and publishes only live novel observations', async () => {
  const seen = [], shared = [], errors = []
  const gate = Promise.withResolvers()
  const learner = interactionLearner({
    limit:2, onError:e=>errors.push(e.message),
    inspect:async job=>{
      seen.push(job.id)
      if (job.id === 'broken') throw Error('missing checkpoint')
      if (job.id === 'held') await gate.promise
      return {novel:job.id !== 'known'}
    },
    publish:job=>shared.push(job.id),
  })
  const enqueue = (id,key=id) => learner.observe({id,key})
  enqueue('old')
  enqueue('before','pair')
  enqueue('latest','pair')
  enqueue('known')
  await learner.flush()
  assert.deepEqual(seen,['latest','known'],'background experiments must stay bounded')
  assert.deepEqual(shared,['latest'],'known observations never write')
  enqueue('broken')
  enqueue('held')
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(errors,['missing checkpoint'])
  assert.equal(seen.at(-1),'held')
  enqueue('pending')
  learner.close()
  gate.resolve()
  await learner.flush()
  assert.deepEqual(shared,['latest'],'closed learners cannot publish late results')
  assert.equal(seen.at(-1),'held','close discards queued observations')
})

test('replay processes restore isolated copies, validate traces and dispose interrupted probes',async()=>{
  let closed=0, controller
  const runtime=(patch={},maxCost=8)=>replayableProcess({build:'b',surface:'visible',maxCost,
    discover:()=>['show'],open:async()=>{
      let state
      return {
        restore:s=>{state=s;return {rest:true,effects:[],cost:0}},
        apply:cmd=>{step(state,cmd);return {rest:true,effects:[],cost:1,...patch}},
        observe:()=>digest(state.n),checkpoint:()=>state,
        close(){closed++;controller?.abort()},
      }
    }})
  const options={checkpoint:{build:'b',state:initial},actions:['inc','hide'],swap:true,expected:[1,2,2].map(digest)}
  const report=await runtime().experiment(options)
  assert.equal(report.outcome,'different')
  assert.equal(report.divergence,1)
  assert.equal(report.cost,6)
  assert.equal(closed,2)
  assert.deepEqual(initial,{n:1,hidden:0})
  assert.deepEqual((await runtime().experiment({...options,swap:false,capture:true})).forward.state,{n:2,hidden:2})
  await assert.rejects(runtime().experiment({...options,expected:[digest(5)]}),/observation changed/,'recorded observations must match')
  await assert.rejects(runtime().experiment({...options,checkpoint:{build:'x',state:initial}}),/incompatible/,'foreign checkpoints must fail')
  for(const patch of [{effects:['write']},{rest:false}])
    await assert.rejects(runtime(patch).experiment(options),/unsafe/,'trial boundaries require rest and isolation')
  await assert.rejects(runtime({},5).experiment(options),/budget/,'one budget covers both replay branches')
  controller=new AbortController()
  await assert.rejects(runtime().experiment({...options,swap:false,signal:controller.signal}),{name:'AbortError'},'closed trials must not return evidence')
  assert.equal(closed,9)
})

test('trial summaries converge without exposing commands',()=>{
  const a=[[1,4,1]],b=[[4,1,2],[0,0,4]]
  assert.deepEqual(joinTrials(b,a,b),[[0,0,4],[1,4,3]])
  assert.deepEqual(joinTrials(joinTrials(a,b),a),joinTrials(b,a))
  for(const row of [[32,1,2],[0,'secret',1],[0,0,16],[0,0,1,'extra']])
    assert.throws(()=>joinTrials([row]),/invalid trial/,'trial fields must stay bounded')
})
