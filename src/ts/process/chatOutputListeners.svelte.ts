import { pluginV2 } from "../plugins/plugins.svelte";
import { beginPostProcess, inPostProcessOrder } from "../plugins/postProcessOrder";
import { DBState } from "../stores.svelte";

/** Where the reply is now, after a listener may have changed, moved or replaced it. */
function currentOutput(chaId: string, chatId: string | undefined, messageId: string | undefined, last: { characterIndex: number, chatIndex: number, messageIndex: number }) {
    const at = <T>(list: T[] | undefined, index: number, is: (item: T) => boolean) =>
        list?.[index] && is(list[index]) ? index : list?.findIndex(item => !!item && is(item)) ?? -1
    const characterIndex = at(DBState.db.characters, last.characterIndex, c => c.chaId === chaId)
    const char = DBState.db.characters[characterIndex]
    const chatIndex = chatId ? at(char?.chats, last.chatIndex, c => c.id === chatId) : last.chatIndex
    const chat = char?.chats?.[chatIndex]
    if(!char || !chat || !Array.isArray(chat.message)){
        return null
    }
    const messageIndex = messageId ? at(chat.message, last.messageIndex, m => m.chatId === messageId) : last.messageIndex
    return { char, chat, characterIndex, chatIndex, messageIndex }
}

/** Runs the plugins' output listeners in the user's order, one after another
 *  unless set to run together. Each gets the chat as the ones before it left it:
 *  a listener that compares its copy with the saved reply would otherwise give
 *  up whenever an earlier one had edited it. */
export async function runChatOutputListeners(char: any, chat: any, characterIndex: number, chatIndex: number, messageIndex: number){
    const chaId = char.chaId
    const chatId = chat.id
    const messageId = chat.message?.[messageIndex]?.chatId
    let last = { characterIndex, chatIndex, messageIndex }

    async function run(listener: Function, initial: boolean){
        const now = initial ? { char, chat, ...last } : currentOutput(chaId, chatId, messageId, last)
        // An earlier listener's plugin may have been unloaded meanwhile.
        if(!now || !pluginV2.chatOutput.has(listener as any)){
            return
        }
        last = { characterIndex: now.characterIndex, chatIndex: now.chatIndex, messageIndex: now.messageIndex }
        beginPostProcess(listener)
        try {
            await listener({ ...now, char: $state.snapshot(now.char), chat: $state.snapshot(now.chat) })
        }
        catch(e) {
            console.error(e)
        }
    }

    for(const [index, step] of inPostProcessOrder(pluginV2.chatOutput).entries()){
        await Promise.all(step.map(async (listeners) => {
            for(const listener of listeners){
                await run(listener, index === 0 && listener === listeners[0])
            }
        }))
    }
}
