<script lang="ts">
    import { formatBytes } from "$lib/formatBytes";
    import type { TransferState } from "$lib/transfer/transferState.svelte";
    import FileExplorer from "./FileExplorer.svelte";
    import { i18n } from "$lib/i18n.svelte";

    let {
        s,
        fileTree,
        explorerFiles,
        triggerFileSelect,
        removeFile,
        removeMultipleFiles,
        clearAllFiles,
    }: {
        s: TransferState;
        fileTree: any;
        explorerFiles: any[];
        triggerFileSelect: () => void;
        removeFile: (index: number) => void;
        removeMultipleFiles: (indexes: number[]) => void;
        clearAllFiles: (e: Event) => void;
    } = $props();


</script>

{#if s.selectedFiles.length && !s.isScanningFiles}
    <section class="dropzone ready">
        <div class="summary">
            <h3>{i18n.t('bundleReady')}</h3>
            <span>{i18n.fileCount(s.selectedFiles.length)} · {formatBytes(s.totalSelectionSize)}</span>
        </div>
        <FileExplorer
            files={explorerFiles}
            {fileTree}
            mode="sender"
            bind:viewMode={s.viewMode}
            bind:searchQuery={s.searchQuery}
            bind:sortMode={s.sortMode}
            bind:currentPage={s.currentPage}
            bind:treeOpenState={s.treeOpenState}
            onRemoveFile={removeFile}
            onRemoveMultiple={removeMultipleFiles}
            onClearAll={clearAllFiles}
        />
    </section>
{:else}
    <button type="button" class="dropzone" class:scanning={s.isScanningFiles} disabled={s.isScanningFiles} onclick={triggerFileSelect}>
        <span class="dropzone-icon">
            <svg aria-hidden="true" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 9l5-5 5 5m-5-5v12"/>
            </svg>
        </span>
        {#if s.isScanningFiles}
            <strong>{i18n.t('scanning')}</strong>
            <span>{i18n.t('pleaseWaitScan')}</span>
        {:else}
            <strong class="desktop">{i18n.t('drop')}</strong>
            <span class="desktop">{i18n.t('browse')}</span>
            <strong class="touch">{i18n.t('tap')}</strong>
        {/if}
    </button>
{/if}

<style>
    .dropzone { width: 100%; min-width: 0; color: var(--text-secondary); font-size: .9rem; }
    button {
        display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .3rem;
        min-height: 190px; padding: 1rem; cursor: pointer; border-radius: 20px;
        background: var(--bg-color); border: 1px dashed var(--border-highlight); box-shadow: var(--shadow-in);
    }
    button:disabled { cursor: progress; }
    button:hover { border-color: var(--purple); }
    strong, h3 { font-size: 1.05rem; font-weight: 600; color: var(--text-primary); }
    .dropzone-icon { margin-bottom: .45rem; color: var(--purple); transition: transform .2s; }
    button:hover .dropzone-icon { transform: translateY(-3px); }
    .summary { display: flex; align-items: center; justify-content: space-between; gap: .5rem; flex-wrap: wrap; }
    .summary span { font-size: .83rem; }
    .touch { display: none; }
    @media (pointer: coarse) {
        .desktop { display: none; }
        .touch { display: block; }
    }
    @media (max-width: 600px) { button { min-height: 126px; } }
</style>
