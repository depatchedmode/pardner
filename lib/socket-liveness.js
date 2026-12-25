/**
 * Telling a slow connection from a dead one. A WebSocket carries a ping or its answer only between two frames, so while
 * one long message is on its way neither gets through. On a slow link that takes longer than any limit on an answer.
 * These helpers let the bytes themselves show that the other end is there.
 */

/** A long message goes out in pieces of this size: one second each at 128 kbit/s. */
const PIECE_BYTES = 16 * 1024
/** A machine that is receiving says so this often: at least twice between two of the hub's five-second pings. */
const RECEIVING_MS = 2000

/** Keeps in `socket.heardAt` when bytes last arrived on `wire`, the TCP connection under the WebSocket `socket`. */
export function noteArrivals(socket, wire) {
  socket.heardAt = performance.now()
  wire.on('data', () => { socket.heardAt = performance.now() })
}

/**
 * Pongs while bytes arrive, asked or not. The hub's ping waits behind the message this machine is receiving, so a hub
 * that goes by answers alone would take the machine for dead.
 */
export function answerWhileReceiving(socket, wire) {
  let answeredAt = -Infinity
  wire.on('data', () => {
    if (performance.now() - answeredAt < RECEIVING_MS) return
    answeredAt = performance.now()
    socket.pong()
  })
}

/** Sends one binary message in pieces, with whatever `between` sends (a ping or a pong) after each piece but the last. */
export function sendInPieces(socket, data, between) {
  let start = 0
  for (; data.length - start > PIECE_BYTES; start += PIECE_BYTES) {
    socket.send(data.subarray(start, start + PIECE_BYTES), { binary: true, fin: false })
    between()
  }
  socket.send(data.subarray(start), { binary: true })
}
