<script lang="ts">
    import { DownloadIcon, SquareIcon, TrashIcon, XIcon } from "@lucide/svelte";
    import { language } from "src/lang";
    import { alertConfirm, notifyError } from "src/ts/alert";
    import {
        confirmAndDismissBatch,
        coreBatches,
        dismissBatch,
        downloadBatchArtifact,
        stop as coreStop,
        type CoreBatchInfo,
        type CoreBatchStage,
    } from "src/ts/core/coreClient";
    import { DBState, selectedCharID } from "src/ts/stores.svelte";

    const currentChar = $derived($selectedCharID > -1 ? DBState.db.characters[$selectedCharID] : null);
    const currentChat = $derived(currentChar ? currentChar.chats[currentChar.chatPage] : null);
    const currentChaId = $derived(currentChar?.chaId ?? '');
    const currentChatId = $derived(currentChat?.id ?? '');

    const chatBatches = $derived.by((): CoreBatchInfo[] => {
        if (!currentChaId || !currentChatId) return [];
        const list: CoreBatchInfo[] = [];
        for (const batch of $coreBatches.values()) {
            if (batch.chaId === currentChaId && batch.chatId === currentChatId) {
                list.push(batch);
            }
        }
        list.sort((a, b) => {
            const aActive = a.state === 'queued' || a.state === 'started' ? 1 : 0;
            const bActive = b.state === 'queued' || b.state === 'started' ? 1 : 0;
            if (aActive !== bActive) return bActive - aActive;
            return b.updatedAt - a.updatedAt;
        });
        return list;
    });

    let busyActionId = $state<string | null>(null);

    function stageLabel(stage: CoreBatchStage): string {
        switch (stage) {
            case 'input': return language.coreBatchStageInput;
            case 'generate': return language.coreBatchStageGenerate;
            case 'postprocess': return language.coreBatchStagePostprocess;
            case 'save': return language.coreBatchStageSave;
        }
    }

    function statusLabel(batch: CoreBatchInfo): string {
        if (batch.state === 'queued' || batch.state === 'started') return language.coreBatchRunning;
        if (batch.state === 'aborted') return language.coreBatchAborted;
        if (batch.state === 'error') return language.coreBatchFailed;
        if (batch.progress.failed > 0 || batch.progress.skipped > 0 || batch.failures.length > 0) return language.coreBatchPartial;
        return language.coreBatchDone;
    }

    function statusBadgeClass(batch: CoreBatchInfo): string {
        if (batch.state === 'queued' || batch.state === 'started') return 'bg-blue-600/20 text-blue-300 border-blue-500/40';
        if (batch.state === 'error') return 'bg-red-600/20 text-red-300 border-red-500/40';
        if (batch.state === 'aborted' || batch.progress.failed > 0 || batch.progress.skipped > 0 || batch.failures.length > 0) {
            return 'bg-amber-600/20 text-amber-300 border-amber-500/40';
        }
        return 'bg-emerald-600/20 text-emerald-300 border-emerald-500/40';
    }

    function isInterruptedError(error: string | undefined): boolean {
        return error === 'Server restarted' || error === 'Core restarted' || error === 'Core disconnected';
    }

    async function handleStop(batch: CoreBatchInfo) {
        if (busyActionId) return;
        busyActionId = `stop:${batch.jobId}`;
        try {
            await coreStop(batch.chatId);
        } catch (err) {
            notifyError(err);
        } finally {
            busyActionId = null;
        }
    }

    async function handleDownload(batch: CoreBatchInfo) {
        if (!batch.artifact || busyActionId) return;
        busyActionId = `dl:${batch.jobId}`;
        try {
            await downloadBatchArtifact(batch.artifact.artifactId, batch.artifact.fileName);
        } catch (err) {
            notifyError(err);
        } finally {
            busyActionId = null;
        }
    }

    async function handleDismiss(batch: CoreBatchInfo) {
        if (busyActionId) return;
        busyActionId = `dismiss:${batch.jobId}`;
        try {
            await confirmAndDismissBatch(batch, {
                confirm: alertConfirm,
                confirmMessage: language.coreBatchDeleteResultConfirm,
                dismiss: dismissBatch,
            });
        } catch (err) {
            notifyError(err);
        } finally {
            busyActionId = null;
        }
    }
</script>

{#if chatBatches.length > 0}
    <div class="mx-4 mb-2 flex flex-col gap-2">
        {#each chatBatches as batch (batch.jobId)}
            {@const active = batch.state === 'queued' || batch.state === 'started'}
            {@const pct = batch.progress.total > 0 ? Math.min(100, Math.round((batch.progress.completed / batch.progress.total) * 100)) : 0}
            <div class="rounded-lg border border-darkborderc bg-darkbg/90 px-3 py-2 text-xs text-textcolor shadow-xs">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex min-w-0 items-center gap-2">
                        {#if active}
                            <span class="batch-spinner shrink-0" aria-hidden="true"></span>
                        {/if}
                        <span class="font-semibold">
                            {batch.batchKind === 'po' ? language.coreBatchPoTitle : language.coreBatchMultisendTitle}
                        </span>
                        {#if batch.fileName}
                            <span class="truncate text-textcolor2 max-w-48" title={batch.fileName}>{batch.fileName}</span>
                        {:else if batch.clearMode}
                            <span class="rounded-sm bg-darkbutton px-1.5 py-0.5 text-[10px] text-textcolor2">clear</span>
                        {/if}
                        <span class={"rounded-sm border px-1.5 py-0.5 text-[10px] font-medium " + statusBadgeClass(batch)}>
                            {statusLabel(batch)}
                        </span>
                    </div>

                    <div class="flex items-center gap-1.5">
                        {#if batch.artifact}
                            <button
                                type="button"
                                class="inline-flex items-center gap-1 rounded-sm bg-darkbutton hover:bg-selected px-2 py-1 text-textcolor font-medium disabled:opacity-50"
                                disabled={busyActionId !== null}
                                onclick={() => handleDownload(batch)}
                            >
                                <DownloadIcon size={13} />
                                <span>
                                    {batch.artifact.partial ? language.coreBatchDownloadPartialPo : language.coreBatchDownloadPo}
                                    ({batch.artifact.translatedCount}/{batch.artifact.totalCount})
                                </span>
                            </button>
                        {/if}
                        {#if active}
                            <button
                                type="button"
                                class="inline-flex items-center gap-1 rounded-sm bg-red-700/80 hover:bg-red-600 px-2 py-1 text-white font-medium disabled:opacity-50"
                                disabled={busyActionId !== null}
                                onclick={() => handleStop(batch)}
                            >
                                <SquareIcon size={12} />
                                <span>{language.coreBatchStop}</span>
                            </button>
                        {:else}
                            <button
                                type="button"
                                class={batch.artifact
                                    ? "inline-flex items-center gap-1 rounded-sm bg-darkbutton hover:bg-red-700/80 px-2 py-1 text-textcolor2 hover:text-white disabled:opacity-50"
                                    : "inline-flex items-center gap-1 rounded-sm bg-darkbutton hover:bg-selected px-2 py-1 text-textcolor2 hover:text-textcolor disabled:opacity-50"}
                                title={batch.artifact ? language.coreBatchDeleteResult : language.coreBatchDismiss}
                                disabled={busyActionId !== null}
                                onclick={() => handleDismiss(batch)}
                            >
                                {#if batch.artifact}
                                    <TrashIcon size={13} />
                                    <span>{language.coreBatchDeleteResult}</span>
                                {:else}
                                    <XIcon size={13} />
                                    <span>{language.coreBatchDismiss}</span>
                                {/if}
                            </button>
                        {/if}
                    </div>
                </div>

                <div class="mt-1.5 text-textcolor2">
                    {#if active}
                        <div>
                            {language.coreBatchProgress(
                                batch.progress.completed,
                                batch.progress.total,
                                batch.progress.succeeded,
                                batch.progress.failed,
                            )}
                            {#if batch.progress.currentIndex && batch.progress.currentStage}
                                <span class="ml-1.5 text-textcolor">
                                    · #{batch.progress.currentIndex} {stageLabel(batch.progress.currentStage)}
                                </span>
                            {/if}
                        </div>
                        {#if batch.progress.total > 0}
                            <div class="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-darkbutton">
                                <div
                                    class="h-full bg-blue-500 transition-all duration-200"
                                    style={`width: ${pct}%`}
                                ></div>
                            </div>
                        {/if}
                    {:else}
                        <div>
                            {language.coreBatchSummary(
                                batch.progress.succeeded,
                                batch.progress.failed,
                                batch.progress.skipped,
                                batch.progress.total,
                            )}
                        </div>
                    {/if}
                </div>

                {#if batch.error}
                    <div class="mt-1 text-red-300">
                        {isInterruptedError(batch.error) ? language.coreBatchInterrupted : batch.error}
                    </div>
                {/if}

                {#if batch.failures.length > 0}
                    <ul class="mt-1.5 space-y-0.5 border-t border-darkborderc/60 pt-1 text-[11px] text-amber-300/90">
                        {#each batch.failures.slice(0, 5) as failure, idx (failure.index + ':' + failure.stage + ':' + idx)}
                            <li class="truncate" title={failure.error}>
                                {language.coreBatchFailureItem(failure.index, stageLabel(failure.stage), failure.error)}
                            </li>
                        {/each}
                        {#if batch.failures.length > 5}
                            <li class="text-textcolor2">{language.coreBatchMoreFailures(batch.failures.length - 5)}</li>
                        {/if}
                    </ul>
                {/if}
            </div>
        {/each}
    </div>
{/if}

<style>
    .batch-spinner {
        width: 0.75rem;
        height: 0.75rem;
        border-radius: 9999px;
        border: 2px solid rgba(255, 255, 255, 0.2);
        border-top-color: var(--risu-theme-textcolor);
        animation: batch-spin 0.9s linear infinite;
    }

    @keyframes batch-spin {
        0% { transform: rotate(0deg); }
        100% { transform: rotate(360deg); }
    }
</style>
