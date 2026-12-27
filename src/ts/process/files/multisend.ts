import { getDatabase, setDatabase } from 'src/ts/storage/database.svelte';
import { selectedCharID } from 'src/ts/stores.svelte';
import { get } from 'svelte/store';
import { sendChat } from '../index.svelte';
import { endAllGenerations } from '../generationState';
import { downloadFile } from 'src/ts/globalApi.svelte';
import { HypaProcesser } from '../memory/hypamemory';
import { BufferToText as BufferToText, selectMultipleFile } from 'src/ts/util';
import { notifyError } from 'src/ts/alert';
import { postInlayAsset } from './inlays';
import { buildPoEntryPrompt, deriveTranslatedPoFileName, parsePoFile, rebuildPoFile } from './poFile';

type sendFileArg = {
    file:string
    query:string
    fileName?:string
}

async function sendPofile(arg:sendFileArg){
    const parsed = parsePoFile(arg.file)
    if (!parsed.ok) {
        const { language } = await import('src/lang')
        notifyError(language.poInvalidFormat + parsed.error)
        return
    }
    if (parsed.file.entries.length === 0) {
        const { language } = await import('src/lang')
        notifyError(language.poEmptyFile)
        return
    }

    const db = getDatabase()
    const charIdx = get(selectedCharID)
    const currentChar = db?.characters?.[charIdx]
    const currentChat = currentChar?.chats?.[currentChar.chatPage]
    if (!currentChar || !currentChat) {
        const { language } = await import('src/lang')
        notifyError(language.errors.chatLoadFailed)
        return
    }

    const [{ isCoreRuntime }, { isNodeServer }, { isServerCoreEnabled, sendBatch }] = await Promise.all([
        import('src/ts/core/coreFlag'),
        import('src/ts/platform'),
        import('src/ts/core/coreClient'),
    ])
    if (!isCoreRuntime() && (isNodeServer || isServerCoreEnabled())) {
        try {
            await sendBatch({
                kind: 'po',
                chaId: currentChar.chaId,
                chatId: currentChat.id,
                fileName: arg.fileName || 'file.po',
                content: arg.file,
            })
        } catch (err) {
            notifyError(err)
        }
        return
    }

    const targetChaId = currentChar.chaId
    const targetChatId = currentChat.id
    const translations = new Map<number, string>()
    for (const entry of parsed.file.entries) {
        const latestDb = getDatabase()
        const targetChar = latestDb.characters.find((c) => c?.chaId === targetChaId)
        const targetChatIdx = targetChar ? targetChar.chats.findIndex((c) => c?.id === targetChatId) : -1
        const targetChat = targetChar && targetChatIdx >= 0 ? targetChar.chats[targetChatIdx] : null
        if (!targetChar || !targetChat) break

        const beforeLen = targetChat.message.length
        targetChat.message.push({
            role: 'user',
            data: buildPoEntryPrompt(entry),
        })
        const outputs = new Set<string>()
        let generated = false
        try {
            generated = await sendChat(-1, {
                onOutputMessage: (id) => outputs.add(id),
            })
        } finally {
            endAllGenerations()
        }
        if (!generated) continue
        const afterDb = getDatabase()
        const afterChar = afterDb.characters.find((c) => c?.chaId === targetChaId)
        const afterChat = afterChar?.chats.find((c) => c?.id === targetChatId)
        if (!afterChat) break
        for (let m = afterChat.message.length - 1; m > beforeLen; m--) {
            const msg = afterChat.message[m]
            if (msg?.role === 'char' && ((msg.chatId && outputs.has(msg.chatId)) || outputs.size === 0) && typeof msg.data === 'string') {
                translations.set(entry.index, msg.data)
                break
            }
        }
    }
    const rebuilt = rebuildPoFile(parsed.file, translations)
    await downloadFile(deriveTranslatedPoFileName(arg.fileName), rebuilt)
}

async function sendPDFFile(arg:sendFileArg) {
    const pdfjsLib = (await import('pdfjs-dist'));
    const pdfjsWorker = await import('pdfjs-dist/build/pdf.worker?worker&url');
    pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker.default;
    const pdf = await pdfjsLib.getDocument({data: arg.file}).promise;
    const texts:string[] = []
    for(let i = 1; i<=pdf.numPages; i++){
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const items = content.items as {str:string}[];
        for(const item of items){
            texts.push(item.str)
        }
    }
    console.log(texts)
    const hypa = new HypaProcesser()
    hypa.addText(texts)
    const result = await hypa.similaritySearch(arg.query)
    let message = ''
    for(let i = 0; i<result.length; i++){
        message += "\n" + result[i]
        if(i>5){
            break
        }
    }
    console.log(message)
    return Buffer.from(`<File>\n${message}\n</File>\n`).toString('base64')
}

async function sendTxtFile(arg:sendFileArg) {
    const lines = arg.file.split('\n').filter((a) => {
        return a !== ''
    })
    const hypa = new HypaProcesser()
    hypa.addText(lines)
    const result = await hypa.similaritySearch(arg.query)
    let message = ''
    for(let i = 0; i<result.length; i++){
        message += "\n" + result[i]
        if(i>5){
            break
        }
    }
    console.log(message)
    return Buffer.from(`<File>\n${message}\n</File>\n`).toString('base64')
}

async function sendXMLFile(arg:sendFileArg) {
    const hypa = new HypaProcesser()
    let nodeTexts:string[] = []
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(arg.file, "text/xml");
    const nodes = xmlDoc.getElementsByTagName('*')
    for(const node of nodes){
        nodeTexts.push(node.textContent)
    }
    hypa.addText(nodeTexts)
    const result = await hypa.similaritySearch(arg.query)
    let message = ''
    for(let i = 0; i<result.length; i++){
        message += "\n" + result[i]
        if(i>5){
            break
        }
    }
    console.log(message)
    return Buffer.from(`<File>\n${message}\n</File>\n`).toString('base64')    
}

type postFileResult = postFileResultAsset | postFileResultVoid | postFileResultText

type postFileResultAsset = {
    data: string,
    type: 'asset',
}

type postFileResultVoid = {
    type: 'void',
}

type postFileResultText = {
    data: string,
    type: 'text',
    name: string
}
// Only media accepted by both the chat uploader and the server inlay writer.
const droppableMedia = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'wav', 'mp3', 'ogg', 'flac', 'mp4', 'webm'])

export function isChatDropFile(file: Pick<File, 'name'>) {
    return droppableMedia.has(file.name.split('.').at(-1)?.toLowerCase() ?? '')
}

export async function postChatFile(query:string|{
    name:string,
    data:Uint8Array
}):Promise<postFileResult[]>{
    const files = typeof(query) === 'string' ? (await selectMultipleFile([
        //image format
        'jpg',
        'jpeg',
        'png',
        'webp',
        'gif',
        'avif',

        //audio format
        'wav',
        'mp3',
        'ogg',
        'flac',

        //video format
        'mp4',
        'webm',
        'mpeg',
        'avi',

        //other format
        'po',
        // 'pdf',
        'txt'
    ])) : [query]

    if(!files){
        return null
    }

    const xquery = typeof(query) === 'string' ? query : ''
    const results: postFileResult[] = []

    for(const file of files){
        const extention = file.name.split('.').at(-1)?.toLowerCase()
        console.log(extention)

        switch(extention){
            case 'po':{
                let content: string
                try {
                    // Keep any BOM and reject undecodable bytes before sending text to the model.
                    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.data)
                } catch {
                    const { language } = await import('src/lang')
                    notifyError(language.poInvalidEncoding, { description: file.name, source: 'attachment' })
                    break
                }
                await sendPofile({
                    file: content,
                    query: xquery,
                    fileName: file.name,
                })
                results.push({
                    type: 'void'
                })
                break
            }
            case 'pdf':{
                results.push({
                    type: 'text',
                    data: await sendPDFFile({
                        file: BufferToText(file.data),
                        query: xquery
                    }),
                    name: file.name
                })
                break
            }
            case 'xml':{
                results.push({
                    type: 'text',
                    data: await sendXMLFile({
                        file: BufferToText(file.data),
                        query: xquery
                    }),
                    name: file.name
                })
                break
            }

            //image format
            case 'jpg':
            case 'jpeg':
            case 'png':
            case 'webp':
            case 'gif':
            case 'avif':

            //audio format
            case 'wav':
            case 'mp3':
            case 'ogg':
            case 'flac':

            //video format
            case 'mp4':
            case 'webm':
            case 'mpeg':
            case 'avi':{
                try {
                    const postData = await postInlayAsset(file)
                    if (postData) results.push({ data: postData, type: 'asset' })
                } catch (error) {
                    // A single unreadable file must not drop other attachments.
                    notifyError(error, { description: file.name, source: 'attachment' })
                }
                break
            }
            case 'txt':{
                results.push({
                    type: 'text',
                    data: await sendTxtFile({
                        file: BufferToText(file.data),
                        query: xquery
                    }),
                    name: file.name
                })
                break
            }
        }
    }

    return results
}