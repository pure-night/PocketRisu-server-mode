import type { Database } from './database.svelte'
import type { toSaveType } from './risuSave'
import { prunePinnedCharacterIds } from '../characterOrder'

const CHAT_META_KEYS = ['name', 'lastDate', 'folderId', 'modules'] as const
// Device-local view state: kept as it is here, never taken from the server.
const LOCAL_VIEW_KEYS = new Set(['chaId', 'chats', 'chatPage', 'reloadKeys'])

/** Ids of a chat list, or null when a chat has no id or two share one. */
function chatIdsOf(chats: any): string[] | null {
    if (!Array.isArray(chats)) return null
    const ids = chats.map((chat) => chat?.id)
    if (ids.some((id) => typeof id !== 'string' || id.length === 0)) return null
    return new Set(ids).size === ids.length ? ids : null
}

const copyKey = (target: any, source: any, key: string) => {
    if (source[key] === undefined) delete target[key]
    else target[key] = source[key]
}

/** Whether `key` differs from the baseline, which is already normalized. */
function changedKey(localHolder: any, baseHolder: any, key: string, normalizeValue: (value: any) => any): boolean {
    const inLocal = localHolder[key] !== undefined
    const inBase = baseHolder[key] !== undefined
    if (!inLocal || !inBase) return inLocal !== inBase
    try {
        return JSON.stringify(normalizeValue(localHolder[key])) !== JSON.stringify(baseHolder[key])
    } catch {
        return true
    }
}

/**
 * The order is the server's unless it was changed here. Entries the other
 * side does not have go right after the one they follow there.
 */
function mergeOrder(serverIds: string[], localIds: string[], baseIds: string[], kept: { has(id: string): boolean }): string[] {
    const common = (ids: string[], other: string[]) => {
        const known = new Set(other)
        return ids.filter((id) => known.has(id)).join('\n')
    }
    const reorderedHere = common(localIds, baseIds) !== common(baseIds, localIds)
    const [first, second] = reorderedHere ? [localIds, serverIds] : [serverIds, localIds]
    const order = first.filter((id) => kept.has(id))
    const placed = new Set(order)
    let previous: string | null = null
    for (const id of second) {
        if (!kept.has(id)) continue
        if (!placed.has(id)) {
            order.splice(previous === null ? 0 : order.indexOf(previous) + 1, 0, id)
            placed.add(id)
        }
        previous = id
    }
    return order
}

const isRecord = (value: any): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Plugin names, or null when one has no name or two share one. */
function pluginNamesOf(plugins: any): string[] | null {
    if (!Array.isArray(plugins)) return null
    const names = plugins.map((plugin) => plugin?.name)
    if (names.some((name) => typeof name !== 'string' || name.length === 0)) return null
    return new Set(names).size === names.length ? names : null
}

/**
 * Three-way merge of the plugin list. The core saves the settings its plugins
 * write while the client turns plugins on or off, sorts or updates them, so
 * either list taken whole would undo the other's change.
 *
 * Returns null when the plugins cannot be matched by name.
 */
function mergePlugins(server: any, local: any, base: any, normalizeValue: (value: any) => any): any[] | null {
    const serverNames = pluginNamesOf(server)
    const localNames = pluginNamesOf(local)
    const baseNames = pluginNamesOf(base)
    if (!serverNames || !localNames || !baseNames) return null

    const changed = (a: any, b: any, key: string) => changedKey(a, b, key, normalizeValue)
    const mergeOne = (serverPlugin: any, localPlugin: any, basePlugin: any) => {
        const merged = { ...serverPlugin }
        // An update that changed an argument's type also reset its value; a
        // value of the old type must not come back.
        const retyped = (plugin: any, basePlugin: any, arg: string) => plugin.arguments?.[arg] !== basePlugin.arguments?.[arg]
        for (const key of new Set([...Object.keys(localPlugin), ...Object.keys(basePlugin)])) {
            if (!changed(localPlugin, basePlugin, key)) continue
            if (key === 'script' || key === 'scriptRef') {
                // The same code, inline or as a reference: one replaces the other.
                copyKey(merged, localPlugin, 'script')
                copyKey(merged, localPlugin, 'scriptRef')
            } else if (key === 'realArg' && isRecord(serverPlugin.realArg) && isRecord(localPlugin.realArg) && isRecord(basePlugin.realArg)) {
                merged.realArg = { ...serverPlugin.realArg }
                for (const arg of new Set([...Object.keys(localPlugin.realArg), ...Object.keys(basePlugin.realArg)])) {
                    if (!retyped(serverPlugin, basePlugin, arg) && changed(localPlugin.realArg, basePlugin.realArg, arg)) {
                        copyKey(merged.realArg, localPlugin.realArg, arg)
                    }
                }
            } else {
                copyKey(merged, localPlugin, key)
            }
        }
        if (isRecord(merged.realArg) && isRecord(localPlugin.realArg)) {
            for (const arg of Object.keys(localPlugin.realArg)) {
                if (!retyped(localPlugin, basePlugin, arg)) continue
                merged.realArg = { ...merged.realArg, [arg]: localPlugin.realArg[arg] }
            }
        }
        return merged
    }

    const byName = (plugins: any[]) => new Map<string, any>(plugins.map((plugin) => [plugin.name, plugin]))
    const serverPlugins = byName(server)
    const localPlugins = byName(local)
    const basePlugins = byName(base)
    const kept = new Map<string, any>()
    for (const [name, plugin] of localPlugins) {
        const serverPlugin = serverPlugins.get(name)
        const basePlugin = basePlugins.get(name)
        if (serverPlugin) kept.set(name, basePlugin ? mergeOne(serverPlugin, plugin, basePlugin) : plugin)
        // Installed here; one the baseline had was removed on the other side.
        else if (!basePlugin) kept.set(name, plugin)
    }
    for (const [name, plugin] of serverPlugins) {
        // Installed on the other side; one the baseline had was removed here.
        if (!localPlugins.has(name) && !basePlugins.has(name)) kept.set(name, plugin)
    }
    return mergeOrder(serverNames, localNames, baseNames, kept).map((name) => kept.get(name))
}

/**
 * Three-way merge of one character: what this client changed since `base`
 * comes from local, everything else from the server. A tracked character may
 * hold no edit at all (the save tracks the open character whenever anything
 * in it is touched), so copying it whole would undo another device's edits —
 * a chat created there would be deleted.
 *
 * `unsavedChatIds` are chats with a local body still on its way to the
 * server: kept even when another device removed them.
 *
 * Returns null when the chats cannot be matched by id.
 */
function mergeCharacter(
    server: any, local: any, base: any,
    convertChats: (chats: any[]) => any[],
    normalizeValue: (value: any) => any,
    unsavedChatIds: ReadonlySet<string>,
): any | null {
    const serverIds = chatIdsOf(server.chats)
    const localIds = chatIdsOf(local.chats)
    const baseIds = chatIdsOf(base.chats)
    if (!serverIds || !localIds || !baseIds) return null

    const changed = (localHolder: any, baseHolder: any, key: string) => changedKey(localHolder, baseHolder, key, normalizeValue)

    const merged = { ...server }
    for (const key of new Set([...Object.keys(local), ...Object.keys(base)])) {
        if (!LOCAL_VIEW_KEYS.has(key) && changed(local, base, key)) copyKey(merged, local, key)
    }

    const byId = (chats: any[]) => new Map<string, any>(chats.map((chat) => [chat.id, chat]))
    const serverChats = byId(server.chats)
    const localChats = byId(local.chats)
    const baseChats = byId(base.chats)
    const kept = new Map<string, any>()
    for (const [id, chat] of localChats) {
        const serverChat = serverChats.get(id)
        if (!serverChat) {
            // New here, or deleted on another device.
            if (!baseChats.has(id) || unsavedChatIds.has(id)) kept.set(id, chat)
            continue
        }
        const baseChat = baseChats.get(id)
        if (baseChat) {
            for (const key of CHAT_META_KEYS) {
                if (!changed(chat, baseChat, key)) copyKey(chat, serverChat, key)
            }
        }
        kept.set(id, chat)
    }
    for (const [id, chat] of serverChats) {
        // New on another device; one the baseline had was deleted here.
        if (!localChats.has(id) && !baseChats.has(id)) kept.set(id, convertChats([chat])[0])
    }

    const order = mergeOrder(serverIds, localIds, baseIds, kept)
    merged.chats = order.map((id) => kept.get(id))

    // chatPage is an index: keep pointing at the chat that is open here.
    const page = typeof local.chatPage === 'number' ? local.chatPage : 0
    const openIndex = order.indexOf(localIds[page])
    merged.chatPage = openIndex >= 0 ? openIndex : Math.max(0, Math.min(page, order.length - 1))
    copyKey(merged, local, 'reloadKeys')
    return merged
}

/**
 * Merge the server's latest database with the changes this client still
 * tracks, for the full-write conflict path: root keys and tracked
 * presets/modules/characters come from the local copy, everything else from
 * the server. With a baseline, a tracked character is merged field by field
 * and chat by chat (see mergeCharacter); without one the local copy is taken
 * whole. Pure — `clone` is injected so the caller keeps its own
 * structured-clone policy.
 *
 * Characters the server has deactivated meanwhile are NOT overlaid: putting
 * an archived chaId back into `characters` is rejected on every save, which
 * would leave this client unable to save at all. They are returned so the
 * caller can tell the user their unsaved edits to those characters were
 * dropped.
 *
 * The deactivated-character list is taken from the server and only this
 * client's own in-flight deactivations/activations are re-applied
 * (`baselineArchivedIds` = the list this client last synced against).
 *
 * Characters that come from the server carry `_stub` chats (the client view);
 * runtime code only understands placeholders, so `convertChats` (the boot
 * conversion) is applied to every character not overlaid from local.
 *
 * `pendingChats` are chats still waiting in the tracker, not part of the save
 * that hit the conflict (a trigger result written to a chat that is not on
 * screen). Only their own body comes from local; the rest of a character
 * that is not otherwise tracked keeps the server's copy, which may carry
 * another device's edits.
 */
export function mergeServerDbWithTrackedLocalChanges(
    latestDb: Database,
    localDbSource: Database,
    toSave: toSaveType,
    clone: <T>(value: T) => T,
    convertChats: (chats: any[]) => any[],
    baselineArchivedIds: ReadonlySet<string> = new Set(),
    baselineDb: Database | null = null,
    normalizeValue: (value: any) => any = (value) => value,
    pendingChats: readonly (readonly [string, string])[] = [],
): { mergedDb: Database; skippedArchivedCharIds: string[] } {
    const mergedDb = clone(latestDb)
    const localDb = clone(localDbSource)

    // Root keys (settings, personas, characterOrder, ...): with a baseline —
    // the view this client last synced against — only the keys this client
    // changed since then come from local; the rest keep the server's value,
    // which may carry another device's change. Copying every root key from
    // local would make the retried patch revert that change. Without a
    // baseline (non-patch mode) local wins as before. The baseline is the
    // patcher's normalized view, so the local value goes through the same
    // normalizer before comparing (a false "changed" only falls back to the
    // old local-wins behaviour).
    const localRootWins = (key: string): boolean => {
        if (!baselineDb) return true
        const localValue = (localDb as any)[key]
        const baselineValue = (baselineDb as any)[key]
        if (localValue === undefined && baselineValue === undefined) return false
        try {
            return JSON.stringify(normalizeValue(localValue)) !== JSON.stringify(baselineValue)
        } catch {
            return true
        }
    }
    for (const key in localDb) {
        if (
            key !== 'characters' && key !== 'botPresets' && key !== 'modules' &&
            key !== 'plugins' && key !== 'pluginCustomStorage' && key !== 'nodeOnlyArchivedCharacters' &&
            key !== 'nodeOnlyPinnedCharacterIds'
        ) {
            if (localRootWins(key)) (mergedDb as any)[key] = clone((localDb as any)[key])
        }
    }

    if (toSave.botPreset) {
        mergedDb.botPresets = clone(localDb.botPresets)
        mergedDb.botPresetsId = localDb.botPresetsId
    }
    if (toSave.modules) {
        // Taking the whole local list would resurrect stale references
        // after another writer updated an unrelated module. Merge by id.
        const server = mergedDb.modules ?? []
        const local = localDb.modules ?? []
        const base = baselineDb?.modules ?? []
        const ids = [server, local, base].map(list => list.map(m => m?.id))
        if (!baselineDb || ids.some(list => list.some(id => !id) || new Set(list).size !== list.length)) {
            mergedDb.modules = clone(localDb.modules)
        } else {
            const before = new Map(base.map(m => [m.id, m]))
            const kept = new Map(server.map(m => [m.id, m]))
            for (const id of before.keys()) if (!ids[1].includes(id)) kept.delete(id)
            for (const module of local) {
                const old = before.get(module.id)
                const remote = kept.get(module.id)
                if (!old) kept.set(module.id, module)
                else if (remote) {
                    for (const key of new Set([...Object.keys(module), ...Object.keys(old)])) {
                        if (changedKey(module, old, key, normalizeValue)) copyKey(remote, module, key)
                    }
                }
            }
            mergedDb.modules = mergeOrder(ids[0], ids[1], ids[2], kept).map(id => kept.get(id))
        }
    }
    if (toSave.plugins) {
        mergedDb.plugins = (baselineDb && mergePlugins(mergedDb.plugins ?? [], localDb.plugins ?? [], baselineDb.plugins ?? [], normalizeValue)) ?? clone(localDb.plugins)
    }

    // Deactivation records are the server's: a device that deactivated a
    // character wrote the stub there, and copying this client's (possibly
    // stale) list over it would erase that record while the character is
    // also kept out of `characters` below — the character would vanish. Only
    // this client's own in-flight transitions are re-applied on top.
    type Stub = { chaId?: string }
    const idOf = (stub: Stub | undefined | null) => (typeof stub?.chaId === 'string' && stub.chaId.length > 0 ? stub.chaId : null)
    const localCharacters = Array.isArray(localDb.characters) ? localDb.characters : []
    const localArchived: Stub[] = Array.isArray((localDb as any).nodeOnlyArchivedCharacters) ? (localDb as any).nodeOnlyArchivedCharacters : []
    const localArchivedIds = new Set(localArchived.map(idOf).filter((id): id is string => id !== null))
    const localActiveIds = new Set(localCharacters.map(idOf).filter((id): id is string => id !== null))
    let mergedArchived: Stub[] = Array.isArray((latestDb as any).nodeOnlyArchivedCharacters)
        ? clone((latestDb as any).nodeOnlyArchivedCharacters as Stub[])
        : []
    const trackedCharIds = new Set<string>(toSave.character.filter(Boolean))
    // Deactivated here, not yet on the server: keep our stub, drop the
    // server's active copy. Only when the character was active at our last
    // sync — a stub that was already in the baseline and is now active on
    // the server means another device activated it, and the server wins.
    for (const stub of localArchived) {
        const id = idOf(stub)
        if (!id || localActiveIds.has(id) || baselineArchivedIds.has(id)) continue
        if (!mergedArchived.some((s) => idOf(s) === id)) mergedArchived.push(clone(stub))
        trackedCharIds.add(id)
    }
    // Activated here, not yet on the server: only when this client last saw
    // the character deactivated. Otherwise it was deactivated elsewhere while
    // this client still had it active, which is the skip case below.
    const activatedLocally = new Set<string>()
    for (const id of localActiveIds) {
        if (!localArchivedIds.has(id) && baselineArchivedIds.has(id) && mergedArchived.some((s) => idOf(s) === id)) {
            activatedLocally.add(id)
            trackedCharIds.add(id)
        }
    }
    if (activatedLocally.size > 0) mergedArchived = mergedArchived.filter((s) => !activatedLocally.has(idOf(s) ?? ''))
    ;(mergedDb as any).nodeOnlyArchivedCharacters = mergedArchived
    const archivedOnServer = new Set(mergedArchived.map(idOf).filter((id): id is string => id !== null))

    for (const trackedChat of toSave.chat) {
        if (trackedChat?.[0]) {
            trackedCharIds.add(trackedChat[0])
        }
    }
    const mergedCharacters = Array.isArray(mergedDb.characters) ? mergedDb.characters : []
    const skippedArchivedCharIds: string[] = []
    const overlaidFromLocal = new Set<any>()
    const baselineCharacters: any[] = Array.isArray(baselineDb?.characters) ? baselineDb.characters : []
    const unsavedChatIds = new Set([...toSave.chat, ...pendingChats].map((entry) => entry?.[1]).filter(Boolean))

    for (const charId of trackedCharIds) {
        const localChar = localCharacters.find((char) => char?.chaId === charId)
        const mergedIndex = mergedCharacters.findIndex((char) => char?.chaId === charId)
        if (localChar && archivedOnServer.has(charId)) {
            skippedArchivedCharIds.push(charId)
            continue
        }
        if (localChar) {
            const baselineChar = baselineCharacters.find((char) => char?.chaId === charId)
            const clonedLocalChar = clone(localChar)
            if (mergedIndex >= 0) {
                const mergedChar = baselineChar
                    ? mergeCharacter(mergedCharacters[mergedIndex], clonedLocalChar, baselineChar, convertChats, normalizeValue, unsavedChatIds)
                    : null
                mergedCharacters[mergedIndex] = mergedChar ?? clonedLocalChar
                overlaidFromLocal.add(mergedCharacters[mergedIndex])
            }
            else {
                mergedCharacters.push(clonedLocalChar)
                overlaidFromLocal.add(clonedLocalChar)
            }
        }
        else if (mergedIndex >= 0) {
            mergedCharacters.splice(mergedIndex, 1)
        }
    }
    for (const character of mergedCharacters) {
        if (!character || overlaidFromLocal.has(character) || !Array.isArray(character.chats)) continue
        character.chats = convertChats(character.chats)
    }
    for (const [charId, chatId] of pendingChats) {
        // A tracked character already carries its local chats.
        if (!charId || !chatId || trackedCharIds.has(charId)) continue
        const localChar = localCharacters.find((char) => char?.chaId === charId)
        const localChat = localChar?.chats?.find((chat: any) => chat?.id === chatId)
        if (!localChat || localChat._placeholder) continue
        if (archivedOnServer.has(charId)) {
            if (!skippedArchivedCharIds.includes(charId)) skippedArchivedCharIds.push(charId)
            continue
        }
        const mergedChar = mergedCharacters.find((char) => char?.chaId === charId)
        if (!mergedChar) {
            // Not on the server (yet): keep the whole local character, as
            // for a tracked one.
            const clonedLocalChar = clone(localChar)
            overlaidFromLocal.add(clonedLocalChar)
            mergedCharacters.push(clonedLocalChar)
            continue
        }
        if (overlaidFromLocal.has(mergedChar)) continue
        if (!Array.isArray(mergedChar.chats)) mergedChar.chats = []
        const index = mergedChar.chats.findIndex((chat: any) => chat?.id === chatId)
        // Missing on the server (new here, or deleted on another device):
        // appended rather than dropped, so the local body is not lost.
        if (index >= 0) mergedChar.chats[index] = clone(localChat)
        else mergedChar.chats.push(clone(localChat))
    }
    mergedDb.characters = mergedCharacters

    // 3-way set-delta merge for protection pins: (server - localRemovals) ∪ localAdditions,
    // preserving server order, appending local additions, and pruning against the final
    // merged active + archived character set. When no baseline is available, preserve
    // server pins and union local pins safely.
    const hasPinnedField =
        Array.isArray(latestDb.nodeOnlyPinnedCharacterIds) ||
        Array.isArray(localDb.nodeOnlyPinnedCharacterIds) ||
        Array.isArray(baselineDb?.nodeOnlyPinnedCharacterIds)
    if (hasPinnedField) {
        const cleanIds = (raw: unknown): string[] => {
            if (!Array.isArray(raw)) return []
            const out: string[] = []
            const seen = new Set<string>()
            for (const id of raw) {
                if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
                seen.add(id)
                out.push(id)
            }
            return out
        }
        const serverPinned = cleanIds(latestDb.nodeOnlyPinnedCharacterIds)
        const localPinned = cleanIds(localDb.nodeOnlyPinnedCharacterIds)
        const mergedPinned: string[] = []
        const included = new Set<string>()

        if (baselineDb) {
            const baselineSet = new Set(cleanIds(baselineDb.nodeOnlyPinnedCharacterIds))
            const localSet = new Set(localPinned)
            const localRemovals = new Set<string>()
            for (const id of baselineSet) {
                if (!localSet.has(id)) localRemovals.add(id)
            }
            for (const id of serverPinned) {
                if (localRemovals.has(id) || included.has(id)) continue
                included.add(id)
                mergedPinned.push(id)
            }
            for (const id of localPinned) {
                if (baselineSet.has(id) || included.has(id)) continue
                included.add(id)
                mergedPinned.push(id)
            }
        } else {
            for (const id of serverPinned) {
                if (included.has(id)) continue
                included.add(id)
                mergedPinned.push(id)
            }
            for (const id of localPinned) {
                if (included.has(id)) continue
                included.add(id)
                mergedPinned.push(id)
            }
        }

        const knownIds = new Set<string>()
        for (const char of mergedCharacters) {
            const id = idOf(char)
            if (id) knownIds.add(id)
        }
        for (const stub of mergedArchived) {
            const id = idOf(stub)
            if (id) knownIds.add(id)
        }
        mergedDb.nodeOnlyPinnedCharacterIds = prunePinnedCharacterIds(mergedPinned, knownIds)
    }

    return { mergedDb, skippedArchivedCharIds }
}

/**
 * `toSave` with extra chaIds added to its tracked list — the characters the
 * patcher saw change by hash in the save that hit the conflict, so a rebase
 * overlays every edited character, not only the tracked ones, without
 * touching characters the user did not edit.
 */
export function withTrackedCharacters(toSave: toSaveType, chaIds: readonly string[]): toSaveType {
    const extra = chaIds.filter((id) => id && !toSave.character.includes(id))
    if (extra.length === 0) return toSave
    return { ...toSave, character: [...toSave.character, ...new Set(extra)] }
}

/**
 * True when the character array has an entry without a chaId or two entries
 * sharing one. Rebase and the patcher's change detection both key by chaId,
 * so in that state an edit could be attributed to the wrong entry or dropped;
 * callers keep the pre-existing full-write fallback instead.
 */
export function hasAmbiguousCharacterIds(characters: ReadonlyArray<{ chaId?: string } | undefined | null>): boolean {
    const seen = new Set<string>()
    for (const character of characters) {
        const id = character?.chaId
        if (typeof id !== 'string' || id.length === 0) return true
        if (seen.has(id)) return true
        seen.add(id)
    }
    return false
}
