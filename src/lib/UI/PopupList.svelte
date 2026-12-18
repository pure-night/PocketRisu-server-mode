<script lang="ts">
    import { popupStore } from "src/ts/stores.svelte";
    import { onMount } from "svelte";

    let styleString = $derived.by(() => {
        let styleString = '';
        const windowWidth = window.innerWidth;
        const windowHeight = window.innerHeight;
        const mouseX = popupStore.mouseX;
        const mouseY = popupStore.mouseY;

        if(mouseX < windowWidth / 2) {
            styleString += `left: ${mouseX}px;`;
        } else {
            styleString += `right: ${windowWidth - mouseX}px;`;
        }
        if(mouseY < windowHeight / 2) {
            styleString += `top: ${mouseY}px;`;
        } else {
            styleString += `bottom: ${windowHeight - mouseY}px;`;
        }
        return styleString;
    });

    const close = () => {
        const openId = popupStore.openId;
        setTimeout(() => {
            // The tap was on a menu button, which already closed this menu or
            // opened another one.
            if(popupStore.openId !== openId) return;
            popupStore.children = null;
            popupStore.openId = 0;
        }, 10);
    };

    onMount(() => {
        // After the tap that opened this menu. Cancelled when the menu is gone
        // first; a listener left behind would close every later menu at once.
        const timer = setTimeout(() => document.addEventListener('click', close), 0);
        return () => {
            clearTimeout(timer);
            document.removeEventListener('click', close);
        };
    })

</script>

{#if popupStore.children}
    <div class="bg-darkbg border-darkborderc border rounded-md p-4 gap-2 flex flex-col fixed z-50 items-start" style={styleString}>
        {@render popupStore.children()}
    </div>
{/if}
