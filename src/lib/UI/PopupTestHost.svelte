<script lang="ts">
    // Test only: two menu buttons and the popup, wired as in App.svelte.
    import { popupStore } from "src/ts/stores.svelte";
    import PopupButton from "./PopupButton.svelte";
    import PopupList from "./PopupList.svelte";
</script>

<div id="a"><PopupButton><span>menu a</span></PopupButton></div>
<div id="b"><PopupButton><span>menu b</span></PopupButton></div>
<div id="outside"></div>
{#if popupStore.children}
    <div id="popup"><PopupList /></div>
{/if}
