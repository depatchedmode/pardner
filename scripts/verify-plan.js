#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const names = text => text.trim().split(/\s+/)
const groups = [
  { name: 'open-benchmark', scripts: [], files: ['scripts/bench-open.js', 'scripts/bench-activity.js', 'scripts/bench-work.js'] },
  { name: 'proof-benchmark', scripts: [], files: ['scripts/measure-membership-proofs.js'] },
  {
    name: 'trust-library', scripts: ['test:runtime'],
    files: names('shared/identity.js lib/machine-key.js lib/membership.js support/trust-records.js test/machine-key.test.js test/membership.test.js test/membership-rules.test.js'),
    focused: [{ command: 'node --test test/machine-key.test.js test/membership.test.js test/membership-rules.test.js',
      note: 'Machine keys and order-free signed records, as a library: consent, derived person IDs, no displacement, agents-only authority' }],
  },
  {
    name: 'trust-records', scripts: ['test:runtime', 'test:cli'], qualification: 'Signed genesis, derived project ID and grow-only membership record persistence',
    files: names('lib/record-store.js lib/hub-note.js lib/hub-note-store.js lib/hub-note-publisher.js support/genesis.js support/record-store-process.js support/client-directory.js'),
    focused: [{ command: 'node --test test/client-machine-key.test.js test/record-store.test.js test/trust-genesis-store.test.js test/membership-harvest.test.js',
      note: 'Machine-key refusals, prior-install refusal, genesis and project ID, record admission, harvest, write-back, kill survival, and the membership rules for records synced as history' }],
  },
  {
    name: 'trust-enrollment', scripts: ['test:runtime', 'test:cli', 'test:ui'],
    qualification: 'Invitations, pairing, removal and hub admission derived from signed membership records',
    files: names('lib/enrollment.js support/enrollment.js'),
    focused: [{ command: 'node --test test/enrollment.test.js test/trust-enrollment.test.js',
      note: 'Signed offers, join requests and codes; approval, expiry, single use, the request bound, pairing, roles, removal and re-admission' }],
  },
  {
    name: 'signed-changes', scripts: ['test:runtime', 'test:cli', 'test:ui'],
    qualification: 'Signed changes, the signature document and cache, attribution, and the two-document hub acknowledgement',
    files: names(`lib/attribution.js lib/change-signatures.js lib/signature-cache.js lib/client-review.js lib/change-log.js lib/activity.js lib/activity-index.js shared/activity-group.js lib/operation-writes.js lib/board-history.js
      support/signing-process.js support/unsigned-peer.js support/signed-hub.js support/activity-fixture.js support/change-encoder.js scripts/signing-benchmark.js
      test/signed-changes-ui.test.js test/activity-index.test.js test/activity-members.test.js test/board-reuse.test.js test/attribution-rules.test.js test/change-log.test.js test/activity-property.test.js test/signed-entries.test.js test/cli-activity.test.js
      test/automerge-history-reads.test.js test/change-content.test.js test/entry-failures.test.js test/operation-writes.test.js test/document-keys.test.js test/history-checks.test.js test/multi-replica-property.test.js test/board-top-level.test.js test/board-records.test.js test/normalised-entries.test.js`),
    focused: [{ command: 'node --test test/activity-index.test.js test/activity-members.test.js test/board-reuse.test.js test/change-signatures.test.js test/signed-changes.test.js test/attribution-rules.test.js test/change-log.test.js test/activity-property.test.js test/signed-entries.test.js test/automerge-history-reads.test.js test/change-content.test.js test/entry-failures.test.js test/operation-writes.test.js test/document-keys.test.js test/history-checks.test.js test/multi-replica-property.test.js test/board-top-level.test.js test/board-records.test.js test/normalised-entries.test.js test/signed-changes-ui.test.js',
      note: 'Machine actors, signing only own writes and checking, each Activity entry derived from its own change and read through Automerge as plain data, each operation entry matching its change\'s writes and the board as of its dependencies, honest work on several replicas (offline, concurrent, retried) never flagged, one change failing on its own, every top-level read and every record read contained, keys from the board read only as data, malformed signature documents, concurrent shards, kept candidates and their bounded verification, repairs and fair polling, pending then unattributed under cut, slow and silent links, removed machines, equivocation proofs saved until kept, kill between saves, and the board' }],
  },
  {
    name: 'persistence', scripts: ['test:qualification', 'test:runtime'], qualification: 'Disk persistence and directory ownership',
    files: names(`lib/atomic-file.js lib/durable-repo.js lib/heads.js lib/nodefs-storage-adapter.js lib/storage-key.js lib/storage-lease.js lib/private-state.js lib/stored-chunks.js lib/split-values.js lib/sync-guard.js
      support/persistence-process.js support/open-process.js support/open-memory-process.js support/received-batch-process.js support/soft-due-board.js support/storage-fixtures.js`),
  },
  {
    name: 'transport', scripts: ['test:qualification', 'test:runtime', 'test:cli', 'test:ui'], qualification: 'Offline reopen, authenticated transport, or acknowledgement ordering',
    // Retired paths stay listed (lib/native-peer-client.js, support/replica-credentials.js) so the change removing them is classified.
    files: names(`automerge-sync-server.js lib/local-service.js lib/actor-token.js lib/actor-credentials.js lib/workspace-runtime.js lib/ack-step.js lib/machine-channel.js lib/machine-handshake.js lib/machine-session.js lib/machine-response.js lib/native-network.js
      lib/hub-note-replica.js lib/hub-route.js lib/hub-address.js lib/sync-client.js lib/sync-protocol.js lib/ticket-network-adapter.js lib/validated-websocket-server-adapter.js
      lib/first-download.js lib/first-download-pins.js lib/first-download-receiver.js lib/first-download-session.js lib/first-download-staging.js
      support/resources.js support/workspace-service-process.js support/machines.js support/hub-state-process.js support/concurrent-tests.js lib/native-peer-client.js support/replica-credentials.js`),
  },
  {
    name: 'delivery', scripts: ['test:runtime', 'test:cli'], qualification: 'Durable delivery, leases, or replay',
    files: names('lib/delivery-ledger.js lib/bridge-inbox.js lib/sqlite-transaction.js'),
  },
  {
    name: 'workspace-wait', scripts: ['test:runtime', 'test:cli'],
    files: names('lib/board-version.js lib/workspace-wait.js lib/saved-board.js lib/wait-client.js support/copying-waits.js'),
  },
  {
    name: 'domain', scripts: ['test:runtime', 'test:qualification', 'test:cli'],
    files: names('lib/workspace.js lib/workspace-commands.js lib/workspace-schema.js lib/workspace-values.js lib/operation-identity.js lib/work-read.js lib/board-part.js shared/domain-vocab.js shared/requests.js support/plain-value-assertions.js support/workspace-test.js support/work-oracle.js'),
  },
  {
    name: 'cli', scripts: ['test:cli'],
    files: names('bin/pardner.js lib/cli.js lib/cli-options.js lib/cli-errors.js lib/cli-trace.js lib/mention-reach.js lib/agent-trace.js lib/github-remote.js lib/local-connection.js support/cli-resources.js support/blocked-network.js'),
  },
  {
    name: 'loopback', scripts: ['test:runtime'], files: ['lib/loopback.js'],
    focused: [{ command: 'node --test test/loopback.test.js', note: 'Loopback peer, listener, host and origin checks for local administration' }],
  },
  {
    name: 'bridge', scripts: ['test:runtime', 'test:cli'],
    files: names(`lib/agent-bridge.js lib/codex-bridge-adapter.js lib/local-endpoint.js lib/bridge-paths.js lib/bridge-retirement.js
      scripts/bridge-approval-rehearsal.js scripts/bridge-codex-smoke.js scripts/bridge-real-rehearsal.js
      scripts/bridge-three-agent-rehearsal.js support/bridge-rehearsal.js support/bridge-completion-rehearsal.js
      support/coordinator-process.js support/three-agent-coordinator.js support/three-agent-review.js`),
  },
  {
    name: 'acceptance-harness', scripts: ['test:qualification', 'test:runtime', 'test:cli', 'test:ui'],
    qualification: 'Acceptance measurement or regression gate changed',
    files: names(`scripts/acceptance.js support/acceptance/runner.js scripts/verify.js support/acceptance/agent-process.js
      support/acceptance/agent-worker.js support/acceptance/candidate.js support/acceptance/client-process.js support/acceptance/expected-operations.js
      support/acceptance/network-gate.js test/acceptance-components.test.js`),
  },
  {
    name: 'operator-harness', scripts: ['test:runtime', 'test:cli'],
    // The native-peer tools and the remote rehearsal are retired with the hand-run roles; they stay listed for that change.
    files: names(`scripts/remote/install-node.sh scripts/remote/provision.sh scripts/native-peer-smoke.js scripts/stress-native-peer.js
      scripts/remote/rehearse.py scripts/remote/verify-agent.py`),
  },
  {
    name: 'verification-tooling', scripts: ['test:verification'],
    files: names(`scripts/verify-plan.js scripts/verify-sanitize.js scripts/verify-smoke.js scripts/verify-watchdog.js
      test/verify-plan.test.js test/verify-sanitize.test.js test/verify-watchdog.test.js`),
  },
  {
    name: 't3-execution', scripts: [], files: names('lib/t3-execution.js lib/t3-mcp-client.js'),
    focused: [{ command: 'node --test test/t3-execution.test.js', note: 'Also discovered by npm run verify' }],
  },
  { name: 'cursor-cloud', scripts: ['test:runtime', 'test:ui'], files: names('lib/cursor-cloud-client.js lib/cursor-cloud-execution.js support/fake-cursor-cloud.js'),
    focused: [{ command: 'node --test test/cursor-cloud.test.js', note: 'Deterministic official API fixtures; no live Cloud runs' }] },
  { name: 'reliability-tooling', scripts: ['test:runtime'], files: names('support/reliability/baseline.mjs support/reliability/collision-example.mjs support/reliability/compatibility.mjs support/reliability/locked.py support/reliability/profiles.json') },
  { name: 'control-pane', scripts: ['test:runtime', 'test:ui'], files: names('lib/control-pane.js support/fake-t3-server.js') },
  {
    name: 'client-presence', scripts: ['test:runtime'], files: ['lib/client-presence.js'],
    focused: [{ command: 'node --test test/client-presence.test.js', note: 'Ephemeral session ownership, expiry, replay and cross-device Actor aggregation, and the check of a report’s tasks through a real client; browser behavior needs a separate exercise' }],
  },
  {
    name: 'client-onboarding', scripts: ['test:qualification', 'test:runtime', 'test:cli', 'test:ui'],
    qualification: 'Private client persistence, authenticated admission and resumable project enrollment',
    files: names(`shared/harness.js lib/client-identity.js lib/client-registry.js lib/client-runtime.js lib/client-runtime-child.js
      lib/client-auth.js lib/client-invites.js lib/client-people.js lib/client-projects.js lib/client-proxy.js lib/client-service.js lib/client-cli.js lib/client-autostart.js`),
    focused: [{ command: 'node --test test/client-registry.test.js test/client-onboarding.test.js test/client-cli.test.js test/client-recovery.test.js test/client-shutdown.test.js test/client-control.test.js test/onboarding-flow.test.js test/client-local-admission.test.js test/trust-people.test.js test/client-presence.test.js',
      note: 'Real client enrollment, authority boundaries, CLI privacy, cold restoration, revocation, offline restart, project isolation, the People view, leaving and the removed state, and the check of a presence report’s tasks' }],
  },
  {
    name: 'client-share', scripts: ['test:runtime', 'test:ui'],
    qualification: 'The route other machines reach a hosted project by, and what that route admits',
    files: names('lib/client-share.js lib/tailcat.js support/fake-tunnel.js support/ports.js'),
    focused: [{ command: 'node --test test/client-share.test.js', note: 'The sharing switch, the shared listener’s route filter, joining and syncing through a stand-in tunnel, restart and stale-forward replacement; the real tailcat route needs a separate two-client exercise' }],
  },
  {
    name: 'onboarding-invitation', scripts: ['test:cli', 'test:ui'], files: ['lib/onboarding-invitation.js'],
    qualification: 'Enrollment data parsing and the recipient setup entry point',
    focused: [{ command: 'node --test test/onboarding-invitation.test.js', note: 'Raw and prompted versioned invitation parsing; real redemption is exercised separately' }],
  },
  {
    name: 't3-qualification-harness', scripts: [], files: names('scripts/t3-qualification.js support/t3-fake-codex.mjs'),
    focused: [{ command: 'npm run test:t3-qualification', note: 'Requires the pinned T3 app; see docs/PARDNER-T3-QUALIFICATION.md' }],
  },
  {
    name: 'selfhost79-proof', scripts: ['test:runtime'],
    files: names('scripts/selfhost79.py scripts/selfhost79-cloud.js support/selfhost79/checker.py support/selfhost79/probe.mjs support/selfhost79/fixture.json'),
    focused: [{ command: 'node --test test/selfhost79.test.js test/selfhost79-cloud.test.js', note: 'Offline artifact proof only; live attempts remain owner-gated' }],
  },
  // Which typed @names match no Actor, read by the composer and by the CLI after a save.
  { name: 'mention-names', scripts: ['test:cli', 'test:ui'], files: ['shared/mentions.js'],
    focused: [{ command: 'node --test test/ui-mentions.test.js test/mention-reach.test.js', note: 'The composer hint and the CLI warnings' }] },
  // Browser fixtures: the local client with one or more people's replicas behind the workspace UI.
  { name: 'ui-fixtures', scripts: ['test:ui'], files: names('support/client-workspace.js test/event-copy.test.js') },
  { name: 'control-runtime', scripts: ['test:control-runtime'], files: names('scripts/control-runtime.py test/control_runtime_test.py') },
  // Pins what the pinned Automerge does with a change writing the key __proto__ (#229).
  {
    name: 'automerge-proto-key', scripts: ['test:runtime'], files: names('support/proto-key-process.js test/automerge-proto-key.test.js'),
    focused: [{ command: 'node --test test/automerge-proto-key.test.js', note: 'A change writing __proto__ into a board map: the PanicError, its neighbours, and a replica receiving it over sync' }],
  },
  {
    name: 'lifecycle-model', scripts: ['test:runtime'],
    files: names('formal/lifecycle/checker.js formal/lifecycle/model.js formal/lifecycle/check.js formal/lifecycle/mutations.js formal/lifecycle/mapping.json'),
    focused: [{ command: 'npm run verify:model', note: 'Bounded model check with source/model drift detection; see docs/PARDNER-LIFECYCLE-MODEL.md' }],
  },
  {
    name: 'checkout-setup', scripts: [],
    files: ['scripts/setup.js', 'test/setup.test.js'],
    focused: [{ command: 'node --test test/setup.test.js', note: 'Node pin check before install, both packages, the UI build, and the checkout link that puts pardner on PATH' }],
  },
]
const manifests = ['package.json', 'package-lock.json', 'ui-prototype/package.json', 'ui-prototype/package-lock.json']
const scriptOrder = ['test:verification', 'test:qualification', 'test:runtime', 'test:cli', 'test:ui', 'test:control-runtime']

export function classifyPath(path) {
  const group = groups.find(group => group.files.includes(path))
  if (group) return group
  if (manifests.includes(path)) return { name: 'dependencies', scripts: scriptOrder.filter(script => script !== 'test:verification') }
  if (path === '.node-version') return { name: 'node', scripts: scriptOrder, qualification: 'Pinned Node runtime changed' }
  if (/^ui-prototype\/(src\/|public\/)/.test(path) || ['ui-prototype/index.html', 'ui-prototype/vite.config.js'].includes(path)) {
    return { name: 'ui', scripts: ['test:ui'] }
  }
  if (/^test\/[^/]+\.test\.js$/.test(path)) {
    // Browser conflict suites need the UI build and already run from test:ui. Match them before the qualification names.
    if (/pardner-(ui|control-ui)|client-onboarding-ui|browser-connection|\/ui-(?:record-)?conflicts\.test\.js$/.test(path)) return { name: 'ui-test', scripts: ['test:ui'] }
    if (/storage|conflict|ticket/.test(path)) return { name: 'qualification-test', scripts: ['test:qualification'], qualification: 'Persistence or conflict regression evidence changed' }
    if (/pardner-cli|pardner-brand/.test(path)) return { name: 'cli-test', scripts: ['test:cli'] }
    return { name: 'regression-test', scripts: ['test:runtime'] }
  }
  if (['README.md', 'PRODUCT.md', 'AGENTS.md', 'CLAUDE.md', 'LICENSE', '.claude/skills'].includes(path)
    || /^(docs|skills|\.agents)\/.*\.md$/.test(path) || /^docs\/evidence\/.*\.json$/.test(path)) return { name: 'guidance', scripts: [] }
  if (['.gitignore', 'ui-prototype/.gitignore'].includes(path)) return { name: 'repository-config', scripts: [] }
  return null
}

const protectedPackage = name => name.startsWith('@automerge/') || ['ws', 'playwright', 'playwright-core'].includes(name)
function foundations(document, lockfile) {
  const entries = {}
  if (!document) return entries
  if (lockfile) {
    if (!document.packages) throw new Error('Expected a package-lock with a packages map; classify this lockfile format before proceeding')
    for (const [path, value] of Object.entries(document.packages)) {
      const name = path.split('node_modules/').at(-1)
      if (protectedPackage(name)) entries[path] = value
    }
    entries.node = document.packages['']?.engines?.node ?? null
  } else {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions']) {
      for (const [name, value] of Object.entries(document[section] ?? {})) {
        if (protectedPackage(name) || ['overrides', 'resolutions'].includes(section)) entries[`${section}:${name}`] = value
      }
    }
    entries.node = document.engines?.node ?? null
  }
  return entries
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}
const equal = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))

const gateScripts = ['test', 'verify', 'test:acceptance', 'test:qualification', 'test:runtime', 'test:cli', 'test:ui', 'ui:build']
const regressionScripts = new Set(['test:qualification', 'test:runtime', 'test:cli', 'test:ui'])
export const testFile = /^test\/[^\s'"`$;&|<>]+\.test\.js$/

// Compare each version's gate commands with the merge base. Only a regression command whose
// tokens are unchanged apart from inserted test files is additive; anything else is a change.
export function gateScriptChanges(versions, scripts = gateScripts) {
  const changes = []
  for (const script of scripts.flatMap(name => [`pre${name}`, name, `post${name}`])) {
    const commands = versions.map(document => document?.scripts?.[script] ?? null)
    const added = new Set()
    let changed = false
    for (const command of commands.slice(1)) {
      if (command === commands[0]) continue
      const extra = additiveTestFiles(commands[0], command)
      if (!regressionScripts.has(script) || !extra) changed = true
      else for (const file of extra) added.add(file)
    }
    if (changed) changes.push({ kind: 'changed', script })
    else if (added.size) changes.push({ kind: 'additive', script, added: [...added].sort() })
  }
  return changes
}

function additiveTestFiles(before, after) {
  if (typeof before !== 'string' || typeof after !== 'string') return null
  const old = before.trim().split(/\s+/), next = after.trim().split(/\s+/)
  const testIndex = old.indexOf('--test')
  if (testIndex < 1 || old[testIndex - 1] !== 'node' || (testIndex > 1 && old[testIndex - 2] !== '&&')) return null
  const firstFile = testIndex + 1
  if (!old.slice(firstFile).length || !old.slice(firstFile).every(token => testFile.test(token))) return null
  if (!equal(old.slice(0, firstFile), next.slice(0, firstFile))) return null
  if (new Set(next.slice(firstFile)).size !== next.length - firstFile) return null
  const added = []
  let index = firstFile
  for (const token of next.slice(firstFile)) {
    if (index < old.length && token === old[index]) index++
    else if (testFile.test(token) && !old.includes(token)) added.push(token)
    else return null
  }
  return index === old.length && added.length ? added : null
}

// Installed dependency directories that a verification checkout may reuse through a symlink to a
// matching install. Git ignores only real directories at these paths, so a link shows up as an
// untracked path; it is recorded as environment, not as part of the change.
export const dependencyLinkPaths = ['node_modules', 'ui-prototype/node_modules']
const qualificationCommand = 'npm run test:acceptance -- --repeat 20 --seed 1'

export function planForFiles(files, { base = null, head = null, repository = null, tooling = null, overlays = [], origins = null, warnings = [], manifestVersions = {}, dependencyLinks = [] } = {}) {
  files = [...new Set(files)].sort()
  const linked = new Set(dependencyLinks.map(link => link.path))
  const classify = path => linked.has(path) ? { name: 'dependency-link', scripts: [] } : classifyPath(path)
  const selected = new Set(), focused = new Map(), triggers = [], reviewRequired = [], unclassified = []
  for (const path of files) {
    const group = classify(path)
    if (!group) unclassified.push(path)
    for (const script of group?.scripts ?? []) selected.add(script)
    for (const check of group?.focused ?? []) focused.set(check.command, check)
    if (group?.qualification) triggers.push({ kind: group.name.includes('harness') ? 'harness' : 'path', path, reason: group.qualification })
    if (path === 'docs/PARDNER-GOAL-AUDIT.md') triggers.push({ kind: 'claim', path, reason: 'Goal audit update requires current qualification evidence' })
    if (!manifests.includes(path)) continue
    const versions = manifestVersions[path]
    if (!versions) {
      triggers.push({ kind: 'dependency', path, reason: 'Dependency contents unavailable; qualification cannot be ruled out' })
      continue
    }
    const foundationsByVersion = versions.map(document => foundations(document, path.endsWith('lock.json')))
    if (foundationsByVersion.some(value => !equal(value, foundationsByVersion[0]))) {
      triggers.push({ kind: 'dependency', path, reason: 'Node, Automerge, WebSocket, browser tooling, or dependency overrides changed' })
    }
    if (path === 'package.json' || path === 'ui-prototype/package.json') {
      const changes = gateScriptChanges(versions, path === 'package.json' ? gateScripts : ['build'])
      if (changes.some(change => change.kind === 'changed')) {
        triggers.push({ kind: 'harness', path, reason: 'A regression, build, or acceptance command changed' })
      } else {
        for (const change of changes) reviewRequired.push({ kind: 'additive-test-inclusion', path, script: change.script, added: change.added,
          reason: 'Test files were only added to an otherwise unchanged regression command; record a semantic review of what the new tests measure' })
      }
    }
  }
  // Without declared overlays every change belongs to the subject under verification. With overlays the
  // subject is its committed diff; a path explained by neither is reported rather than assumed.
  const origin = path => linked.has(path) ? ['environment'] : origins?.[path] ?? ['subject']
  for (const entry of [...triggers, ...reviewRequired]) entry.origin = origin(entry.path)
  const attributed = Object.fromEntries(files.map(path => [path, origin(path)]))
  const unattributed = files.filter(path => attributed[path].includes('unattributed'))
  if (unattributed.length) warnings = [...warnings, { kind: 'unattributed-paths', paths: unattributed, reason: 'Changed paths belong to neither the subject commits nor a declared overlay. Declare their source (another --overlay, local repair, or environment) before interpreting attribution.' }]
  const changed = files.filter(path => !linked.has(path))
  const scripts = scriptOrder.filter(script => selected.has(script))
  return {
    schemaVersion: 3, repository, tooling, base, head, overlays, files, warnings,
    origins: attributed,
    unattributed,
    environment: { dependencyLinks },
    scripts,
    focusedCommands: [...focused.values()],
    verify: changed.some(path => classifyPath(path)?.name !== 'guidance'),
    qualification: { required: triggers.length > 0, triggers, reviewRequired },
    tiers: {
      routine: { scripts, focusedCommands: [...focused.keys()], verify: 'npm run verify', note: '`test:qualification` is a focused regression suite that belongs to routine verification; it is not the deliberate qualification tier. `npm run verify` runs every test in `scripts` and every `node --test` command here, so do not run both on the same code.' },
      deliberate: { command: qualificationCommand, required: triggers.length > 0, note: 'Run only when qualification is explicitly requested; a trigger records the obligation, it does not run the gate.' },
    },
    semanticReview: changed,
    unclassified,
    guidanceOnly: changed.length > 0 && changed.every(path => classifyPath(path)?.name === 'guidance'),
  }
}

const gitIn = cwd => args => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })

export function createPlan({ cwd = process.cwd(), base = 'origin/main', overlays = [] } = {}) {
  cwd = gitIn(resolve(cwd))(['rev-parse', '--show-toplevel']).trim()
  const git = gitIn(cwd)
  const list = args => git(args).split('\0').filter(Boolean)
  const rev = spec => git(['rev-parse', '--verify', '--end-of-options', `${spec}^{commit}`]).trim()
  const isAncestor = (ancestor, descendant) => { try { git(['merge-base', '--is-ancestor', ancestor, descendant]); return true } catch { return false } }
  const repository = { root: cwd, gitDir: resolve(cwd, git(['rev-parse', '--git-dir']).trim()) }
  let tooling = null
  try {
    const toolingRoot = gitIn(root)(['rev-parse', '--show-toplevel']).trim()
    tooling = { root: toolingRoot, head: gitIn(toolingRoot)(['rev-parse', 'HEAD']).trim(), sameCheckout: toolingRoot === cwd }
  } catch { tooling = { root, head: null, sameCheckout: false } }
  const head = git(['rev-parse', '--verify', 'HEAD']).trim()
  const parents = git(['rev-list', '--parents', '-n', '1', head]).trim().split(/\s+/).slice(1)
  const warnings = parents.length > 1 ? [{ kind: 'merge-head', reason: 'HEAD is a merge commit. Confirm the subject identity; apply tooling as a staged patch instead of merging it.' }] : []
  const commit = rev(base)
  const mergeBase = git(['merge-base', commit, head]).trim()
  const conflicts = list(['diff', '--name-only', '--diff-filter=U', '-z'])
  if (conflicts.length) throw new Error(`Resolve merge conflicts before planning: ${conflicts.join(', ')}`)
  const subjectCommitted = list(['diff', '--name-only', '--no-renames', '-z', mergeBase, head, '--'])
  const untracked = list(['ls-files', '--others', '--exclude-standard', '-z'])
  const files = [...new Set([
    ...subjectCommitted,
    ...list(['diff', '--name-only', '--no-renames', '-z', '--cached', head, '--']),
    ...list(['diff', '--name-only', '--no-renames', '-z', '--']),
    ...untracked,
  ])]
  function readRevision(revision, path) {
    const listed = revision === ':' ? list(['ls-files', '-z', '--', path]) : list(['ls-tree', '--name-only', '-z', revision, '--', path])
    if (!listed.length) return null
    return JSON.parse(git(['show', revision === ':' ? `:${path}` : `${revision}:${path}`]))
  }
  const manifestVersions = {}
  for (const path of files.filter(path => manifests.includes(path))) {
    let working
    try { working = JSON.parse(readFileSync(resolve(cwd, path), 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error; working = null }
    manifestVersions[path] = [readRevision(mergeBase, path), readRevision(head, path), readRevision(':', path), working]
  }
  // Only an untracked symlink at a known dependency path is a dependency link; anything else stays a changed path.
  const dependencyLinks = []
  for (const path of untracked.filter(path => dependencyLinkPaths.includes(path))) {
    const absolute = resolve(cwd, path)
    if (!lstatSync(absolute).isSymbolicLink()) continue
    const target = readlinkSync(absolute)
    dependencyLinks.push({ path, target, resolved: resolve(cwd, path, '..', target) })
  }
  // Each overlay (for example verification tooling under trial, or a declared repair) is applied to the
  // subject checkout as uncommitted changes. Its paths stay in the plan; origins attribute them.
  const described = overlays.map(spec => {
    const separator = spec.indexOf('..')
    const [baseSpec, refSpec] = separator >= 0 ? [spec.slice(0, separator), spec.slice(separator + 2)] : [null, spec]
    if (!refSpec || baseSpec === '') throw new Error(`Overlay "${spec}" must be REF or BASE..REF`)
    const overlayCommit = rev(refSpec)
    const overlayBase = baseSpec ? rev(baseSpec) : git(['merge-base', commit, overlayCommit]).trim()
    const overlayFiles = list(['diff', '--name-only', '--no-renames', '-z', overlayBase, overlayCommit, '--']).sort()
    const includesSubject = overlayCommit !== head && isAncestor(head, overlayCommit)
    if (includesSubject && !isAncestor(head, overlayBase)) {
      warnings.push({ kind: 'overlay-includes-subject', overlay: refSpec, reason: `Overlay ${refSpec} descends from the subject HEAD but its base ${overlayBase.slice(0, 12)} predates it, so base..overlay repeats subject content. Declare it as HEAD..${refSpec} to attribute only its own changes, and record that the omitted content equals the subject.` })
    }
    return { ref: refSpec, commit: overlayCommit, base: { ref: baseSpec ?? `merge-base(${base}, ${refSpec})`, commit: overlayBase }, files: overlayFiles,
      missing: overlayFiles.filter(path => !files.includes(path)), divergent: [], includesSubject }
  })
  let origins = null
  if (described.length) {
    const committed = new Set(subjectCommitted)
    const candidates = [...new Set(described.flatMap(overlay => overlay.files))]
    const differs = new Set(differingFromCommit(cwd, head, candidates))
    for (const overlay of described) {
      const changedSince = new Set(differingFromCommit(cwd, overlay.commit, overlay.files))
      overlay.divergent = overlay.files.filter(path => files.includes(path) && changedSince.has(path))
    }
    origins = Object.fromEntries(files.map(path => {
      const sources = []
      if (committed.has(path)) sources.push('subject')
      for (const overlay of described) if (overlay.files.includes(path) && differs.has(path)) sources.push(`overlay:${overlay.ref}`)
      return [path, sources.length ? sources : ['unattributed']]
    }))
  }
  return planForFiles(files, { base: { ref: base, commit, mergeBase }, head, repository, tooling, overlays: described, origins, warnings, manifestVersions, dependencyLinks })
}

// Paths whose working-tree state (including untracked files and symlinks) differs from commit,
// computed through a temporary index so the user's index is never modified.
function differingFromCommit(cwd, commit, paths) {
  if (!paths.length) return []
  const directory = mkdtempSync(join(tmpdir(), 'pardner-verify-plan-index-'))
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index') }
    const run = args => execFileSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
    run(['read-tree', 'HEAD'])
    run(['add', '-A', '--', '.'])
    return run(['diff', '--cached', '--name-only', '--no-renames', '-z', commit, '--', ...paths]).split('\0').filter(Boolean)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export function parseArguments(args) {
  const options = { overlays: [] }
  const usage = 'Usage: node scripts/verify-plan.js [--base REF] [--cwd CHECKOUT] [--overlay REF | --overlay BASE..REF]...'
  for (let index = 0; index < args.length; index += 2) {
    const [name, value] = [args[index], args[index + 1]]
    if (!['--base', '--cwd', '--overlay'].includes(name) || value === undefined) throw new Error(usage)
    if (name === '--overlay') { options.overlays.push(value); continue }
    if (name.slice(2) in options) throw new Error(usage)
    options[name.slice(2)] = value
  }
  return { base: options.base, cwd: options.cwd, overlays: options.overlays }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { base, cwd, overlays } = parseArguments(process.argv.slice(2))
    process.stdout.write(`${JSON.stringify(createPlan({ base, cwd: cwd ?? process.cwd(), overlays }), null, 2)}\n`)
  } catch (error) {
    console.error(`Cannot plan verification: ${error.message}`)
    process.exitCode = 1
  }
}
