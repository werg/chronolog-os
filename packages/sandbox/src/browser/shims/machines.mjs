//! `vm/src/machines.mjs` for a browser machine: starting shared-machine commands from inside a live
//! machine (`/chronolog/vm/*`) is not served in a browser; the page runs them itself.
const unavailable = () => { throw new Error('VM_CONTROL_UNAVAILABLE_IN_BROWSER') }
export const requestRun = unavailable
export const machineTopic = name => `vm/${name}`
export default new Proxy({}, { get: () => unavailable })
