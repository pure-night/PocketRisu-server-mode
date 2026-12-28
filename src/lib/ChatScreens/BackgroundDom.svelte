<script lang="ts">
    import { ParseMarkdown, risuChatParser } from "src/ts/parser/parser.svelte";
    import { type character } from "src/ts/storage/database.svelte";
    import { DBState } from 'src/ts/stores.svelte';
    import { displayRecovered } from "src/ts/core/pluginUiClient";
    import { untrack } from "svelte";
    import { get } from "svelte/store";
    import { moduleBackgroundEmbedding, ReloadGUIPointer, selIdState } from "src/ts/stores.svelte";

    let backgroundHTML = $derived(DBState.db?.characters?.[selIdState.selId]?.backgroundHTML)
    let currentChar:character = $derived(DBState.db?.characters?.[selIdState.selId])
    let shown = $derived(!!(backgroundHTML || $moduleBackgroundEmbedding) && selIdState.selId > -1)

    const draw = () => ParseMarkdown(risuChatParser((backgroundHTML || '') + '\n' + ($moduleBackgroundEmbedding || ''), {chara:currentChar}), currentChar, 'back')
    let drawing = $derived.by(() => {
        $ReloadGUIPointer
        return draw()
    })

    // Like the messages: replaced only if the plugins really change it.
    let redrawn = $state.raw<{ of: Promise<string>, html: string } | null>(null)
    const redrawQuietly = async () => {
        const of = drawing
        const before = redrawn?.of === of ? redrawn.html : await of
        if (!shown || drawing !== of) return
        const html = await draw()
        if (shown && drawing === of && html !== before) redrawn = { of, html }
    }
    let seenRecovery = get(displayRecovered)
    $effect(() => {
        if ($displayRecovered === seenRecovery) return
        seenRecovery = $displayRecovered
        if (shown) untrack(() => void redrawQuietly().catch(console.error))
    })
</script>


{#if shown}
    {#key drawing}
        <div class="absolute top-0 left-0 w-full h-full">
            {#await drawing then md}
                {@html redrawn?.of === drawing ? redrawn.html : md}
            {/await}
        </div>
    {/key}
{/if}