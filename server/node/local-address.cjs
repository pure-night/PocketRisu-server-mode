'use strict';

// In Docker "localhost" is the container, while people mean their computer:
// that is where the original app, running in their browser, looks. Docker's name
// for that computer is host.docker.internal.

const dns = require('dns');
const fs = require('fs');
const net = require('net');

const HOST_NAME = 'host.docker.internal';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);
const PROBE_MS = 1000;

let hostPromise = null;

// The name to use instead of localhost, or null outside Docker (and in a
// container that does not know its host).
function dockerHost() {
    hostPromise ??= (async () => {
        if (!fs.existsSync('/.dockerenv')) return null;
        try {
            await dns.promises.lookup(HOST_NAME);
            return HOST_NAME;
        } catch {
            return null;
        }
    })();
    return hostPromise;
}

function answersHere(port) {
    return new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port });
        const done = (open) => {
            socket.destroy();
            resolve(open);
        };
        socket.setTimeout(PROBE_MS, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
    });
}

// What listens inside the container, this server included, stays reachable.
async function resolveLocalTarget(url, deps = {}) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return url;
    }
    if (!LOOPBACK.has(parsed.hostname)) return url;
    const host = await (deps.dockerHost ?? dockerHost)();
    if (!host) return url;
    const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
    if (await (deps.answersHere ?? answersHere)(port)) return url;
    parsed.hostname = host;
    return parsed.toString();
}

// Ports something in this container listens on (containers can share a network).
function listeningPorts(read = (file) => fs.readFileSync(file, 'utf8')) {
    const ports = new Set();
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
        try {
            for (const line of read(file).split('\n').slice(1)) {
                const [, local, , state] = line.trim().split(/\s+/);
                if (state === '0A') ports.add(parseInt(local.split(':')[1], 16));
            }
        } catch {}
    }
    return [...ports];
}

// The same for what the core's browser and its plugins open themselves.
function browserHostRules(host, ownPorts) {
    if (!host) return null;
    return [...ownPorts.flatMap((port) => ['localhost', '127.0.0.1'].map((name) => `MAP ${name}:${port} 127.0.0.1:${port}`)),
        ...['localhost', '127.0.0.1', '0.0.0.0'].map((name) => `MAP ${name} ${host}`)].join(', ');
}

module.exports = { browserHostRules, dockerHost, listeningPorts, resolveLocalTarget };
