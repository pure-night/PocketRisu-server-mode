import { notifyError } from "../alert";
import { getCurrentCharacter, getDatabase, type character } from "../storage/database.svelte";
import { runTranslator, translateVox } from "../translator/translator";
import { globalFetch, loadAsset } from "../globalApi.svelte";
import { language } from "src/lang";
import { sleep } from "../util";
import { runVITS } from "./transformers";
import { isCoreRuntime } from "../core/coreFlag";
import { ttsAfterInCore, ttsBeforeInCore } from 'src/ts/core/coreCalls'
import {
    getTTSPreprocessors,
    getTTSPostprocessors,
    runHookPipeline,
    type BeforeTTSContext,
    type BeforeTTSResult,
    type AfterTTSContext,
    type AfterTTSResult,
} from "./ttsHooks";

export type DeviceSynthesisTTSMode = 'webspeech' | 'vits'
export type ExternalApiTTSMode = 'elevenlab' | 'VOICEVOX' | 'openai' | 'novelai' | 'huggingface' | 'gptsovits' | 'fishspeech'

const DEVICE_SYNTHESIS_TTS_MODES = new Set<string>(['webspeech', 'vits'])
const EXTERNAL_API_TTS_MODES = new Set<string>(['elevenlab', 'VOICEVOX', 'openai', 'novelai', 'huggingface', 'gptsovits', 'fishspeech'])

export function isDeviceSynthesisTTSMode(mode: string | undefined): mode is DeviceSynthesisTTSMode {
    return typeof mode === 'string' && DEVICE_SYNTHESIS_TTS_MODES.has(mode)
}

export function isExternalApiTTSMode(mode: string | undefined): mode is ExternalApiTTSMode {
    return typeof mode === 'string' && EXTERNAL_API_TTS_MODES.has(mode)
}

export type CoreTtsDispatchPayload =
    | {
        kind: 'device'
        ttsMode: DeviceSynthesisTTSMode
        characterId: string
        text: string
        voice?: string
    }
    | {
        kind: 'audio'
        ttsMode: string
        characterId: string
        audio: ArrayBuffer
        mimeType: string
        volume?: number
    }

type CoreTtsHandler = (payload: CoreTtsDispatchPayload) => Promise<void> | void
type CoreTtsErrorHandler = (error: string) => void
type CoreTtsAvailabilityCheck = () => boolean

let coreTtsHandler: CoreTtsHandler | null = null
let coreTtsErrorHandler: CoreTtsErrorHandler | null = null
let coreTtsAvailabilityCheck: CoreTtsAvailabilityCheck | null = null

export function setCoreTtsHandlers(
    handler: CoreTtsHandler | null,
    onError: CoreTtsErrorHandler | null = null,
    canDispatch: CoreTtsAvailabilityCheck | null = null,
): () => void {
    coreTtsHandler = handler
    coreTtsErrorHandler = onError
    coreTtsAvailabilityCheck = canDispatch
    return () => {
        if (coreTtsHandler === handler) coreTtsHandler = null
        if (coreTtsErrorHandler === onError) coreTtsErrorHandler = null
        if (coreTtsAvailabilityCheck === canDispatch) coreTtsAvailabilityCheck = null
    }
}

function hasCoreTtsReceiver(): boolean {
    if (!coreTtsHandler) return false
    return coreTtsAvailabilityCheck ? coreTtsAvailabilityCheck() : true
}

function reportTtsError(message: string): void {
    if (isCoreRuntime()) {
        console.warn('[core] TTS error:', message)
        coreTtsErrorHandler?.(message)
        return
    }
    notifyError(message)
}

function toArrayBuffer(data: ArrayBuffer | Uint8Array): ArrayBuffer {
    if (data instanceof Uint8Array) {
        return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
    }
    return data
}

let sourceNode:AudioBufferSourceNode = null

/**
 * Run every registered TTS postprocessor hook against the audio bytes, honoring
 * replacement audio / mimeType / skip semantics. Before each hook invocation a
 * fresh slice of the current base audio is handed to the hook as its disposable
 * copy — the plugin sandbox postMessage layer transfers that buffer into the
 * iframe and neuters it on the host side, so reusing a single slice across
 * multiple hooks would leave all hooks after the first with a detached buffer.
 *
 * Returns the final audio bytes (possibly replaced by a hook), the final
 * mimeType, and whether a hook requested a skip.
 */
export async function runPostprocessorPipeline(
    audio: ArrayBuffer,
    mimeType: string,
    ctx: { ttsMode: string; characterId: string },
): Promise<{ audio: ArrayBuffer; mimeType: string; skip: boolean }> {
    if (!isCoreRuntime()) {
        const inCore = await ttsAfterInCore({ audio, mimeType, ...ctx })
        if (inCore) return inCore
    }
    const hooks = getTTSPostprocessors();
    if (hooks.length === 0) return { audio, mimeType, skip: false };

    let currentAudio = audio;
    let currentMime = mimeType;

    for (const hook of hooks) {
        const disposable = currentAudio.slice(0); // fresh clone per hook
        let result: AfterTTSResult | void;
        try {
            result = await Promise.resolve().then(() =>
                hook({
                    audio: disposable,
                    mimeType: currentMime,
                    ttsMode: ctx.ttsMode,
                    characterId: ctx.characterId,
                })
            );
        } catch (err) {
            console.error('[TTS postprocessor] threw, continuing with next hook:', err);
            continue;
        }

        if (!result) continue;
        if (result.skip) return { audio: currentAudio, mimeType: currentMime, skip: true };
        if (result.audio && result.audio.byteLength > 0) currentAudio = result.audio;
        if (typeof result.mimeType === 'string' && result.mimeType) currentMime = result.mimeType;
    }

    return { audio: currentAudio, mimeType: currentMime, skip: false };
}

export async function playSynthesizedAudio(
    audio: ArrayBuffer, _mimeType: string, volume?: number, canPlay?: () => boolean,
): Promise<void> {
    if (isCoreRuntime()) return
    const audioContext = new AudioContext();
    const decoded = await audioContext.decodeAudioData(audio.slice(0));
    if (canPlay && !canPlay()) {
        await audioContext.close()
        return
    }
    sourceNode = audioContext.createBufferSource();
    sourceNode.buffer = decoded;
    if (volume !== undefined && Number.isFinite(volume) && volume !== 1.0) {
        const gainNode = audioContext.createGain();
        gainNode.gain.value = volume;
        sourceNode.connect(gainNode);
        gainNode.connect(audioContext.destination);
    } else {
        sourceNode.connect(audioContext.destination);
    }
    sourceNode.start();
}

export async function playDeviceSynthesizedTTS(
    character: character | null | undefined,
    ttsMode: DeviceSynthesisTTSMode,
    text: string,
    voice?: string,
    canPlay?: () => boolean,
): Promise<void> {
    if (isCoreRuntime() || !text || (canPlay && !canPlay())) return
    if (ttsMode === 'webspeech') {
        if (typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined') {
            const utterThis = new SpeechSynthesisUtterance(text);
            const voices = speechSynthesis.getVoices();
            const preferredVoice = voice ?? character?.ttsSpeech
            let voiceIndex = 0
            for (let i = 0; i < voices.length; i++) {
                if (voices[i].name === preferredVoice) {
                    voiceIndex = i
                }
            }
            if (voices[voiceIndex]) {
                utterThis.voice = voices[voiceIndex]
            }
            speechSynthesis.speak(utterThis)
        }
        return
    }
    if (ttsMode === 'vits') {
        await runVITS(text, character?.vits, canPlay)
    }
}

async function playAudio(
    audio: ArrayBuffer,
    mimeType: string,
    ctx: { ttsMode: string; characterId: string },
    volume?: number,
): Promise<void> {
    const processed = await runPostprocessorPipeline(audio, mimeType, ctx);
    if (processed.skip) return;

    if (isCoreRuntime()) {
        await coreTtsHandler?.({
            kind: 'audio',
            ttsMode: ctx.ttsMode,
            characterId: ctx.characterId,
            audio: processed.audio,
            mimeType: processed.mimeType,
            ...(volume !== undefined ? { volume } : {}),
        })
        return
    }

    await playSynthesizedAudio(processed.audio, processed.mimeType, volume)
}

export async function sayTTS(character:character,text:string) {
    try {
        if(!character){
            const v = getCurrentCharacter()
            character = v
        }

        if(!character || !text){
            return
        }

        if (isCoreRuntime()) {
            if (!character.ttsMode || character.ttsMode === 'none') {
                return
            }
            if (!hasCoreTtsReceiver()) {
                return
            }
        }
    
        let db = getDatabase()
        text = text.replace(/\*/g,'')
    
        if(character.ttsReadOnlyQuoted){
            const matches = text.match(/["「](.*?)["」]/g)
            if(matches && matches.length > 0){
                text = matches.map(match => match.slice(1, -1)).join("");
            }
            else{
                text = ''
            }
        }

        const beforeContext: BeforeTTSContext = { text, ttsMode: character.ttsMode ?? '', characterId: character.chaId }
        const beforeResult = (isCoreRuntime() ? null : await ttsBeforeInCore(beforeContext))
            ?? await runHookPipeline<BeforeTTSContext, BeforeTTSResult>(getTTSPreprocessors(), beforeContext);
        if (beforeResult.skip) {
            return;
        }
        text = beforeResult.ctx.text;

        if (isCoreRuntime()) {
            if (!hasCoreTtsReceiver()) {
                return
            }
            if (!text.trim()) {
                return
            }
            if (isDeviceSynthesisTTSMode(character.ttsMode)) {
                await coreTtsHandler?.({
                    kind: 'device',
                    ttsMode: character.ttsMode,
                    characterId: character.chaId,
                    text,
                    ...(character.ttsSpeech ? { voice: character.ttsSpeech } : {}),
                })
                return
            }
            if (!isExternalApiTTSMode(character.ttsMode)) {
                return
            }
        }

        switch(character.ttsMode){
            case "webspeech":{
                await playDeviceSynthesizedTTS(character, 'webspeech', text)
                break
            }
            case "elevenlab": {
                const da = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${character.ttsSpeech}`, {
                    body: JSON.stringify({
                        text: text,
                        model_id: "eleven_multilingual_v2"
                    }),
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        'xi-api-key': db.elevenLabKey || undefined
                    }
                })
                if(da.status >= 200 && da.status < 300){
                    const buffer = await da.arrayBuffer()
                    const mimeType = da.headers.get('content-type') || 'audio/mpeg'
                    await playAudio(buffer, mimeType, { ttsMode: character.ttsMode ?? '', characterId: character.chaId })
                }
                else{
                    reportTtsError(await da.text())
                }
                break
            }
            case "VOICEVOX": {
                const jpText = await translateVox(text)
                const query = await fetch(`${db.voicevoxUrl}/audio_query?text=${encodeURIComponent(jpText)}&speaker=${character.ttsSpeech}`, {
                    method: 'POST',
                    headers: { "Content-Type": "application/json"},
                })
                if (query.status == 200){
                    const queryJson = await query.json();
                    const bodyData = {
                        accent_phrases: queryJson.accent_phrases,
                        speedScale: character.voicevoxConfig.SPEED_SCALE,
                        pitchScale: character.voicevoxConfig.PITCH_SCALE,
                        volumeScale: character.voicevoxConfig.VOLUME_SCALE,
                        intonationScale: character.voicevoxConfig.INTONATION_SCALE,
                        prePhonemeLength: queryJson.prePhonemeLength,
                        postPhonemeLength: queryJson.postPhonemeLength,
                        outputSamplingRate: queryJson.outputSamplingRate,
                        outputStereo: queryJson.outputStereo,
                        kana: queryJson.kana,
                    }
                    const getVoice = await fetch(`${db.voicevoxUrl}/synthesis?speaker=${character.ttsSpeech}`, {
                        method: 'POST',
                        headers: { "Content-Type": "application/json"},
                        body: JSON.stringify(bodyData),
                    })
                    if (getVoice.status == 200 && getVoice.headers.get('content-type') === 'audio/wav'){
                        await playAudio(await getVoice.arrayBuffer(), 'audio/wav', { ttsMode: character.ttsMode ?? '', characterId: character.chaId })
                    } else {
                        reportTtsError(`VOICEVOX synthesis failed (${getVoice.status})`)
                    }
                } else {
                    reportTtsError(`VOICEVOX audio_query failed (${query.status})`)
                }
                break
            }
            case 'openai':{
                const cfg = character.oaiTTSConfig?.enabled ? character.oaiTTSConfig : null
                const baseURL = (cfg?.baseURL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
                const apiKey  = (cfg?.apiKey || db.openAIKey || '').trim()
                const model   = cfg?.model || 'tts-1'
                const voice   = cfg?.voice || character.oaiVoice || 'alloy'
                const format  = cfg?.format || 'mp3'

                const res = await globalFetch(`${baseURL}/audio/speech`, {
                    logCategory: 'tts',
                    logSource: 'tts',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(apiKey ? { 'Authorization': 'Bearer ' + apiKey } : {}),
                    },
                    body: {
                        model,
                        input: text,
                        voice,
                        response_format: format,
                        
                    },
                    rawResponse: true,
                })
                const dat = res.data
    
                if(res.ok){
                    try {
                        const audio = toArrayBuffer(dat instanceof Uint8Array ? dat : Buffer.from(dat))
                        await playAudio(audio, 'audio/mpeg', { ttsMode: character.ttsMode ?? '', characterId: character.chaId })
                    } catch (error) {
                        reportTtsError(language.errors.httpError + `${error}`)
                    }
                }
                else{
                    if(dat.error && dat.error.message){                    
                        reportTtsError((language.errors.httpError + `${dat.error.message}`))
                    }
                    else{                    
                        reportTtsError((language.errors.httpError + `${Buffer.from(res.data).toString()}`))
                    }
                }
                break;
    
            }
            case 'novelai': {
                if(text === ''){
                    break;
                }
                const encodedText = encodeURIComponent(text);
                const encodedSeed = encodeURIComponent(character.naittsConfig.voice);

                const url = `https://api.novelai.net/ai/generate-voice?text=${encodedText}&voice=-1&seed=${encodedSeed}&opus=false&version=${character.naittsConfig.version}`;

                const response = await globalFetch(url, {
                    logCategory: 'tts',
                    logSource: 'tts',
                    method: 'GET',
                    headers: {
                        "Authorization": "Bearer " + db.NAIApiKey,
                    },
                    rawResponse: true
                });

                if (response.ok) {
                    await playAudio(toArrayBuffer(response.data), 'audio/wav', { ttsMode: character.ttsMode ?? '', characterId: character.chaId })
                } else {
                    reportTtsError("Error fetching or decoding audio data");
                }
                break;
            }
            case 'huggingface': {
                while(true){
                    if(character.hfTTS.language !== 'en'){
                        text = await runTranslator(text, false, 'en', character.hfTTS.language)
                    }
                    const response = await fetch(`https://router.huggingface.co/hf-inference/models/${character.hfTTS.model}`, {
                        method: 'POST',
                        headers: {
                            "Authorization": "Bearer " + db.huggingfaceKey,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            inputs: text,
                        })
                    });

                    if(response.status === 503 && response.headers.get('content-type') === 'application/json'){
                        const json = await response.json()
                        if(json.estimated_time){
                            await sleep(json.estimated_time * 1000)
                            continue
                        }
                    }
                    else if(response.status >= 400){
                        reportTtsError(language.errors.httpError + `${await response.text()}`)
                        return
                    }
                    else if (response.status === 200) {
                        const buffer = await response.arrayBuffer();
                        const mimeType = response.headers.get('content-type') || 'audio/wav'
                        await playAudio(buffer, mimeType, { ttsMode: character.ttsMode ?? '', characterId: character.chaId })
                    } else {
                        reportTtsError("Error fetching or decoding audio data");
                    }
                    return
                }
            }
            case 'vits':{
                await playDeviceSynthesizedTTS(character, 'vits', text)
                break;
            }
            case 'gptsovits':{
                const audio: Uint8Array = await loadAsset(character.gptSoVitsConfig.ref_audio_data.assetId);
                const base64Audio = btoa(new Uint8Array(audio).reduce((data, byte) => data + String.fromCharCode(byte), ''));

                const body = {
                    text: text,
                    text_lang: character.gptSoVitsConfig.text_lang,
                    ref_audio_path: undefined,
                    ref_audio_name: character.gptSoVitsConfig.ref_audio_data.fileName,
                    ref_audio_data: base64Audio,
                    prompt_text: undefined,
                    prompt_lang: character.gptSoVitsConfig.prompt_lang,
                    top_p: character.gptSoVitsConfig.top_p,
                    temperature: character.gptSoVitsConfig.temperature,
                    speed_factor: character.gptSoVitsConfig.speed,
                    top_k: character.gptSoVitsConfig.top_k,
                    text_split_method: character.gptSoVitsConfig.text_split_method,
                    parallel_infer: true,
                    // media_type: character.gptSoVitsConfig.ref_audio_data.fileName.split('.')[1],
                    ref_free: character.gptSoVitsConfig.use_long_audio || !character.gptSoVitsConfig.use_prompt,
                }

                if (character.gptSoVitsConfig.use_prompt){
                    body.prompt_text = character.gptSoVitsConfig.prompt
                }

                if (character.gptSoVitsConfig.use_auto_path){
                    console.log('auto')
                    const path = await globalFetch(`${character.gptSoVitsConfig.url}/get_path`, {
                        logCategory: 'tts',
                        logSource: 'tts',
                        method: 'GET',
                        headers: {
                            'Content-Type': 'application/json'
                        },
                        rawResponse: false,
                        plainFetchDeforce: true,
                    })
                    console.log(path)
                    if(path.ok){
                        body.ref_audio_path = path.data.message + '/public/audio/' + character.gptSoVitsConfig.ref_audio_data.fileName
                    }
                    else{
                        throw new Error('Failed to Auto get path')
                    }
                } else {
                    body.ref_audio_path = character.gptSoVitsConfig.ref_audio_path + '/public/audio/' + character.gptSoVitsConfig.ref_audio_data.fileName
                }
                console.log(body)

                const response = await globalFetch(`${character.gptSoVitsConfig.url}/tts`, {
                    logCategory: 'tts',
                    logSource: 'tts',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: body,
                    rawResponse: true,
                })
                console.log(response)

                if (response.ok) {
                    const mimeType = 'audio/wav'
                    const hookCtx = { ttsMode: character.ttsMode ?? '', characterId: character.chaId }
                    const volume = character.gptSoVitsConfig.volume
                    await playAudio(toArrayBuffer(response.data), mimeType, hookCtx, volume)
                } else {
                    const textBuffer: Uint8Array = response.data.buffer
                    const text = Buffer.from(textBuffer).toString('utf-8')
                    throw new Error(text);
                }
                break;
            }
            case 'fishspeech':{
                if (character.fishSpeechConfig.model._id === ''){
                    throw new Error('FishSpeech Model is not selected')
                }

                const body = {
                    text: text,
                    reference_id: character.fishSpeechConfig.model._id,
                    chunk_length: character.fishSpeechConfig.chunk_length,
                    normalize: character.fishSpeechConfig.normalize,
                    format: 'mp3',
                    mp3_bitrate: 192,
                }


                console.log(body)

                const response = await globalFetch(`https://api.fish.audio/v1/tts`, {
                    logCategory: 'tts',
                    logSource: 'tts',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${db.fishSpeechKey}`
                    },
                    body: body,
                    rawResponse: true,
                })
                console.log(response)

                if (response.ok) {
                    await playAudio(toArrayBuffer(response.data), 'audio/mpeg', { ttsMode: character.ttsMode ?? '', characterId: character.chaId })
                } else {
                    const textBuffer: Uint8Array = response.data.buffer
                    const text = Buffer.from(textBuffer).toString('utf-8')
                    throw new Error(text);
                }
                break;
            }
        }
    } catch (error) {
        reportTtsError(`TTS Error: ${error}`)
    }
}



export const oaiVoices = [
    'alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'
]

export function stopTTS(){
    if(sourceNode){
        sourceNode.stop()
    }
    if(speechSynthesis && SpeechSynthesisUtterance){
        speechSynthesis.cancel()
    }
}


export function getWebSpeechTTSVoices() {
    return speechSynthesis.getVoices().map(v => {
        return v.name
    })
}

export async function getElevenTTSVoices() {
    let db = getDatabase()

    const data = await fetch('https://api.elevenlabs.io/v1/voices', {
        headers: {
            'xi-api-key': db.elevenLabKey || undefined
        }
    })
    const res = await data.json()

    console.log(res)
    return res.voices
}

export async function getVOICEVOXVoices() {
    const db = getDatabase();
    const speakerData = await fetch(`${db.voicevoxUrl}/speakers`)
    const speakerList = await speakerData.json()
    const speakersInfo = speakerList.map((speaker) => {
      const styles = speaker.styles.map((style) => {
        return {name: style.name, id: `${style.id}`}
      })
      return {name: speaker.name, list: JSON.stringify(styles)}
    })
    speakersInfo.unshift({ name: "None", list: null})
    return speakersInfo;
}

export function getNovelAIVoices(){
    return [
        {
            gender: "UNISEX",
            voices: ['Anananan']
        },
        {
            gender: "FEMALE",
            voices: ['Aini', 'Orea', 'Claea', 'Lim', 'Aurae', 'Naia']
        },
        {
            gender: "MALE",
            voices: ['Aulon', 'Elei', 'Ogma', 'Raid', 'Pega', 'Lam']
        }
    ];
}

export function FixNAITTS(data:character){
    if (data.naittsConfig === undefined){
        // Mirror the defaults used by CharConfig.svelte's $effect.pre
        // initializer so that the NovelAI request URL — which templates
        // in `version` and branches on `customvoice` — gets valid values
        // instead of the literal string "undefined".
        data.naittsConfig = {
            customvoice: false,
            voice: 'Anananan',
            version: 'v2',
        }
    }

    return data
}
