<script lang="ts">
    import { initWebRTC, setupWebRTC } from "$lib/transfer";
    import { env } from "$env/dynamic/public";
    import ConnectingPeer from "./ConnectingPeer.svelte";
    import type { TransferState } from "$lib/transfer/transferState.svelte";
    import QrCode from "./QrCode.svelte";
    import TransferDashboard from "./TransferDashboard.svelte";
    import { i18n } from "$lib/i18n.svelte";

    let {
        s
    }: {
        s: TransferState;
    } = $props();



    let total = $derived(s.totalSelectionSize);
    let actualTransferred = $derived(Math.min(s.receiverReportedProgress, total));
</script>

<div class="active-transfer-panel">
    {#if s.flowState === 'HANDSHAKE' || s.flowState === 'MANIFEST' || s.flowState === 'STREAMING'}
        <p class="stay">{i18n.t('stay')}</p>
    {/if}
    {#if s.flowState === "HANDSHAKE"}
        {#if s.p2pLink}
            <div class="status-box status-waiting">
                <p class="status-title">{i18n.t('waitingReceiver')}</p>
                <p class="status-desc text-muted">{i18n.t('shareDesc')}</p>
                <div class="input-group" style="box-shadow: var(--shadow-in); border-radius: 16px; margin-bottom: 1.5rem;">
                    <input
                        type="text"
                        class="link-display" aria-label={i18n.t('link')}
                        readonly
                        value={s.p2pLink}
                        style="font-family: monospace; font-size: 0.8rem;"
                        onclick={(e) => e.currentTarget.select()}
                    />
                    <button class="btn-open" onclick={async () => {
                        try {
                            await navigator.clipboard.writeText(s.p2pLink);
                            s.showToast(i18n.t('toastCopied'));
                        } catch (err) {
                            s.log(`Clipboard error: ${err}`);
                            s.showToast(i18n.t('toastCopyFailed'));
                        }
                    }}>
                        {i18n.t('copy')}
                    </button>
                </div>
                <QrCode text={s.p2pLink} />
                <button
                    class="btn btn-reset"
                    onclick={() => s.resetToHome()}
                    style="width: 100%; margin-top: 1.5rem;"
                >{i18n.t('cancelSession')}</button>
            </div>
        {:else}
            <div class="status-box status-active">
                <ConnectingPeer onCancel={() => s.resetToHome()} />
            </div>
        {/if}

    {:else if s.flowState === "MANIFEST"}
        <div class="status-box status-active">
            <p class="status-title">{i18n.t('peerConnected')}</p>
            <p class="status-desc text-muted">{i18n.t('waitingChoice')}</p>
            <button
                class="btn btn-reset"
                onclick={() => s.resetToHome()}
                style="width: 100%; margin-top: 1rem;"
            >{i18n.t('cancel')}</button>
        </div>

    {:else if s.flowState === "STREAMING"}
        <div class="status-box status-active">
            <p class="status-title" style="color: var(--color-success); font-weight: 700;">
                {i18n.t('streamingSecurely')}
            </p>
            
            <TransferDashboard {s} bytes={actualTransferred} {total} />

            <div class="current-transfer-info">
                <p>{i18n.t('confirmed')}</p>
            </div>

            {#if s.senderFinalSent}
                <p role="status">{i18n.t('waitingAck')}</p>
                <button class="btn btn-reset" onclick={() => s.resetToHome()}>{i18n.t('stopWaiting')}</button>
            {:else}
                <button class="btn btn-reset" onclick={() => s.resetToHome()}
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
            >{i18n.t('sendAnother')}</button>
        </div>

    {:else if s.flowState === "ERROR"}
        <div class="status-box status-error">
            <p class="status-title" style="color: var(--color-error);">{i18n.t('transferError')}</p>
            {#if s.sourceError}
                <p class="status-desc text-muted" style="overflow-wrap:anywhere">
                    {i18n.t('readError', {name: s.sourceError})}
                </p>
                <button class="btn btn-reset" onclick={() => {
                    const otherFiles = s.selectedFiles.filter(item => item.path !== s.sourceError);
                    s.resetToHome();
                    s.selectedFiles = otherFiles;
                    s.totalSelectionSize = otherFiles.reduce((sum, item) => sum + item.file.size, 0);
                    if (otherFiles.length) s.peerRole = "sender";
                    s.showToast(i18n.t('readd'));
                }}>{i18n.t('review')}</button>
            {:else}
                <p class="status-desc text-muted">{s.senderFinalSent
                    ? i18n.t('noAck')
                    : i18n.t('tunnelDisconnected')}</p>
            {/if}
            {#if !s.sourceError && s.selectedFiles.length && s.isWorkerReady}
                <button class="btn btn-reset" onclick={() => {
                    const files = s.selectedFiles;
                    s.resetToHome();
                    s.selectedFiles = files;
                    s.totalSelectionSize = files.reduce((sum, item) => sum + item.file.size, 0);
                    s.peerRole = "sender";
                    initWebRTC(s, id => setupWebRTC(s, id, env.PUBLIC_API_BASE || "https://api.voiddrop.ru"));
                }}>{i18n.t('newLink')}</button>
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
    .stay { color: var(--text-primary); background: color-mix(in srgb, var(--purple) 12%, transparent);
        border-left: 3px solid var(--purple); border-radius: 10px; padding: .8rem 1rem; margin-bottom: 1rem; font-size: .94rem; font-weight: 500; }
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
    .input-group {
        display: flex;
        width: 100%;
        gap: 0.5rem;
        padding: 0.5rem;
        background: var(--bg-color);
        box-shadow: var(--shadow-in);
        border-radius: 12px;
        box-sizing: border-box;
    }
    .link-display {
        min-width: 0;
        flex: 1;
        background: transparent;
        border: none;
        outline: none;
        color: var(--text-primary);
        padding: 0.5rem;
    }
    .btn-open {
        min-height: 44px;
        padding: 0.5rem 1rem;
        background: var(--bg-color);
        box-shadow: var(--shadow-out);
        border: none;
        border-radius: 8px;
        color: var(--purple);
        font-weight: bold;
        cursor: pointer;
    }
    .btn-open:hover {
        box-shadow: var(--shadow-btn-hover);
    }
    .btn-open:active {
        box-shadow: var(--shadow-in);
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
        transition: all 0.2s;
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
