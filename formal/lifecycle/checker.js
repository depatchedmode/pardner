/**
 * Explicit-state bounded model checker for guarded-action models.
 *
 * A model supplies an initial state, a list of actions, state invariants and a
 * conditional progress property. The checker enumerates every reachable state
 * (breadth first), checks each invariant on each state, then checks progress
 * under weak fairness of the actions marked `fair`: once the trigger holds, an
 * execution that never reaches the goal is a counterexample unless it is
 * explained by a fair action that was never enabled again. This is the same
 * fairness notion as TLA+ WF_vars(A) for each fair action A.
 *
 * States are plain JSON-serializable objects, compared by content. An action
 * must return new objects and never change the state it was given.
 */

export class StateLimitExceeded extends Error {}

/**
 * Numbers values by content: two values get the same number exactly when they
 * serialize to the same JSON. Each distinct object is kept once, frozen, so a
 * part an action left alone is recognized by identity instead of being
 * serialized again.
 */
function contentNumbers() {
  const numbers = new Map(), byContent = new Map(), kept = [], shapes = []
  const add = value => { numbers.set(value, kept.length); return kept.push(value) - 1 }
  const number = value => {
    const known = numbers.get(value)
    if (known !== undefined) return known
    if (value === null || typeof value !== 'object') return add(value)
    const text = content(value)
    let index = byContent.get(text)
    if (index === undefined) byContent.set(text, index = add(withKeptParts(value)))
    return index
  }
  /** The number of a key list: a model's objects have few, so the first match is found at once. */
  const shapeOf = keys => {
    const index = shapes.findIndex(shape => shape.length === keys.length && shape.every((key, i) => key === keys[i]))
    return index < 0 ? shapes.push(keys) - 1 : index
  }
  /** An object's content as text: its shape (0 for an array), then the number of each value in two characters. */
  const content = value => {
    const keys = Array.isArray(value) ? null : Object.keys(value), codes = [keys ? shapeOf(keys) + 1 : 0]
    for (let i = 0, length = (keys ?? value).length; i < length; i++) {
      const part = number(value[keys ? keys[i] : i])
      codes.push(part >>> 16, part & 0xffff)
    }
    return String.fromCharCode.apply(null, codes)
  }
  /** `value` itself or a copy of it, frozen, holding the kept copy of each object in it. */
  const withKeptParts = value => {
    let result = value
    for (const key of Object.keys(value)) {
      const part = kept[number(value[key])]
      if (part === value[key]) continue
      if (result === value) result = Array.isArray(value) ? [...value] : { ...value }
      result[key] = part
    }
    return Object.freeze(result)
  }
  return { content, withKeptParts }
}

/**
 * A node is one state with its parent, the label that reached it and its
 * outgoing edges; nodes are listed in breadth-first order and refer to each
 * other by index. Invariants are checked as each state is visited so a
 * violation stops exploration early.
 */
export function explore(model, { maxStates = Infinity } = {}) {
  const { content, withKeptParts } = contentNumbers()
  const nodes = [], indexes = new Map()
  const witnesses = Object.fromEntries((model.witnesses ?? []).map(witness => [witness.name, 0]))
  /** The index of `state`, admitting it as a new node first if it is one. */
  const admit = (state, parent, via) => {
    const text = content(state), known = indexes.get(text)
    if (known !== undefined) return known
    if (nodes.length >= maxStates) throw new StateLimitExceeded(`More than ${maxStates} states; tighten the bounds or raise --max-states`)
    indexes.set(text, nodes.length)
    return nodes.push({ state: withKeptParts(state), parent, via, edges: [] }) - 1
  }
  admit(model.initial(), null, null)
  for (let current = 0; current < nodes.length; current++) {
    const { state, edges } = nodes[current]
    for (const invariant of model.invariants) {
      if (!invariant.holds(state)) return { nodes, witnesses, violation: { invariant: invariant.name, at: current } }
    }
    for (const witness of model.witnesses ?? []) if (witness.holds(state)) witnesses[witness.name]++
    for (const action of model.actions) {
      for (const { label, next } of action.apply(state)) {
        const via = label ?? action.name
        edges.push({ action: action.name, label: via, to: admit(next, current, via) })
      }
    }
  }
  return { nodes, witnesses, violation: null }
}

export function trace(graph, target) {
  const steps = []
  for (let cursor = target; cursor !== null; cursor = graph.nodes[cursor].parent) {
    const { via, state } = graph.nodes[cursor]
    steps.unshift({ via, state })
  }
  return steps
}

/** Tarjan's algorithm restricted to the candidate subgraph. */
function stronglyConnectedComponents(graph, candidates) {
  const index = new Map(), low = new Map(), onStack = new Set(), stack = [], components = []
  let counter = 0
  const visit = start => {
    const work = [{ node: start, edge: 0 }]
    index.set(start, counter); low.set(start, counter); counter++
    stack.push(start); onStack.add(start)
    while (work.length) {
      const frame = work[work.length - 1]
      const edges = graph.nodes[frame.node].edges
      if (frame.edge < edges.length) {
        const next = edges[frame.edge++].to
        if (!candidates.has(next)) continue
        if (!index.has(next)) {
          index.set(next, counter); low.set(next, counter); counter++
          stack.push(next); onStack.add(next)
          work.push({ node: next, edge: 0 })
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node), index.get(next)))
        }
      } else {
        work.pop()
        if (work.length) {
          const parent = work[work.length - 1].node
          low.set(parent, Math.min(low.get(parent), low.get(frame.node)))
        }
        if (low.get(frame.node) === index.get(frame.node)) {
          const component = new Set()
          let member
          do { member = stack.pop(); onStack.delete(member); component.add(member) } while (member !== frame.node)
          components.push(component)
        }
      }
    }
  }
  for (const candidate of candidates) if (!index.has(candidate)) visit(candidate)
  return components
}

function cycleWithin(graph, component, start) {
  const previous = new Map([[start, null]])
  const queue = [start]
  while (queue.length) {
    const current = queue.shift()
    for (const edge of graph.nodes[current].edges) {
      if (!component.has(edge.to)) continue
      if (edge.to === start) {
        const steps = [{ via: edge.label, state: graph.nodes[start].state }]
        for (let cursor = current; cursor !== start; cursor = previous.get(cursor).from) {
          steps.unshift({ via: previous.get(cursor).label, state: graph.nodes[cursor].state })
        }
        return steps
      }
      if (!previous.has(edge.to)) { previous.set(edge.to, { from: current, label: edge.label }); queue.push(edge.to) }
    }
  }
  return []
}

export function checkProgress(model, graph) {
  const { trigger, goal, name } = model.progress
  const fairActions = model.actions.filter(action => action.fair).map(action => action.name)
  const candidates = new Set()
  for (const [current, { state }] of graph.nodes.entries()) if (trigger(state) && !goal(state)) candidates.add(current)
  for (const current of candidates) {
    const node = graph.nodes[current]
    const enabled = new Set(node.edges.map(edge => edge.action))
    if (!fairActions.some(action => enabled.has(action))) {
      const unfair = [...enabled]
      return { property: name, kind: 'stutter', trace: trace(graph, current), enabledUnfairActions: unfair }
    }
  }
  for (const component of stronglyConnectedComponents(graph, candidates)) {
    const nontrivial = component.size > 1
      || [...component].some(member => graph.nodes[member].edges.some(edge => edge.to === member))
    if (!nontrivial) continue
    const takenInside = new Set()
    const disabledSomewhere = new Set()
    for (const member of component) {
      const enabled = new Set()
      for (const edge of graph.nodes[member].edges) {
        enabled.add(edge.action)
        if (component.has(edge.to)) takenInside.add(edge.action)
      }
      for (const action of fairActions) if (!enabled.has(action)) disabledSomewhere.add(action)
    }
    const fair = fairActions.every(action => takenInside.has(action) || disabledSomewhere.has(action))
    if (!fair) continue
    const entry = component.values().reduce((first, member) => Math.min(first, member))
    return {
      property: name, kind: 'cycle', trace: trace(graph, entry), cycle: cycleWithin(graph, component, entry),
      componentSize: component.size, fairActionsTaken: [...takenInside].filter(action => fairActions.includes(action)),
    }
  }
  return null
}

export function check(model, options = {}) {
  const started = performance.now()
  const graph = explore(model, options)
  const invariant = graph.violation ? { invariant: graph.violation.invariant, trace: trace(graph, graph.violation.at) } : null
  const progress = invariant ? null : checkProgress(model, graph)
  const edges = graph.nodes.reduce((count, node) => count + node.edges.length, 0)
  return { states: graph.nodes.length, edges, durationMs: Math.round(performance.now() - started), invariant, progress, witnesses: graph.witnesses }
}
