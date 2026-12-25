import { randomInt } from 'node:crypto'

/** Test-only: listens on a free loopback port chosen at random from `low` up to, not including, `high`, and returns it. */
export async function listenBetween(server, low, high) {
  for (;;) {
    const port = randomInt(low, high)
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve() })
      })
      return port
    } catch (error) { if (error.code !== 'EADDRINUSE') throw error }
  }
}
