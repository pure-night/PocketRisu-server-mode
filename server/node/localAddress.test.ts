import { createRequire } from 'node:module'
import { expect, test } from 'vitest'

const { browserHostRules, listeningPorts, resolveLocalTarget } = createRequire(import.meta.url)('./local-address.cjs')
const inDocker = { dockerHost: async () => 'host.docker.internal', answersHere: async (port: number) => port === 6001 }

test('in Docker a local address means the computer, unless something answers in the container', async () => {
    expect(await resolveLocalTarget('http://localhost:11434/v1/chat?a=1', inDocker)).toBe('http://host.docker.internal:11434/v1/chat?a=1')
    expect(await resolveLocalTarget('http://127.0.0.1:5001/', inDocker)).toBe('http://host.docker.internal:5001/')
    expect(await resolveLocalTarget('http://localhost:6001/api', inDocker)).toBe('http://localhost:6001/api')
    expect(await resolveLocalTarget('https://example.com/', inDocker)).toBe('https://example.com/')
    expect(await resolveLocalTarget('not a url', inDocker)).toBe('not a url')
})

test('outside Docker nothing changes', async () => {
    expect(await resolveLocalTarget('http://localhost:11434/', { ...inDocker, dockerHost: async () => null })).toBe('http://localhost:11434/')
    expect(browserHostRules(null, [6001])).toBeNull()
})

test('the browser keeps reaching this server', () => {
    const rules = browserHostRules('host.docker.internal', [6001]).split(', ')
    expect(rules.indexOf('MAP localhost:6001 127.0.0.1:6001')).toBeLessThan(rules.indexOf('MAP localhost host.docker.internal'))
})

test('only listening ports of the container count', () => {
    const table = `  sl  local_address rem_address   st
   0: 0100007F:1B59 00000000:0000 0A 0
   1: 0100007F:D431 0100007F:1771 01 0`
    expect(listeningPorts((file: string) => file.endsWith('6') ? '' : table)).toEqual([7001])
})
