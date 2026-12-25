import { useEffect, useState, useSyncExternalStore } from 'react'

/**
 * Text being typed, held beside the board instead of in the state of a component above it. Only what reads a store
 * through useStored or WithDraft renders when it changes, so a key redraws its form and not the whole board.
 */
export function createDraftStore(initial) {
  let value = initial
  const listeners = new Set()
  return {
    get: () => value,
    /** Takes the next value, or a function of the current one. */
    set(next) {
      const updated = typeof next === 'function' ? next(value) : next
      if (Object.is(updated, value)) return
      value = updated
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** The store's value, or the part `select` takes from it, which must be the same object until that part changes. */
export const useStored = (store, select = value => value) => useSyncExternalStore(store.subscribe, () => select(store.get()))

/** Renders `children(value)` again when the store changes, without rendering the component around it. */
export const WithDraft = ({ store, children }) => children(useStored(store))

const same = value => value
/** For drafts kept under one name but typed per record: a Map here, a plain object (or nothing) in storage. */
export const BY_ID = {
  decode: kept => new Map(Object.entries(kept ?? {})),
  encode: drafts => (drafts.size ? Object.fromEntries(drafts) : null),
}
/** `drafts` with the one of `id` replaced, or removed when `draft` is empty. */
export function putDraft(drafts, id, draft) {
  const next = new Map(drafts)
  if (draft) next.set(id, draft)
  else next.delete(id)
  return next
}

/** A store that starts from the draft kept under `name` and keeps every change to it as the change is made. */
export function useKeptDraft(name, readDraft, saveDraft, { decode, encode } = { decode: same, encode: same }) {
  const [store] = useState(() => createDraftStore(decode(readDraft(name))))
  useEffect(() => {
    const keep = () => saveDraft(name, encode(store.get()))
    keep()
    return store.subscribe(keep)
  }, [name, saveDraft, encode, store])
  return store
}
