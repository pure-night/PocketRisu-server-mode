<script module lang="ts">
    // The chat whose preview is on screen until its saved reply is drawn.
    const previewedChat = { id: '' }
</script>

<script lang="ts">
    import isEqual from "lodash/isEqual"
    import { DBState } from 'src/ts/stores.svelte'
    import { isNodeServer } from 'src/ts/platform'
    import { sleep } from "src/ts/util"
    import { alertError } from "../../ts/alert"
    import { tick, untrack } from 'svelte'
    import { chatDisplayLookup, displayRecovered, serverChatDisplayActive } from 'src/ts/core/pluginUiClient'
    import { addMetadataToElement, getDistance, ParseMarkdown, postTranslationParse, resolveInlayPlaceholders, trimMarkdown, type CbsConditions, type simpleCharacterArgument } from "../../ts/parser/parser.svelte"
    import { getLLMCache, translateHTML } from "../../ts/translator/translator"
    import { getModuleAssets, getModules } from "src/ts/process/modules";
    import { getCurrentCharacter } from "src/ts/storage/database.svelte";
    import { getFileSrc, resolvePrioritizedAssetManifestNames } from "src/ts/globalApi.svelte";
    import { get } from "svelte/store";
    import { doingChat } from "src/ts/process/generationState";
    import {
        translateBody,
        type BodyTranslationTarget,
        clearServerTranslationFailed,
        coreConnected,
        coreJobs,
        isServerTranslationFailed,
    } from "src/ts/core/coreClient";

    interface Props {
        character?: simpleCharacterArgument|string|null
        firstMessage?: boolean
        idx?: number
        msgDisplay?: string
        name?: string
        role: string|null
        translated: boolean
        translating: boolean
        retranslate: boolean
        renderRevision?: number
        bodyRoot?: HTMLElement|null
        isStreaming?: boolean
        modelShortName: string
        renderRawStreaming?: boolean
        rawStreamingText?: string
        /** What the previous copy of this body showed. A redraw starts from it:
         *  a blank body would shrink the chat and move the scroll position. */
        shown?: { text: string, html: string }
    }

    let {
        character = null,
        idx = 0,
        firstMessage = false,
        msgDisplay,
        role,
        translated = $bindable(false),
        translating = $bindable(false),
        retranslate = $bindable(false),
        renderRevision = 0,
        bodyRoot,
        isStreaming = false,
        modelShortName = '',
        renderRawStreaming = false,
        rawStreamingText = '',
        shown,
    }: Props =  $props()

    // svelte-ignore non_reactive_update
    let lastParsed = untrack(() => shown && shown.html && shown.text === msgDisplay ? shown.html : '')
    let lastCharArg:string|simpleCharacterArgument = null
    let lastChatId = -10
    let deferredServerAutoTranslate = false

    function getMessageMeta(messageIndex: number): { activeChatId: string; messageChatId: string; isLatestCharMessage: boolean } {
        if (messageIndex < 0) {
            return { activeChatId: '', messageChatId: '', isLatestCharMessage: false }
        }
        try {
            const currentChar = getCurrentCharacter()
            const activeChat = currentChar?.chats?.[currentChar.chatPage]
            const activeChatId = activeChat?.id ?? ''
            const messages = activeChat?.message
            const msg = messages?.[messageIndex]
            const messageChatId = typeof msg?.chatId === 'string' ? msg.chatId : ''
            let lastCharIndex = -1
            if (Array.isArray(messages)) {
                for (let i = messages.length - 1; i >= 0; i--) {
                    const m = messages[i]
                    if (m && m.role === 'char' && !m.isComment && !m.disabled) {
                        lastCharIndex = i
                        break
                    }
                }
            }
            return {
                activeChatId,
                messageChatId,
                isLatestCharMessage: lastCharIndex >= 0 && messageIndex >= lastCharIndex,
            }
        } catch {
            return { activeChatId: '', messageChatId: '', isLatestCharMessage: false }
        }
    }

    let serverAutoTranslateDeferred = $derived.by(() => {
        if (retranslate || !$coreConnected || role !== 'char' || idx < 0) return false
        const { activeChatId, messageChatId, isLatestCharMessage } = getMessageMeta(idx)
        if (messageChatId.startsWith('__core_stream__')) return true
        if (!activeChatId) return false
        const job = $coreJobs.get(activeChatId)
        if (!job) return false
        return isLatestCharMessage
    })
    function captureTarget(index: number): BodyTranslationTarget | undefined {
        if (!isNodeServer && !get(coreConnected)) return undefined
        const char = getCurrentCharacter()
        const chat = char?.chats?.[char.chatPage]
        return { chaId: char?.chaId ?? '', chatId: chat?.id ?? '', index, messageId: chat?.message?.[index]?.chatId ?? '' }
    }

    type TranslationRequest = {
        target?: BodyTranslationTarget
        data: string
        charArg: string | simpleCharacterArgument
        chatID: number
        retranslate: boolean
        // A re-render caused by an edited translation cache keeps the current
        // content instead of flashing the loading spinner.
        preserveContent?: boolean
    }

    let translationFlight: Promise<string> | null = null
    let pendingTranslation: TranslationRequest | null = null
    let translationActiveRequest: TranslationRequest | null = null

    const translationLoadingHTML = `<div style="display:flex;justify-content:center;align-items:center;height:48px;"><div style="animation: spin 1s linear infinite; border-radius: 50%; height: 32px; width: 32px; border: 2px solid #3b82f6; border-top: 2px solid transparent;"></div></div><style>@keyframes spin { to { transform: rotate(360deg); } }</style>`

    const hasRenderableResult = (result: string | null | undefined) => {
        return typeof result === 'string' && result.trim().length > 0
    }

    const isSameTranslationTarget = (a: TranslationRequest | null, b: TranslationRequest | null) => {
        return !!a && !!b && a.data === b.data && a.chatID === b.chatID && isEqual(a.target, b.target) && isEqual(a.charArg, b.charArg)
    }

    const shouldQueueTranslation = (request: TranslationRequest, existing: TranslationRequest | null) => {
        if(!existing){
            return true
        }
        if(!isSameTranslationTarget(request, existing)){
            return true
        }
        return request.retranslate && !existing.retranslate
    }

    const queueLatestTranslation = (request: TranslationRequest) => {
        if (shouldQueueTranslation(request, pendingTranslation ?? translationActiveRequest)) {
            pendingTranslation = request
        }
    }

    const takePendingTranslation = () => {
        const queued = pendingTranslation
        pendingTranslation = null
        return queued
    }

    function parseBody(data: string, char: string | simpleCharacterArgument, mode: 'notrim' | 'pretranslate', index: number) {
        const display = untrack(() => chatDisplayLookup(typeof char === 'string' ? char : char?.chaId, index))
        return ParseMarkdown(data, char, mode, index, getCbsCondition(), display)
    }

    const translateOnce = async (request: TranslationRequest, mode: 'notrim', fallbackParsed: string) => {
        let transResult = ''
        const target = request.target
        const translate = (text: string) => translateHTML(text, false, request.charArg, request.chatID, request.retranslate,
            target ? { requestBody: (body, regenerate) => translateBody(target, body, regenerate), coreBusy: () => get(coreJobs).size > 0 } : undefined)

        if(DBState.db.translatorType === 'llm' && DBState.db.translateBeforeHTMLFormatting){
            await sleep(100)
            const translatedData = await translate(request.data)
            const marked = await ParseMarkdown(translatedData, request.charArg, mode, request.chatID, getCbsCondition())
            transResult = marked
        }
        else if(!DBState.db.legacyTranslation){
            const marked = await parseBody(request.data, request.charArg, 'pretranslate', request.chatID)
            const translated = await postTranslationParse(await translate(marked))
            transResult = translated
        }
        else{
            const marked = await parseBody(request.data, request.charArg, mode, request.chatID)
            const translated = await translate(marked)
            transResult = translated
        }

        setTimeout(() => {
            retranslate = false
        }, 10);

        if(hasRenderableResult(transResult)){
            lastParsed = transResult
            lastCharArg = request.charArg
            return transResult
        }

        return lastParsed === translationLoadingHTML ? fallbackParsed : lastParsed
    }

    const startTranslationFlight = (request: TranslationRequest, mode: 'notrim') => {
        const fallbackParsed = lastParsed
        let finalResult = fallbackParsed

        translationFlight = (async () => {
            // While a generation streams, every chunk re-parses; swapping the
            // rendered text for the spinner each time is the flicker of #21,
            // so the spinner then only fills an empty slot. A translation the
            // user asked for, or one outside streaming, shows it as upstream.
            if (DBState.db.showTranslationLoading && !request.preserveContent && (!hasRenderableResult(lastParsed) || request.retranslate || !get(doingChat))) {
                lastParsed = translationLoadingHTML
            }
            // Leave the $derived sync section before writing bound state (state_unsafe_mutation)
            await Promise.resolve()
            translating = true

            try {
                let currentRequest = request
                while(true){
                    translationActiveRequest = currentRequest
                    const translatedResult = await translateOnce(currentRequest, mode, fallbackParsed)
                    if(hasRenderableResult(translatedResult)){
                        finalResult = translatedResult
                    }

                    const queued = takePendingTranslation()
                    if(!queued){
                        return finalResult
                    }
                    if(isSameTranslationTarget(currentRequest, queued) && !queued.retranslate){
                        return finalResult
                    }
                    currentRequest = queued
                }
            }
            finally {
                // A failed flight must never leave the spinner on screen.
                if(lastParsed === translationLoadingHTML){
                    lastParsed = hasRenderableResult(finalResult) ? finalResult : fallbackParsed
                }
                translating = false
                translationActiveRequest = null
                translationFlight = null
                pendingTranslation = null
            }
        })()

        return translationFlight
    }
    let lastRenderedRevision: number | null = null

    function getCbsCondition(){
        try{
            const cbsConditions:CbsConditions = {
                firstmsg: firstMessage ?? false,
                chatRole: role,
            }
            return cbsConditions
        }
        catch(e){
            return {
                firstmsg: firstMessage ?? false,
                chatRole: null,
            }
        }
    }

    let shouldRenderRawStreaming = $derived(renderRawStreaming && !translated && !retranslate)

    const markParsing = async (data: string, charArg: string | simpleCharacterArgument, chatID: number, requestedRevision: number, tries?:number) => {
        // track 'translated', 'retranslate', and server auto-translate deferral state
        translated;
        retranslate;
        const deferServerAutoTranslate = serverAutoTranslateDeferred
        const { messageChatId } = getMessageMeta(chatID)
        if (retranslate && messageChatId) {
            clearServerTranslationFailed(messageChatId)
        }
        const preservePendingContent = lastRenderedRevision !== null && requestedRevision !== lastRenderedRevision
        let lastParsedQueue = ''
        let mode = 'notrim' as const
        try {
            if((!isEqual(lastCharArg, charArg)) || (chatID !== lastChatId) || (deferredServerAutoTranslate && !deferServerAutoTranslate)){
                lastParsedQueue = ''
                lastCharArg = charArg
                lastChatId = chatID
                let translateText = false
                try {
                    if (deferServerAutoTranslate) {
                        deferredServerAutoTranslate = true
                        translateText = false
                    } else {
                        deferredServerAutoTranslate = false
                        // The Auto Translation checkbox is hidden while Translator Language is
                        // Disabled (''), so a stale autoTranslate must not keep translating.
                        if(!isStreaming && DBState.db.autoTranslate && DBState.db.translator && DBState.db.translatorType !== 'none' && !isServerTranslationFailed(messageChatId)){
                            if(DBState.db.autoTranslateCachedOnly && DBState.db.translatorType === 'llm'){
                                const cache = DBState.db.translateBeforeHTMLFormatting
                                ? await getLLMCache(data)
                                : !DBState.db.legacyTranslation
                                ? await getLLMCache(await parseBody(data, charArg, 'pretranslate', chatID))
                                : await getLLMCache(await parseBody(data, charArg, mode, chatID))

                                translateText = cache !== null
                            }
                            else{
                                translateText = true
                            }
                        }
                    }

                    const lastTranslated = translated

                    setTimeout(() => {
                            translated = translateText
                    }, 10)

                    // State change of `translated` triggers markParsing again,
                    // causing redundant translation attempts
                    if (lastTranslated !== translateText) {
                        lastParsedQueue = lastParsed
                        return lastParsed;
                    }
                } catch (error) {
                    console.error(error)
                }
            }
            if(!isStreaming && (retranslate || translated) && !deferServerAutoTranslate){
                const translationRequest = {
                    target: untrack(() => captureTarget(chatID)),
                    data,
                    charArg,
                    chatID,
                    retranslate,
                    preserveContent: preservePendingContent,
                }
                
                if(translationFlight){
                    queueLatestTranslation(translationRequest)
                    const transResult = await translationFlight
                    if(hasRenderableResult(transResult)){
                        lastParsedQueue = transResult
                    }
                    return transResult
                }

                const transResult = await startTranslationFlight(translationRequest, mode)
                if(hasRenderableResult(transResult)){
                    lastParsedQueue = transResult
                }
                return transResult
            }
            else{
                const marked = await parseBody(data, charArg, mode, chatID)
                lastParsedQueue = marked
                lastCharArg = charArg
                return marked
            }   
        } catch (error) {
            //retry
            if(tries > 2){
                const err = error as Error
                const wrapped = new Error(`Error while parsing chat message: ${err?.message ?? error}`)
                if(error instanceof Error){
                    wrapped.stack = error.stack
                }
                alertError(wrapped)
                lastParsedQueue = hasRenderableResult(data) ? data : lastParsed
                return lastParsedQueue
            }
            const retryResult = await markParsing(data, charArg, chatID, requestedRevision, (tries ?? 0) + 1)
            if(hasRenderableResult(retryResult)){
                lastParsedQueue = retryResult
            }
            return retryResult
        }
        finally{
            //since trimMarkdown is fast, we don't need to cache it
            if(hasRenderableResult(lastParsedQueue)){
                lastParsed = lastParsedQueue
                if(shown && lastParsed !== translationLoadingHTML){
                    shown.text = data
                    shown.html = lastParsed
                }
            }
            lastRenderedRevision = requestedRevision
        }
    }

    const checkImg = async () => {
        if(!DBState.db.newImageHandlingBeta || !bodyRoot){
            return
        }
        const imgs = bodyRoot.querySelectorAll('img:not([src^="data:"]):not([src^="http:"]):not([src^="https:"]):not([src^="blob:"]):not([src^="file:"]):not([src^="tauri:"]):not([src^="/"]):not([noimage])') as NodeListOf<HTMLImageElement>
        
        if (imgs.length > 0) {
            const currentCharacter = getCurrentCharacter()
            const styl = currentCharacter.prebuiltAssetStyle
            const assets = getModuleAssets().concat(currentCharacter.additionalAssets ?? [])
            const moduleManifests = getModules()
                .map((module) => module?.assetManifest)
                .filter((manifest) => !!manifest)
            const normalizedAssets = assets.map((asset) => {
                return {
                    name: asset[0].toLocaleLowerCase(),
                    path: asset[1]
                }
            })
            const exactAssets = new Map(normalizedAssets.map((asset) => [asset.name, asset.path]))
            const requestedNames = [...imgs]
                .map((img) => img.getAttribute('src')?.toLocaleLowerCase() || '')
                .filter((name) => name.length >= 3 && name.length <= 200 && !name.includes(':'))
            let manifestResolved: Record<string, { path: string; fuzzy: boolean }> = {}
            if ((moduleManifests.length > 0 || currentCharacter.additionalAssetManifest) && requestedNames.length > 0) {
                try {
                    manifestResolved = await resolvePrioritizedAssetManifestNames(
                        currentCharacter.additionalAssetManifest,
                        moduleManifests,
                        requestedNames,
                    )
                } catch (error) {
                    console.warn('[Assets] Failed to resolve lazy asset manifests', error)
                }
            }

            imgs.forEach(async (img) => {
                const name = img.getAttribute('src')?.toLocaleLowerCase() || ''

                if(
                    name.length > 200 ||
                    name.includes(':')
                ){
                    img.setAttribute('noimage', 'true')
                    return
                }
                
                const manifestHit = manifestResolved[name]
                // Exact manifest match, then the inline exact list; a fuzzy
                // manifest match is only a last resort below.
                const foundAsset = (manifestHit && !manifestHit.fuzzy ? manifestHit.path : undefined) ?? exactAssets.get(name)
                if(foundAsset){
                    img.classList.add('root-loaded-image')
                    img.classList.add('root-loaded-image-' + styl)
                    img.src = await getFileSrc(foundAsset)
                    return
                }

                if(name.length < 3){
                    img.setAttribute('noimage', 'true')
                    return
                }
                const prefixLoc = name.lastIndexOf('.')
                const prefix = prefixLoc > 0 ? name.substring(0, prefixLoc) : ''
                let currentDistance = 1000
                let currentFound = ''
                for(const asset of normalizedAssets){
                    if(!asset.name.startsWith(prefix)){
                        continue
                    }
                    const distance = getDistance(name, asset.name)
                    if(distance < currentDistance){
                        currentDistance = distance
                        currentFound = asset.path
                    }
                }
                if(!currentFound && manifestHit?.fuzzy) currentFound = manifestHit.path
                if(currentFound){
                    const got = await getFileSrc(currentFound)
                    const name2 = img.getAttribute('src')?.toLocaleLowerCase() || ''
                    if(name === name2){
                        img.setAttribute('src', got)
                    }

                    if(img.classList.length === 0){
                        img.classList.add('root-loaded-image')
                        img.classList.add('root-loaded-image-' + styl)
                    }
                    img.removeAttribute('noimage')
                }
                else{
                    img.setAttribute('noimage', 'true')
                }
            })
        }
    }

    let markParsingResult = $derived.by(() => markParsing(msgDisplay, character, idx, renderRevision))

    // A complete preview and its saved replacement mount separately. Neither
    // has a previous render to show while the core's display handler runs.
    function pendingReply() {
        if (lastParsed || role !== 'char' || idx < 0 || !serverChatDisplayActive()) return
        const char = getCurrentCharacter()
        const chat = char?.chats?.[char.chatPage]
        if (!chat || !getMessageMeta(idx).isLatestCharMessage) return
        // The reply was already on screen: its saved copy must not blink.
        const shown = isStreaming || previewedChat.id === chat.id
        if (isStreaming) previewedChat.id = chat.id
        else {
            const drawn = () => { if (previewedChat.id === chat.id) previewedChat.id = '' }
            void markParsingResult.then(drawn, drawn)
        }
        if (isStreaming && !chat.streamComplete) return
        const [text, cbs] = [msgDisplay, getCbsCondition()]
        // Opening a chat, the core usually answers sooner: don't flash the undecorated text.
        return Promise.resolve(shown ? undefined : sleep(500)).then(() => ParseMarkdown(text, character, 'notrim', idx, cbs, { lookup: async input => input }))
    }

    const finishImages = async () => {
        await checkImg()
        await tick() // Wait for Svelte to re-render the {:then} block into DOM
        if (bodyRoot) resolveInlayPlaceholders(bodyRoot)
    }

    $effect(() => {
        if(shouldRenderRawStreaming){
            return
        }
        markParsingResult
        void (lastParsed ? finishImages() : checkImg())
        markParsingResult.then(finishImages)
    })

    // The plugins can be reached again: draw once more out of sight and touch
    // the message only if it really came out different.
    let redrawn = $state.raw<{ of: Promise<string>, html: string } | null>(null)
    const redrawQuietly = async () => {
        const of = markParsingResult
        const shown = redrawn?.of === of ? redrawn.html : await of
        if (markParsingResult !== of) return
        const html = await markParsing(msgDisplay, character, idx, renderRevision)
        if (markParsingResult !== of || html === shown || !hasRenderableResult(html)) return
        redrawn = { of, html }
        await tick()
        await finishImages()
    }
    let seenRecovery = get(displayRecovered)
    $effect(() => {
        if ($displayRecovered === seenRecovery) return
        seenRecovery = $displayRecovered
        if (!shouldRenderRawStreaming) untrack(() => void redrawQuietly())
    })
</script>

{#if shouldRenderRawStreaming}
    <span class="whitespace-pre-wrap">{rawStreamingText}</span>
{:else}
    {#await markParsingResult}
        {@const fallback = pendingReply()}
        {#if fallback}
            {#await fallback then html}
                {@html addMetadataToElement(trimMarkdown(html), modelShortName)}
            {:catch}
                <span class="whitespace-pre-wrap">{msgDisplay}</span>
            {/await}
        {:else}
            {@html addMetadataToElement(trimMarkdown(lastParsed), modelShortName)}
        {/if}
    {:then md}
        {@html addMetadataToElement(trimMarkdown(redrawn?.of === markParsingResult ? redrawn.html : md), modelShortName)}
    {/await}
{/if}
