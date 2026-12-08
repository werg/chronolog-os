//! Datalog OS Permissions + Confidentiality Label Join (`A ∩ B`) + Secret-Free Fork Policy.

import { bytesToHex, sha256Sync, utf8 } from './bytes.mjs'
import { IncrementalDatalogViews, vString } from '@chronolog/datalog'

export const OS_POLICY_DATALOG = `
relation grant(Issuer, Principal, Cap, Resource) base;
relation revoke(Issuer, Principal, Cap, Resource) base;
relation group_member(Group, Principal) base;
relation path_label(Path, Group) base;

relation active_grant(Issuer, Principal, Cap, Resource) derived;
relation delegate_edge(Issuer, Principal, Resource) derived;
relation can(Principal, Cap, Resource) derived proof_key(hash-keyed: Principal, Cap, Resource);

active_grant(I, P, C, R) :-
  grant(I, P, C, R),
  not revoke(I, P, C, R).

delegate_edge(I, P, R) :-
  active_grant(I, P, "delegate", R).

can(P, C, R) :-
  active_grant(_I, P, C, R),
  C != "delegate".

can(P2, C, R) :-
  can(P1, C, R),
  delegate_edge(P1, P2, R).
`

/**
 * Compute the confidentiality join `A ∩ B` for a pipeline or cross-compartment process reading
 * labels `inputLabels` (`public` = open set; any named group restricts readership to that group's members).
 *
 * A process combining inputs from compartments `A` and `B` MUST write to a label whose authorized
 * reader set is a subset of `readers(A) ∩ readers(B)` — preventing covert compartment downgrade!
 */
export function computeConfidentialityJoin(groupMemberships, inputLabels) {
  const nonPublic = inputLabels.filter(l => l !== null && l !== undefined && l !== 'public')
  if (nonPublic.length === 0) return { publicReadable: true, allowedPrincipals: null, requiredGroups: [] }

  let intersection = null
  for (const g of nonPublic) {
    const members = new Set(groupMemberships.get(g) ?? [])
    if (intersection === null) {
      intersection = members
    } else {
      intersection = new Set([...intersection].filter(p => members.has(p)))
    }
  }
  return {
    publicReadable: false,
    allowedPrincipals: intersection ?? new Set(),
    requiredGroups: [...new Set(nonPublic)].sort(),
  }
}

/** Verify whether writing from `inputLabels` into `outputLabel` satisfies `readers(output) ⊆ ⋂ readers(inputs)`. */
export function checkConfidentialityFlow(groupMemberships, inputLabels, outputLabel) {
  const join = computeConfidentialityJoin(groupMemberships, inputLabels)
  if (join.publicReadable) return { ok: true, reason: 'public-inputs' }
  if (outputLabel === null || outputLabel === undefined || outputLabel === 'public') {
    return { ok: false, code: 'os:confidentiality_downgrade', detail: `cannot write [${join.requiredGroups.join(',')}] to public` }
  }
  const outMembers = new Set(groupMemberships.get(outputLabel) ?? [])
  for (const member of outMembers) {
    if (!join.allowedPrincipals.has(member)) {
      return {
        ok: false,
        code: 'os:confidentiality_downgrade',
        detail: `principal ${member} in output '${outputLabel}' is outside A ∩ B`,
      }
    }
  }
  return { ok: true, reason: 'subset-verified' }
}

/** Derive a deterministic 16-byte `vmgenid` and 64-bit RNG seed from a fork's semantic `intentId` + branch. */
export function deriveForkActivation(intentId, branchId) {
  const digest = sha256Sync(utf8(`chronolog-os/vmgenid/v1:${intentId}:${branchId}`))
  const vmgenid = digest.slice(0, 16)
  const rngSeed = new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getBigUint64(16, true)
  return { vmgenid, vmgenidHex: bytesToHex(vmgenid), rngSeed }
}

export class OsPolicyEngine {
  #views
  #groups = new Map()

  constructor(cas) {
    this.#views = new IncrementalDatalogViews(OS_POLICY_DATALOG, { cas })
  }

  get views() {
    return this.#views
  }

  async grant(issuer, principal, cap, resource) {
    await this.#views.applyDelta({
      inserts: { grant: [[vString(issuer), vString(principal), vString(cap), vString(resource)]] },
    })
  }

  async revoke(issuer, principal, cap, resource) {
    await this.#views.applyDelta({
      inserts: { revoke: [[vString(issuer), vString(principal), vString(cap), vString(resource)]] },
    })
  }

  async addGroupMember(group, principal) {
    let set = this.#groups.get(group)
    if (!set) { set = new Set(); this.#groups.set(group, set) }
    set.add(principal)
    await this.#views.applyDelta({
      inserts: { group_member: [[vString(group), vString(principal)]] },
    })
  }

  can(principal, cap, resource) {
    for (const tuple of this.#views.query('can')) {
      const [p, c, r] = tuple
      if (p.value === principal && c.value === cap && (r.value === resource || (r.value.endsWith('/*') && resource.startsWith(r.value.slice(0, -1))))) {
        return true
      }
    }
    return false
  }

  checkFlow(inputLabels, outputLabel) {
    return checkConfidentialityFlow(this.#groups, inputLabels, outputLabel)
  }
}
