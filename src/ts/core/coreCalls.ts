// Work of this page that needs the plugins, done by the core where they run.
//
// A translation in the playground, a memory summary written again or a message
// read aloud is started here, but plugin models, request hooks and speech
// hooks exist only in the core. The call goes over the plugin UI connection;
// answers wait there while the page is away.

import { isCoreRuntime } from './coreFlag'
import { getDatabase } from '../storage/database.svelte'
import type { StreamResponseChunk, requestDataArgument, requestDataResponse } from '../process/request/request'
import type { ModelModeExtended } from '../process/request/shared'
import type { MCPTool, RPCToolCallContent } from '../process/mcp/mcplib'
import type { AfterTTSContext, BeforeTTSContext } from '../process/ttsHooks'

// Nothing to hand over when no plugin runs in the core.
async function pluginsInCore(): Promise<boolean> {
    if (isCoreRuntime() || !getDatabase()?.plugins?.some((p) => p.enabled)) return false
    const client = await import('./pluginUiClient')
    return client.canCallCore()
}

// null: this page makes the request itself.
export async function requestInCore(
    arg: requestDataArgument,
    model: ModelModeExtended,
    signal: AbortSignal | null,
): Promise<requestDataResponse | null> {
    if (arg.previewBody || !await pluginsInCore()) return null
    const { callCore } = await import('./pluginUiClient')
    const { flushSaves } = await import('../globalApi.svelte')
    // The core reads the settings as they are saved.
    await flushSaves().catch(() => false)
    let push: ((chunk: StreamResponseChunk) => void) | null = null
    let end: (() => void) | null = null
    const early: StreamResponseChunk[] = []
    const call = callCore('model', { arg: JSON.parse(JSON.stringify(arg)), model }, {
        signal,
        onChunk: (chunk: StreamResponseChunk) => {
            if (push) push(chunk)
            else early.push(chunk)
        },
    })
    try {
        const res = await call.answer as requestDataResponse
        if (res.type !== 'streaming') return res
        const result = new ReadableStream<StreamResponseChunk>({
            start(controller) {
                for (const chunk of early) controller.enqueue(chunk)
                push = (chunk) => controller.enqueue(chunk)
                end = () => { push = () => {}; try { controller.close() } catch {} }
                call.finished.then(() => end?.(), (err) => { push = () => {}; controller.error(err) })
            },
            cancel() { call.abort() },
        })
        return { ...res, result }
    } catch (err) {
        return { type: 'fail', result: signal?.aborted ? 'Aborted' : String((err as Error)?.message ?? err) }
    }
}

export async function ttsBeforeInCore(ctx: BeforeTTSContext): Promise<{ ctx: BeforeTTSContext; skip: boolean } | null> {
    if (!await pluginsInCore()) return null
    const { callCore } = await import('./pluginUiClient')
    try {
        return await callCore('tts-before', ctx).answer as { ctx: BeforeTTSContext; skip: boolean }
    } catch (err) {
        console.error('[TTS hook] core call failed:', err)
        return null
    }
}

export async function ttsAfterInCore(ctx: AfterTTSContext): Promise<{ audio: ArrayBuffer; mimeType: string; skip: boolean } | null> {
    if (!await pluginsInCore()) return null
    const { callCore } = await import('./pluginUiClient')
    try {
        const res = await callCore('tts-after', { ...ctx, audio: toBase64(ctx.audio) }).answer as { audio: string | null; mimeType: string; skip: boolean }
        return { audio: res.audio === null ? ctx.audio : fromBase64(res.audio), mimeType: res.mimeType, skip: res.skip }
    } catch (err) {
        console.error('[TTS postprocessor] core call failed:', err)
        return null
    }
}

// The tools of a plugin, for this page: the plugin registered them in the core.
export async function pluginMcpInCore(url: string) {
    if (!await pluginsInCore()) return undefined
    const { callCore } = await import('./pluginUiClient')
    const serverInfo = await callCore('mcp-info', { url }).answer.catch(() => null)
    if (!serverInfo) return undefined
    const { MCPClientLike } = await import('../process/mcp/internalmcp')
    const client = new MCPClientLike(url)
    client.serverInfo = serverInfo as typeof client.serverInfo
    client.getToolList = async () => await callCore('mcp-tools', { url }).answer as MCPTool[]
    client.callTool = async (name, args) => await callCore('mcp-call', { url, name, args }).answer as RPCToolCallContent[]
    return client
}

export function toBase64(data: ArrayBuffer): string {
    const bytes = new Uint8Array(data)
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return btoa(bin)
}

export function fromBase64(text: string): ArrayBuffer {
    const bin = atob(text)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes.buffer
}
