import { isModelRequest, notePluginModelCall, setPostProcessOwner } from '../postProcessOrder';
import { assertDbFieldFilter, dropFieldFilteredKeys, FIELD_FILTERED_KEYS_TAG, patchReadsDatabase, projectDbValue, type DbFieldFilter } from "./databaseFieldAccess";
import { patchPluginDatabase } from "./pluginDatabasePatch";
import { allowedDbKeys, getV2PluginAPIs, handlePluginInstallViaPlugin, pluginV2, type EditFunction, type PluginV2ProviderArgument, type PluginV2ProviderOptions, type PluginV2ProviderResult, type RisuPlugin } from "../plugins.svelte";
import { customV3ProviderMetaStore, localProviderNames } from '../pluginProviders.svelte';
import { SandboxHost, inputCallScopes } from "./factory";
import { frameMirrorScript } from "./frameMirror";
import { isServerPluginUiEnabled } from "src/ts/core/pluginUiClient";
import { getCurrentChat, getDatabase, normalizeChat } from "src/ts/storage/database.svelte";
import { resolveClassicModelId } from "src/ts/process/request/modelPresetBinding";
import { fetchChatFromServer, saveChatToServer } from "src/ts/storage/chatStorage";
import { SafeLocalPluginStorage, tagWhitelist } from "../pluginSafeClass";
import { recordOwner, removeOwner, clearOwners } from "../pluginStorageMeta";
import * as pluginStorageStore from "../pluginStorageStore";
import DOMPurify from 'dompurify';
import { additionalChatMenu, additionalFloatingActionButtons, additionalHamburgerMenu, additionalSettingsMenu, alertStore as alertStateStore, bodyIntercepterStore, chatPanelStore, DBState, selectedCharID, type MenuDef } from "src/ts/stores.svelte";
import { v4 } from "uuid";
import { sleep } from "src/ts/util";
import { alertConfirm, alertError, alertNormal, alertNormalWait, notifyInfo } from "src/ts/alert";
import { language } from "src/lang";
import { checkCharOrder, flushSaves, forageStorage, getFetchLogs, requestImmediateSave, trackCharacterForSave } from "src/ts/globalApi.svelte";
import { fetchLogUrlForPlugin } from "./fetchLogUrl";
import { changeColorScheme, updateColorScheme, updateTextThemeAndCSS, type ColorScheme } from "src/ts/gui/colorscheme";
import { get } from "svelte/store";
import { registerMCPModule, unregisterMCPModule } from "src/ts/process/mcp/pluginmcp";
import { getInlayAssetForPlugin } from "src/ts/process/files/inlays";
import { getLLMCache, searchLLMCache } from "src/ts/translator/translator";
import { hasher, risuChatParser, type CbsConditions } from "src/ts/parser/parser.svelte";
import { LLMFlags, LLMFormat, LLMProvider, LLMTokenizer, type LLMModel } from "src/ts/model/types";
import { readPersistentJson, removePersistentKey, writePersistentJson } from "src/ts/storage/persistentKv";
import { createPluginPermissionGate, createPluginScriptHashGetter, getPluginPermissionKey, type PluginPermission, type PluginPermissionState } from "./pluginPermissionCache";
import { isCoreRuntime } from "src/ts/core/coreFlag";
import { endAllGenerations } from "src/ts/process/generationState";
import { sendChat as processSendChat, doingChat } from "src/ts/process/index.svelte";
import { processScriptFull, type ScriptMode } from "src/ts/process/scripts";
import { getModelInfo } from "src/ts/model/modellist";
import type { ModelModeExtended } from "src/ts/process/request/shared";
import { requestChatDataMain } from "src/ts/process/request/request";
import type { OpenAIChat } from "src/ts/process/index.svelte";
import { getModuleLorebooks } from "src/ts/process/modules";
import { hydratePluginCharacterSnapshot, hydratePluginDatabaseSnapshot, restorePluginCharacterManifest } from "../pluginCharacterSnapshot";
import { PLUGIN_CUSTOM_STORAGE_KEY, wantsFullPluginStorage } from "../pluginDbProxy";
import { getPluginCode, withPluginCode } from "../pluginCode";
import { createInlayFromData } from "src/ts/process/files/inlays";
import {
    registerTTSPreprocessor,
    unregisterTTSPreprocessor,
    registerTTSPostprocessor,
    unregisterTTSPostprocessor,
    type BeforeTTSContext,
    type BeforeTTSResult,
    type AfterTTSContext,
    type AfterTTSResult,
    type TTSHookFn,
} from "src/ts/process/ttsHooks";
import { HypaProcesser } from "src/ts/process/memory/hypamemory";
import isEqual from "lodash/isEqual";
import { waitForCoreJob } from "src/ts/core/coreJobWaiters";
import { getPhoneDevice, handlePluginFrameMessage, registerPluginFrame, pluginFrameHidden, pluginFrameRemoved, pluginFrameShown, relayPluginAlert, isCoreJobActive, notePluginPressHandler, getPinnedPhoneIndices, getPluginShadowDocument, isPluginShadowNode, rewritePseudoSelector, phoneRect, stripPseudoAttrs, phoneElementCommand, setRootKeyEvents, providerListChanged } from "src/ts/core/pluginUiCore";

/*
    V3 API for RisuAI Plugins

    Before adding new APIs here, please check the limitations

    - APIs must be a functions
        - If you want nested objects, first add as a plain function, `_getPluginStorage` for example
            And add it too _getAliases function ({'pluginStorage':{'getItem': '_getPluginStorage', ... }})
            This will make pluginStorage.getItem() work in plugins
        - If you need constants, use _getPropertiesForInitialization to set them up
            For example apiVersion and apiVersionCompatibleWith are set this way,
            Accessable in plugins as risuai.apiVersion
    - APIs must return, or accept as parameters, only the following types:
        - Serializable data (string, number, boolean, null, array, object)
        - Class instances marked with __classType = 'REMOTE_REQUIRED'
        - Callback functions (only as parameters)
        - Note that Class or Callbacks inside arrays or objects are not supported
*/

const pluginChannel = new Map<string, Function>();

// In the core, "the current chat" for a plugin is the chat open on the phone,
// unless the core is running a job (then the job's chat is selected).
// A job owns only the hooks it waits for: the plugin's window can be used in
// another chat meanwhile.
function answersJob(pluginName: string): boolean {
    return isCoreJobActive() && (v3PluginInstances.find(p => p.name === pluginName)?.host.jobCalls ?? 0) > 0
}
function currentChatOf(pluginName: string) {
    const pinnedPhoneIndices = () => isCoreRuntime() ? getPinnedPhoneIndices(answersJob(pluginName)) : null
    const pluginCharIdx = (): number => pinnedPhoneIndices()?.charIdx ?? get(selectedCharID)
    const pluginChatIdx = (charIdx: number): number | undefined => {
        const pinned = pinnedPhoneIndices()
        if(pinned && pinned.charIdx === charIdx) return pinned.chatIdx
        return DBState.db.characters?.[charIdx]?.chatPage
    }
    return { pinnedPhoneIndices, pluginCharIdx, pluginChatIdx }
}
// Saving follows only the selected character's edits, so a plugin write to any
// other one is queued by hand.
function saveUnselectedCharacter(charIdx: number) {
    if(charIdx === get(selectedCharID)) return
    const chaId = DBState.db.characters?.[charIdx]?.chaId
    if(!chaId) return
    trackCharacterForSave(chaId)
    requestImmediateSave()
}
// In the core a plugin's sendChat becomes a server chat job, like a send from
// the phone: it is queued, shown on the phone and saved like any other. The
// chat is the current one (the job's, or the one last open on the phone).
async function sendChatAsServerJob(message: string, pluginName: string): Promise<boolean> {
    const { pluginCharIdx, pluginChatIdx } = currentChatOf(pluginName)
    const charIdx = pluginCharIdx()
    const char = DBState.db.characters?.[charIdx]
    if(!char?.chaId){
        throw new Error("No character selected")
    }
    const chat = char.chats?.[pluginChatIdx(charIdx) ?? -1]
    if(!chat?.id){
        throw new Error("No active chat found")
    }
    const insideJob = answersJob(pluginName)
    if (!await flushSaves()) throw new Error(language.archiveSaveFailed)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    const token = await forageStorage.createAuth()
    if(token) headers['risu-auth'] = token
    const res = await fetch('/api/core/send', {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify({ chaId: char.chaId, chatId: chat.id, text: message, mode: 'send', pluginSend: true }),
    })
    const body = await res.json().catch(() => ({}))
    if(res.status === 409){
        throw new Error("A chat is already in progress")
    }
    if(!res.ok || typeof body?.jobId !== 'string'){
        throw new Error(body?.error || `Sending chat failed (${res.status})`)
    }
    // Jobs run one at a time: called from inside one, the new job only starts
    // after it, so waiting here would hold both up. Otherwise wait like the
    // original call, which returned once the reply was done.
    if(insideJob) return true
    return (await waitForCoreJob(body.jobId)) === 'done'
}
const pressHandlerEvents = new Set(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
type TrackedEventListener = {
    pluginName: string
    eventTarget: EventTarget
    type: string
    listener: EventListenerOrEventListenerObject
    options: AddEventListenerOptions
};
const pluginEventListeners: TrackedEventListener[] = [];
const delayedKeyEvents = ['keydown', 'keyup', 'keypress']
function syncRootKeyEvents() {
    if (isCoreRuntime()) {
        setRootKeyEvents(delayedKeyEvents.filter(type => pluginEventListeners.some(entry => entry.type === type)))
    }
}
// Raw element behind each SafeElement, for host-side code only.
const safeElementRaw = new WeakMap<object, HTMLElement>();
// Display/edit handlers registered by V3 plugins (the core runs only these for the phone).
export const v3ScriptHandlers = new WeakSet<Function>();

// Record only nodes created by the plugin whose input hook is pending.
const inputNodes = new Map<string, Set<HTMLElement>>()
const pendingInputHandlers = new Map<string, () => void>()
const INPUT_RESTART_MAX_MS = 30_000

function beginInputUi(plugin: RisuPlugin, iframe: HTMLIFrameElement) {
    const nodes = new Set<HTMLElement>()
    const owner = getV3PluginInstance(plugin.name)
    const alreadyOpen = fullscreenPluginFrames.has(iframe)
    inputNodes.set(plugin.name, nodes)
    return async (aborted: boolean) => {
        if (inputNodes.get(plugin.name) !== nodes) return
        inputNodes.delete(plugin.name)
        if (!aborted) return
        const overlays = [...nodes].filter(el => el.parentElement === el.ownerDocument.body &&
            el.style.position === 'fixed' && isPluginShadowNode(el))
        for (const el of overlays) el.remove()
        if (alreadyOpen || (!overlays.length && !fullscreenPluginFrames.has(iframe))) return

        // A cancelled interactive hook can still finish its own fetch and
        // resolve the NEXT preview via a shared callback. Discard this one
        // iframe only. Other plugins, settings and normal approvals stay live.
        if (!owner || getV3PluginInstance(plugin.name) !== owner) return
        fullscreenPluginFrames.delete(iframe)
        const current = getDatabase().plugins.find(p => p.name === plugin.name)
        if (!current?.enabled || await getPluginCode(current) !== plugin.script) return
        await reloadV3Plugin(current)
        if (!getV3PluginInstance(current.name)) return

        // Launching an iframe does not wait for its handlers. Never let a
        // quick retry bypass input review while this plugin starts up.
        // A plugin that never registers its input hook again (a setting
        // changed, or it failed to start) must not block sending for good.
        const pending = () => { throw new Error(`Input plugin is restarting: ${current.name}`) }
        pluginV2.editinput.add(pending)
        const timer = setTimeout(() => {
            console.warn(`[V3] ${current.name} did not register its input hook again; sending is allowed`)
            ready()
        }, INPUT_RESTART_MAX_MS)
        const ready = () => {
            clearTimeout(timer)
            pluginV2.editinput.delete(pending)
            if (pendingInputHandlers.get(current.name) === ready) pendingInputHandlers.delete(current.name)
        }
        pendingInputHandlers.set(current.name, ready)
        addPluginUnloadCallback(current.name, ready)
    }
}

class SafeElement {
    #element: HTMLElement;
    #eventTarget: EventTarget;  // Differs from #element for SafeDocument
    protected readonly pluginName: string;
    __classType = 'REMOTE_REQUIRED' as const;

    constructor(element: HTMLElement, pluginName: string = '', eventTarget?: EventTarget) {
        if(element.getAttribute('freezed')){
            throw new Error("This element cannot be accessed by SafeELement")
        }
        this.#element = element;
        this.#eventTarget = eventTarget ?? element;
        this.pluginName = pluginName;
        safeElementRaw.set(this, element);
    }

    // In the core the plugins see a shadow of the phone's screen. It is not
    // rendered, so layout and :active/:hover/:focus come from the phone.
    #shadow(): boolean {
        return isPluginShadowNode(this.#element);
    }
    #sel(selector: string): string {
        return this.#shadow() ? rewritePseudoSelector(selector) : selector;
    }

    public appendChild(child: SafeElement) {
        this.#element.appendChild(child.#element);
    }

    public removeChild(child: SafeElement) {
        this.#element.removeChild(child.#element);
    }

    public replaceChild(newChild: SafeElement, oldChild: SafeElement) {
        this.#element.replaceChild(newChild.#element, oldChild.#element);
    }

    public replaceWith(newElement: SafeElement) {
        this.#element.replaceWith(newElement.#element);
    }

    public cloneNode(deep: boolean = false): SafeElement {
        const cloned = this.#element.cloneNode(deep);
        return new SafeElement(cloned as HTMLElement, this.pluginName);
    }

    public prepend(child: SafeElement) {
        this.#element.prepend(child.#element);
    }

    public remove() {
        this.#element.remove();
    }

    public innerText(): string {
        return this.#element.innerText;
    }

    public textContent(): string | null {
        return this.#element.textContent;
    }

    public setTextContent(value: string) {
        this.#element.textContent = value;
    }

    public setInnerText(value: string) {
        this.#element.innerText = value;
    }


    public setAttribute(name: string, value: string) {
        if(!name.startsWith('x-')){
            throw new Error("Can only set attributes starting with 'x-' for security reasons. for other attributes, use dedicated methods.");
        }
        this.#element.setAttribute(name, value);
    }
    public getAttribute(name: string): string | null {
        if(!name.startsWith('x-')){
            throw new Error("Can only get attributes starting with 'x-' for security reasons. for other attributes, use dedicated methods.");
        }
        return this.#element.getAttribute(name);
    }
    public setStyle(property: string, value: string) {
        (this.#element.style as any)[property] = value;
    }
    public getStyle(property: string): string {
        return (this.#element.style as any)[property];
    }
    public getStyleAttribute(): string {
        return this.#element.getAttribute('style') || '';
    }
    public setStyleAttribute(value: string) {
        this.#element.setAttribute('style', value);
    }
    public addClass(className: string) {
        // 
        this.#element.classList.add(className);
    }
    public removeClass(className: string) {
        // 
        this.#element.classList.remove(className);
    }
    public setClassName(className: string){
        this.#element.className = className
    }
    public getClassName(){
        return this.#element.className
    }
    public hasClass(className: string): boolean {
        //We don't need to check the className here since we're just checking
        return this.#element.classList.contains(className);
    }
    public focus() {
        if(this.#shadow()) return phoneElementCommand(this.#element, 'focus');
        this.#element.focus();
    }
    public getChildren(): SafeClassArray<SafeElement> {
        const children: SafeElement[] = [];
        this.#element.childNodes.forEach(node => {
            if(node instanceof HTMLElement) {
                children.push(new SafeElement(node, this.pluginName));
            }
        });
        return new SafeClassArray<SafeElement>(children);
    }
    public getParent(): SafeElement | null {
        if(this.#element.parentElement) {
            return new SafeElement(this.#element.parentElement, this.pluginName);
        }
        return null;
    }
    public getInnerHTML(): string {
        return this.#shadow() ? stripPseudoAttrs(this.#element.innerHTML) : this.#element.innerHTML;
    }
    public getOuterHTML(): string {
        return this.#shadow() ? stripPseudoAttrs(this.#element.outerHTML) : this.#element.outerHTML;
    }
    public async clientHeight(): Promise<number> {
        if(this.#shadow()) return Math.round((await phoneRect(this.#element)).height);
        return this.#element.clientHeight;
    }
    public async clientWidth(): Promise<number> {
        if(this.#shadow()) return Math.round((await phoneRect(this.#element)).width);
        return this.#element.clientWidth;
    }
    public clientTop(): number {
        return this.#element.clientTop;
    }
    public clientLeft(): number {
        return this.#element.clientLeft;
    }
    public nodeName(): string {
        return this.#element.nodeName;
    }
    public nodeType(): number {
        return this.#element.nodeType;
    }
    public querySelectorAll(selector: string): SafeClassArray<SafeElement> {
        const nodeList = this.#element.querySelectorAll(this.#sel(selector));
        const elements: SafeElement[] = [];
        nodeList.forEach(node => {
            if(node instanceof HTMLElement) {
                elements.push(new SafeElement(node, this.pluginName));
            }
        });
        return new SafeClassArray<SafeElement>(elements);
    }
    public querySelector(selector: string): SafeElement | null {
        const element = this.#element.querySelector(this.#sel(selector));
        if(element instanceof HTMLElement) {
            return new SafeElement(element, this.pluginName);
        }
        return null;
    }
    public getElementById(id: string): SafeElement | null {
        const element = this.querySelector('#' + id);
        return element;
    }
    public getElementsByClassName(className: string): SafeClassArray<SafeElement> {
        return this.querySelectorAll('.' + className);
    }
    public async getClientRects(): Promise<DOMRectList> {
        if(this.#shadow()) return [await phoneRect(this.#element)] as unknown as DOMRectList;
        return this.#element.getClientRects();
    }
    public async getBoundingClientRect(): Promise<DOMRect> {
        if(this.#shadow()) return phoneRect(this.#element);
        return this.#element.getBoundingClientRect();
    }
    public setInnerHTML(value: string) {
        const san = DOMPurify.sanitize(value);
        this.#element.innerHTML = san;
    }
    public setOuterHTML(value: string) {
        const san = DOMPurify.sanitize(value);
        this.#element.outerHTML = san;
    }
    public scrollIntoView(options?: boolean | ScrollIntoViewOptions) {
        if(this.#shadow()) return phoneElementCommand(this.#element, 'scrollIntoView', options);
        this.#element.scrollIntoView(options);
    }
    #eventIdMap = new Map<string, TrackedEventListener>()

    public async addEventListener(type:string, listener: (event: any) => void, options?: boolean | AddEventListenerOptions):Promise<string> {
        const realOptions = typeof options === 'boolean' ? { capture: options } : options || {};

        //allowed with unlimited
        const allowedDocumentEventListeners = [
            'click',
            'dblclick',
            'contextmenu',
            'mousedown',
            'mouseup',
            'mousemove',
            'mouseover',
            'mouseleave',
            'pointercancel',
            'pointerdown',
            'pointerenter',
            'pointerleave',
            'pointermove',
            'pointerout',
            'pointerover',
            'pointerup',
            'scroll',
            'scrollend'
        ]

        const id = v4()

        const trimEvent = (event: MouseEvent | KeyboardEvent | Event) => {
            if(event instanceof MouseEvent){
                return {
                    type: event.type,
                    clientX: event.clientX,
                    clientY: event.clientY,
                    button: event.button,
                    buttons: event.buttons,
                    altKey: event.altKey,
                    ctrlKey: event.ctrlKey,
                    shiftKey: event.shiftKey,
                    metaKey: event.metaKey,
                }
            }
            else if(event instanceof KeyboardEvent){
                return {
                    type: event.type,
                    key: event.key,
                    code: event.code,
                    repeat: event.repeat,
                    altKey: event.altKey,
                    ctrlKey: event.ctrlKey,
                    shiftKey: event.shiftKey,
                    metaKey: event.metaKey,
                }
            }
            else{
                return {
                    type: event.type
                }
            }

        }

        if(allowedDocumentEventListeners.includes(type)){
            const modifiedListener = (event: any) => {
                const result = listener(trimEvent(event))
                // In the core, a press stays pressed until plugins have handled it.
                if(isCoreRuntime() && pressHandlerEvents.has(type)) notePluginPressHandler(result)
            }
            const tracked: TrackedEventListener = {
                pluginName: this.pluginName,
                eventTarget: this.#eventTarget,
                type,
                listener: modifiedListener as EventListenerOrEventListenerObject,
                options: realOptions,
            };
            this.#eventIdMap.set(id, tracked);
            pluginEventListeners.push(tracked);
            tracked.eventTarget.addEventListener(tracked.type, tracked.listener, tracked.options);
            return id;
        }
        else if(delayedKeyEvents.includes(type)){
            const modifiedListener = (event: any) => {
                if (realOptions.once) this.removeEventListener(type, id)
                let delay = 0;
                try {
                    delay = (crypto.getRandomValues(new Uint32Array(1))[0] / 100) % 100; //0-99 ms              
                } catch (error) {}
                setTimeout(() => {
                    listener(trimEvent(event));
                }, delay);
            }
            const tracked: TrackedEventListener = {
                pluginName: this.pluginName,
                eventTarget: this.#eventTarget,
                type,
                listener: modifiedListener as EventListenerOrEventListenerObject,
                options: realOptions,
            };
            this.#eventIdMap.set(id, tracked);
            pluginEventListeners.push(tracked);
            tracked.eventTarget.addEventListener(tracked.type, tracked.listener, tracked.options);
            syncRootKeyEvents()
            return id;
        }
        else{
            throw new Error(`Event listener of type '${type}' is not allowed for security reasons.`);
        }        
    }

    public removeEventListener(type:string, id:string, options?: boolean | EventListenerOptions) {
        // type/options are unused, but are kept in the signature for API compatibility
        // DOM removal silently no-ops if type/capture don't exactly match the registration, so the stored record is replayed instead
        const tracked = this.#eventIdMap.get(id);
        if(tracked){
            tracked.eventTarget.removeEventListener(tracked.type, tracked.listener, tracked.options);
            const idx = pluginEventListeners.indexOf(tracked);
            if(idx !== -1) pluginEventListeners.splice(idx, 1);
            if (delayedKeyEvents.includes(tracked.type)) syncRootKeyEvents()
            this.#eventIdMap.delete(id);
        }
    }

    public matches (selector: string): boolean {
        return this.#element.matches(this.#sel(selector));
    }
}

class SafeDocument extends SafeElement {
    __classType = 'REMOTE_REQUIRED' as const;
    constructor(document: Document, pluginName: string = '') {
        // document-level events (including viewport scroll) are bound to the Document
        super(document.documentElement, pluginName, document);
    }
    createElement(tagName: string): SafeElement {
        if(!tagWhitelist.includes(tagName.toLowerCase())) {
            console.warn(`Creation of <${tagName}> elements is restricted. Creating a <div> instead.`);
            tagName = 'div';
        }
        if(tagName.toLowerCase() === 'a'){
            console.warn(`<a> can be created but href attribute cannot be set directly for security reasons. Use .createAnchorElement(href: string) to create safe anchor elements.`);
        }
        const ownerDoc = safeElementRaw.get(this)?.ownerDocument ?? document;
        const element = ownerDoc.createElement(tagName);
        inputNodes.get(this.pluginName)?.add(element)
        return new SafeElement(element, this.pluginName);
    }
    createAnchorElement(href: string): SafeElement {
        const anchor = (safeElementRaw.get(this)?.ownerDocument ?? document).createElement('a');
        try {
            const url = new URL(href);
            if(url.protocol !== 'http:' && url.protocol !== 'https:'){
                throw new Error("Invalid protocol");
            }
            anchor.setAttribute('href', url.toString());
        } catch (error) {
            console.warn(`Invalid URL provided for anchor element: ${href}. Setting href to '#' instead.`);
            anchor.setAttribute('href', '#');
        }
        return new SafeElement(anchor, this.pluginName);
    }
}

type SafeMutationRecordObject = {
    type: string;
    target: SafeElement;
    addedNodes: SafeElement[];
    removedNodes: SafeElement[];
}

class SafeClassArray<T> {
    #items: T[];
    __classType = 'REMOTE_REQUIRED' as const;
    constructor(items: T[] = []) {
        this.#items = items;
    }
    at(index: number): T {
        return this.#items.at(index);
    }
    length(): number {
        return this.#items.length;
    }
    push(item: T) {
        this.#items.push(item);
    }
}

class SafeMutationRecord{
    __classType = 'REMOTE_REQUIRED' as const;
    #type: string;
    #target: SafeElement;
    #addedNodes: SafeClassArray<SafeElement>;
    #removedNodes: SafeClassArray<SafeElement>;
    constructor(type: string, target: SafeElement, addedNodes: SafeElement[], removedNodes: SafeElement[]) {
        this.#type = type;
        this.#target = target;
        this.#addedNodes = new SafeClassArray<SafeElement>(addedNodes);
        this.#removedNodes = new SafeClassArray<SafeElement>(removedNodes);
    }
    getType(): string {
        return this.#type;
    }
    getTarget(): SafeElement {
        return this.#target;
    }
    getAddedNodes(): SafeClassArray<SafeElement> {
        return this.#addedNodes;
    }
    getRemovedNodes(): SafeClassArray<SafeElement> {
        return this.#removedNodes;
    }
}

type SafeMutationCallback = (mutations: SafeClassArray<SafeMutationRecord>) => void;

class EmbeddingIndex {
    #processer: HypaProcesser;
    #checkPermission: () => Promise<boolean>;
    // HypaProcesser.addText pushes cached vectors without checking what it already holds,
    // and can push them before it fails. Texts are deduplicated here, and stay reserved
    // once their vectors are in the index.
    #indexedTexts = new Set<string>();
    __classType = 'REMOTE_REQUIRED' as const;

    constructor(processer: HypaProcesser, checkPermission: () => Promise<boolean>) {
        this.#processer = processer;
        this.#checkPermission = checkPermission;
    }

    public async addText(texts: string[]) {
        if(!await this.#checkPermission()){
            return;
        }
        if(!Array.isArray(texts) || !texts.every((text) => typeof text === 'string')){
            throw new Error("texts must be an array of strings");
        }
        const newTexts = [...new Set(texts)].filter((text) => !this.#indexedTexts.has(text));
        if(newTexts.length === 0){
            return;
        }
        // Reserve before awaiting so concurrent calls with the same text do not both add it.
        for(const text of newTexts){
            this.#indexedTexts.add(text);
        }
        try {
            await this.#processer.addText(newTexts);
        } catch (error) {
            const indexed = new Set(this.#processer.vectors.map((vector) => vector.content));
            for(const text of newTexts){
                if(!indexed.has(text)){
                    this.#indexedTexts.delete(text);
                }
            }
            throw error;
        }
    }

    public async similaritySearchScored(query: string): Promise<[string, number][]> {
        if(!await this.#checkPermission()){
            return [];
        }
        if(typeof query !== 'string'){
            throw new Error("query must be a string");
        }
        return await this.#processer.similaritySearchScored(query);
    }
}

class SafeMutationObserver {
    #observer: MutationObserver;
    __classType = 'REMOTE_REQUIRED' as const;
    constructor(callback: SafeMutationCallback, pluginName: string = '') {
        this.#observer = new MutationObserver((mutations) => {
            const safeMutations: SafeMutationRecordObject[] = mutations.flatMap(mutation => {
                const target = mutation.target instanceof HTMLElement ? mutation.target : mutation.target.parentElement
                if (!(target instanceof HTMLElement)) return []


                const elementMapHelper = (nodeList: NodeList): SafeElement[] => {
                    const elements: SafeElement[] = [];
                    nodeList.forEach(node => {
                        if(node instanceof HTMLElement) {
                            elements.push(new SafeElement(node, pluginName));
                        }
                    })
                    return elements;
                }

                return [{
                    type: mutation.type,
                    target: new SafeElement(target, pluginName),
                    addedNodes: elementMapHelper(mutation.addedNodes),
                    removedNodes: elementMapHelper(mutation.removedNodes)
                }]
            })

            const safeClassed = new SafeClassArray<SafeMutationRecord>([]);
            for(const record of safeMutations){
                safeClassed.push(new SafeMutationRecord(
                    record.type,
                    record.target,
                    record.addedNodes,
                    record.removedNodes,
                ));
            }
            callback(safeClassed);
        });
    }

    observe(element:SafeElement, options: MutationObserverInit) {
        const rawElement = safeElementRaw.get(element);
        if(rawElement){
            this.#observer.observe(rawElement, options);
        }
    }

    disconnect() {
        this.#observer.disconnect();
    }

}

const pluginUnloadCallbacks: Map<string, Function[]> = new Map();

const addPluginUnloadCallback = (pluginName: string, callback: Function) => {
    if(!pluginUnloadCallbacks.has(pluginName)){
        pluginUnloadCallbacks.set(pluginName, []);
    }
    pluginUnloadCallbacks.get(pluginName)?.push(callback);
}

const makeMenuUnloadCallback = (menuId:string, menuStore: MenuDef[]) =>{
    return () => {
        const index = menuStore.findIndex(item => item.id === menuId);
        if(index !== -1){
            menuStore.splice(index, 1);
        }
    }
}

const removeChatPanel = (id: string) => {
    const index = chatPanelStore.findIndex(item => item.id === id);
    if(index !== -1){
        chatPanelStore.splice(index, 1);
    }
}

const removePluginChatPanels = (pluginName: string) => {
    for(let i = chatPanelStore.length - 1; i >= 0; i--){
        if(chatPanelStore[i].pluginName === pluginName){
            chatPanelStore.splice(i, 1);
        }
    }
}

const unloadV3Plugin = async (pluginName: string) => {
    if (isCoreRuntime()) pluginFrameRemoved(pluginName)
    const callbacks = pluginUnloadCallbacks.get(pluginName);
    const instance = v3PluginInstances.find(p => p.name === pluginName);
    if(instance){
        const index = v3PluginInstances.findIndex(p => p.name === pluginName);
        if(index !== -1){
            v3PluginInstances.splice(index, 1);
        }
    }
    if(callbacks){
        pluginUnloadCallbacks.delete(pluginName); 
        let promises: Promise<void>[] = [];
        for(const callback of callbacks){
            try {
                const result = callback();
                if(result instanceof Promise){
                    promises.push(result.catch((error) => {
                        console.error(`Error in unload callback for plugin ${pluginName}:`, error);
                    }));
                }
            } catch (error) {
                console.error(`Error in unload callback for plugin ${pluginName}:`, error);
            }
        }

        if (promises.length > 0) {
            await Promise.any([
                Promise.all(promises),
                sleep(1000) //timeout after 1 second
            ])
        }
    }
    for(let i = pluginEventListeners.length - 1; i >= 0; i--){
        const entry = pluginEventListeners[i];
        if(entry.pluginName !== pluginName) continue;
        entry.eventTarget.removeEventListener(entry.type, entry.listener, entry.options);
        pluginEventListeners.splice(i, 1);
    }
    syncRootKeyEvents()
    try {
        instance?.host?.terminate();        
    } catch (error) {
        console.error(`Error terminating plugin ${pluginName}:`, error);
    }
    for (const frame of fullscreenPluginFrames) {
        if (!frame.isConnected) fullscreenPluginFrames.delete(frame);
    }
}

const pluginPermissionStateKey = 'cache/plugin-permissions/state.json';

const pluginPermissionConsent = (permission: PluginPermission): string => {
    const consent: Record<PluginPermission, string> = {
        fetchLogs: language.fetchLogConsent,
        db: language.getFullDatabaseConsent,
        dbWrite: language.dbWriteConsent,
        mainDom: language.mainDomAccessConsent,
        replacer: language.replacerPermissionConsent,
        provider: language.providerPermissionConsent,
        sendChat: language.sendChatConsent,
        embedding: language.embeddingConsent,
        inlay: language.inlayPermissionConsent,
    }
    return consent[permission]
}

export type CorePermissionRequest = {
    key: string
    pluginName: string
    permission: PluginPermission
}

let corePermissionRelay: ((msg: Record<string, unknown>) => void) | null = null
const activeCorePermissionRequests = new Map<string, CorePermissionRequest>()

export function setCorePermissionRelay(fn: ((msg: Record<string, unknown>) => void) | null) {
    corePermissionRelay = fn
}

export function getActiveCorePermissionRequests(): CorePermissionRequest[] {
    return [...activeCorePermissionRequests.values()]
}

const pluginPermissionGate = createPluginPermissionGate({
    read: () => readPersistentJson<PluginPermissionState>(pluginPermissionStateKey),
    write: (state) => writePersistentJson(pluginPermissionStateKey, state),
    remove: () => removePersistentKey(pluginPermissionStateKey),
    // The server core has no user to ask: an auto-dismissed dialog would be
    // stored as a denial in the shared permission state and block the plugin
    // on every device. Fail this request instead; nothing is remembered.
    confirm: (pluginName, permission) => {
        if (isCoreRuntime()) {
            return Promise.reject(new Error(`Plugin permission "${permission}" for ${pluginName} must be granted on a device first`))
        }
        // The answer is remembered, so a stray click beside the window must not deny.
        return alertConfirm(pluginPermissionConsent(permission).replace("{}", pluginName), { persistent: true })
    },
    // Denials are remembered, so tell the user how to undo a misclick.
    // Awaited by the gate so the next queued permission dialog doesn't overwrite it.
    onDenied: (pluginName) => alertNormalWait(language.pluginPermissionDenyGuide.replace("{}", pluginName)),
    // A plugin installed on a phone loads on the core right away, often before the
    // user has answered the phone's dialog. Wait for that answer instead of failing.
    get externalDecisionWaitMs() { return isCoreRuntime() ? 60_000 : 0 },
    onExternalWait: (req, phase, decided) => {
        if (!isCoreRuntime()) return
        if (phase === 'start') {
            activeCorePermissionRequests.set(req.key, req)
            corePermissionRelay?.({
                type: 'permission-request',
                key: req.key,
                pluginName: req.pluginName,
                permission: req.permission,
            })
        } else {
            activeCorePermissionRequests.delete(req.key)
            if (decided !== undefined) {
                corePermissionRelay?.({
                    type: 'permission-resolved',
                    key: req.key,
                })
            }
        }
    },
});

// A fullscreen plugin frame sits above the whole app (z-index 1000), which
// also covered the app's own alerts — among them the permission prompt the
// plugin itself is waiting on, so it could hang forever. While an alert is
// open the frame drops below the alert layer (z-50).
const fullscreenPluginFrames = new Set<HTMLIFrameElement>()
let appAlertOpen = false
let alertLayerWatched = false

function applyFullscreenFrameLayer(iframe: HTMLIFrameElement) {
    iframe.style.zIndex = appAlertOpen ? "40" : "1000"
}

function watchAlertLayer() {
    if (alertLayerWatched) return
    alertLayerWatched = true
    alertStateStore.subscribe((alert) => {
        appAlertOpen = alert.type !== 'none'
        for (const frame of fullscreenPluginFrames) applyFullscreenFrameLayer(frame)
    })
}

// Server core: another device changed the shared decisions; forget cached ones.
export function invalidatePluginPermissionCache() {
    pluginPermissionGate.invalidate()
}

// Client: answer a permission request relayed from the server core.
export async function answerCorePermissionRequest(req: {
    key: string
    pluginName: string
    permission: string
}): Promise<boolean | undefined> {
    if (isCoreRuntime()) return undefined
    return await pluginPermissionGate.answerExternal(
        req.pluginName,
        req.key,
        req.permission as PluginPermission,
    )
}

export const needsPluginPermissionReload = pluginPermissionGate.needsRuntimeReload

export async function resetAllPluginPermissions() {
    await pluginPermissionGate.resetAll()
}

// Decisions are keyed by the plugin's code.
async function installedScriptHash(plugin: RisuPlugin | undefined): Promise<string> {
    return plugin?.scriptRef?.sha256 ?? (plugin?.script ? await hasher(new TextEncoder().encode(plugin.script)) : '')
}

function askPluginPermissions(pluginName: string, scriptHash: string, permissions: PluginPermission[]) {
    for (const permission of permissions) {
        // The same path as a request from the server core, so one that comes
        // from the restarting plugin shares the dialog.
        pluginPermissionGate.answerExternal(pluginName, getPluginPermissionKey(scriptHash, permission), permission)
            .catch(err => console.error('[V3] permission request failed:', err))
    }
}

/** Forgets the plugin's decisions, then asks for all of them again without waiting for the plugin to need them. */
export async function resetPluginPermission(pluginName: string) {
    const scriptHash = await installedScriptHash(DBState.db.plugins?.find(p => p.name === pluginName))
    if (!scriptHash) return
    askPluginPermissions(pluginName, scriptHash, await pluginPermissionGate.resetScript(scriptHash))
}

/** After an update: asks at once for every permission the replaced code had an answer for. */
export async function askUpdatedPluginPermissions(oldPlugin: RisuPlugin, plugin: RisuPlugin) {
    const [oldHash, newHash] = await Promise.all([installedScriptHash(oldPlugin), installedScriptHash(plugin)])
    if (!oldHash || !newHash || oldHash === newHash) return
    askPluginPermissions(plugin.name, newHash, await pluginPermissionGate.decidedPermissions(oldHash))
}

type PluginV3ProviderOptions = PluginV2ProviderOptions & {
    model?: LLMModel
}

export { customV3ProviderMetaStore }

const urlBlacklist = [
    'risuai.xyz',
    'risuai.net',
    'sionyw.com',
]

const assertPluginUrlAllowed = (url: string) => {
    if(typeof url !== 'string'){
        throw new Error('Invalid URL');
    }
    const hostnames: string[] = [];
    for(const base of [undefined, location.href]){
        try {
            hostnames.push(new URL(url, base).hostname.toLowerCase().replace(/\.+$/, ''));
        } catch {}
    }
    if(hostnames.length === 0){
        throw new Error('Invalid URL');
    }
    for(const blocked of urlBlacklist){
        if(hostnames.some((hostname) => hostname === blocked || hostname.endsWith('.' + blocked))){
            throw new Error(`Requests to ${blocked} are blocked for security reasons.`);
        }
    }
}

const authorizationHeaders = [
    'x-api-key',
    'authorization',
    'proxy-authorization',
]

function projectionForSnapshot(key: string, options?: DbFieldFilter): DbFieldFilter | undefined {
    if (options && key === 'plugins') {
        // `script` is held as `scriptRef` until withPluginCode puts the code back.
        const include = options.include?.plugins, exclude = options.exclude?.plugins
        if (include?.includes('script')) return { include: { plugins: [...include, 'scriptRef'] } }
        if (exclude?.includes('script')) return { exclude: { plugins: [...exclude, 'scriptRef'] } }
    }
    if (!options || (key !== 'characters' && key !== 'modules')) return options
    const assets = key === 'characters' ? 'additionalAssets' : 'assets'
    const manifest = key === 'characters' ? 'additionalAssetManifest' : 'assetManifest'
    const include = options.include?.[key]
    const exclude = options.exclude?.[key]
    if (include?.includes(assets)) return { include: { [key]: [...include, manifest] } }
    if (exclude?.includes(assets)) return { exclude: { [key]: [...exclude, manifest] } }
    return options
}

const makeRisuaiAPIV3 = (iframe:HTMLIFrameElement,plugin:RisuPlugin) => {

    const withoutFieldFilteredKeys = (newDb: any, apiName: string) => {
        const { db, dropped } = dropFieldFilteredKeys(newDb)
        for(const key of dropped){
            console.warn(`Plugin "${plugin.name}" attempted to write field-filtered "${key}" using ${apiName}. The change was ignored. Use patchDatabase for partial updates.`);
        }
        return db
    }
    const oldApis = getV2PluginAPIs();
    const getPluginScriptHash = createPluginScriptHashGetter(plugin.script, hasher)
    const getPermission = async (permissionDesc: PluginPermission, reconfirm: boolean|'periodically' = false) => {
        return pluginPermissionGate.request(plugin.name, await getPluginScriptHash(), permissionDesc, reconfirm)
    }
    // Database writes need the dbWrite permission (upstream 43e5576df). A write
    // whose permission had to be asked is rejected instead of applied: the plugin
    // built its data before the dialog, and a reply may have streamed in while the
    // dialog was open, so applying it could put back an older copy over newer
    // messages. Rejecting (not returning) lets the plugin see that nothing was
    // written. The answer is kept, so the plugin's next write goes through.
    const allowDbWrite = async () => {
        const { granted, waited } = await pluginPermissionGate.requestDecision(plugin.name, await getPluginScriptHash(), 'dbWrite', 'periodically')
        if (!granted) return false
        if (waited) {
            notifyInfo(language.dbWriteAllowedNextWrite.replace("{}", plugin.name))
            throw new Error('dbWrite permission was just granted, so this write was not applied: the data may have changed while the user was asked. Read the data again and retry, or call requestPluginPermission("dbWrite") before writing.')
        }
        return true
    }
    const withDbWrite = <A extends any[]>(write: (...args: A) => unknown, target?: (...args: A) => string) => {
        return async (...args: A): Promise<void> => {
            const origin = isCoreRuntime() && target ? target(...args) : undefined
            if (!(await allowDbWrite())) return
            if (origin !== undefined && target && target(...args) !== origin) {
                throw new Error('Plugin write target changed. Read the data again before writing.')
            }
            await write(...args)
        }
    }
    const { pinnedPhoneIndices, pluginCharIdx, pluginChatIdx } = currentChatOf(plugin.name)
    // Same character as oldApis.getChar/setChar, but with lazy assets filled
    // on read and the manifest kept on an assets-unchanged write (#80).
    const characterSnapshot = (idx: number) => {
        const pinned = pinnedPhoneIndices()
        const char = DBState.db.characters?.[idx]
        const snapshot = char ? $state.snapshot(char) : char
        if (snapshot && pinned && pinned.charIdx === idx) snapshot.chatPage = pinned.chatIdx
        return snapshot
    }
    const getCharacterForPlugin = async () => hydratePluginCharacterSnapshot(characterSnapshot(pluginCharIdx()))
    const currentTarget = () => {
        const idx = pluginCharIdx()
        const char = DBState.db.characters?.[idx]
        return JSON.stringify([char?.chaId, char?.chats?.[pluginChatIdx(idx)]?.id])
    }
    const prepareCharacter = (idx: number, char: any) => {
        const current = DBState.db.characters?.[idx]
        if (isCoreRuntime() && char?.chaId && char.chaId !== current?.chaId) {
            throw new Error('setCharacter: character changed since the last read')
        }
        const pinned = pinnedPhoneIndices()
        if (pinned && pinned.charIdx === idx && current && char?.chatPage === pinned.chatIdx) {
            char = { ...char, chatPage: current.chatPage }
        }
        return restorePluginCharacterManifest(char, current)
    }
    const setCharacterForPlugin = (char: any) => {
        const idx = pluginCharIdx()
        if(idx === get(selectedCharID)){
            oldApis.setChar(prepareCharacter(idx, char))
            return
        }
        if(DBState.db.characters?.[idx]){
            DBState.db.characters[idx] = prepareCharacter(idx, char)
            saveUnselectedCharacter(idx)
        }
    }
    const withPluginName = (options: any) => ({
        ...(options ?? {}),
        ...(options?.logCategory ? {} : { logCategory: 'other', logSource: 'plugin' }),
        logPlugin: plugin.name,
    })
    // A provider's own requests answer someone else's model call.
    let isProvider = false
    const noteModelRequest = (url: unknown, options: any) => {
        if(!isProvider && isModelRequest(url, options)) notePluginModelCall(plugin.name)
    }
    return {

        //Old APIs from v2.1
        risuFetch: (url, options) => {
            console.error(`[DEPRECATION WARNING] risuFetch is deprecated and will be removed in future versions. Please use nativeFetch instead.`)
            assertPluginUrlAllowed(url);

            //scan headers
            const headers = options?.headers || {};
            for(const headerName in headers){
                if(authorizationHeaders.includes(headerName.toLowerCase())){
                    console.warn(`Request contains potentially sensitive header '${headerName}'. handling of such headers may be changed to only work with nativeFetch.`);
                }
            }
            noteModelRequest(url, options);
            return oldApis.risuFetch(url, withPluginName(options));
        },
        nativeFetch: (url, options) => {
            assertPluginUrlAllowed(url);

            //scan headers
            const headers = options?.headers || {};
            for(const headerName in headers){
                if(authorizationHeaders.includes(headerName.toLowerCase())){
                    console.warn(`Request contains potentially sensitive header '${headerName}'. handling of such headers may be changed to use server-side approch with write-only api access in the future for better security.`);
                }
            }
            noteModelRequest(url, options);
            return oldApis.nativeFetch(url, withPluginName(options));
        },
        getChar: getCharacterForPlugin,
        setChar: withDbWrite(setCharacterForPlugin, currentTarget),
        addProvider: (name: string, func: (arg: PluginV2ProviderArgument, abortSignal?: AbortSignal) => Promise<PluginV2ProviderResult>, options?: PluginV3ProviderOptions) => {
            console.warn(`[WARN] addProvider is a powerful API that can potentially be unsafe if used incorrectly. addProvider's functionality might be limited or changed in future updates to ensure security. please use other APIs if possible.`);
            let provs = get(localProviderNames)
            provs.push(name)
            isProvider = true
            const provider = async (arg: PluginV2ProviderArgument, abortSignal?: AbortSignal) => {
               const conf = await getPermission('provider', 'periodically');
               if(!conf){
                   return { success: false, content: `Provider permission denied for plugin '${plugin.name}'` };
               }
               //mode is overridden to v3, due to vulnerabilities using mode.
               //Alternative to mode will be added in future
               arg.mode = 'v3'
               return await func(arg, abortSignal);
            }
            pluginV2.providers.set(name, provider)
            pluginV2.providerOptions.set(name, options ?? {})
            localProviderNames.set(provs)

            const modelData:LLMModel = {
                id: `pluginmodel:::${name}`,
                name: options?.model?.name ?? name,
                shortName: options?.model?.shortName ?? name,
                fullName: options?.model?.fullName ?? name,
                internalID: options?.model?.internalID ?? `pluginmodel:::${name}`,
                provider: LLMProvider.AsIs,
                format: LLMFormat.Plugin,
                flags: options?.model?.flags ?? [LLMFlags.hasFullSystemPrompt],
                parameters: options?.model?.parameters ?? ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'repetition_penalty', 'min_p', 'top_a', 'top_k', 'thinking_tokens'],
                tokenizer:options?.model?.tokenizer ??  LLMTokenizer.Unknown
            }
            customV3ProviderMetaStore.push(modelData);
            providerListChanged()
            addPluginUnloadCallback(plugin.name, () => {
                // loadV2Plugin() clears the provider map before V3 plugins
                // unload, so the entry may already be gone; the name and model
                // entries this call added still have to come out.
                const current = pluginV2.providers.get(name);
                if(current === provider || current === undefined){
                    pluginV2.providers.delete(name);
                    pluginV2.providerOptions.delete(name);
                }

                const currentProviders = get(localProviderNames);
                const providerIndex = currentProviders.indexOf(name);
                if(providerIndex !== -1){
                    currentProviders.splice(providerIndex, 1);
                    localProviderNames.set(currentProviders);
                }

                const metaIndex = customV3ProviderMetaStore.indexOf(modelData);
                if(metaIndex !== -1){
                    customV3ProviderMetaStore.splice(metaIndex, 1);
                    providerListChanged()
                }
            });
        },
        addTTSPreprocessor: async (
            func: TTSHookFn<BeforeTTSContext, BeforeTTSResult>,
        ) => {
            registerTTSPreprocessor(func);
            addPluginUnloadCallback(plugin.name, () => unregisterTTSPreprocessor(func));
        },
        addTTSPostprocessor: async (
            func: TTSHookFn<AfterTTSContext, AfterTTSResult>,
        ) => {
            registerTTSPostprocessor(func);
            addPluginUnloadCallback(plugin.name, () => unregisterTTSPostprocessor(func));
        },
        addRisuScriptHandler: (name: ScriptMode, func: EditFunction) => {
            v3ScriptHandlers.add(func);
            oldApis.addRisuScriptHandler(name, func);
            if (isCoreRuntime() && String(name) === 'input') {
                inputCallScopes.set(func, () => beginInputUi(plugin, iframe))
                pendingInputHandlers.get(plugin.name)?.()
            }
            addPluginUnloadCallback(plugin.name, () => oldApis.removeRisuScriptHandler(name, func));
        },
        removeRisuScriptHandler: oldApis.removeRisuScriptHandler,
        addRisuReplacer: async (name:string,func:Function) => {
            //permission check for replacer
            const conf = await getPermission('replacer', 'periodically');
            if(!conf){
                return;
            }
            oldApis.addRisuReplacer(name, func as any);
            addPluginUnloadCallback(plugin.name, () => oldApis.removeRisuReplacer(name, func as any));
        },
        removeRisuReplacer: oldApis.removeRisuReplacer,
        addRisuChatListener: async (mode:'output', func:Function) => {
            //permission check, lets use same as replacer
            const conf = await getPermission('replacer', 'periodically');
            if(!conf){
                return;
            }
            setPostProcessOwner(func, plugin.name);
            oldApis.addRisuChatListener(mode, func as any);
            addPluginUnloadCallback(plugin.name, () => oldApis.removeRisuChatListener(mode, func as any));
        },
        removeRisuChatListener: oldApis.removeRisuChatListener,
        setDatabaseLite: withDbWrite((newDb: any) => {
            newDb = withoutFieldFilteredKeys(newDb, 'setDatabaseLite');
            if(newDb && Object.hasOwn(newDb, 'plugins')){
                if(import.meta.env.DEV && !isEqual(newDb.plugins, $state.snapshot(DBState.db.plugins))){
                    console.warn(`Plugin "${plugin.name}" attempted to modify the plugin list using setDatabaseLite. The change was ignored.`);
                }

                const safeDb = {...newDb};
                delete safeDb.plugins;
                return oldApis.setDatabaseLite(safeDb);
            }

            return oldApis.setDatabaseLite(newDb);
        }),
        setDatabase: withDbWrite((newDb: any) => oldApis.setDatabase(withoutFieldFilteredKeys(newDb, 'setDatabase'))),
        loadPlugins: oldApis.loadPlugins,
        readImage: oldApis.readImage,
        readInlay: async (id: string) => {
            const conf = await getPermission('inlay', 'periodically');
            if(!conf){
                return null;
            }
            return await getInlayAssetForPlugin(id);
        },
        saveAsset: oldApis.saveAsset,
        //Same functionality, but new implementation
        getDatabase: async (includeOnly:string[]|'all' = 'all', options?: DbFieldFilter) => {
            assertDbFieldFilter(options, allowedDbKeys);
            const conf = await getPermission('db', 'periodically');
            if(!conf){
                return null;
            }
            const db = DBState.db
            const liteDB: Record<string, any> = {}
            const partial = new Set<string>()
            for(const key of allowedDbKeys){
                if(includeOnly !== 'all' && !includeOnly.includes(key)){
                    continue;
                }
                // Select before snapshotting so omitted chats and assets are
                // neither cloned nor fetched. Resolve descriptors only for
                // asset lists requested by the plugin.
                const projected = projectDbValue(key, (db as any)[key], projectionForSnapshot(key, options))
                if (projected.filtered) partial.add(key)
                liteDB[key] = $state.snapshot(projected.value)
            }
            // Lazy asset manifests are filled here for modules, persona-embedded
            // modules (#80 follow-up) and characters — a plugin reading the
            // database instead of getCharacter* must see the same shape.
            await hydratePluginDatabaseSnapshot(liteDB);
            if (Array.isArray((liteDB as any).plugins)) {
                (liteDB as any).plugins = await Promise.all((liteDB as any).plugins.map(withPluginCode));
            }
            // Plugin values live on the server, so the DB field is always {}.
            // Fill it with every stored value only when the user allowed it
            // for this plugin (see wantsFullPluginStorage); otherwise say once
            // why it is empty.
            if (PLUGIN_CUSTOM_STORAGE_KEY in liteDB) {
                if (wantsFullPluginStorage(plugin)) {
                    (liteDB as any)[PLUGIN_CUSTOM_STORAGE_KEY] = await pluginStorageStore.snapshotAll();
                } else if (!fullStorageHintShown.has(plugin.name)) {
                    fullStorageHintShown.add(plugin.name);
                    console.warn(`[RisuAI Plugin: ${plugin.name}] getDatabase() returns an empty pluginCustomStorage on PocketRisu. Read other plugins' values with pluginStorage.getItem(key), or allow full storage access for this plugin in Settings > Plugins. See docs/en/plugin-storage.md.`);
                }
            }
            // Hydrating a manifest or full plugin storage may add fields.
            // Re-apply the public projection before the result crosses RPC.
            if (options) {
                for (const key of Object.keys(liteDB)) {
                    const projected = projectDbValue(key, liteDB[key], options)
                    liteDB[key] = projected.value
                    if (projected.filtered) partial.add(key)
                }
            }
            if (partial.size) liteDB[FIELD_FILTERED_KEYS_TAG] = [...partial]
            return liteDB;
        },
        patchDatabase: async (operations: unknown) => {
            if (patchReadsDatabase(operations) && !(await getPermission('db', 'periodically'))) return false
            if (!(await allowDbWrite())) return false
            return patchPluginDatabase(() => DBState.db, operations, allowedDbKeys, key => recordOwner('save', key, plugin.name))
        },

        installPlugin: handlePluginInstallViaPlugin,

        // --- Color Scheme APIs ---
        changeColorScheme: (name: string) => {
            changeColorScheme(name)
        },
        setColorScheme: (scheme: ColorScheme) => {
            const requiredKeys = ['bgcolor','darkbg','borderc','selected','draculared','textcolor','textcolor2','darkBorderc','darkbutton','type'] as const
            for (const key of requiredKeys) {
                if (typeof (scheme as any)[key] !== 'string') {
                    throw new Error(`Invalid color scheme: missing or invalid '${key}'`)
                }
            }
            if (scheme.type !== 'light' && scheme.type !== 'dark') {
                throw new Error('Invalid color scheme type: must be "light" or "dark"')
            }
            const db = DBState.db
            db.colorSchemeName = 'custom'
            db.colorScheme = scheme
            updateColorScheme()
        },
        getColorScheme: () => {
            const db = DBState.db
            return {
                name: db.colorSchemeName,
                scheme: $state.snapshot(db.colorScheme)
            }
        },

        // --- Text Theme APIs ---
        changeTextTheme: (name: string) => {
            if (!['standard','highcontrast'].includes(name)) {
                throw new Error(`Invalid text theme: ${name}`)
            }
            const db = DBState.db
            db.textTheme = name
            updateTextThemeAndCSS()
        },
        setCustomTextTheme: (theme: {
            FontColorStandard: string,
            FontColorBold: string,
            FontColorItalic: string,
            FontColorItalicBold: string,
            FontColorQuote1: string,
            FontColorQuote2: string
        }) => {
            const requiredKeys = ['FontColorStandard','FontColorBold','FontColorItalic','FontColorItalicBold','FontColorQuote1','FontColorQuote2'] as const
            for (const key of requiredKeys) {
                if (typeof (theme as any)[key] !== 'string') {
                    throw new Error(`Invalid text theme: missing or invalid '${key}'`)
                }
            }
            const db = DBState.db
            db.textTheme = 'custom'
            db.customTextTheme = theme
            updateTextThemeAndCSS()
        },
        getTextTheme: () => {
            const db = DBState.db
            return {
                name: db.textTheme,
                customTheme: $state.snapshot(db.customTextTheme)
            }
        },

        //Deprecated APIs from v2.1
        //Use getArgument / setArgument instead if possible
        getArg: oldApis.getArg,
        setArg: oldApis.setArg,

        //New APIs for v3
        getArgument: async (key:string) => {
            const db = getDatabase()
            for (const p of db.plugins) {
                if (p.name === plugin.name) {
                    return p.realArg[key];
                }
            }
        },
        setArgument: async (key:string, value:string) => {
            const db = getDatabase();
            for (const p of db.plugins) {
                if (p.name === plugin.name) {
                    p.realArg[key] = value;
                }
            }
        },
        createInlay: async (data: Uint8Array | string, options?: { name?: string }) => {
            if(typeof data !== 'string' && !(data instanceof Uint8Array)){
                throw new Error('data must be a Uint8Array or an image data URI string')
            }
            const conf = await getPermission('inlay', 'periodically');
            if(!conf){
                return null;
            }
            return await createInlayFromData(data, options?.name)
        },
        getCharacterFromIndex: async (index:number) => {
            const db = DBState.db
            const charIds = Object.keys(db.characters);
            const charId = charIds[index];
            if(charId){
                return await hydratePluginCharacterSnapshot(characterSnapshot(Number(charId)));
            }
            return null;
        },
        setCharacterToIndex: withDbWrite((index:number, char:any) => {
            const db = DBState.db
            const charIds = Object.keys(db.characters);
            const charId = charIds[index];
            if(charId){
                DBState.db.characters[charId] = prepareCharacter(Number(charId), char)
                saveUnselectedCharacter(Number(charId))
            }
        }, (index) => JSON.stringify(DBState.db.characters[index]?.chaId ?? null)),
        getChatFromIndex: async (characterIndex:number, chatIndex:number) => {
            const db = DBState.db
            const charIds = Object.keys(db.characters);
            const charId = charIds[characterIndex];
            if(charId){
                const chats = db.characters[charId].chats;
                const slot = chats?.[chatIndex];
                if(slot){
                    // A chat not opened yet is only a placeholder here (no
                    // messages). Hand out the server's copy without loading
                    // it into the app, like exports do; a fetch error throws.
                    if(slot._placeholder){
                        if(!slot.id) return null;
                        return await fetchChatFromServer(db.characters[charId].chaId, chatIndex, slot.id);
                    }
                    return $state.snapshot(slot);
                }
            }
            return null;
        },
        parseRisuChat: async (text:string, options?:{
            messageIndex?: number
            role?: string
            processRegex?: boolean
            runVar?: boolean
            rmVar?: boolean
            tokenizeAccurate?: boolean
            cbsConditions?: CbsConditions
        }) => {
            const db = DBState.db
            const charIdx = pluginCharIdx();
            const char = db.characters[charIdx];
            if(!char){
                throw new Error('No character selected');
            }
            const chat = char.chats?.[pluginChatIdx(charIdx)];
            if(!chat){
                throw new Error('No active chat found');
            }
            const chatID = options?.messageIndex ?? -1;
            if(!Number.isInteger(chatID) || chatID < -1 || chatID >= chat.message.length){
                throw new Error(`Invalid messageIndex: ${chatID}`);
            }
            const role = options?.role;
            const cbsConditions:CbsConditions = {
                ...(role ? { chatRole: role } : {}),
                ...(options?.cbsConditions ?? {}),
            };
            const parsed = risuChatParser(text ?? '', {
                chara: char,
                chatID,
                role,
                runVar: options?.runVar,
                rmVar: options?.rmVar,
                tokenizeAccurate: options?.tokenizeAccurate,
                cbsConditions,
            });

            if(!options?.processRegex){
                return parsed;
            }

            return (await processScriptFull(char, parsed, 'editprocess', chatID, cbsConditions)).data;
        },
        setChatToIndex: withDbWrite(async (characterIndex:number, chatIndex:number, chat:any) => {
            // A placeholder (an unopened chat taken from getCharacter* or
            // getDatabase) has no messages: writing it back would empty the
            // chat. Its contents come from getChatFromIndex.
            if(chat?._placeholder === true){
                throw new Error('setChatToIndex: this chat is not loaded; read it with getChatFromIndex first');
            }
            const db = DBState.db
            const charIds = Object.keys(db.characters);
            const charId = charIds[characterIndex];
            if(charId){
                const chats = db.characters[charId].chats;
                if(chats && chats[chatIndex]){
                    if (isCoreRuntime() && chat?.id && chats[chatIndex].id && chat.id !== chats[chatIndex].id) {
                        throw new Error('setChatToIndex: chat changed since the last read')
                    }
                    // A chat built from scratch keeps the slot's id: the
                    // server stores chat bodies by id.
                    if(chat && typeof chat === 'object' && !chat.id && chats[chatIndex].id){
                        chat.id = chats[chatIndex].id
                    }
                    DBState.db.characters[charId].chats[chatIndex] = normalizeChat(chat)
                    // Only the open chat is saved by change tracking; save any
                    // other chat directly or the write is lost on reload.
                    const char = DBState.db.characters[charId]
                    const isOpen = Number(charId) === get(selectedCharID) && char.chatPage === chatIndex
                    if(!isOpen){
                        const saved = char.chats[chatIndex]
                        await saveChatToServer(char.chaId, chatIndex, saved.id, $state.snapshot(saved) as any)
                    }
                }
            }
        }, (index, page) => {
            const char = DBState.db.characters[index]
            return JSON.stringify([char?.chaId, char?.chats?.[page]?.id])
        }),
        getCurrentCharacterIndex: () => {
            const pinned = pinnedPhoneIndices()
            if(pinned) return pinned.charIdx
            return get(selectedCharID)
        },
        getCurrentChatIndex: () => {
            const pinned = pinnedPhoneIndices()
            if(pinned) return pinned.chatIdx
            const db = DBState.db
            const charId = get(selectedCharID)
            return db.characters[charId]?.chatPage ?? -1
        },
        getCurrentLorebookEntries: () => {
            const charId = pluginCharIdx()
            const char = DBState.db.characters[charId]
            if(!char){
                return []
            }
            const page = pluginChatIdx(charId)
            const characterLore = char.globalLore ?? []
            const chatLore = char.chats?.[page]?.localLore ?? []
            const moduleLore = getModuleLorebooks()
            return $state.snapshot(characterLore.concat(chatLore).concat(moduleLore))
        },
        //New names for character APIs, to match API naming conventions
        getCharacter: getCharacterForPlugin,
        setCharacter: withDbWrite(setCharacterForPlugin, currentTarget),

        showContainer: (
            //more types may be added in future
            type: 'fullscreen' = 'fullscreen'
        ) => {
            iframe.style.display = "block";
            
            switch(type) {
                case 'fullscreen': {
                    //move iframe to body if not already there
                    if(iframe.parentElement !== document.body) {
                        document.body.appendChild(iframe);
                    }

                    //Make iframe cover whole screen
                    iframe.style.position = "fixed";
                    iframe.style.top = "0";
                    iframe.style.left = "0";
                    iframe.style.width = "100%";
                    iframe.style.height = "100%";
                    iframe.style.border = "none";
                    fullscreenPluginFrames.add(iframe);
                    watchAlertLayer();
                    applyFullscreenFrameLayer(iframe);
                    if (isCoreRuntime()) pluginFrameShown(plugin.name, iframe);
                    break;
                }
                default: {
                    return
                }
            }
        },
        hideContainer: () => {
            iframe.style.display = "none";
            fullscreenPluginFrames.delete(iframe);
            if (isCoreRuntime()) pluginFrameHidden(plugin.name);
        },
        getRootDocument: async () => {
            const conf = await getPermission('mainDom');
            if(!conf){
                return null;
            }
            return new SafeDocument(isCoreRuntime() ? getPluginShadowDocument() : document, plugin.name);
        },
        registerSetting: (
            name:string,
            callback: any,
            icon:string = '',
            iconType:'html'|'img'|'none' = 'none',
            id?:string
        ) => {
            if(iconType !== 'html' && iconType !== 'img' && iconType !== 'none'){
                throw new Error("iconType must be 'html', 'img' or 'none'");
            }
            if(typeof name !== 'string' || name.trim() === ''){
                throw new Error("name must be a non-empty string");
            }
            const menuId = id || v4()
            const menuDef:MenuDef = {
                id: menuId,
                name,
                icon,
                iconType,
                callback
            }
            const existingIndex = additionalSettingsMenu.findIndex(item => item.id === menuId)
            if(existingIndex !== -1){
                additionalSettingsMenu[existingIndex] = menuDef
                addPluginUnloadCallback(
                    plugin.name,
                    makeMenuUnloadCallback(menuId, additionalSettingsMenu)
                )
                return {id: menuId}
            }
            additionalSettingsMenu.push(menuDef)
            addPluginUnloadCallback(
                plugin.name,
                makeMenuUnloadCallback(menuId, additionalSettingsMenu)
            )
            return {id: menuId};
        },
        registerBodyIntercepter: async (callback: (body: any, type: string) => any, options?: { nativeBody?: 'json' | 'text' }) => {

            if(await getPermission('replacer') === false){
                return null;
            }
            
            const id = v4();
            bodyIntercepterStore.push({
                id,
                callback,
                nativeBody: options?.nativeBody === 'json' ? 'json' : 'text',
            })
            addPluginUnloadCallback(plugin.name, () => {
                const index = bodyIntercepterStore.findIndex(item => item.id === id);
                if(index !== -1){
                    bodyIntercepterStore.splice(index, 1);
                }
            })
            return {id:id};
        },
        
        unregisterBodyIntercepter: (id: string) => {
            const index = bodyIntercepterStore.findIndex(item => item.id === id);
            if(index !== -1){
                bodyIntercepterStore.splice(index, 1);
            }
        },
            
        registerButton: (
            arg: {
                name: string,
                icon: string,
                iconType: 'html'|'img'|'none',
                location?: 'action'|'chat'|'hamburger',
                id?: string
            },
            callback: () => void
        ) => {
            let { name, icon, iconType, location, id: providedId } = arg;
            location = location || 'action';
            if(iconType !== 'html' && iconType !== 'img' && iconType !== 'none'){
                throw new Error("iconType must be 'html', 'img' or 'none'");
            }
            if(typeof name !== 'string' || name.trim() === ''){
                throw new Error("name must be a non-empty string");
            }
            if(typeof icon !== 'string'){
                throw new Error("icon must be a string");
            }
            const id = providedId || v4()
            const menuDef:MenuDef = {
                name,
                icon,
                iconType,
                callback,
                id
            }

            const buttonStores = [additionalFloatingActionButtons, additionalHamburgerMenu, additionalChatMenu]
            for(const store of buttonStores){
                const existingIndex = store.findIndex(item => item.id === id)
                if(existingIndex !== -1){
                    store[existingIndex] = menuDef
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(id, store)
                    )
                    return {id}
                }
            }

            switch(location){
                case 'action':{
                    additionalFloatingActionButtons.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalFloatingActionButtons)
                    )
                    break
                }
                case 'hamburger':{
                    additionalHamburgerMenu.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalHamburgerMenu)
                    )
                    break
                }
                case 'chat':{
                    additionalChatMenu.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalChatMenu)
                    )
                    break
                }
                default:{
                    throw new Error("Invalid location for button")
                }
            }
            return {id};
        },
        setChatPanel: (
            content: string | null,
            options: {
                id?: string,
                className?: string,
            } = {}
        ) => {
            const id = options.id || `${plugin.name}:default`;

            if(content === null || content === ''){
                removeChatPanel(id);
                return {id};
            }

            if(typeof content !== 'string'){
                throw new Error("content must be a string or null");
            }

            const panel = {
                id,
                pluginName: plugin.name,
                html: DOMPurify.sanitize(content),
                className: typeof options.className === 'string'
                    ? DOMPurify.sanitize(options.className, {ALLOWED_TAGS: [], ALLOWED_ATTR: []})
                    : undefined,
            }

            const existingIndex = chatPanelStore.findIndex(item => item.id === id);
            if(existingIndex !== -1){
                chatPanelStore[existingIndex] = panel;
            }
            else{
                chatPanelStore.push(panel);
            }
            addPluginUnloadCallback(plugin.name, () => removePluginChatPanels(plugin.name));
            return {id};
        },
        registerMCP: registerMCPModule,
        unregisterMCP: unregisterMCPModule,
        unregisterUIPart: (id: string) => {
            const removeFromMenuStore = (menuStore: MenuDef[]) => {
                const index = menuStore.findIndex(item => item.id === id);
                if(index !== -1){
                    menuStore.splice(index, 1);
                }
            }

            removeFromMenuStore(additionalSettingsMenu);
            removeFromMenuStore(additionalFloatingActionButtons);
            removeFromMenuStore(additionalHamburgerMenu);
            removeFromMenuStore(additionalChatMenu);
            removeChatPanel(id);
        },
        log: (message:string) => {
            console.log(`[RisuAI Plugin: ${plugin.name}] ${message}`);
        },
        createMutationObserver(callback: SafeMutationCallback): SafeMutationObserver {
            const observer = new SafeMutationObserver(callback, plugin.name)
            addPluginUnloadCallback(plugin.name, () => {
                observer.disconnect()
            })
            return observer
        },
        onUnload: (callback: () => void) => {
            addPluginUnloadCallback(plugin.name, callback);
        },
        getFetchLogs: async () => {
            const conf = await getPermission('fetchLogs');
            if(!conf){
                return null;
            }
            // Reads the server request log; the shape returned to plugins is
            // unchanged from when this came from the in-memory fetch log.
            const unsafeFetchLog = await getFetchLogs()
            return unsafeFetchLog.map(log => {
                return {
                    url: fetchLogUrlForPlugin(log.url),
                    body: log.requestBody ?? '',
                    status: log.status,
                    response: log.responseBody,
                    timestamp: log.timestamp,
                }
            })
        },

        // Server core: shown on the phone while it is connected.
        alert: (msg:string) => {
            if (isCoreRuntime() && relayPluginAlert('normal', String(msg))) return
            return alertNormal(msg)
        },
        alertConfirm: async (msg:string) => {
            const relayed = isCoreRuntime() ? relayPluginAlert('confirm', String(msg)) : null
            if (relayed) return (await relayed) === 'yes'
            return alertConfirm(msg)
        },
        alertError: (msg:string) => {
            if (isCoreRuntime() && relayPluginAlert('error', String(msg))) return
            return alertError(msg)
        },
        getRuntimeInfo: () => {
            return {
                apiVersion: "3.0",
                platform: 'node',
                saveMethod:
                    forageStorage.isAccount ? 'account' :
                    'local',
            }
        },
        getLocalPluginStorage: () => {
            return new SafeLocalPluginStorage(plugin.name)
        },
        checkCharOrder: checkCharOrder,
        requestPluginPermission: (permission:string) => {
            return getPermission(permission as any);
        },
        //Internal use APIs
        _getOldKeys: () => {
            return Object.keys(oldApis)
        },
        _getPropertiesForInitialization: () => {
            const v = {
                apiVersion: "3.0",
                apiVersionCompatibleWith: ["3.0"],
            } as any;

            v.list = Object.keys(v);
            
            return v;
        },
        // Plugin storage is server-backed and read on demand (see
        // pluginStorageStore). V3 calls are already async over postMessage, so
        // awaiting here keeps the plugin-facing contract unchanged. Writes also
        // record the originating plugin into the sidecar meta map.
        _getPluginStorage: async (key: string) => {
            // `??`, not `||`: a stored 0, false or '' is a value (upstream
            // returns it as is), only a missing key reads as null.
            return (await pluginStorageStore.getItem(key)) ?? null
        },
        _setPluginStorage: async (key: string, value: any) => {
            try {
                await pluginStorageStore.setItem(key, value)
            } catch (e) {
                // Plugins already handle `written === false` (LIBRA/Flashback).
                console.error(`[RisuAI Plugin: ${plugin.name}] pluginStorage.setItem("${key}") failed`, e)
                const message = language.pluginWriteFailed.replace('{}', plugin.name)
                if (isCoreRuntime()) relayPluginAlert('error', message)
                else alertError(message)
                return false
            }
            recordOwner('save', key, plugin.name)
        },
        _removePluginStorage: async (key: string) => {
            await pluginStorageStore.removeItem(key)
            removeOwner('save', key)
        },
        _clearPluginStorage: async () => {
            await pluginStorageStore.clear()
            clearOwners('save')
        },
        _keyPluginStorage: pluginStorageStore.key,
        _keysPluginStorage: pluginStorageStore.keys,
        _lengthPluginStorage: pluginStorageStore.length,
        _getSafeLocalStorage: oldApis.safeLocalStorage.getItem,
        _setSafeLocalStorage: (key: string, value: string) => {
            oldApis.safeLocalStorage.setItem(key, value)
            recordOwner('local', key, plugin.name)
        },
        _removeSafeLocalStorage: (key: string) => {
            oldApis.safeLocalStorage.removeItem(key)
            removeOwner('local', key)
        },
        _clearSafeLocalStorage: () => {
            oldApis.safeLocalStorage.clear()
            clearOwners('local')
        },
        //bound call: SafeLocalStorage.key uses `this`
        _keySafeLocalStorage: (index: number) => oldApis.safeLocalStorage.key(index),
        _keysSafeLocalStorage: oldApis.safeLocalStorage.keys,
        _lengthSafeLocalStorage: () => {
            return oldApis.safeLocalStorage.length
        },
        searchTranslationCache: async (partialKey: string) => {
            return searchLLMCache(partialKey)
        },
        getTranslationCache: async (key: string) => {
            return getLLMCache(key)
        },
        _getAliases: () => {
            return {
                'pluginStorage':{
                    'getItem': '_getPluginStorage',
                    'setItem': '_setPluginStorage',
                    'removeItem': '_removePluginStorage',
                    'clear': '_clearPluginStorage',
                    'key': '_keyPluginStorage',
                    'keys': '_keysPluginStorage',
                    'length': '_lengthPluginStorage',
                },
                'safeLocalStorage':{
                    'getItem': '_getSafeLocalStorage',
                    'setItem': '_setSafeLocalStorage',
                    'removeItem': '_removeSafeLocalStorage',
                    'clear': '_clearSafeLocalStorage',
                    'key': '_keySafeLocalStorage',
                    'keys': '_keysSafeLocalStorage',
                    'length': '_lengthSafeLocalStorage',
                }
            }
        },
        runLLMModel: async (options: {
            mode: ModelModeExtended
            messages: OpenAIChat[]
            staticModel?: string
            allowPlugins?: boolean
            abortSignal?: AbortSignal
        }) => {
            const pinned = pinnedPhoneIndices()
            const chat = pinned ? DBState.db.characters[pinned.charIdx]?.chats[pinned.chatIdx] ?? null : getCurrentChat()
            if (pinned && chat?._placeholder) throw new Error('Plugin UI chat is not loaded')
            notePluginModelCall(plugin.name)
            return requestChatDataMain({
                formated: options.messages,
                bias: {},
                staticModel: options.staticModel,

                // Calls into plugin-provided models are blocked by default to
                // guard against accidental IPC loops between provider plugins.
                // Plugin authors who need to reach the user's plugin-supplied
                // main or auxiliary model (e.g. a TTS preprocessor that
                // rewrites text with the configured otherAx model) can opt in
                // explicitly with `allowPlugins: true`, accepting responsibility
                // for avoiding provider-to-provider call loops.
                blockPlugins: !options.allowPlugins,
            }, options.mode, options.abortSignal ?? null, chat)
        },
        sendChat: async (message: string) => {
            const origin = isCoreRuntime() ? currentTarget() : undefined
            const conf = await getPermission('sendChat');
            if(!conf){
                return false;
            }

            if(typeof message !== 'string'){
                throw new Error("Message must be a string");
            }

            if(isCoreRuntime()){
                if (origin !== currentTarget()) throw new Error('Chat changed before sendChat was authorized')
                return await sendChatAsServerJob(message, plugin.name);
            }

            if(get(doingChat)){
                throw new Error("A chat is already in progress");
            }

            // The model the main request would go to: a plugin provider there
            // (global or slot-pinned) is blocked; a ModelPreset main is not.
            const mainModelId = resolveClassicModelId(getCurrentChat(), 'model')
            if(mainModelId && getModelInfo(mainModelId).id.startsWith('pluginmodel:::')){
                // Executing plugin provider is block because it can be used for loopholes for ipc right now.
                throw new Error("Sending chat with plugin-based model is currently blocked");
            }

            const charId = get(selectedCharID);
            const char = DBState.db.characters[charId];
            if(!char){
                throw new Error("No character selected");
            }

            const chat = char.chats[char.chatPage];
            if(!chat){
                throw new Error("No active chat found");
            }

            if(message){
                chat.message.push({
                    role: 'user',
                    data: message,
                    time: Date.now(),
                });
            }

            try {
                await processSendChat(-1, {});
            } finally {
                // Plugin API path does not pass through the UI unlock logic,
                // so release doingChat here on both success and failure.
                endAllGenerations();
            }

            return true;
        },
        addPluginChannelListener: (channelName: string, callback: Function) => {
            pluginChannel.set(plugin.name + channelName, callback);
            addPluginUnloadCallback(plugin.name, () => {
                pluginChannel.delete(plugin.name + channelName);
            })
        },
        postPluginChannelMessage: (pluginName: string, channelName: string, message: any) => {

            const currentPluginName = plugin.name;
            const receiverPlugin = DBState.db.plugins.find(p => p.name === pluginName);

            if(!receiverPlugin){
                console.warn(`[RisuAI Plugin: ${currentPluginName}] Attempted to send message to non-existent plugin '${pluginName}' on channel '${channelName}'.`);
                return;
            }

            if(!receiverPlugin.allowedIPC?.includes(currentPluginName)){
                console.warn(`[RisuAI Plugin: ${currentPluginName}] Attempted to send message to plugin '${pluginName}' but receiver plugin does not allow IPC communication from this plugin. declare //@allowed-ipc ${currentPluginName} in the reciver plugin script to allow IPC communication.`);
                return;
            }

            if(!plugin.allowedIPC?.includes(receiverPlugin.name)){
                console.warn(`[RisuAI Plugin: ${currentPluginName}] Attempted to send message to plugin '${pluginName}' but the sender plugin does not allow IPC communication to this plugin. declare //@allowed-ipc ${receiverPlugin.name} in the sender plugin script to allow IPC communication.`);
                return;
            }


            const callback = pluginChannel.get(pluginName + channelName);
            if(callback){
                callback(message, {
                    sender: currentPluginName,
                    channel: channelName
                });
            }
        },
        similaritySearchScored: async (query: string, documents: string[]) => {
            const conf = await getPermission('embedding', 'periodically');
            if(!conf){
                return [];
            }
            if(typeof query !== 'string'){
                throw new Error("query must be a string");
            }
            if(!Array.isArray(documents) || !documents.every((text) => typeof text === 'string')){
                throw new Error("documents must be an array of strings");
            }
            const processer = new HypaProcesser();
            await processer.addText([...new Set(documents)]);
            return await processer.similaritySearchScored(query);
        },
        createEmbeddingIndex: async () => {
            const conf = await getPermission('embedding', 'periodically');
            if(!conf){
                return null;
            }
            const processer = new HypaProcesser();
            return new EmbeddingIndex(processer, () => getPermission('embedding', 'periodically'));
        },
        saveSecretHeader: async (key: string, value: string|string[]) => {
            //TODO: Implement server-side secret storage with write-only access for plugins, to enhance security when handling sensitive information like API keys.
            //This will have rate-limit, to prevent saving it publicly and writing as secret every time before using it.
            console.warn(`[RisuAI Plugin: ${plugin.name}] saveServerSecret is not implemented yet. This API is intended for securely storing sensitive information like API keys with write-only access for plugins. Please avoid using this API until it is implemented.`);
        }
    }
}

type V3PluginInstance = {
    name: string;
    host: SandboxHost;
}

const v3PluginInstances: V3PluginInstance[] = [];

// Plugins already told (once per session) why pluginCustomStorage is empty.
const fullStorageHintShown = new Set<string>()

export async function loadV3Plugins(plugins:RisuPlugin[]){
    await Promise.all([...v3PluginInstances].map(async (instance) => {
        await unloadV3Plugin(instance.name);
    }));

    for(const entry of pluginEventListeners){
        entry.eventTarget.removeEventListener(entry.type, entry.listener, entry.options);
    }
    pluginEventListeners.length = 0;
    syncRootKeyEvents()
    if (isCoreRuntime()) pluginPermissionGate.beginRuntime()

    const loadPromises = plugins.map(plugin => executePluginV3(plugin));
    await Promise.all(loadPromises);
}

export async function reloadV3Plugin(plugin:RisuPlugin){
    await unloadV3Plugin(plugin.name);
    if (!plugin.enabled || (!isCoreRuntime() && (await isServerPluginUiEnabled()) !== false)) return
    await executePluginV3(plugin);
}

export async function executePluginV3(plugin:RisuPlugin){
    // Awaited before the running check, so that check and the push below stay together.
    plugin = await withPluginCode(plugin);
    const relayFrames = isCoreRuntime() && await isServerPluginUiEnabled();
    const phoneDevice = relayFrames ? await getPhoneDevice() : null;

    const alreadyRunning = v3PluginInstances.find(p => p.name === plugin.name);
    if(alreadyRunning){
        console.log(`[RisuAI Plugin: ${plugin.name}] Plugin is already running. Skipping load.`);
        return;
    }

    const iframe = document.createElement('iframe');
    iframe.style.display = "none";
    document.body.appendChild(iframe);
    const host = new SandboxHost(makeRisuaiAPIV3(iframe, plugin));
    if (relayFrames) {
        host.guestPrelude = frameMirrorScript(phoneDevice);
        registerPluginFrame(plugin.name, iframe);
        host.onFrameMessage = (data) => handlePluginFrameMessage(plugin.name, data);
    }
    v3PluginInstances.push({
        name: plugin.name,
        host
    });
    if (isCoreRuntime()) host.isJobRunning = isCoreJobActive;
    host.run(iframe, plugin.script);
    console.log(`[RisuAI Plugin: ${plugin.name}] Loaded API V3 plugin.`);
}

export function getV3PluginInstance(name: string) {
    return v3PluginInstances.find(p => p.name === name);
}

globalThis.__debugV3Plugin = (code: string|Function, pluginName: string = '') => {
    if(code instanceof Function){
        code = `(${code.toString()})()`;
    }
    if(pluginName === ''){
        return v3PluginInstances[0].host.executeInIframe(code);
    }
    const instance = v3PluginInstances.find(p => p.name === pluginName);
    if(!instance){
        throw new Error(`Plugin ${pluginName} not found.`);
    }
    return instance.host.executeInIframe(code);
};
