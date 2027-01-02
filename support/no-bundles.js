import { clone, getActorId, getHeads } from '@automerge/automerge'
import { changeSigned } from '../lib/signed-board.js'
import { SignedSync } from '../lib/signed-sync.js'

// Test-only, imported for its effect by tests that count or size stored files. A change whose hash starts with a zero
// byte, 1 in 256, closes a bundle: Automerge then saves it together with every change since the last bundle, so a small
// edit is stored as a large file. Here such a change is made again, under a new actor ID, until it gets another hash.

const { addDocument } = SignedSync.prototype
SignedSync.prototype.addDocument = function (handle) {
  addDocument.call(this, handle)
  handle.change = fn => handle.update(doc => {
    for (let options = { actor: getActorId(doc) }; ; options = {}) {
      const changed = changeSigned(clone(doc, options), this.key, fn, this.project)
      if (!getHeads(changed).some(hash => hash.startsWith('00'))) return changed
    }
  })
}
