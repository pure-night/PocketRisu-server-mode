'use strict'

const fs = require('fs')
const { browserHostRules, dockerHost, listeningPorts } = require('./local-address.cjs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { browserPlatform, findDownloadedBrowser, downloadBrowser } = require('./core-browser.cjs')

// Known long before the first launch, which waits for the server to listen.
let hostOutside = null
void dockerHost().then((host) => { hostOutside = host })

const LOG_PREFIX = '[CoreLauncher]'
const CDP_COMMAND_TIMEOUT_MS = 15_000
const RESTART_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000]
const STABLE_CONNECTION_MS = 5 * 60_000
const HEALTH_CHECK_INTERVAL_MS = 10_000
const DISCONNECT_GRACE_MS = 90_000
const SETUP_CHECK_INTERVAL_MS = 1_000
const DOWNLOAD_RETRY_MS = 60_000
// A frozen core page keeps its WebSocket "alive" (Chromium's network process answers
// pings), so the page itself is probed over CDP; this many misses in a row = restart.
const PAGE_PROBE_INTERVAL_MS = 30_000
const PAGE_PROBE_TIMEOUT_MS = 15_000
const PAGE_PROBE_MAX_MISSES = 3
const KILL_GRACE_MS = 5_000
const MAX_STDIO_LINES = 20
const PAGE_LOG_MAX_LEN = 300
const PAGE_LOG_WINDOW_MS = 60_000
const PAGE_LOG_MAX_PER_MIN = 20

function findChromiumExecutable() {
    const fromEnv = String(process.env.RISU_CORE_CHROMIUM || '').trim()
    if (fromEnv) return fromEnv

    const candidates = []
    if (process.platform === 'linux') {
        candidates.push(
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/google-chrome',
            '/snap/bin/chromium'
        )
    } else if (process.platform === 'win32') {
        const roots = [
            process.env.ProgramFiles,
            process.env['ProgramFiles(x86)'],
            process.env.LOCALAPPDATA,
        ].filter(Boolean)
        for (const root of roots) {
            candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
        }
        for (const root of roots) {
            candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
        }
    } else if (process.platform === 'darwin') {
        candidates.push(
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
        )
    }

    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate)) return candidate
        } catch {}
    }
    return null
}

// Ubuntu 23.10 and later let only known programs make the namespaces Chromium's
// sandbox needs, and a downloaded browser is not one: it would refuse to start.
function userNamespacesAllowed() {
    const read = (file) => { try { return fs.readFileSync(file, 'utf-8').trim() } catch { return null } }
    return read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') !== '1' &&
        read('/proc/sys/kernel/unprivileged_userns_clone') !== '0'
}

function isHttpsUrl(url) {
    try {
        return new URL(url).protocol === 'https:'
    } catch {
        return typeof url === 'string' && url.startsWith('https://')
    }
}

function createLineRingBuffer(maxLines) {
    const lines = []
    let remainder = ''

    function push(chunk) {
        remainder += chunk.toString('utf-8')
        const parts = remainder.split(/\r?\n/)
        remainder = parts.pop() || ''
        if (remainder.length > 4096) {
            remainder = remainder.slice(-4096)
        }
        for (const part of parts) {
            const trimmed = part.trimEnd()
            if (!trimmed) continue
            lines.push(trimmed)
            if (lines.length > maxLines) lines.shift()
        }
    }

    function getLines() {
        const out = lines.slice()
        const tail = remainder.trimEnd()
        if (tail) {
            out.push(tail)
            if (out.length > maxLines) out.shift()
        }
        return out
    }

    return { push, getLines }
}

function createCdpPipeClient(writePipe, readPipe, onEvent, onPipeError) {
    let nextId = 0
    let closed = false
    const pending = new Map()
    let readBuf = Buffer.alloc(0)

    function failAll(reason) {
        if (closed) return
        closed = true
        for (const [id, entry] of Array.from(pending.entries())) {
            pending.delete(id)
            clearTimeout(entry.timer)
            entry.reject(new Error(reason))
        }
    }

    function handleRawMessage(raw) {
        let msg
        try {
            msg = JSON.parse(raw)
        } catch {
            return
        }
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const entry = pending.get(msg.id)
            pending.delete(msg.id)
            clearTimeout(entry.timer)
            if (msg.error) {
                entry.reject(new Error(msg.error.message || `CDP error (${entry.method})`))
            } else {
                entry.resolve(msg.result)
            }
            return
        }
        if (typeof msg.method === 'string') {
            try {
                onEvent(msg)
            } catch (err) {
                onPipeError?.(err)
            }
        }
    }

    readPipe.on('data', (chunk) => {
        if (closed) return
        readBuf = readBuf.length === 0 ? chunk : Buffer.concat([readBuf, chunk])
        let nulIdx = readBuf.indexOf(0)
        while (nulIdx !== -1) {
            const raw = readBuf.subarray(0, nulIdx).toString('utf-8')
            readBuf = nulIdx + 1 < readBuf.length ? readBuf.subarray(nulIdx + 1) : Buffer.alloc(0)
            if (raw.length > 0) {
                handleRawMessage(raw)
            }
            nulIdx = readBuf.indexOf(0)
        }
    })

    readPipe.on('error', (err) => {
        failAll(`CDP read pipe error: ${err?.message || err}`)
        onPipeError?.(err)
    })
    readPipe.on('close', () => {
        failAll('CDP read pipe closed')
    })
    writePipe.on('error', (err) => {
        failAll(`CDP write pipe error: ${err?.message || err}`)
        onPipeError?.(err)
    })
    writePipe.on('close', () => {
        failAll('CDP write pipe closed')
    })

    function send(method, params = {}, sessionId = undefined) {
        if (closed) {
            return Promise.reject(new Error(`CDP pipe closed before ${method}`))
        }
        return new Promise((resolve, reject) => {
            const id = ++nextId
            const timer = setTimeout(() => {
                if (!pending.has(id)) return
                pending.delete(id)
                reject(new Error(`CDP command timed out: ${method}`))
            }, CDP_COMMAND_TIMEOUT_MS)
            timer.unref?.()

            pending.set(id, { resolve, reject, timer, method })

            const payload = sessionId !== undefined
                ? { id, method, params, sessionId }
                : { id, method, params }
            try {
                writePipe.write(JSON.stringify(payload) + '\0')
            } catch (err) {
                pending.delete(id)
                clearTimeout(timer)
                reject(err)
            }
        })
    }

    return {
        send,
        close: () => failAll('CDP client closed'),
    }
}

function createCoreLauncher({ getCoreUrl, mintToken, coreKey, isCoreConnected, isSetUp = () => true, browserDir = null, getTimezone = () => null, onOutage = null, onDialog = null, logger = console }) {
    const disabled = String(process.env.RISU_CORE_LAUNCH || '').trim().toLowerCase() === 'off'

    let state = disabled ? 'disabled' : 'stopped'
    let executable = null
    let restarts = 0
    let launchCount = 0
    let lastExit = null
    let lastError = null
    let startedAt = null

    let started = false
    let stopped = false
    let startWhenStopped = false
    let currentRun = null
    let restartTimer = null
    let download = null                // { abort, percent } while the browser is downloaded
    let healthTimer = null
    let backoffIndex = 0
    let connectedSince = null
    let disconnectedSince = null
    let processHooksAttached = false
    const pageLogTimestamps = []

    function logPageError(tag, text) {
        const now = Date.now()
        while (pageLogTimestamps.length > 0 && now - pageLogTimestamps[0] >= PAGE_LOG_WINDOW_MS) {
            pageLogTimestamps.shift()
        }
        if (pageLogTimestamps.length >= PAGE_LOG_MAX_PER_MIN) return
        pageLogTimestamps.push(now)

        const singleLine = String(text ?? '').replace(/[\r\n]+/g, ' ').trim()
        const line = `${LOG_PREFIX} [${tag}] ${singleLine}`
        const truncated = line.length > PAGE_LOG_MAX_LEN
            ? `${line.slice(0, PAGE_LOG_MAX_LEN - 3)}...`
            : line
        logger.error?.(truncated)
    }

    function cleanupProfileDir(run) {
        if (!run?.profileDir || run.profileCleaned) return
        try {
            fs.rmSync(run.profileDir, { recursive: true, force: true })
            run.profileCleaned = true
        } catch {}
    }

    // A closed console window ends this process before Chromium let go of its
    // files, so the folder stays. Each one carries the pid of the server that made it.
    function removeLeftoverProfiles() {
        let names = []
        try { names = fs.readdirSync(os.tmpdir()) } catch {}
        for (const name of names) {
            const pid = Number(/^risu-core-(\d+)-/.exec(name)?.[1])
            if (!pid) continue
            if (pid !== process.pid) {
                try {
                    process.kill(pid, 0)
                    continue
                } catch (err) {
                    if (err?.code !== 'ESRCH') continue
                }
            }
            try { fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true }) } catch {}
        }
    }

    // On a new install there is no password or database yet, and the core page
    // cannot load without them. The browser is kept open meanwhile, and the page
    // is loaded again as soon as both exist.
    function waitForSetup(run) {
        if (isSetUp()) return
        run.waitingForSetup = true
        const timer = setInterval(() => {
            if (stopped || run.terminated || run.killing) return clearInterval(timer)
            if (!isSetUp()) return
            clearInterval(timer)
            run.waitingForSetup = false
            disconnectedSince = Date.now()
            if (!run.cdp || !run.pageSessionId) return
            injectToken(run)
                .then(() => run.cdp.send('Page.navigate', { url: getCoreUrl() }, run.pageSessionId))
                .catch((err) => logger.warn?.(`${LOG_PREFIX} Could not load the core page after setup: ${err?.message || err}`))
        }, SETUP_CHECK_INTERVAL_MS)
        timer.unref?.()
    }

    function stopHealthCheck() {
        if (healthTimer) {
            clearInterval(healthTimer)
            healthTimer = null
        }
    }

    function startHealthCheck(run) {
        stopHealthCheck()
        healthTimer = setInterval(() => {
            if (stopped || run.terminated || run.killing || currentRun !== run) return
            const now = Date.now()
            probePage(run, now)
            if (run.waitingForSetup) return
            let connected = false
            try {
                connected = !!isCoreConnected()
            } catch {
                connected = false
            }

            if (connected) {
                disconnectedSince = null
                if (connectedSince === null) {
                    connectedSince = now
                } else if (backoffIndex > 0 && now - connectedSince >= STABLE_CONNECTION_MS) {
                    backoffIndex = 0
                }
                return
            }

            connectedSince = null
            if (disconnectedSince === null) {
                disconnectedSince = now
            } else if (now - disconnectedSince >= DISCONNECT_GRACE_MS) {
                lastError = 'Core not connected for 90s'
                logger.warn?.(`${LOG_PREFIX} ${lastError}; restarting Chromium`)
                requestRestart(run, 'unresponsive')
            }
        }, HEALTH_CHECK_INTERVAL_MS)
        healthTimer.unref?.()
    }

    function reportOutage(kind) {
        try {
            onOutage?.(kind)
        } catch (err) {
            logger.warn?.(`${LOG_PREFIX} Could not report the outage: ${err?.message || err}`)
        }
    }

    // confirm(), prompt() and alert() of a plugin window: shown on the client.
    // The plugin's script stands still until the answer, as in any browser.
    async function answerDialog(run, params, sessionId) {
        run.openDialogs = (run.openDialogs || 0) + 1
        let answer = null
        try {
            answer = await onDialog?.({
                type: params.type,
                message: String(params.message ?? ''),
                defaultPrompt: String(params.defaultPrompt ?? ''),
            })
        } catch (err) {
            logger.warn?.(`${LOG_PREFIX} Could not show a plugin dialog: ${err?.message || err}`)
        } finally {
            run.openDialogs--
            run.probeMisses = 0
        }
        if (stopped || run.terminated || run.killing) return
        const reply = { accept: answer?.accept === true }
        if (params.type === 'prompt' && reply.accept) reply.promptText = String(answer.text ?? '')
        run.cdp?.send('Page.handleJavaScriptDialog', reply, sessionId ?? run.pageSessionId).catch(() => {})
    }

    function probePage(run, now) {
        if (!run.cdp || !run.pageSessionId || run.probeInFlight || run.openDialogs) return
        if (now - (run.lastProbeAt || 0) < PAGE_PROBE_INTERVAL_MS) return
        run.lastProbeAt = now
        run.probeInFlight = true
        let timer = null
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('probe timeout')), PAGE_PROBE_TIMEOUT_MS)
            timer.unref?.()
        })
        Promise.race([
            run.cdp.send('Runtime.evaluate', { expression: '1', returnByValue: true }, run.pageSessionId),
            timeout,
        ]).then(() => {
            run.probeMisses = 0
        }, (err) => {
            if (stopped || run.terminated || run.killing || currentRun !== run) return
            if (run.openDialogs) return
            run.probeMisses = (run.probeMisses || 0) + 1
            logger.warn?.(`${LOG_PREFIX} Core page did not respond (${run.probeMisses}/${PAGE_PROBE_MAX_MISSES}): ${err?.message || err}`)
            if (run.probeMisses >= PAGE_PROBE_MAX_MISSES) {
                lastError = 'Core page unresponsive'
                logger.warn?.(`${LOG_PREFIX} ${lastError}; restarting Chromium`)
                requestRestart(run, 'unresponsive')
            }
        }).finally(() => {
            clearTimeout(timer)
            run.probeInFlight = false
        })
    }

    function killRun(run) {
        if (!run || run.terminated || run.killing) return
        run.killing = true
        run.cdp?.close()
        try {
            if (process.platform === 'win32') {
                run.child.kill()
            } else {
                run.child.kill('SIGTERM')
            }
        } catch {}

        run.killTimer = setTimeout(() => {
            run.killTimer = null
            if (run.terminated) return
            try {
                if (process.platform === 'win32') {
                    run.child.kill()
                } else {
                    run.child.kill('SIGKILL')
                }
            } catch {}
        }, KILL_GRACE_MS)
        run.killTimer.unref?.()
    }

    // `outage`: what the clients are told, 'exited' or 'unresponsive'.
    function requestRestart(run, outage = 'exited') {
        if (stopped || !run || run.terminated || run.killing) return
        state = 'restarting'
        reportOutage(outage)
        killRun(run)
    }

    function scheduleRestart() {
        if (stopped) return
        if (restartTimer) {
            clearTimeout(restartTimer)
            restartTimer = null
        }
        state = 'restarting'
        const delayMs = RESTART_DELAYS_MS[Math.min(backoffIndex, RESTART_DELAYS_MS.length - 1)]
        backoffIndex = Math.min(backoffIndex + 1, RESTART_DELAYS_MS.length - 1)
        logger.info?.(`${LOG_PREFIX} Scheduling Chromium restart in ${Math.round(delayMs / 1000)}s`)
        restartTimer = setTimeout(() => {
            restartTimer = null
            if (!stopped) {
                launch()
            }
        }, delayMs)
        restartTimer.unref?.()
    }

    function handleRunTerminated(run, code, signal) {
        if (run.terminated) return
        run.terminated = true
        if (run.killTimer) {
            clearTimeout(run.killTimer)
            run.killTimer = null
        }
        run.cdp?.close()
        cleanupProfileDir(run)

        if (currentRun === run) {
            currentRun = null
            stopHealthCheck()
        }

        const now = Date.now()
        lastExit = { code: code ?? null, signal: signal ?? null, at: now }

        if (connectedSince !== null && now - connectedSince >= STABLE_CONNECTION_MS) {
            backoffIndex = 0
        }
        connectedSince = null
        disconnectedSince = null

        if (stopped) {
            state = 'stopped'
            detachProcessHooks()
            if (startWhenStopped) start()
            return
        }

        if (!run.killing) reportOutage('exited')
        const abnormal = !run.killing || (code !== 0 && code !== null) || !!signal
        if (abnormal) {
            const detail = `code=${code ?? 'null'}, signal=${signal ?? 'null'}`
            if (!run.killing) {
                lastError = `Chromium exited (${detail})`
            }
            const tail = run.stdioLines.getLines()
            if (tail.length > 0) {
                logger.warn?.(`${LOG_PREFIX} Chromium exited (${detail}). Last output:\n${tail.join('\n')}`)
            } else {
                logger.warn?.(`${LOG_PREFIX} Chromium exited (${detail})`)
            }
        }

        scheduleRestart()
    }

    function handleCdpEvent(run, msg) {
        if (stopped || run.terminated) return
        const { method, params = {}, sessionId } = msg

        if (method === 'Page.javascriptDialogOpening') {
            void answerDialog(run, params, sessionId)
            return
        }

        if (method === 'Inspector.targetCrashed') {
            if (!run.pageSessionId || sessionId === run.pageSessionId) {
                lastError = 'Core page target crashed'
                logger.error?.(`${LOG_PREFIX} ${lastError}; restarting`)
                requestRestart(run)
            }
            return
        }

        if (method === 'Target.attachedToTarget') {
            // Plugin frames are sandboxed and run in processes of their own.
            if (params.targetInfo?.type === 'iframe' && params.sessionId) {
                run.frameSessionIds.add(params.sessionId)
                applyTimezone(run, params.sessionId)
            }
            return
        }

        if (method === 'Target.detachedFromTarget') {
            run.frameSessionIds.delete(params.sessionId)
            if (run.pageSessionId && params.sessionId === run.pageSessionId) {
                lastError = 'Core page target detached'
                logger.warn?.(`${LOG_PREFIX} ${lastError}; restarting`)
                requestRestart(run)
            }
            return
        }

        if (method === 'Target.targetDestroyed') {
            if (run.pageTargetId && params.targetId === run.pageTargetId) {
                lastError = 'Core page target destroyed'
                logger.warn?.(`${LOG_PREFIX} ${lastError}; restarting`)
                requestRestart(run)
            }
            return
        }

        if (method === 'Runtime.exceptionThrown') {
            if (run.pageSessionId && sessionId && sessionId !== run.pageSessionId) return
            const details = params.exceptionDetails || {}
            const text = details.exception?.description || details.text || 'Uncaught exception'
            logPageError('page:exception', text)
            return
        }

        if (method === 'Runtime.consoleAPICalled') {
            if (run.pageSessionId && sessionId && sessionId !== run.pageSessionId) return
            if (params.type !== 'error') return
            const args = Array.isArray(params.args) ? params.args : []
            const text = args.map((a) => a?.value ?? a?.description ?? a?.type ?? '').join(' ')
            logPageError('page:error', text)
        }
    }

    async function bootstrapCdp(run, coreUrl) {
        try {
            const targetsRes = await run.cdp.send('Target.getTargets')
            if (stopped || run.terminated) return

            const targetInfos = Array.isArray(targetsRes?.targetInfos) ? targetsRes.targetInfos : []
            const pageTarget = targetInfos.find((t) => t.type === 'page')
            let targetId = pageTarget?.targetId
            if (!targetId) {
                const created = await run.cdp.send('Target.createTarget', { url: 'about:blank' })
                if (stopped || run.terminated) return
                targetId = created?.targetId
            }
            if (!targetId) {
                throw new Error('Could not obtain a page target')
            }
            run.pageTargetId = targetId

            // Target.targetDestroyed is only emitted when target discovery is enabled.
            run.cdp.send('Target.setDiscoverTargets', { discover: true }).catch(() => {})

            const attached = await run.cdp.send('Target.attachToTarget', {
                targetId,
                flatten: true,
            })
            if (stopped || run.terminated) return

            const sessionId = attached?.sessionId
            if (!sessionId) {
                throw new Error('Target.attachToTarget returned no sessionId')
            }
            run.pageSessionId = sessionId

            await run.cdp.send('Page.enable', {}, sessionId)
            await run.cdp.send('Runtime.enable', {}, sessionId)
            await run.cdp.send('Inspector.enable', {}, sessionId)
            if (stopped || run.terminated) return

            await run.cdp.send('Target.setAutoAttach', {
                autoAttach: true,
                waitForDebuggerOnStart: false,
                flatten: true,
            }, sessionId).catch((err) => {
                logger.warn?.(`${LOG_PREFIX} Could not follow plugin frames: ${err?.message || err}`)
            })
            await applyTimezone(run, sessionId)
            if (stopped || run.terminated) return

            await injectToken(run)
            if (stopped || run.terminated) return

            const navResult = await run.cdp.send('Page.navigate', { url: coreUrl }, sessionId)
            if (stopped || run.terminated) return
            if (navResult?.errorText) {
                throw new Error(`Page.navigate failed: ${navResult.errorText}`)
            }

            state = 'running'
            logger.info?.(`${LOG_PREFIX} Core launched (pid=${run.child.pid}, url=${coreUrl})`)
        } catch (err) {
            if (stopped || run.terminated) return
            const msg = err?.message || String(err)
            lastError = `CDP setup failed: ${msg}`
            logger.error?.(`${LOG_PREFIX} ${lastError}`)
            requestRestart(run)
        }
    }

    function launch() {
        if (restartTimer) {
            clearTimeout(restartTimer)
            restartTimer = null
        }
        if (stopped) return

        if (launchCount > 0) {
            restarts += 1
        }
        launchCount += 1
        state = 'starting'
        startedAt = Date.now()
        connectedSince = null
        disconnectedSince = startedAt

        let profileDir = null
        try {
            const coreUrl = getCoreUrl()
            profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `risu-core-${process.pid}-`))

            const args = [
                '--headless=new',
                '--remote-debugging-pipe',
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-gpu',
                '--disable-extensions',
                '--mute-audio',
                // Sounds of plugins are played on the phone; here they only have to run.
                '--autoplay-policy=no-user-gesture-required',
                '--disable-background-timer-throttling',
                '--disable-renderer-backgrounding',
                '--disable-backgrounding-occluded-windows',
                '--disable-features=Translate,MediaRouter,OptimizationHints',
                // Plugin windows are laid out here at the device's size. Lazy lists
                // (IntersectionObserver without a root) only see the part inside this
                // window, so it must not be smaller than a device screen (headless
                // default is 800x600: rows lower on the phone never loaded).
                '--window-size=2560,2560',
                `--user-data-dir=${profileDir}`,
            ]
            if (process.platform === 'linux') {
                args.push('--disable-dev-shm-usage')
                if (process.getuid?.() === 0 || (executable.startsWith(browserDir + path.sep) && !userNamespacesAllowed())) {
                    args.push('--no-sandbox')
                }
            }
            if (isHttpsUrl(coreUrl)) {
                args.push('--ignore-certificate-errors')
            }
            const hostRules = browserHostRules(hostOutside, [Number(new URL(coreUrl).port) || (isHttpsUrl(coreUrl) ? 443 : 80), ...(hostOutside ? listeningPorts() : [])])
            if (hostRules) args.push(`--host-resolver-rules=${hostRules}`)
            args.push('about:blank')

            const timezone = getTimezone()
            const child = spawn(executable, args, {
                // Correct from the first line of every frame; refreshTimezone covers
                // later changes. Windows does not read zone names from TZ.
                env: timezone && process.platform !== 'win32' ? { ...process.env, TZ: timezone } : process.env,
                stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
                windowsHide: true,
            })

            const run = {
                child,
                profileDir,
                profileCleaned: false,
                terminated: false,
                killing: false,
                killTimer: null,
                stdioLines: createLineRingBuffer(MAX_STDIO_LINES),
                cdp: null,
                pageTargetId: null,
                pageSessionId: null,
                frameSessionIds: new Set(),
            }
            currentRun = run

            child.stdout?.on('data', (chunk) => run.stdioLines.push(chunk))
            child.stdout?.on('error', () => {})
            child.stderr?.on('data', (chunk) => run.stdioLines.push(chunk))
            child.stderr?.on('error', () => {})

            child.on('error', (err) => {
                if (run.terminated) return
                lastError = `Spawn error: ${err?.message || err}`
                logger.error?.(`${LOG_PREFIX} Failed to spawn Chromium (${executable}): ${err?.message || err}`)
                handleRunTerminated(run, null, null)
            })
            child.on('exit', (code, signal) => {
                handleRunTerminated(run, code, signal)
            })
            child.on('close', () => {
                cleanupProfileDir(run)
            })

            const writePipe = child.stdio[3]
            const readPipe = child.stdio[4]
            if (!writePipe || !readPipe) {
                lastError = 'CDP stdio pipes (fd3/fd4) unavailable'
                logger.error?.(`${LOG_PREFIX} ${lastError}`)
                requestRestart(run)
                return
            }

            run.cdp = createCdpPipeClient(
                writePipe,
                readPipe,
                (msg) => handleCdpEvent(run, msg),
                (err) => {
                    if (stopped || run.terminated || run.killing) return
                    lastError = `CDP pipe error: ${err?.message || err}`
                    logger.error?.(`${LOG_PREFIX} ${lastError}`)
                    requestRestart(run)
                }
            )

            startHealthCheck(run)
            waitForSetup(run)
            bootstrapCdp(run, coreUrl)
        } catch (err) {
            if (profileDir) {
                try {
                    fs.rmSync(profileDir, { recursive: true, force: true })
                } catch {}
            }
            lastError = `Launch error: ${err?.message || err}`
            logger.error?.(`${LOG_PREFIX} ${lastError}`)
            scheduleRestart()
        }
    }

    function onProcessExit() {
        stopped = true
        if (currentRun && !currentRun.terminated) {
            try {
                currentRun.child.kill()
            } catch {}
            cleanupProfileDir(currentRun)
        }
    }

    function attachProcessHooks() {
        if (processHooksAttached) return
        processHooksAttached = true
        // Only 'exit': server.cjs already handles SIGTERM/SIGINT/SIGHUP (flush, then
        // process.exit), and adding signal listeners here would change that flow.
        process.once('exit', onProcessExit)
    }

    function detachProcessHooks() {
        if (!processHooksAttached) return
        processHooksAttached = false
        process.removeListener('exit', onProcessExit)
    }

    function start() {
        if (disabled) return
        if (started && !stopped) return
        // One Chromium at a time: the last one is still closing.
        startWhenStopped = stopped && !!currentRun && !currentRun.terminated
        if (startWhenStopped) return

        stopped = false
        executable = findChromiumExecutable() || (browserDir && findDownloadedBrowser(browserDir))
        if (!executable && browserDir && browserPlatform()) {
            void getBrowser()
            return
        }
        if (!executable) {
            state = 'no-browser'
            logger.warn?.(`${LOG_PREFIX} Chromium/Chrome/Edge를 찾지 못해 서버 코어를 띄우지 않습니다. RISU_CORE_CHROMIUM으로 경로를 지정하세요.`)
            return
        }

        started = true
        removeLeftoverProfiles()
        attachProcessHooks()
        launch()
    }

    // This PC has no browser: get one, then start. Tried again while it fails,
    // for example until the PC is online.
    async function getBrowser() {
        if (download) return
        const abort = new AbortController()
        const current = download = { abort, percent: 0 }
        let logged = 0
        state = 'downloading-browser'
        logger.info?.(`${LOG_PREFIX} No Chrome, Edge or Chromium found; downloading Chrome Headless Shell`)
        try {
            await downloadBrowser(browserDir, {
                signal: abort.signal,
                onProgress: (percent) => {
                    current.percent = percent
                    if (percent < logged + 10) return
                    logged = percent
                    logger.info?.(`${LOG_PREFIX} Downloading the browser: ${percent}%`)
                },
            })
            download = null
            if (!stopped) start()
        } catch (err) {
            download = null
            if (stopped) return
            state = 'no-browser'
            lastError = `Browser download failed: ${err?.message || err}`
            logger.error?.(`${LOG_PREFIX} ${lastError}. RISU_CORE_CHROMIUM can name an installed browser.`)
            restartTimer = setTimeout(() => {
                restartTimer = null
                start()
            }, DOWNLOAD_RETRY_MS)
            restartTimer.unref?.()
        }
    }

    function stop() {
        stopped = true
        startWhenStopped = false
        download?.abort.abort()
        if (restartTimer) {
            clearTimeout(restartTimer)
            restartTimer = null
        }
        stopHealthCheck()
        if (!disabled && state !== 'no-browser') {
            state = 'stopped'
        }
        if (currentRun && !currentRun.terminated) {
            killRun(currentRun)
        } else {
            detachProcessHooks()
        }
    }

    // The token expires a few minutes after it is minted, and a page reload
    // reuses the injected script, so a reload needs a freshly minted one.
    async function injectToken(run) {
        const source = `window.__risuCoreToken = ${JSON.stringify(mintToken())}; window.__risuCoreKey = ${JSON.stringify(coreKey)}`
        const added = await run.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, run.pageSessionId)
        const previous = run.tokenScriptId
        run.tokenScriptId = added?.identifier ?? null
        if (previous) {
            await run.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: previous }, run.pageSessionId).catch(() => {})
        }
    }

    // Called before the core page reloads itself.
    async function refreshToken() {
        const run = currentRun
        if (!run || run.terminated || !run.cdp || !run.pageSessionId) return false
        try {
            await injectToken(run)
            return true
        } catch (err) {
            logger.warn?.(`${LOG_PREFIX} Could not refresh the core token: ${err?.message || err}`)
            return false
        }
    }

    // Scripts in the core read the local time of whoever is using it, not the server's.
    async function applyTimezone(run, sessionId) {
        const timezoneId = getTimezone()
        if (!timezoneId) return
        try {
            await run.cdp.send('Emulation.setTimezoneOverride', { timezoneId }, sessionId)
        } catch (err) {
            // A frame can be gone by the time the command arrives.
            if (stopped || run.terminated || run.killing || sessionId !== run.pageSessionId) return
            logger.warn?.(`${LOG_PREFIX} Could not set the core timezone: ${err?.message || err}`)
        }
    }

    // Called when the client's timezone changes.
    function refreshTimezone() {
        const run = currentRun
        if (!run || run.terminated || run.killing || !run.cdp || !run.pageSessionId) return
        for (const sessionId of [run.pageSessionId, ...run.frameSessionIds]) {
            applyTimezone(run, sessionId)
        }
    }

    function getStatus() {
        return {
            state,
            pid: currentRun?.child?.pid ?? null,
            executable,
            browserPercent: download?.percent ?? null,
            restarts,
            lastExit: lastExit ? { ...lastExit } : null,
            lastError,
            startedAt,
        }
    }

    return {
        start,
        stop,
        getStatus,
        refreshToken,
        refreshTimezone,
    }
}

module.exports = { createCoreLauncher }
