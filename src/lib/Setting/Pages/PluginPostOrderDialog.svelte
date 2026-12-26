<script lang="ts">
    import { ChevronDownIcon, ChevronUpIcon, GripVerticalIcon } from "@lucide/svelte";
    import { language } from "src/lang";
    import ShButton from "src/lib/UI/GUI/ShButton.svelte";
    import ShDialog from "src/lib/UI/GUI/ShDialog.svelte";
    import ShSortableList from "src/lib/UI/GUI/ShSortableList.svelte";
    import ShSwitch from "src/lib/UI/GUI/ShSwitch.svelte";
    import { requestImmediateSave } from "src/ts/globalApi.svelte";
    import { postProcessSteps, setPostProcessOrder, setPostProcessTogether } from "src/ts/plugins/postProcessOrder";
    import { DBState } from "src/ts/stores.svelte";

    let { open = $bindable(false) }: { open?: boolean } = $props();

    const plugins = $derived((DBState.db.pluginPostOrder ?? [])
        .flatMap(name => DBState.db.plugins.find(plugin => plugin.name === name) ?? []))
    const steps = $derived(postProcessSteps(plugins.map(plugin => plugin.name)))

    function reorder(names: string[]) {
        setPostProcessOrder(names)
        void requestImmediateSave()
    }

    function move(index: number, by: -1 | 1) {
        const names = plugins.map(plugin => plugin.name)
        const [name] = names.splice(index, 1)
        names.splice(index + by, 0, name)
        reorder(names)
    }

    function setOn(on: boolean) {
        DBState.db.pluginPostOrderOn = on
        void requestImmediateSave()
    }

    function setTogether(name: string, together: boolean) {
        setPostProcessTogether(name, together)
        void requestImmediateSave()
    }
</script>

<ShDialog bind:open closeOnEscape>
    {#snippet title()}{language.pluginPostOrder}{/snippet}
    {#snippet description()}{language.pluginPostOrderDesc}{/snippet}
    <label class="flex w-fit items-center gap-2 pb-2 text-sm">
        <ShSwitch checked={DBState.db.pluginPostOrderOn ?? false} onCheckedChange={setOn} />
        {language.pluginPostOrderOn}
    </label>
    {#if plugins.length === 0}
        <p class="text-sm text-textcolor2 py-1">{language.pluginPostOrderEmpty}</p>
    {:else}
        <div class:opacity-50={!DBState.db.pluginPostOrderOn} inert={!DBState.db.pluginPostOrderOn}>
        <ShSortableList className="flex flex-col gap-1" handle=".post-order-handle" onReorder={reorder}>
            {#each plugins as plugin, index (plugin.name)}
                {@const label = plugin.displayName ?? plugin.name}
                {@const step = steps.findIndex(names => names.includes(plugin.name))}
                <div data-sortable-key={plugin.name} class="rounded-md border border-darkborderc bg-bgcolor px-2 py-1">
                    <div class="flex items-center gap-2">
                        <span class="post-order-handle shrink-0 cursor-grab text-textcolor2 py-1"><GripVerticalIcon size={18} /></span>
                        <span class="shrink-0 text-sm text-textcolor2">{step + 1}</span>
                        <span class="grow truncate" class:text-textcolor2={!plugin.enabled}>{label}</span>
                        {#if !plugin.enabled}<span class="shrink-0 text-xs text-textcolor2">{language.pluginPostOrderOff}</span>{/if}
                        {#if DBState.db.pluginPostLlm?.includes(plugin.name)}<span class="shrink-0 rounded border border-darkborderc px-1.5 py-0.5 text-xs text-textcolor2">{language.pluginPostOrderLlm}</span>{/if}
                        <ShButton size="icon-sm" variant="ghost" disabled={index === 0} aria-label={`${language.moveUp}: ${label}`} onclick={() => move(index, -1)}><ChevronUpIcon /></ShButton>
                        <ShButton size="icon-sm" variant="ghost" disabled={index === plugins.length - 1} aria-label={`${language.moveDown}: ${label}`} onclick={() => move(index, 1)}><ChevronDownIcon /></ShButton>
                    </div>
                    {#if index > 0}
                        <label class="flex w-fit items-center gap-2 pb-1 pl-7 text-xs text-textcolor2">
                            <ShSwitch size="sm" checked={steps[step][0] !== plugin.name} onCheckedChange={(checked) => setTogether(plugin.name, checked)} />
                            {language.pluginPostOrderTogether}
                        </label>
                    {/if}
                </div>
            {/each}
        </ShSortableList>
        </div>
    {/if}
</ShDialog>
