<script lang="ts">
    import { tooltip } from "src/ts/gui/tooltip";
    import { doingChat } from "../../ts/process/index.svelte";
    import { syncDoingChat } from "../../ts/process/generationState";
    import { requestAutoSuggestions } from "../../ts/process/autoSuggest";
    import { coreConnected, coreJobs, sendSuggest, translateInput } from "../../ts/core/coreClient";
    import { isCoreRuntime } from "../../ts/core/coreFlag";
    import { isNodeServer } from "../../ts/platform";
    import { type character, type Message } from "../../ts/storage/database.svelte";
    import { DBState, selectedCharID } from 'src/ts/stores.svelte';
    import { translate } from "src/ts/translator/translator";
    import { CornerDownLeft, LanguagesIcon, RefreshCcwIcon } from "@lucide/svelte";
    import { alertConfirm, notifyError } from "src/ts/alert";
    import { language } from "src/lang";
    import { onDestroy } from 'svelte';
    import { ParseMarkdown } from "src/ts/parser/parser.svelte";

    interface Props {
        send: () => any;
        messageInput: (string:string) => any;
    }

    let { send, messageInput }: Props = $props();
    let suggestMessages:string[] = $state([])
    let suggestMessagesTranslated:string[] = $state([])
    let toggleTranslate:boolean = $state(DBState.db.autoTranslate)
    let localProgress:boolean = $state(false);
    let progressTargetChatId = '';
    let abortController:AbortController | null = null;
    let translateToken = 0;

    const serverManaged = $derived(!isCoreRuntime() && (isNodeServer || $coreConnected));
    const currentChar = $derived($selectedCharID > -1 ? DBState.db.characters[$selectedCharID] : null);
    const currentChat = $derived(currentChar ? currentChar.chats[currentChar.chatPage] : null);
    const currentChatId = $derived(currentChat?.id ?? '');
    const currentCoreJob = $derived(currentChatId ? $coreJobs.get(currentChatId) : undefined);
    const isBusy = $derived($doingChat || currentCoreJob !== undefined);
    const showProgress = $derived(localProgress || currentCoreJob?.mode === 'suggest');

    const updateSuggestions = () => {
        if ($selectedCharID > -1) {
            if (progressTargetChatId && progressTargetChatId !== currentChatId) {
                localProgress = false;
                progressTargetChatId = '';
                abortController?.abort();
                abortController = null;
            }
            if (isBusy) {
                suggestMessages = [];
            } else {
                const stored = currentChat?.suggestMessages;
                suggestMessages = Array.isArray(stored) ? stored : [];
            }
        } else {
            suggestMessages = [];
        }
    };

    const runLocalAutoSuggest = (force = false) => {
        // In server mode, suggestions are generated once by the server core after
        // a new reply is committed. Never auto-bill from the browser on mount,
        // room switch, reconnect, or setting toggle.
        if (serverManaged) return;
        if (!DBState.db.useAutoSuggestions && !force) return;
        if ($selectedCharID < 0) return;

        const targetChar = DBState.db.characters[$selectedCharID];
        const targetChat = targetChar?.chats[targetChar.chatPage];
        if (!targetChar || !targetChat || targetChat._placeholder) return;
        if (!force && Array.isArray(targetChat.suggestMessages) && targetChat.suggestMessages.length > 0) {
            return;
        }
        if (localProgress) return;

        const messages: Message[] = [...targetChat.message];
        if (messages.length === 0) return;

        const targetChaId = targetChar.chaId;
        const targetChatId = targetChat.id;
        const tailLen = messages.length;
        const tailId = messages[tailLen - 1]?.chatId ?? '';
        const tailData = messages[tailLen - 1]?.data ?? '';

        localProgress = true;
        progressTargetChatId = targetChatId;
        const controller = new AbortController();
        abortController = controller;

        void requestAutoSuggestions(DBState.db, targetChar as character, messages, controller.signal).then((outcome) => {
            if (abortController !== controller) return;
            abortController = null;
            localProgress = false;
            progressTargetChatId = '';

            if (!outcome.ok) {
                return;
            }
            const charNow = DBState.db.characters.find((c) => c?.chaId === targetChaId);
            const chatNow = charNow?.chats.find((c) => c?.id === targetChatId);
            if (!chatNow || chatNow._placeholder) return;
            const latestTail = chatNow.message[chatNow.message.length - 1];
            if (
                chatNow.message.length !== tailLen ||
                (latestTail?.chatId ?? '') !== tailId ||
                (latestTail?.data ?? '') !== tailData
            ) {
                return;
            }
            chatNow.suggestMessages = outcome.suggestions;
            if (currentChatId === targetChatId && !isBusy) {
                suggestMessages = outcome.suggestions;
            }
        });
    };

    const unsub = doingChat.subscribe((v) => {
        if (v) {
            localProgress = false;
            progressTargetChatId = '';
            abortController?.abort();
            abortController = null;
            suggestMessages = [];
            return;
        }
        if (!serverManaged && $selectedCharID > -1 && (!suggestMessages || suggestMessages.length === 0) && !localProgress) {
            runLocalAutoSuggest(false);
        }
    });

    const translateSuggest = async (toggle: boolean, messages: string[], chatId: string) => {
        const token = ++translateToken;
        // The translate button is hidden while Translator Language is Disabled (''),
        // so a toggle started from autoTranslate must not send requests either.
        if (toggle && DBState.db.translator !== '' && DBState.db.translatorType !== 'none' && messages && messages.length > 0) {
            suggestMessagesTranslated = [];
            const nextTranslated: string[] = [];
            for (let i = 0; i < messages.length; i++) {
                let translated: string;
                try {
                    if (serverManaged && (!currentChar?.chaId || !chatId)) return;
                    translated = serverManaged
                        ? await translateInput(currentChar.chaId, chatId, messages[i], false)
                        : await translate(messages[i], false);
                } catch (error) {
                    if (token === translateToken && currentChatId === chatId) notifyError(error);
                    return;
                }
                if (token !== translateToken || currentChatId !== chatId) return;
                nextTranslated[i] = translated;
                suggestMessagesTranslated = [...nextTranslated];
            }
        } else {
            suggestMessagesTranslated = [];
        }
    };

    async function handleManualReroll() {
        const result = await alertConfirm(language.askReRollAutoSuggestions);
        if (!result) return;
        if (serverManaged) {
            if (!currentChar?.chaId || !currentChat?.id) return;
            try {
                suggestMessages = [];
                await sendSuggest(currentChar.chaId, currentChat.id);
            } catch (err) {
                notifyError(err);
                updateSuggestions();
            }
            return;
        }
        suggestMessages = [];
        if (currentChat) {
            currentChat.suggestMessages = [];
        }
        // Pulse compat store to preserve local reroll flow, then re-converge.
        doingChat.set(true);
        doingChat.set(false);
        syncDoingChat();
    }

    onDestroy(() => {
        translateToken++;
        abortController?.abort();
        abortController = null;
        unsub();
    });

    $effect.pre(() => {
        $selectedCharID;
        currentChatId;
        currentChat?.suggestMessages;
        isBusy;
        updateSuggestions();
    });
    $effect.pre(() => {
        void translateSuggest(toggleTranslate, suggestMessages, currentChatId);
    });
</script>

<div class="mx-4 mb-2 flex min-w-0 flex-col gap-2">
    {#if showProgress}
        <div class="flex self-start bg-textcolor2 p-2 rounded-lg items-center">
            <div class="loadmove mx-2"></div>
            <div>{language.creatingSuggestions}</div>
        </div>
    {:else if !isBusy}
        <div class="flex gap-2">
            {#if DBState.db.translator !== ''}
                <button class={"bg-textcolor2 hover:bg-darkbutton font-bold py-2 px-4 rounded-sm " + (toggleTranslate ? 'text-green-500' : 'text-textcolor')}
                    onclick={() => {
                        toggleTranslate = !toggleTranslate
                    }}
                >
                    <LanguagesIcon/>
                </button>
            {/if}
            <button class="bg-textcolor2 hover:bg-darkbutton font-bold py-2 px-4 rounded-sm text-textcolor"
                onclick={handleManualReroll}
            >
                <RefreshCcwIcon/>
            </button>
        </div>
        {#each suggestMessages??[] as suggest, i}
            <div class="flex w-full min-w-0 gap-1">
                <button class="suggestion-text min-w-0 flex-1 bg-textcolor2 hover:bg-darkbutton text-textcolor text-left font-normal wrap-anywhere py-2 px-4 rounded-sm" onclick={() => {
                    suggestMessages = []
                    messageInput(suggest)
                    send()
                }}>
                {#await ParseMarkdown((DBState.db.translator !== '' && toggleTranslate && suggestMessagesTranslated && suggestMessagesTranslated.length > 0) ? suggestMessagesTranslated[i]??suggest : suggest) then md}
                    {@html md}
                {/await}
                </button>
                <button class="shrink-0 bg-textcolor2 hover:bg-darkbutton text-textcolor py-2 px-4 rounded-sm" use:tooltip={language.insertSuggestionToInput} aria-label={language.insertSuggestionToInput} onclick={() => {
                    messageInput(suggest)
                }}>
                    <CornerDownLeft aria-hidden="true"/>
                </button>
            </div>
        {/each}
    {/if}
</div>

<style>
    
    .loadmove {
        animation: spin 1s linear infinite;
        border-radius: 50%;
        border: 0.4rem solid rgba(0,0,0,0);
        width: 1rem;
        height: 1rem;
        border-top: 0.4rem solid var(--risu-theme-textcolor);
        border-left: 0.4rem solid var(--risu-theme-textcolor);
    }

    @keyframes spin {
        0% { transform: rotate(0deg); }
        100% { transform: rotate(360deg); }
    }
</style>

