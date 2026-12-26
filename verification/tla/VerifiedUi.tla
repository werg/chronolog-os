---- MODULE VerifiedUi ----
\* packages/wasm-os/src/verifiable-ui.ts
\* Bounded safety model of Verified On-Log UI Builds & Publications
\* (`chronolog-verified-ui-build/v1`). A candidate UI build advances from
\* `draft` -> `audited` (strict CSP, CAS/SRI asset integrity, and trusted
\* `envRoot` checks) -> `attested` (ML-DSA-65 builder quorum, hardware TEE
\* quote, or ZK receipt assurance, plus optional reducer property verdict
\* `passed-bounded` vs `refuted` and live double-entry ledger anchor check)
\* -> `activated` (live on `$publications`) or `rejected`. A live
\* `RevokeOrTamper` event may corrupt CAS assets, revoke `envRoot` or builder
\* assurance, or invalidate the ledger anchor at any time before activation,
\* preventing the candidate build from ever activating.
VARIABLES phase, hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
          assuranceTier, propertyVerdict, ledgerAnchorValid, revoked
vars == <<phase, hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
          assuranceTier, propertyVerdict, ledgerAnchorValid, revoked>>

assuranceMet == assuranceTier # "unverified"
propertyPassed == propertyVerdict = "passed-bounded"
propertyRefuted == propertyVerdict = "refuted"

Init ==
  /\ phase = "draft"
  /\ hasReducer \in BOOLEAN
  /\ hasLedgerAnchor \in BOOLEAN
  /\ cspOk = FALSE
  /\ filesMatchCas = FALSE
  /\ envTrusted = FALSE
  /\ assuranceTier = "unverified"
  /\ propertyVerdict = "none"
  /\ ledgerAnchorValid = FALSE
  /\ revoked = FALSE

AuditPass ==
  /\ phase = "draft" /\ ~revoked
  /\ cspOk' = TRUE
  /\ filesMatchCas' = TRUE
  /\ envTrusted' = TRUE
  /\ phase' = "audited"
  /\ UNCHANGED <<hasReducer, hasLedgerAnchor, assuranceTier, propertyVerdict,
                 ledgerAnchorValid, revoked>>

AuditFail ==
  /\ phase = "draft" /\ ~revoked
  /\ \E c, f, e \in BOOLEAN :
       /\ ~(c /\ f /\ e)
       /\ cspOk' = c
       /\ filesMatchCas' = f
       /\ envTrusted' = e
  /\ phase' = "rejected"
  /\ UNCHANGED <<hasReducer, hasLedgerAnchor, assuranceTier, propertyVerdict,
                 ledgerAnchorValid, revoked>>

AttestBuild ==
  /\ phase = "audited" /\ ~revoked
  /\ cspOk /\ filesMatchCas /\ envTrusted
  /\ assuranceTier' \in {"build-quorum", "tee-attested", "zk-proven"}
  /\ phase' = "attested"
  /\ UNCHANGED <<hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
                 propertyVerdict, ledgerAnchorValid, revoked>>

AttestFail ==
  /\ phase = "audited" /\ ~revoked
  /\ phase' = "rejected"
  /\ UNCHANGED <<hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
                 assuranceTier, propertyVerdict, ledgerAnchorValid, revoked>>

PropertyCheckPass ==
  /\ phase \in {"audited", "attested"} /\ ~revoked
  /\ hasReducer /\ propertyVerdict = "none"
  /\ propertyVerdict' = "passed-bounded"
  /\ UNCHANGED <<phase, hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
                 assuranceTier, ledgerAnchorValid, revoked>>

PropertyCheckRefute ==
  /\ phase \in {"audited", "attested"} /\ ~revoked
  /\ propertyVerdict = "none"
  /\ propertyVerdict' = "refuted"
  /\ UNCHANGED <<phase, hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
                 assuranceTier, ledgerAnchorValid, revoked>>

RejectRefuted ==
  /\ phase \in {"audited", "attested"}
  /\ propertyRefuted
  /\ phase' = "rejected"
  /\ UNCHANGED <<hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
                 assuranceTier, propertyVerdict, ledgerAnchorValid, revoked>>

VerifyLedgerAnchor ==
  /\ phase \in {"audited", "attested"} /\ ~revoked
  /\ hasLedgerAnchor /\ ~ledgerAnchorValid
  /\ ledgerAnchorValid' = TRUE
  /\ UNCHANGED <<phase, hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
                 assuranceTier, propertyVerdict, revoked>>

FailLedgerAnchor ==
  /\ phase \in {"audited", "attested"} /\ ~revoked
  /\ hasLedgerAnchor /\ ~ledgerAnchorValid
  /\ phase' = "rejected"
  /\ UNCHANGED <<hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
                 assuranceTier, propertyVerdict, ledgerAnchorValid, revoked>>

RevokeOrTamper ==
  /\ phase \in {"draft", "audited", "attested"} /\ ~revoked
  /\ revoked' = TRUE
  /\ \E mode \in {"tamper-cas", "revoke-env", "revoke-assurance", "invalidate-ledger"} :
       /\ filesMatchCas' = IF mode = "tamper-cas" THEN FALSE ELSE filesMatchCas
       /\ envTrusted' = IF mode = "revoke-env" THEN FALSE ELSE envTrusted
       /\ assuranceTier' = IF mode = "revoke-assurance" THEN "unverified" ELSE assuranceTier
       /\ ledgerAnchorValid' = IF mode = "invalidate-ledger" THEN FALSE ELSE ledgerAnchorValid
  /\ UNCHANGED <<phase, hasReducer, hasLedgerAnchor, cspOk, propertyVerdict>>

RejectRevoked ==
  /\ phase \in {"draft", "audited", "attested"}
  /\ revoked
  /\ phase' = "rejected"
  /\ UNCHANGED <<hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
                 assuranceTier, propertyVerdict, ledgerAnchorValid, revoked>>

Activate ==
  /\ phase = "attested" /\ ~revoked
  /\ cspOk /\ filesMatchCas /\ envTrusted
  /\ assuranceMet
  /\ ~propertyRefuted
  /\ (~hasReducer \/ propertyPassed)
  /\ (~hasLedgerAnchor \/ ledgerAnchorValid)
  /\ phase' = "activated"
  /\ UNCHANGED <<hasReducer, hasLedgerAnchor, cspOk, filesMatchCas, envTrusted,
                 assuranceTier, propertyVerdict, ledgerAnchorValid, revoked>>

Done ==
  /\ phase \in {"activated", "rejected"}
  /\ UNCHANGED vars

Next ==
  \/ AuditPass
  \/ AuditFail
  \/ AttestBuild
  \/ AttestFail
  \/ PropertyCheckPass
  \/ PropertyCheckRefute
  \/ RejectRefuted
  \/ VerifyLedgerAnchor
  \/ FailLedgerAnchor
  \/ RevokeOrTamper
  \/ RejectRevoked
  \/ Activate
  \/ Done

TypeOK ==
  /\ phase \in {"draft", "audited", "attested", "activated", "rejected"}
  /\ hasReducer \in BOOLEAN
  /\ hasLedgerAnchor \in BOOLEAN
  /\ cspOk \in BOOLEAN
  /\ filesMatchCas \in BOOLEAN
  /\ envTrusted \in BOOLEAN
  /\ assuranceTier \in {"unverified", "build-quorum", "tee-attested", "zk-proven"}
  /\ propertyVerdict \in {"none", "passed-bounded", "refuted"}
  /\ ledgerAnchorValid \in BOOLEAN
  /\ revoked \in BOOLEAN

ActivatedRequiresCspAndIntegrity ==
  phase = "activated" => (cspOk /\ filesMatchCas /\ envTrusted)

ActivatedRequiresAssuranceAndProperty ==
  phase = "activated" =>
    (assuranceMet /\ (~hasReducer \/ propertyPassed) /\ (~hasLedgerAnchor \/ ledgerAnchorValid))

RefutedNeverActivates ==
  propertyRefuted => phase # "activated"

RevokedNeverActivates ==
  revoked => phase # "activated"
====
