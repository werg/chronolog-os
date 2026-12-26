// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { replayableProcess, interaction, observe, reconcileInteractions, reconcileHistory } from '../packages/wasm-os/src/interaction.ts'
import { present } from './present.ts'

type ToyState = { n: number, hidden: number }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const initial: ToyState = { n: 1, hidden: 0 }
const observer = (state: ToyState) => observe({ exact:digest(state), visual:digest(state.n) })
const task = (id: string, intent: string) => interaction({ id, scope:'room', build:'build1', basis:observer(initial).exact, intent })
const left = task('A','add'), right = task('B','inc')
const input = { initial, observer, left, right, step }
function step(state: ToyState, command: unknown) {
  if (command === 'double') state.n *= 2
  else if (command === 'hide') state.hidden = state.n
  else if (command === 'show') state.n = state.hidden
  else state.n++
  return { state, effects:[] as string[], fuel:1, rest:true }
}

test('disposable order probes distinguish full state, projections and future behavior', async () => {
  const match = await reconcileInteractions(input)
  assert.equal(match.exact, true)
  assert.deepEqual(initial, { n:1, hidden:0 })
  assert.equal(match.forward.exact, digest({ n:3, hidden:0 }))
  assert.equal(match.cost, 4)
  assert.equal((await reconcileInteractions({...input, right:task('B','double')})).exact, false)
  const hidden = await reconcileInteractions({...input, right:task('B','hide'), successors:['inc','show']})
  assert.ok(hidden.mismatch)
  assert.equal(hidden.exact, false, 'visual agreement cannot authorize a different state')
  assert.deepEqual(hidden.equal, ['visual'])
  assert.equal(hidden.mismatch.index, 1)
  assert.equal(hidden.checked, 1)
  assert.deepEqual(initial, { n:1, hidden:0 })
})

test('speculative inputs require the same build and basis, rest, no effects and a live caller', async () => {
  await assert.rejects(reconcileInteractions({...input, right:{...right, basis:digest(8)}}), /incompatible/)
  await assert.rejects(reconcileInteractions({...input, step:(state, command)=>({...step(state, command), effects:['mail']})}), /impure|rest|fuel/, 'effects must stop speculation')
  await assert.rejects(reconcileInteractions({...input, maxFuel:3}), /fuel/, 'aggregate fuel must be bounded')
  const controller = new AbortController()
  let observed = 0
  await assert.rejects(reconcileInteractions({...input, signal:controller.signal, observer(state) {
    if (++observed === 5) controller.abort()
    return observer(state)
  }}), {name:'AbortError'}, 'cancelled results must be discarded')
})

test('history admission checks every predecessor, intermediate result and total charge', async () => {
  const entry = (n: number, intent: string, end: number) => ({ state:{n,hidden:0}, digest:digest({n:end,hidden:0}),
    operation:{...left, basis:digest({n,hidden:0}), intent, id:'edit'+n} })
  const history = [entry(1,'inc',2),entry(2,'inc',3)]
  const opts = { history, load:(e: ReturnType<typeof entry>) => e.state, observer, proposal:right, step }
  const ok = await reconcileHistory(opts)
  assert.equal(ok.forward.exact, digest({n:4,hidden:0}))
  assert.equal(ok.cost, 8)
  await assert.rejects(reconcileHistory({...opts,maxFuel:7}), /fuel/, 'all swaps share one budget')
  await assert.rejects(reconcileHistory({...opts,history:[{...present(history[0]),digest:digest(0)}]}), /reproduce/, 'signed checkpoint must match')
  let count = 0
  await assert.rejects(reconcileHistory({...opts,step(state,command) {
    if (++count === 6) state.n++
    return step(state,command)
  }}), /reproduce/, 'adjacent swaps must agree on their shared result')
  const conflict = await reconcileHistory({...opts,history:[...history,{...entry(3,'hide',3),digest:digest({n:3,hidden:3})},((null as unknown) as ReturnType<typeof entry>)],
    probes:()=>['inc','show'],load:(e: ReturnType<typeof entry>) => e.state})
  assert.equal(conflict.exact,false)
  assert.deepEqual(present(conflict.swaps.at(-1)).witness,['inc','show'])
})

test('replay processes restore isolated copies, validate traces and dispose interrupted probes',async()=>{
  let closed=0
  let controller: AbortController | undefined
  const runtime=(patch: Record<string, unknown>={},maxCost=8)=>replayableProcess({build:'b',surface:'visible',maxCost,
    discover:()=>['show'],open:async()=>{
      let state: ToyState = { n: 0, hidden: 0 }
      return {
        restore:(s: ToyState)=>{state=s;return {rest:true,effects:[],cost:0}},
        apply:(cmd: unknown)=>{step(state,cmd);return {rest:true,effects:[],cost:1,...patch}},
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
  await assert.rejects(runtime({effects:['write']}).experiment(options),/unsafe/,'trials require isolation')
  await assert.rejects(runtime({},5).experiment(options),/budget/,'one budget covers both replay branches')
  controller=new AbortController()
  await assert.rejects(runtime().experiment({...options,swap:false,signal:controller.signal}),{name:'AbortError'},'closed trials must not return evidence')
  assert.equal(closed,8)
})
