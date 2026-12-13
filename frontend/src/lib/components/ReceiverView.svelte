<script lang="ts">
    import ConnectingPeer from "./ConnectingPeer.svelte";
    import type { TransferState } from "$lib/transfer/transferState.svelte";
    import ManifestPreview from "./ManifestPreview.svelte";
    import TransferDashboard from "./TransferDashboard.svelte";
    import { i18n } from "$lib/i18n.svelte";

    let {
        s
    }: {
        s: TransferState;
    } = $props();



    let total = $derived(s.receiverFileTotalSize);
    let actualTransferred = $derived(Math.min(s.bytesTransferred, total));
</script>

<div class="active-transfer-panel">
    {#if s.flowState === "HANDSHAKE"}
        <div class="status-box status-active">
            <ConnectingPeer onCancel={() => s.resetToHome()} />
        </div>

    {:else if s.flowState === "MANIFEST"}
        <ManifestPreview state={s} />

    {:else if s.flowState === "STREAMING"}
        <div class="status-box status-active">
            <p class="status-title" style="color: var(--color-success); font-weight: 700;">
                {i18n.t('receivingStream')}
            </p>
            
            <TransferDashboard {s} bytes={actualTransferred} {total} />

            <div class="current-transfer-info">
                {#if s.receiverManifest}
                    {@const currentFile = s.receiverManifest.files[s.receiverFileIndex]}
                    {#if currentFile}
                        <p>
                            {i18n.t('saving')} <span style="font-family: monospace; word-break: break-all;">{currentFile.path}</span>
                            <span style="color: var(--blue); font-weight: bold;"> &rarr; </span>
                            <span>
                                {s.receiverSaveLocationName || '—'}
                            </span>
                        </p>
                        <p style="margin-top: 0.25rem;">{i18n.t('fileOf', {index: s.receiverFileIndex+1, total: s.receiverManifest.files.length})}</p>
                    {/if}
                {:else}
                    <p>{i18n.t('processing')}</p>
                {/if}
            </div>

            {#if s.committingOutput}
                <p role="status">{i18n.t('finishing')}</p>
            {:else}
                <button class="btn btn-reset" onclick={() => {
                        const saved = s.receiverSavedCount;
                        const location = s.receiverSaveLocationName;
                        s.resetToHome();
                        if (saved) s.showToast(i18n.t('partial', {n: saved, path: location}));
                    }}
                    style="width: 100%; margin-top: 1.5rem;">{i18n.t('cancelTransfer')}</button>
            {/if}
        </div>

    {:else if s.flowState === "DONE"}
        <div class="status-box status-done">
            <p class="status-title" style="color: var(--color-success);">
                {i18n.t('transferComplete')}
            </p>
            <p class="status-desc text-muted">{s.browserDownloadRequested ? i18n.t('browserDone') : i18n.t('allFilesVerified')}</p>
            <button
                class="btn btn-reset"
                onclick={() => s.resetToHome()}
                style="width: 100%; margin-top: 1rem;"
            >{i18n.t('goHome')}</button>
        </div>

    {:else if s.flowState === "ERROR"}
        <div class="status-box status-error">
            <p class="status-title" style="color: var(--color-error);">{i18n.t('transferError')}</p>
            <p class="status-desc text-muted">{i18n.t('tunnelDisconnected')}</p>
            {#if s.receiverSavedCount}
                <p>{i18n.t('partialOf', {n: s.receiverSavedCount, total: s.receiverSelectedCount, path: s.receiverSaveLocationName})}</p>
            {/if}
            <button
                class="btn btn-reset"
                onclick={() => s.resetToHome()}
                style="width: 100%; margin-top: 1.5rem;"
            >{i18n.t('goHome')}</button>
        </div>
    {/if}
</div>

<style>
    .active-transfer-panel {
        min-width: 0;
        width: 100%;
    }
    .status-box {
        padding: clamp(.35rem, 2vw, 1.5rem);
        border-radius: 20px;
        background: var(--bg-color);
        box-shadow: var(--shadow-out);
        border: 1px solid var(--border-highlight);
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
    }
    .status-title {
        font-size: 1.25rem;
        font-weight: 600;
        margin: 0 0 0.5rem;
        color: var(--text-primary);
    }
    .status-desc {
        font-size: 0.9rem;
        margin: 0 0 1.5rem;
    }
    .text-muted {
        color: var(--text-secondary);
    }
    .current-transfer-info {
        background: var(--bg-color);
        box-shadow: var(--shadow-in);
        border-radius: 12px;
        padding: 1rem;
        width: 100%;
        max-height: 110px; overflow-wrap: anywhere;
        box-sizing: border-box;
        font-size: 0.85rem;
        color: var(--text-secondary);
        margin-bottom: 1.5rem;
        display: flex;
        flex-direction: column;
        justify-content: center;
        overflow-y: auto;
    }
    .current-transfer-info p {
        margin: 0;
    }
    .btn {
        padding: 0.8rem 1.5rem;
        border-radius: 12px;
        font-weight: 700;
        cursor: pointer;
        transition: all 0.2;
        border: none;
    }
    .btn-reset {
        background: var(--bg-color);
        box-shadow: var(--shadow-out);
        color: var(--text-secondary);
    }
    .btn-reset:hover {
        box-shadow: var(--shadow-btn-hover);
        color: var(--text-primary);
    }
    .btn-reset:active {
        box-shadow: var(--shadow-in);
    }
</style>
