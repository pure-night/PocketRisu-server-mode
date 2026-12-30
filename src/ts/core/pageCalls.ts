// What the core asks of this device (callPage in pluginUiCore.ts).

import { language } from 'src/lang'
import { alertConfirm } from '../alert'
import type { FileSystemClient } from '../process/mcp/filesystemclient'

// A browser opens tabs and folder pickers only right after a click.
function clickedJustNow() {
    return navigator.userActivation?.isActive === true
}

async function openUrl(url: string) {
    if (!/^https?:/i.test(url)) throw new Error('Invalid URL')
    if (clickedJustNow() && window.open(url, '_blank')) return
    if (await alertConfirm(`${language.openLinkConfirm}\n\n${url}`)) window.open(url, '_blank')
}

let folder: Promise<FileSystemClient> | null = null

// The folder chosen for the "File System Client" tools.
function openFolder(): Promise<FileSystemClient> {
    folder ??= (async () => {
        const { MCPs } = await import('../process/mcp/mcp')
        const { FileSystemClient } = await import('../process/mcp/filesystemclient')
        const chosen = MCPs['internal:fs'] as FileSystemClient | undefined
        if (chosen?.ready) return chosen
        if (!clickedJustNow() && 'showDirectoryPicker' in window && !await alertConfirm(language.chooseFolderConfirm)) {
            throw new Error('Directory selection cancelled or failed. Please try again.')
        }
        const client = new FileSystemClient()
        await client.checkHandshake()
        return client
    })()
    folder.catch(() => { folder = null })
    return folder
}

export async function runPageCall(name: string, args: any): Promise<unknown> {
    switch (name) {
        case 'open-url': return openUrl(String(args))
        case 'folder-open': await openFolder(); return true
        case 'folder-tool': return (await openFolder()).callTool(String(args.name), args.args)
    }
    throw new Error(`Unknown page call: ${name}`)
}
