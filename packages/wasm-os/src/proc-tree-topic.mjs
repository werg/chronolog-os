import { procTreeComponent } from 'chronolog/proc-tree'
import { componentProgram } from 'chronolog/reducer'
import { applyStagedTopic, fieldsMatch } from './staged-topic.mjs'

const denied = action => ({ ok: false, code: `proc:${action}_denied` })
const signalNames = new Set(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGKILL', 'SIGUSR1', 'SIGUSR2', 'SIGTERM', 'SIGWINCH'])

// The pinned component's general data-write gate includes admitted guests.
// A process's explicit 'writers' permission is narrower than data admission.
function reduceProc(state, tx, ctx) {
  const { action, pid, parentPid, step, signal, immediate } = tx.payload
  if (!ctx.can('administrator', tx.author) && (tx.guest !== undefined || !ctx.can('writer', tx.author))) {
    const key = action === 'spawn' ? parentPid : pid
    const proc = state?.procs && Object.hasOwn(state.procs, key) ? state.procs[key] : null
    const permissions = proc?.permissions
    if (permissions) {
      if ((action === 'spawn' || action === 'fork') && permissions.fork === 'writers') return denied('fork')
      if (action === 'deliver' && permissions.deliver === 'writers') return denied('deliver')
      if (action === 'signal' && permissions.signal === 'writers') return denied('signal')
      if (action === 'resize' && (permissions.deliver === 'writers' || permissions.signal === 'writers')) {
        const alternate = permissions.deliver === 'writers' ? permissions.signal : permissions.deliver
        const principal = tx.account || tx.author
        const allowed = alternate === 'anyone' ||
          (alternate === 'owner' && (principal === proc.owner || tx.author === proc.ownerKey)) ||
          (Array.isArray(alternate?.principals) && (alternate.principals.includes(principal) || alternate.principals.includes(tx.author)))
        if (!allowed) return denied('resize')
      }
      const steps = action === 'step' || (step === true && (action === 'deliver' || action === 'resize' ||
        (action === 'signal' && signal !== 'SIGKILL' && immediate !== true)))
      if (steps && permissions.compute === 'writers') return denied('compute')
    }
  }
  return procTreeComponent.reduce(state, tx, ctx)
}

export default componentProgram({
  ...procTreeComponent,
  reduce(state, tx, ctx) {
    if (tx.payload.action !== 'applyFrom') return reduceProc(state, tx, ctx)
    return applyStagedTopic(state, tx, ctx, { source: tx.payload.topic, code: 'proc', apply(next, command, input) {
      if (command === 'deliver' && fieldsMatch(input, ['pid', 'data']) && typeof input.data === 'string') {
        return reduceProc(next, { ...tx, payload: { ...input, action: 'deliver', kind: 'message' } }, ctx)
      }
      if (command === 'signal' && fieldsMatch(input, ['pid', 'signal']) && signalNames.has(input.signal)) {
        return reduceProc(next, { ...tx, payload: { ...input, action: 'signal' } }, ctx)
      }
      return { ok: false, code: 'proc:invalid_staged_write' }
    } })
  },
  describe() {
    const desc = procTreeComponent.describe()
    return { ...desc, commands: [...desc.commands, { name: 'applyFrom', description: 'Apply signed deliveries and signals',
      input: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'], additionalProperties: false } }] }
  },
})
