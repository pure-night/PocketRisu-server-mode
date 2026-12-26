// The order in which plugins' output listeners work on a saved reply. While it is
// off that is the order they happened to register in, which changes with every
// start. Plugins that ask a model about the reply are marked in the list: those
// take long and may rewrite the reply.

import { getDatabase } from 'src/ts/storage/database.svelte'

const owners = new WeakMap<Function, string>()
// Plugins told about the latest reply. They may still work on it in the
// background after their listener returned.
const working = new Set<string>()

export function setPostProcessOwner(func: Function, pluginName: string) {
    owners.set(func, pluginName)
}

/** Splits plugin names into the steps they run in: one after another, except
 *  for those the user set to run together with the one above. */
export function postProcessSteps(names: string[]): string[][] {
    const together = getDatabase().pluginPostTogether ?? []
    const steps: string[][] = []
    for (const name of names) {
        if (steps.length > 0 && together.includes(name)) steps[steps.length - 1].push(name)
        else steps.push([name])
    }
    return steps
}

/** The listeners about to be called, as steps in the user's order. The entries
 *  of a step run at the same time; each holds one plugin's listeners. A plugin
 *  called for the first time joins at the end. Unknown plugins' go last. While
 *  the order is off, listeners run one by one as registered. */
export function inPostProcessOrder<T extends Function>(funcs: Iterable<T>): T[][][] {
    const list = [...funcs]
    const db = getDatabase()
    let order = db.pluginPostOrder ?? []
    const added = new Set(list.map(func => owners.get(func)).filter((name): name is string => !!name && !order.includes(name)))
    if (added.size > 0) db.pluginPostOrder = order = [...order, ...added]
    if (!db.pluginPostOrderOn) return list.map(func => [[func]])
    // Steps are formed as on screen: a plugin that is switched off keeps its
    // place there, one that is no longer installed does not.
    const shown = order.filter(name => list.some(func => owners.get(func) === name) || db.plugins?.some(plugin => plugin.name === name))
    const steps = postProcessSteps(shown)
        .map(names => names.map(name => list.filter(func => owners.get(func) === name)).filter(funcs => funcs.length > 0))
        .filter(step => step.length > 0)
    return [...steps, ...list.filter(func => !owners.has(func)).map(func => [[func]])]
}

export function setPostProcessTogether(pluginName: string, together: boolean) {
    const db = getDatabase()
    const others = (db.pluginPostTogether ?? []).filter(name => name !== pluginName)
    db.pluginPostTogether = together ? [...others, pluginName] : others
}

export function beginPostProcess(listener: Function) {
    const name = owners.get(listener)
    if (name) working.add(name)
}

/** A new request starts: model calls from here on may be part of preparing it. */
export function endPostProcess() {
    working.clear()
}

/** The plugin calls a model. One that does so for a reply is marked in the list from then on. */
export function notePluginModelCall(pluginName: string) {
    if (!working.has(pluginName)) return
    const db = getDatabase()
    const known = db.pluginPostLlm ?? []
    if (!known.includes(pluginName)) db.pluginPostLlm = [...known, pluginName]
}

/** Whether a plugin's own request goes to a language model, by the shape of its body. */
export function isModelRequest(url: unknown, options: { body?: unknown } | undefined): boolean {
    let body = options?.body
    try {
        if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) body = new TextDecoder().decode(body)
        if (typeof body === 'string') body = JSON.parse(body)
    } catch {
        return false
    }
    if (!body || typeof body !== 'object') return false
    const { messages, contents, input, prompt } = body as Record<string, unknown>
    if (Array.isArray(messages) || Array.isArray(contents)) return true
    const path = String(url).split(/[?#]/)[0]
    return (input !== undefined && /\/responses\/?$/.test(path)) || (prompt !== undefined && /\/completions?\/?$/.test(path))
}

/** `names` is the new order of the plugins on screen; ones that are not
 *  installed right now stay known, after them. */
export function setPostProcessOrder(names: string[]) {
    const db = getDatabase()
    db.pluginPostOrder = [...names, ...(db.pluginPostOrder ?? []).filter(name => !names.includes(name))]
}
