import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { promisify } from 'node:util'
import { isLoopback } from './loopback.js'
import { requireValue } from './workspace-schema.js'

// Conservatively exclude special-use blocks, including shared, transition,
// documentation, link-local, multicast and non-unicast addresses.
const excluded = new BlockList()
for (const [base, length] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) excluded.addSubnet(base, length)
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
for (const [base, length] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  excluded.addSubnet(base, length, 'ipv6')
}

export function publicAddress(ip) {
  if (isIP(ip) === 4) return !excluded.check(ip)
  return isIP(ip) === 6 && !ip.includes('%') && globalV6.check(ip, 'ipv6') && !excluded.check(ip, 'ipv6')
}

export function manualOrigin(value) {
  const url = typeof value === 'string' && value.length <= 300 && URL.canParse(value) && new URL(value)
  requireValue(url && (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname)))
    && (value === url.origin || value === url.origin + '/'), 'Use an HTTPS origin without credentials, path, query or fragment (HTTP only on loopback)')
  return url.origin
}

export function automaticHost(origin, tailnetId) {
  const url = new URL(origin)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  requireValue(url.protocol === 'https:' && origin === url.origin, 'Automatic moves require an HTTPS origin')
  if (tailnetId !== undefined) {
    requireValue(typeof tailnetId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(tailnetId)
      && /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host), 'Use a stable tailnet ID and the device’s full MagicDNS name')
  } else {
    requireValue(isIP(host) ? publicAddress(host) : host.includes('.') && !host.endsWith('.')
      && !/\.(localhost|local|internal|home\.arpa)$/.test(host), 'Use a public hostname or repoint the member manually')
  }
  return host
}

async function localTailnet() {
  try {
    const { stdout } = await promisify(execFile)('tailscale', ['status', '--json'], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 })
    return JSON.parse(stdout)
  } catch {
    throw new Error('Cannot verify the active tailnet with tailscale status')
  }
}

const tailscale = new BlockList()
tailscale.addSubnet('100.64.0.0', 10)
tailscale.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6')

const reserved = new BlockList()
reserved.addSubnet('100.100.0.0', 24)
reserved.addSubnet('100.100.100.0', 24)
reserved.addSubnet('100.115.92.0', 23)
reserved.addAddress('100.101.102.103')
reserved.addAddress('fd7a:115c:a1e0::53', 'ipv6')

function peerAddresses(status, host, id) {
  const network = status?.CurrentTailnet
  requireValue(status?.BackendState === 'Running' && status.TUN === true && network?.StableID === id && host.endsWith('.' + network.MagicDNSSuffix),
    'The announced tailnet is not active here')
  const peer = Object.values(status.Peer ?? {}).find(p => p.DNSName === host + '.' && p.InNetworkMap === true)
  const ips = peer?.TailscaleIPs
  requireValue(Array.isArray(ips) && ips.length && ips.every(ip => {
    const family = isIP(ip) === 4 ? 'ipv4' : 'ipv6'
    return isIP(ip) && !ip.includes('%') && tailscale.check(ip, family) && !reserved.check(ip, family)
  }), 'The announced host is not a visible Tailscale peer')
  return ips
}

/** Supply the actual addresses to net.connect. Never validate one DNS answer and dial another.
 * Keeping the hostname in the URL preserves Host, SNI, certificate and signed route checks. */
export function routeLookup(route, { resolve = lookup, status = localTailnet } = {}) {
  if (!route || route.manual) return undefined
  const host = automaticHost(route.origin, route.tailnetId)
  async function addresses(name, family) {
    requireValue(name === host, 'Unexpected hub hostname')
    const ips = route.tailnetId ? peerAddresses(await status(), host, route.tailnetId)
      : (await resolve(host, { all: true })).map(row => row.address)
    requireValue(route.tailnetId || ips.every(publicAddress), 'Hub hostname resolves outside public address space')
    const matches = ips.map(address => ({ address, family: isIP(address) })).filter(row => !family || row.family === family)
    requireValue(matches.length, 'No eligible hub addresses')
    return matches
  }
  return (name, options, done) => {
    addresses(name, options.family).then(rows => options.all ? done(null, rows) : done(null, rows[0].address, rows[0].family), done)
  }
}
