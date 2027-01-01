import { isIP } from 'node:net'

export function isLoopback(address) {
  const ipv4 = (address || '').replace(/^::ffff:/, '')
  return address === 'localhost' || address === '::1' || address === '[::1]' ||
    (isIP(ipv4) === 4 && ipv4.startsWith('127.'))
}
