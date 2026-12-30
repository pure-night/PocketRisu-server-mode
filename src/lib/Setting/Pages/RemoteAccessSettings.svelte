<script lang="ts">
    import { getCurrentLocale, language } from "src/lang";
    import SettingPage from "src/lib/UI/GUI/SettingPage.svelte";
    import ShButton from "src/lib/UI/GUI/ShButton.svelte";
    import { openURL } from "src/ts/globalApi.svelte";
    import { ExternalLinkIcon } from "@lucide/svelte";

    // Quick Tunnel does not carry SSE, which server mode needs to update the page.
    const guideUrl = `https://github.com/pure-night/PocketRisu-server-mode/blob/server-mode/docs/${getCurrentLocale().startsWith('ko') ? 'ko' : 'en'}/remote.md`;
</script>

<SettingPage title={language.remoteAccess}>
<div class="flex flex-col gap-4">
    <p class="text-sm text-textcolor2">{language.remoteAccessQuickTunnelOff}</p>
    <div class="flex flex-wrap gap-2">
        <ShButton disabled>{language.remoteAccessOpen}</ShButton>
        <ShButton variant="outline" onclick={() => openURL(guideUrl)}>
            <ExternalLinkIcon size={16} />
            {language.remoteAccessGuide}
        </ShButton>
    </div>
</div>
</SettingPage>
