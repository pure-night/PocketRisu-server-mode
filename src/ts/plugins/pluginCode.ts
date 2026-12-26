// The code of API v3 plugins, which the server keeps (server/node/plugin-code.cjs).
//
// In the database such a plugin has `scriptRef` in place of `script`: v3
// plugins run only in the core, so a client has no use for their code. The
// core loads it here before it starts them. Whatever needs the code goes
// through getPluginCode(); plugins that read the plugin list still find
// `script` in it, as on any RisuAI.
//
// A plugin just installed has its code inline until storePluginCode(), which
// runs before every save, has handed it to the server.

import { forageStorage } from "../globalApi.svelte"
import { isCoreRuntime } from "../core/coreFlag"

export interface PluginCodeRef {
    sha256: string
    length: number
}

type CodeOwner = { name?: string, version?: unknown, enabled?: boolean, script?: string, scriptRef?: PluginCodeRef }

// Only the core keeps code: it runs the plugins, and checks them for changes before every job.
const codes = new Map<string, string>()
const loading = new Map<string, Promise<string>>()

function remember(sha256: string, code: string): string {
    if (isCoreRuntime()) codes.set(sha256, code)
    return code
}

/** The plugin's code when it is at hand without asking the server. */
export function pluginCodeAtHand(plugin: CodeOwner): string | undefined {
    if (plugin.script) return plugin.script
    return plugin.scriptRef ? codes.get(plugin.scriptRef.sha256) : plugin.script
}

export async function getPluginCode(plugin: CodeOwner): Promise<string> {
    const held = pluginCodeAtHand(plugin)
    if (held !== undefined || !plugin.scriptRef) return held ?? ''
    const { sha256 } = plugin.scriptRef
    let load = loading.get(sha256)
    if (!load) {
        load = forageStorage.getPluginCode(sha256)
            .then((code) => remember(sha256, code))
            .finally(() => { loading.delete(sha256) })
        loading.set(sha256, load)
    }
    return await load
}

/** The plugin as it was before the server took its code: `script` filled, no `scriptRef`. */
export async function withPluginCode<T extends CodeOwner>(plugin: T): Promise<T> {
    if (!plugin?.scriptRef) return plugin
    const { scriptRef, ...rest } = plugin
    return { ...rest, script: await getPluginCode(plugin) } as T
}

/**
 * Core only: loads the code the installed plugins are about to need, and
 * forgets the code of plugins that are gone. With a v2 plugin running that is
 * all of it, since those read the plugin list without waiting.
 */
export async function loadPluginCodes(installed: CodeOwner[]): Promise<void> {
    if (!isCoreRuntime()) return
    const used = new Set(installed.map((plugin) => plugin?.scriptRef?.sha256))
    for (const sha256 of codes.keys()) {
        if (!used.has(sha256)) codes.delete(sha256)
    }
    const v2Running = installed.some((plugin) => plugin?.enabled && plugin.version !== '3.0')
    await Promise.all(installed.filter((plugin) => plugin?.scriptRef && (plugin.enabled || v2Running)).map(getPluginCode))
}

/**
 * Hands inline v3 code to the server and leaves the reference in its place.
 * Code the server did not take stays inline, which it accepts in a save too.
 */
export async function storePluginCode(plugins: CodeOwner[] | undefined): Promise<void> {
    for (const plugin of Array.isArray(plugins) ? plugins : []) {
        if (plugin?.version !== '3.0' || !plugin.script) continue
        const code = plugin.script
        // UTF-8 cannot carry half a character (lib.es2024 is not in our TypeScript target).
        if ((code as any).isWellFormed?.() === false) continue
        try {
            const ref = await forageStorage.putPluginCode(code)
            // Replaced by a newer version meanwhile: that one is stored by the next save.
            if (plugin.script !== code) continue
            remember(ref.sha256, code)
            plugin.scriptRef = ref
            delete plugin.script
        } catch (error) {
            console.warn(`[PluginCode] The server did not take the code of ${plugin.name}; saving it inline`, error)
        }
    }
}

// ── The synchronous view for v2 plugins ─────────────────────────────────────

const views = new WeakMap<object, object>()
const viewed = new WeakMap<object, object>()

function codeNow(plugin: CodeOwner): string | undefined {
    const held = pluginCodeAtHand(plugin)
    if (held !== undefined || !plugin.scriptRef) return held
    // In a client. Their API has no way to wait, and reading another plugin's code is rare.
    const request = new XMLHttpRequest()
    request.open('GET', `/api/plugin-code/${plugin.scriptRef.sha256}`, false)
    request.send()
    return request.status === 200 ? request.responseText : undefined
}

function view<T extends object>(target: T, handler: ProxyHandler<T>): T {
    let made = views.get(target) as T | undefined
    if (!made) {
        made = new Proxy(target, handler)
        views.set(target, made)
        viewed.set(made, target)
    }
    return made
}

const entryHandler: ProxyHandler<any> = {
    get: (plugin, key) => key === 'script' ? codeNow(plugin) : key === 'scriptRef' ? undefined : plugin[key],
    has: (plugin, key) => key === 'script' ? 'script' in plugin || 'scriptRef' in plugin : key !== 'scriptRef' && key in plugin,
    set(plugin, key, value) {
        if (key === 'script') delete plugin.scriptRef
        plugin[key] = value
        return true
    },
    ownKeys: (plugin) => Reflect.ownKeys(plugin).map((key) => key === 'scriptRef' ? 'script' : key),
    getOwnPropertyDescriptor(plugin, key) {
        if (key === 'script' && !('script' in plugin) && 'scriptRef' in plugin) {
            return { value: codeNow(plugin), writable: true, enumerable: true, configurable: true }
        }
        return key === 'scriptRef' ? undefined : Reflect.getOwnPropertyDescriptor(plugin, key)
    },
}

/** The live plugin list with every `script` in it. */
export function pluginListView<T>(plugins: T): T {
    if (!Array.isArray(plugins)) return plugins
    return view(plugins, {
        get(list: any, key) {
            const value = list[key]
            return value?.scriptRef ? view(value, entryHandler) : value
        },
        set(list: any, key, value) {
            list[key] = realPluginEntry(value)
            return true
        },
    })
}

/** What a view stands for, so that a list a plugin writes back holds no views. */
export function realPluginEntry<T>(value: T): T {
    return (value && typeof value === 'object' ? viewed.get(value) as T | undefined : undefined) ?? value
}
