import { get } from "svelte/store"
import { parseChatML } from "../parser/chatML";
import { getDatabase, type character, type customscript } from "../storage/database.svelte"
import {
    defaultTranslatorPrompt,
    getCurrentTranslatorPresetFromState,
    type TranslatorPreset,
} from "./presets";
import { globalFetch } from "../globalApi.svelte"
import { notifyError } from "../alert"
import { requestChatData } from "../process/request/request"
import { doingChat, type OpenAIChat } from "../process/index.svelte"
import { applyMarkdownToNode, risuChatParser, type simpleCharacterArgument } from "../parser/parser.svelte"
import { selectedCharID } from "../stores.svelte"
import { clearPersistentPrefix, listPersistentKeys, makeHashedStorageKey, readPersistentJson, writePersistentJson } from "../storage/persistentKv"
import { getModuleRegexScripts } from "../process/modules"
import { getNodetextToSentence, sleep } from "../util"
import { processScriptFull } from "../process/scripts"
import { playNotificationSound } from '../notificationSound'
import { isCoreRuntime } from '../core/coreFlag'

let cache={
    origin: [''],
    trans: ['']
}

let bergamotTranslate: (text: string, from: string, to: string, html?: boolean) => Promise<string>|null = null

const llmTranslateCache = new Map<string, string>()
// Preserve the reverse lookup used by the two composer fields. Only reuse
// a pair if the shared entry still maps its source to this exact text.
const llmReversePairs = new Map<string, { source: string; reverse: boolean }>()
const llmTranslateCachePrefix = 'cache/llm-translate/'
const htmlTranslateCache = new Map<string, string>()
const htmlTranslateCachePrefix = 'cache/html-translate/'

export interface TranslateHTMLOptions {
    requestBody?: (text: string, regenerate: boolean) => Promise<{ value: string; fresh: boolean }>
    // The core is generating. Replaces the local doingChat check below.
    coreBusy?: () => boolean
    skipDisplay?: boolean
    abortSignal?: AbortSignal
    onCacheState?: (cached: boolean) => void
    onError?: (error: string) => void
    onPersistError?: (error: unknown) => void
}

// An empty translation (a blocked or blank reply) is not a translation: it
// changes nothing in the cache (an empty regenerate keeps the translation that
// was there), and stored empty entries (from before this check, or a
// translation edited to nothing) are skipped. When no translation is cached,
// it is remembered for this session only, so the next view does not ask (and
// bill) again; a reload or a regenerate does.
const llmEmptyReplies = new Set<string>()

function isUsableTranslation(value: string | null | undefined): value is string {
    return typeof value === 'string' && value.trim() !== ''
}

async function getPersistentLLMCache(text: string): Promise<string | null> {
    const storageKey = await makeHashedStorageKey(llmTranslateCachePrefix, text)
    const payload = await readPersistentJson<{ key: string, value: string }>(storageKey)
    if (!payload || payload.key !== text) {
        llmTranslateCache.delete(text)
        return null
    }
    llmTranslateCache.set(text, payload.value)
    return payload.value
}

async function setPersistentLLMCache(text: string, value: string) {
    const storageKey = await makeHashedStorageKey(llmTranslateCachePrefix, text)
    await writePersistentJson(storageKey, {
        key: text,
        value
    })
}

function buildHtmlTranslateCacheKey(db: ReturnType<typeof getDatabase>, html: string): string {
    const bergamotHtml = db.translatorType === 'bergamot' && !!db.htmlTranslation
    return JSON.stringify({
        v: 1,
        type: db.translatorType,
        to: db.translator || 'en',
        inputLang: db.translatorInputLanguage ?? '',
        sourceLang: db.aiModel?.startsWith('novellist') ? 'ja' : 'en',
        htmlTranslation: bergamotHtml,
        combineTranslation: bergamotHtml ? false : !!db.combineTranslation,
        html,
    })
}

async function getPersistentHtmlCache(cacheKey: string): Promise<string | null> {
    const storageKey = await makeHashedStorageKey(htmlTranslateCachePrefix, cacheKey)
    const payload = await readPersistentJson<{ key: string, value: string }>(storageKey)
    if (!payload || payload.key !== cacheKey) {
        return null
    }
    htmlTranslateCache.set(cacheKey, payload.value)
    return payload.value
}

async function setPersistentHtmlCache(cacheKey: string, value: string): Promise<void> {
    const storageKey = await makeHashedStorageKey(htmlTranslateCachePrefix, cacheKey)
    await writePersistentJson(storageKey, {
        key: cacheKey,
        value,
    })
}

export async function getHtmlTranslateCache(html: string): Promise<string | null> {
    const db = getDatabase()
    if (!html || db.translatorType === 'llm' || db.translatorType === 'none') {
        return null
    }
    const cacheKey = buildHtmlTranslateCacheKey(db, html)
    let cached = htmlTranslateCache.get(cacheKey) ?? null
    if (!cached) {
        try {
            cached = await getPersistentHtmlCache(cacheKey)
        } catch (err) {
            console.warn('[translator] failed to read persistent HTML translation cache:', err)
            cached = null
        }
    }
    return isUsableTranslation(cached) ? cached : null
}

export async function clearHtmlTranslateCache(): Promise<void> {
    htmlTranslateCache.clear()
    await clearPersistentPrefix(htmlTranslateCachePrefix)
}

let waitTrans = 0

export function getCurrentTranslatorPreset(): TranslatorPreset {
    return getCurrentTranslatorPresetFromState(getDatabase())
}

export async function translate(
    text:string,
    reverse:boolean,
    exarg?:{skipCache?:boolean, abortSignal?:AbortSignal, onError?:(error:string) => void}
) {
    let db = getDatabase()
    // The long-lived core shares the persistent LLM cache with settings and
    // message editors. A text-only pair has neither a revision nor a provider.
    if (!exarg?.skipCache && db.translatorType === 'llm') {
        const pair = llmReversePairs.get(text)
        if (pair && pair.reverse !== reverse) {
            if (await getLLMCache(pair.source) === text) return pair.source
            llmReversePairs.delete(text)
        }
    } else if (!exarg?.skipCache) {
        if(!reverse){
            const ind = cache.origin.indexOf(text)
            if(ind !== -1){
                return cache.trans[ind]
            }
        }
        else{
            const ind = cache.trans.indexOf(text)
            if(ind !== -1){
                return cache.origin[ind]
            }
        }
    }

    return runTranslator(text, reverse, db.translator, db.aiModel.startsWith('novellist') ? 'ja' : 'en', exarg)
}

export async function runTranslator(
    text:string,
    reverse:boolean,
    from:string,
    target:string,
    exarg?:{translatorNote?:string, skipCache?:boolean, abortSignal?:AbortSignal, onError?:(error:string) => void}
) {
    const arg = {

        from: reverse ? from : target,

        to: reverse ? target : from,

        host: 'translate.googleapis.com',

        translatorNote: exarg?.translatorNote
    }
    const texts = text.split('\n')
    let chunks:[string,boolean][] = [['', true]]

    for(let i = 0; i < texts.length; i++){
        if( texts[i].startsWith('{{img')
            || texts[i].startsWith('{{raw')
            || texts[i].startsWith('{{video')
            || texts[i].startsWith('{{audio')
            && texts[i].endsWith('}}')
            || texts[i].length === 0){
            chunks.push([texts[i], false])
            chunks.push(["", true])
        }
        else{
            chunks[chunks.length-1][0] += texts[i]
        }
    }

    let fullResult:string[] = []

    for(const chunk of chunks){
        if(chunk[1]){
            const trimed = chunk[0].trim();
            if(trimed.length === 0){
                fullResult.push(chunk[0])
                continue
            }
            let result: string
            try {
                if (exarg?.abortSignal?.aborted) return text
                result = await translateMain(trimed, arg, exarg?.abortSignal)
                if (exarg?.abortSignal?.aborted) return text
            } catch (err) {
                if (exarg?.abortSignal?.aborted) return text
                const msg = err instanceof Error ? err.message : String(err)
                notifyError(msg)
                exarg?.onError?.(msg)
                return text
            }

            if(result.startsWith('ERR::')){
                notifyError(result)
                exarg?.onError?.(result)
                return text
            }


            fullResult.push(result.trim())
        }
        else{
            fullResult.push(chunk[0])
        }
    }

    const result = fullResult.join("\n").trim()

    if (getDatabase().translatorType === 'llm') {
        if (result && result !== text && llmTranslateCache.get(text) === result) {
            if (llmReversePairs.size >= 256) llmReversePairs.delete(llmReversePairs.keys().next().value!)
            llmReversePairs.set(result, { source: text, reverse })
        }
        return result
    }
    cache.origin.push(reverse ? result : text)
        
    cache.trans.push(reverse ? text : result)


    return result

}

async function translateMain(text:string, arg:{from:string, to:string, host:string, translatorNote?:string}, abortSignal?: AbortSignal){
    let db = getDatabase()
    if(db.translatorType === 'llm'){
        const tr = arg.to || 'en'
        return translateLLM(text, {to: tr, from: arg.from, translatorNote: arg.translatorNote, abortSignal})
    }
    if(db.translatorType === 'deepl'){
        const body = {
            text: [text],
            target_lang: arg.to.toLocaleUpperCase(),
        }
        let url = db.deeplOptions.freeApi ? "https://api-free.deepl.com/v2/translate" : "https://api.deepl.com/v2/translate"
        const f = await globalFetch(url, {
            abortSignal,
            headers: {
                "Authorization": "DeepL-Auth-Key " + db.deeplOptions.key,
                "Content-Type": "application/json"
            },
            body: body,
            logCategory: 'translate',
            logSource: 'translate',
        })

        if(!f.ok){
            return 'ERR::DeepL API Error' + (await f.data)
        }
        return f.data.translations[0].text

    }
    if(db.translatorType === 'deeplX'){
        if(!db.noWaitForTranslate){
            if(waitTrans - Date.now() > 0){
                const waitTime = waitTrans - Date.now()
                waitTrans = Date.now() + 3000
                await sleep(waitTime)
                if (abortSignal?.aborted) return text
            }
        }

        let url = db.deeplXOptions.url ?? 'http://localhost:1188'

        if(url.endsWith('/')){
            url = url.slice(0, -1)
        }

        if(!url.endsWith('/translate')){
            url += '/translate'
        }

        let headers = { "Content-Type": "application/json" }

        const body = {text: text, target_lang: arg.to.toLocaleUpperCase(), source_lang: arg.from.toLocaleUpperCase()}

    
        if(db.deeplXOptions.token.trim() !== '') { headers["Authorization"] = "Bearer " + db.deeplXOptions.token}
        
        //Since the DeepLX API is non-CORS restricted, we can use the plain fetch function
        const f = await globalFetch(url, { abortSignal, method: "POST", headers: headers, body: body, plainFetchForce:true, logCategory: 'translate', logSource: 'translate' })

        if(!f.ok){ return 'ERR::DeepLX API Error' + (await f.data) }

        return f.data.data;
    }
    if(db.translatorType == "bergamot") {
        if(!bergamotTranslate){
            const bergamotTranslator = await import('./bergamotTranslator')
            bergamotTranslate = bergamotTranslator.bergamotTranslate
        }

        return bergamotTranslate(text, arg.from, arg.to, false);
    }
    if(db.useExperimentalGoogleTranslator){

        const hqAvailable = true

        if(hqAvailable){
            try {
                const ua = navigator.userAgent
                const d = await globalFetch(`https://translate.google.com/m?tl=${arg.to}&sl=${arg.from}&q=${encodeURIComponent(text)}`, {
                    headers: {
                        "User-Agent": ua,
                        "Accept": "*/*",
                    },
                    abortSignal,
                    method: "GET",
                    logCategory: 'translate',
                    logSource: 'translate',
                })
                const parser = new DOMParser()
                const dom = parser.parseFromString(d.data, 'text/html')
                const result = dom.querySelector('.result-container')?.textContent?.trim()
                if(result){
                    return result
                }
            } catch (error) {
                
            }
        }
    }


    const url = `https://${arg.host}/translate_a/single?client=gtx&dt=t&sl=${db.translatorInputLanguage}&tl=${arg.to}&q=` + encodeURIComponent(text)



    if (abortSignal?.aborted) return text
    const f = await fetch(url, {
        signal: abortSignal,
        method: "GET",

    })

    const res = await f.json()

    

    if(typeof(res) === 'string'){

        return res as unknown as string

    }

    if((!res[0]) || res[0].length === 0){
        return text
    }

    const result = (res[0].map((s) => s[0]).filter(Boolean).join('') as string).replace(/\* ([^*]+)\*/g, '*$1*').replace(/\*([^*]+) \*/g, '*$1*');
    return result
}

export async function translateVox(text:string) {    
    return jaTrans(text)
}


async function jaTrans(text:string) {
    return await runTranslator(text, true, 'en','ja')
}

export function isExpTranslator(){
    const db = getDatabase()
    return db.translatorType === 'llm' || db.translatorType === 'deepl' || db.translatorType === 'deeplX'
}

export async function translateHTML(
    html: string,
    reverse:boolean,
    charArg:simpleCharacterArgument|string = '',
    chatID:number,
    regenerate = false,
    options?: TranslateHTMLOptions,
): Promise<string> {
    if(!html){
        return html
    }
    let alwaysExistChar: character | simpleCharacterArgument;
    if(charArg !== ''){
        if(typeof(charArg) === 'string'){
            const db = getDatabase()
            const charId = get(selectedCharID)
            alwaysExistChar = db.characters[charId]
        }
        else{
            alwaysExistChar=charArg
        }
    } else {
        alwaysExistChar = {
            type: 'simple',
            customscript: [],
            virtualscript: null,
            emotionImages: [],
            chaId: 'simple'
        }
    }
    let db = getDatabase()
    if(db.translatorType === 'none'){
        return html
    }
    if (options?.requestBody && !reverse && !isCoreRuntime()) {
        const llm = db.translatorType === 'llm'
        try {
            // Like the original: while generating, slow translators only use the cache.
            if (isExpTranslator() && options.coreBusy?.() && !(llm && await getLLMCache(html) !== null)) {
                return html
            }
            if (!regenerate) {
                const cached = llm ? await getLLMCache(html) : await getHtmlTranslateCache(html)
                if (cached !== null) return applyEdittransRegex(cached, charArg, alwaysExistChar, chatID)
            }
            const result = await options.requestBody(html, regenerate)
            // Only the core stores the raw translation. Its response already
            // has edittrans applied, so discard any older local copy.
            if (llm) {
                llmTranslateCache.delete(html)
                if (result.fresh && db.playMessageOnTranslateEnd) {
                    playNotificationSound(db.translateSound, db.translateSoundVolume)
                }
            } else {
                htmlTranslateCache.delete(buildHtmlTranslateCacheKey(db, html))
            }
            return result.value
        } catch (error) {
            // Avoid repeating a potentially paid request in the parser retry loop.
            notifyError(error)
            return html
        }
    }
    let DoingChat = get(doingChat)
    if(DoingChat){
        if(isExpTranslator()){
            if(!(db.translatorType === 'llm' && await getLLMCache(html) !== null)){
                return html
            }
        }
    }
    if(db.translatorType === 'llm'){
        const tr = db.translator || 'en'
        const from = db.translatorInputLanguage
        let translated = false
        const r = await translateLLM(html, {
            to: tr,
            from: from,
            regenerate,
            abortSignal: options?.abortSignal,
            onCacheState: (cached) => {
                translated = !cached
                options?.onCacheState?.(cached)
            },
            onError: options?.onError,
            onPersistError: options?.onPersistError,
        })
        if(translated && db.playMessageOnTranslateEnd && !isCoreRuntime()){
            playNotificationSound(db.translateSound, db.translateSoundVolume)
        }

        return applyEdittransRegex(r, charArg, alwaysExistChar, chatID)
    }
    const htmlCacheKey = !reverse ? buildHtmlTranslateCacheKey(db, html) : null
    if (htmlCacheKey && !regenerate) {
        const cachedHtml = await getHtmlTranslateCache(html)
        if (cachedHtml !== null) {
            options?.onCacheState?.(true)
            return applyEdittransRegex(cachedHtml, charArg, alwaysExistChar, chatID)
        }
    }
    let hadError = false
    let lastError = ''
    const noteError = (err: string) => {
        hadError = true
        if (!lastError) lastError = err
    }
    if(db.translatorType == "bergamot" && db.htmlTranslation) {
        const from = db.aiModel.startsWith('novellist') ? 'ja' : 'en'
        const to = db.translator || 'en'

        if(!bergamotTranslate){
            const bergamotTranslator = await import('./bergamotTranslator')
            bergamotTranslate = bergamotTranslator.bergamotTranslate
        }

        let rawBergamot: string
        try {
            rawBergamot = await bergamotTranslate(html, from, to, true)
            if (options?.abortSignal?.aborted) return html
        } catch (err) {
            if (options?.abortSignal?.aborted) return html
            const msg = err instanceof Error ? err.message : String(err)
            notifyError(msg)
            options?.onError?.(msg)
            return html
        }
        if (htmlCacheKey && isUsableTranslation(rawBergamot)) {
            htmlTranslateCache.set(htmlCacheKey, rawBergamot)
            try {
                await setPersistentHtmlCache(htmlCacheKey, rawBergamot)
            } catch (err) {
                console.warn('[translator] failed to persist HTML translation cache:', err)
                options?.onPersistError?.(err)
            }
            options?.onCacheState?.(false)
        }
        return applyEdittransRegex(rawBergamot, charArg, alwaysExistChar, chatID)
    }
    const dom = new DOMParser().parseFromString(html, 'text/html');
    console.log(html)

    const chunkTranslateOpts = { skipCache: regenerate, onError: noteError, abortSignal: options?.abortSignal }

    let promises: Promise<void>[] = [];
    let translationChunks: {
        chunks: string[],
        resolvers: ((text:string) => void)[]
    }[] = [{
        chunks: [],
        resolvers: []
    }]
    

    async function translateTranslationChunks(force:boolean = false, additionalChunkLength = 0){
        if(translationChunks.length === 0 || !needSuperChunkedTranslate()){
            return
        }

        const currentChunk = translationChunks[translationChunks.length-1]
        const text: string = currentChunk.chunks.join('\n■\n')

        if(!force && text.length + additionalChunkLength < 5000){
            return
        }

        translationChunks.push({
            chunks: [],
            resolvers: []
        })

        if(!text){
            return
        }

        const translated = await translate(text, reverse, chunkTranslateOpts)

        const split = translated.split('■')

        console.log(split.length, currentChunk.chunks.length)

        if(split.length !== currentChunk.chunks.length){
            //try translating one by one
            for(let i = 0; i < currentChunk.chunks.length; i++){
                currentChunk.resolvers[i](
                    await translate(currentChunk.chunks[i]
                , reverse, chunkTranslateOpts))
            }
            return
        }
        
        for(let i = 0; i < Math.min(split.length, currentChunk.resolvers.length); i++){
            console.log(split[i])
            currentChunk.resolvers[i](split[i])
        }


    }

    async function translateNodeText(node:Node, reprocessDisplayScript:boolean = false) {
        if(node.textContent.trim().length !== 0){
            if(needSuperChunkedTranslate()){
                const prm = new Promise<string>((resolve) => {
                    translateTranslationChunks(false, node.textContent.length)
                    translationChunks[translationChunks.length-1].resolvers.push(resolve)
                    translationChunks[translationChunks.length-1].chunks.push(node.textContent)
                })
    
                node.textContent = await prm
                return
            }

            const translateChunks = (node.textContent || '').split(/\n\n+/g);
            let translatedChunksPromises: Promise<string>[] = [];
            for (const chunk of translateChunks) {
                const translatedPromise = translate(chunk, reverse, chunkTranslateOpts);
                translatedChunksPromises.push(translatedPromise);
            }

            const translatedChunks = await Promise.all(translatedChunksPromises);
            let translated = translatedChunks.join("\n\n");
            if (options?.abortSignal?.aborted) return
            if (!reprocessDisplayScript || options?.skipDisplay) {
                node.textContent = translated;
                return;
            }
            
            const { data: processedTranslated } = await processScriptFull(
                alwaysExistChar,
                translated,
                "editdisplay",
                chatID
            );
            // If the translation is the same, don't replace the node
            if (translated == processedTranslated) {
                node.textContent = processedTranslated;
                applyMarkdownToNode(node)
                return;
            }

            // Replace the old node with the new one
            const newNode = dom.createElement(
                node.nodeType === Node.TEXT_NODE ? "span" : node.nodeName
            );
            newNode.innerHTML = processedTranslated;
            node.parentNode.replaceChild(newNode, node);
            applyMarkdownToNode(newNode);
        }
    }

    // Recursive function to translate all text nodes
    async function translateNode(node: Node, parent?: Node): Promise<void> {
        if (node.nodeType === Node.TEXT_NODE) {
            // Translate the text content of the node
            if(node.textContent && parent){
                const parentName = parent.nodeName.toLowerCase();
                if(parentName === 'script' || parentName === 'style'){
                    return
                }
                if(promises.length > 10){
                    await Promise.all(promises)
                    promises = []
                }
                promises.push(translateNodeText(node))
            }
        } else if(node.nodeType === Node.ELEMENT_NODE) {
            // Translate child nodes
            //skip if it's a script or style tag
            if(node.nodeName.toLowerCase() === 'script' || node.nodeName.toLowerCase() === 'style'){
                return
            }
            // combineTranslation feature
            if (
                db.combineTranslation &&
                node.nodeName.toLowerCase() === "p" &&
                node instanceof HTMLElement
            ) {
                const children = Array.from(node.childNodes);
                const blacklist = ["img", "iframe", "script", "style", "div", "button", "audio", "video"];
                const hasBlacklistChild = children.some((child) =>
                    blacklist.includes(child.nodeName.toLowerCase())
                );
                if (!hasBlacklistChild && (node as Element)?.getAttribute('translate') !== 'no'){
                    const text = getNodetextToSentence(node);
                    const sentences = text.split("\n");
                    if (sentences.length > 1) {
                        // Multiple sentences seperated by <br> tags
                        // reconstruct the p tag
                        node.innerHTML = "";
                        for (const sentence of sentences) {
                            const newNode = document.createElement("span");
                            newNode.textContent = sentence;
                            node.appendChild(newNode);
                            await translateNodeText(newNode, true);
                            node.appendChild(document.createElement("br"));
                        }
                    } else {
                        // Single sentence
                        node.innerHTML = sentences[0];
                        await translateNodeText(node, true);
                    }
                    return;
                }
            }

            for (const child of Array.from(node.childNodes)) {
                if(node.nodeType === Node.ELEMENT_NODE && (node as Element)?.getAttribute('translate') === 'no'){
                    continue
                }
                await translateNode(child, node);
            }
        }
    }
    

    // Start translation from the body element
    await translateNode(dom.body);

    await translateTranslationChunks(true, 0)

    await Promise.all(promises)
    if (options?.abortSignal?.aborted) return html
    // Serialize the DOM back to HTML
    const serializer = new XMLSerializer();
    let translatedHTML = serializer.serializeToString(dom);
    // Remove the outer <html|body|head> tags
    translatedHTML = translatedHTML.replace(/<\/?(html|body|head)[^>]*>/g, '');

    if (hadError) {
        options?.onError?.(lastError || 'Translation failed')
    } else if (htmlCacheKey && isUsableTranslation(translatedHTML)) {
        htmlTranslateCache.set(htmlCacheKey, translatedHTML)
        try {
            await setPersistentHtmlCache(htmlCacheKey, translatedHTML)
        } catch (err) {
            console.warn('[translator] failed to persist HTML translation cache:', err)
            options?.onPersistError?.(err)
        }
        options?.onCacheState?.(false)
    }

    translatedHTML = applyEdittransRegex(translatedHTML, charArg, alwaysExistChar, chatID);

    // console.log(html)
    // console.log(translatedHTML)
    // Return the translated HTML, excluding the outer <body> tags if needed
    return translatedHTML
}

function needSuperChunkedTranslate(){
    return getDatabase().translatorType === 'deeplX'
}

async function translateLLM(
    text:string,
    arg:{
        to:string,
        from:string,
        regenerate?:boolean,
        translatorNote?:string,
        abortSignal?:AbortSignal,
        onCacheState?:(cached:boolean) => void,
        onError?:(error:string) => void,
        onPersistError?:(error:unknown) => void,
    }
):Promise<string>{
    if(!text.trim()){
        return text
    }
    if(!arg.regenerate){
        // A cached translation (stored, imported or edited) wins over the
        // session's empty-reply marker.
        const cacheMatch = isCoreRuntime() ? undefined : llmTranslateCache.get(text)
        if(isUsableTranslation(cacheMatch)){
            arg.onCacheState?.(true)
            return cacheMatch
        }
        let persistedCacheMatch: string | null = null
        try {
            persistedCacheMatch = await getPersistentLLMCache(text)
        } catch (err) {
            console.warn('[translator] failed to read persistent LLM translation cache:', err)
        }
        if (isUsableTranslation(persistedCacheMatch)) {
            arg.onCacheState?.(true)
            return persistedCacheMatch
        }
        if(llmEmptyReplies.has(text)){
            arg.onCacheState?.(true)
            return ''
        }
    }
    // The cache is looked up (above) with the original text, so it must be stored
    // under the same key. `text` gets mutated below for the request; storing under
    // the mutated string made every <style>-bearing message a permanent cache miss
    // that re-billed the LLM and piled up orphan entries.
    const cacheKey = text
    const styleDecodeRegex = /\<risu-style\>(.+?)\<\/risu-style\>/gms
    let styleDecodes:string[] = []
    text = text.replace(styleDecodeRegex, (match, p1) => {
        styleDecodes.push(p1)
        return `<style-data style-index="${styleDecodes.length-1}"></style-data>`
    })

    const db = getDatabase()
    const charIndex = get(selectedCharID)
    const currentChar = db.characters[charIndex]
    let translatorNote = ""
    console.log(arg.translatorNote)
    if(arg.translatorNote){
        translatorNote = arg.translatorNote
    }
    else if (currentChar?.type === "character") {
        translatorNote = currentChar.translatorNote ?? ""
    } else {
        translatorNote = ""
    }
    console.log(translatorNote)

    let formated:OpenAIChat[] = []
    const preset = getCurrentTranslatorPreset()
    let prompt = preset.prompt || defaultTranslatorPrompt
    let parsedPrompt = parseChatML(prompt.replaceAll('{{slot::from}}', arg.from).replaceAll('{{slot}}', arg.to).replaceAll('{{solt::content}}', text).replaceAll('{{slot::content}}', text).replaceAll('{{slot::tnote}}', translatorNote))
    if(parsedPrompt){
        formated = parsedPrompt
    }
    else{
        prompt = prompt.replaceAll('{{slot}}', arg.to).replaceAll('{{slot::tnote}}', translatorNote).replaceAll('{{slot::from}}', arg.from)
        formated = [
            {
                'role': 'system',
                'content': prompt
            },
            {
                'role': 'user',
                'content': text
            }
        ]
    }
    if (arg.abortSignal?.aborted) return cacheKey
    const rq = await requestChatData({
        formated,
        bias: {},
        useStreaming: false,
        noMultiGen: true,
        maxTokens: preset.maxResponse,
    }, 'translate', arg.abortSignal ?? null)
    if (arg.abortSignal?.aborted) return cacheKey

    if(rq.type === 'fail'){
        notifyError(rq.result)
        arg.onError?.(rq.result || 'Translation request failed')
        return cacheKey
    }
    if(rq.type === 'streaming' || rq.type === 'multiline'){
        notifyError('Unexpected response type')
        arg.onError?.('Unexpected response type')
        return cacheKey
    }
    const result = rq.result.replace(/<style-data style-index="(\d+)" ?\/?>/g, (match, p1) => {
        return styleDecodes[parseInt(p1)] ?? ''
    }).replace(/<\/style-data>/g, '')
    if(isUsableTranslation(result)){
        llmEmptyReplies.delete(cacheKey)
        llmTranslateCache.set(cacheKey, result)
        try {
            await setPersistentLLMCache(cacheKey, result)
        } catch (err) {
            console.warn('[translator] failed to persist LLM translation cache:', err)
            arg.onPersistError?.(err)
        }
    }
    else{
        llmEmptyReplies.add(cacheKey)
    }
    arg.onCacheState?.(false)
    return result
}

export async function clearLLMCache(): Promise<void> {
    llmTranslateCache.clear()
    llmReversePairs.clear()
    llmEmptyReplies.clear()
    await clearPersistentPrefix(llmTranslateCachePrefix)
}

export async function getLLMCache(text:string):Promise<string | null>{
    // A phone can edit, import or clear entries without restarting the core.
    const cached = isCoreRuntime() ? await getPersistentLLMCache(text)
        : llmTranslateCache.get(text) ?? await getPersistentLLMCache(text)
    return isUsableTranslation(cached) ? cached : null
}

export async function searchLLMCache(partialKey:string):Promise<{key: string, value: string}[]>{
    const results:{key: string, value: string}[] = []
    for(const [key, value] of llmTranslateCache){
        if(key.includes(partialKey)){
            results.push({key, value})
        }
    }
    const storageKeys = await listPersistentKeys(llmTranslateCachePrefix)
    for (const storageKey of storageKeys) {
        const payload = await readPersistentJson<{ key: string, value: string }>(storageKey)
        if (!payload || !payload.key.includes(partialKey)) {
            continue
        }
        if (results.some((entry) => entry.key === payload.key)) {
            continue
        }
        llmTranslateCache.set(payload.key, payload.value)
        results.push(payload)
    }
    return results
}

export async function setLLMCache(key:string, value:string):Promise<void>{
    await setPersistentLLMCache(key, value)
    if(isUsableTranslation(value)) llmEmptyReplies.delete(key)
    else llmEmptyReplies.add(key)
    llmTranslateCache.set(key, value)
}

export async function exportLLMCacheAsJSON():Promise<Record<string, string>>{
    const result:Record<string, string> = {}
    for(const [key, value] of llmTranslateCache){
        result[key] = value
    }
    const storageKeys = await listPersistentKeys(llmTranslateCachePrefix)
    for (const storageKey of storageKeys) {
        const payload = await readPersistentJson<{ key: string, value: string }>(storageKey)
        if (payload && !(payload.key in result)) {
            result[payload.key] = payload.value
        }
    }
    return result
}

export async function importLLMCacheFromJSON(data:Record<string, string>):Promise<{count: number, failed: number}>{
    let count = 0
    let failed = 0
    for(const [key, value] of Object.entries(data)){
        try {
            await setLLMCache(key, value)
            count++
        } catch {
            failed++
        }
    }
    return {count, failed}
}


interface pEdittransScript {
    script: customscript
    flag: string
    order: number
    actions: string[]
}

export function applyEdittransRegex(
      text: string,
      charArg: simpleCharacterArgument | string,
      alwaysExistChar: character | simpleCharacterArgument,
      chatID = -1
  ): string {
      if (charArg === '') return text

      const db = getDatabase()
      let scripts: customscript[] = []
      scripts = (db.presetRegex ?? []).concat(getModuleRegexScripts() ?? []).concat(alwaysExistChar?.customscript ?? [])

      const parsedScripts: pEdittransScript[] = []
      let orderChanged = false

      for (const script of scripts) {
          if (script.type !== 'edittrans') {
              continue
          }
          if (!script.in) {
              continue
          }

          let flag = 'g'
          if (script.ableFlag) {
              flag = script.flag || 'g'
          }

          let order = 0
          const actions: string[] = []

          //parse custom flags, same as processScriptFull
          flag = flag.replace(/<(.+?)>/g, (v: string, p1: string) => {
              const meta = p1.split(',').map((v) => v.trim())
              for (const m of meta) {
                  if (m.startsWith('order ')) {
                      order = parseInt(m.substring(6))
                      orderChanged = true
                  }
                  else {
                      actions.push(m)
                  }
              }

              return ''
          })

          if (actions.includes('move_top') || actions.includes('move_bottom')) {
              flag = flag.replace('g', '') //temperary fix
          }

          //remove unsupported flag
          flag = flag.trim().replace(/[^dgimsuvy]/g, '')

          //remove repeated flags
          flag = flag.split('').filter((v, i, a) => a.indexOf(v) === i).join('')

          if (flag.length === 0) {
              flag = 'u'
          }

          parsedScripts.push({ script, flag, order, actions })
      }

      if (orderChanged) {
          parsedScripts.sort((a, b) => b.order - a.order) //sort by order
      }

      for (const pscript of parsedScripts) {
          try {
              const script = pscript.script

              let input = script.in
              if (pscript.actions.includes('cbs')) {
                  input = risuChatParser(input, { chatID: chatID })
              }

              const reg = new RegExp(input, pscript.flag)
              const outScript = script.out.replaceAll("$n", "\n")

              if (pscript.actions.includes('move_top') || pscript.actions.includes('move_bottom')) {
                  const isGlobal = pscript.flag.includes('g')
                  const matchAll = isGlobal ? text.matchAll(reg) : [text.match(reg)]
                  text = text.replace(reg, "")
                  for (const matched of matchAll) {
                      if (matched) {
                          const inData = matched[0]
                          const out = outScript
                              .replace(/(?<!\$)\$[0-9]+/g, (v) => {
                                  const index = parseInt(v.substring(1))
                                  if (index < matched.length) {
                                      return matched[index]
                                  }
                                  return v
                              })
                              .replace(/\$\&/g, inData)
                              //kept identical to processScriptFull, where parseInt on a group name never resolves
                              .replace(/(?<!\$)\$<([^>]+)>/g, (v) => {
                                  const groupName = parseInt(v.substring(2, v.length - 1))
                                  if (matched.groups && matched.groups[groupName]) {
                                      return matched.groups[groupName]
                                  }
                                  return v
                              })
                          if (pscript.actions.includes('move_top')) {
                              text = out + '\n' + text
                          }
                          else {
                              text = text + '\n' + out
                          }
                      }
                  }
              }
              else {
                  text = text.replace(reg, outScript)
              }
          } catch (error) {
              console.error(error)
          }
      }
      return text
  }
