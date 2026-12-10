//! `vm/src/services.mjs` for a browser machine: offering guest services to the log needs a host
//! socket; a browser machine offers none (`/chronolog/svc/*` answers so).
const unavailable = async () => { throw new Error('SERVICES_UNAVAILABLE_IN_BROWSER') }
export const offerService = unavailable
export const connectService = unavailable
export const listServices = async () => []
export const openServiceStream = unavailable
