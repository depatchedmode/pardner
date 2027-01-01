# Reliability: proposed contracts for #58–#60, #62 and #63

Proposals from November 4, 2026 for issues that are still open; none is decided or
implemented by this note. #61 is closed. The results first recorded here are in
[Git history](https://github.com/depatchedmode/pardner/blob/f3e30cbdffd7259be8bd3cba4a3a0b455effe84b/docs/PARDNER-RELIABILITY-SEQUENCE.md).

## Sequence and proposed decisions

Co-design [#58](https://github.com/depatchedmode/pardner/issues/58) and
[#60](https://github.com/depatchedmode/pardner/issues/60), implement #58 alongside
[#59](https://github.com/depatchedmode/pardner/issues/59), then integrate #60.
[#62](https://github.com/depatchedmode/pardner/issues/62) consumes those contracts.
[#61](https://github.com/depatchedmode/pardner/issues/61) is independent, but belongs
in the final integrated qualification. Capture comparable
[#63](https://github.com/depatchedmode/pardner/issues/63) baseline now; qualify the
full matrix only after integration. No speculative performance optimization.

These are proposed contracts, not implemented guarantees:

- #58: Actor identifies the person/agent; Location identifies a registered durable
  destination; replica identifies its service storage. Generate/persist Location
  identity independently; permit multiple Locations per replica. Retirement is
  explicit, preserving receipts/history. Proposed history policy: new human
  Locations can inspect historical notifications but do not schedule historical
  agent work. Test this separately from the fixed three-Location fixture.
  Reject qualified addressing until a qualified-address grammar/API exists;
  never reinterpret a targeted request as broadcast. Multi-Location agent Actors
  require an explicitly selected execution Location; notification availability
  cannot authorize multiple harness submissions. Eligibility must be checked
  before claim consumption, not after Actor-only claiming.
- #59: replace unconditional deletion visibility with causal revision alternatives.
  A deletion observing an edit may hide it normally; deletion concurrent with an
  unobserved edit exposes both full revisions and provenance. Resolution names
  the observed revision set, retains history, and restores the original comment
  identity or keeps it deleted. A later third edit reopens incompatible conflict.
  API, CLI and browser must expose and resolve the same alternatives.
- #60: notification intent needs an explicit causal generation and targeted
  revocation. Add/remove before publication may suppress publication; receivers
  must still enforce definite revocation before the last cancellable handoff.
  Remove/re-add creates a new generation. Disputed removal does not revoke all
  alternatives. Retaining resolution preserves eligible intent; do not mint a
  generation on every resolution. Restore after definite removal creates fresh
  intent; restore of a losing disputed deletion must not inherit its tombstone.
  Decide this from observed causal facts, not message arrival order. Persist
  publication, Location receipt, queue and handoff separately. Deterministic
  barriers must stop tests immediately before adapter submission. Conflicted
  context must carry all revisions and require clarification before work.
- #62: replicate identities, generations, definite revocations and Actor read
  facts; explicitly enumerate any durable receipt/handoff evidence available on
  each survivor. Recover from survivor plus newly supplied configuration and
  retained receiver state, without restoring lost hub SQLite. Fence the old
  authority by replacement configuration/credential epoch before delivery;
  clients must reject its claims until explicit reenrollment. Retry unknown
  delivery with the original notification ID. Retained uncertain handoff evidence
  blocks resubmission pending positive/explicit reconciliation. Lost receiver
  evidence may allow repeated work; downstream idempotency is still necessary.
  Expose unfinished work at unavailable Locations and explicit reassignment;
  retirement must not erase it or recreate a lost agent session implicitly.

For #58 use Ryan's three registered Locations, Alice, two independent agent
Actors, one hub and two persisted replicas, including two Locations on one
replica. Run both orders/restart, 20 ineligible-first polls, ten receipt retries,
shared observed-revision read state and unseen concurrent revision. #59 needs
both resolution choices in both orders, full restart and delayed third edit.
#60 needs every issue matrix row with facts recorded at each deterministic
boundary, including busy receiver/restart and old revocation after re-add.
#62 needs current/lagging survivor, retained/lost receiver state, uncertain
handoff, missing acknowledgement and two complete recoveries. Every scenario
uses independent intent accounting, not only equal replica hashes.
