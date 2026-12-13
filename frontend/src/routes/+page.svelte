<script lang="ts">
    import { formatBytes } from "$lib/formatBytes";
    import { onMount } from "svelte";
    import { encode } from "cbor-x";
    import { holdScreenAwake } from "$lib/transfer/wakeLock";
    import { env } from "$env/dynamic/public";
    import {
        buildFileTree,
        buildManifest,
        estimateManifestSize,
        MAX_MANIFEST_BYTES,
        traverseDropEntry,
        type FileWithMeta,
    } from "$lib/fileTree";
    import { isJunkFile } from "$lib/junkFilter";
    import {
        createTransferState,
        initCryptoOrchestrator,
        setupWebRTC,
        initWebRTC,
    } from "$lib/transfer";
    import { handlePasteLink as pasteLinkHelper } from "$lib/transfer/linkHandler";
    import { MAX_MANIFEST_FILES, PortableFilePaths, validateManifestPath } from "$lib/transfer/manifestValidation";
    import { isTauri } from "$lib/isTauri";
    import {
        getTauriFilesFromPaths,
        readDirRecursive,
        sanitizeRelativePath,
    } from "$lib/tauriFs";
    import ConnectionLog from "$lib/components/ConnectionLog.svelte";
    import Header from "$lib/components/Header.svelte";
    import DropZone from "$lib/components/DropZone.svelte";
    import SenderView from "$lib/components/SenderView.svelte";
    import ReceiverView from "$lib/components/ReceiverView.svelte";
    import { i18n } from "$lib/i18n.svelte";

    const s = createTransferState();
    const apiBase = env.PUBLIC_API_BASE || "https://api.voiddrop.ru";



    let transferActive = $derived(
        s.flowState === "HANDSHAKE" || s.flowState === "MANIFEST" || s.flowState === "STREAMING",
    );
    $effect(() => {
        if (transferActive) return holdScreenAwake();
    });

    // --- Derived state ---
    let fileTree = $derived.by(() => buildFileTree(s.selectedFiles));
    let explorerFiles = $derived(
        s.selectedFiles.map((f, i) => ({
            path: f.path,
            size: f.file.size,
            originalIndex: i,
            file: f.file,
        })),
    );

    // --- File management helpers ---
    function beginSelectionScan(): number | null {
        if (s.flowState !== "IDLE" || s.isScanningFiles) return null;
        skipped = 0;
        s.isScanningFiles = true;
        return s.selectionEpoch;
    }

    function scanIsCurrent(epoch: number): boolean {
        return s.flowState === "IDLE" && s.selectionEpoch === epoch;
    }

    function finishSelectionScan(epoch: number) {
        if (s.selectionEpoch !== epoch) return;
        s.isScanningFiles = false;
        if (skipped && s.flowState === "IDLE") {
            s.showToast(i18n.t('skipped', {n: skipped}));
        }
    }

    let skipped = 0;
    function noteSkipped() { skipped++; }

    function selectionScanBudget(epoch: number) {
        let count = s.selectedFiles.length;
        let manifestBytes = estimateManifestSize(s.selectedFiles);
        const encoder = new TextEncoder();
        return (path: string) => {
            if (!scanIsCurrent(epoch)) throw new Error("Scan cancelled");
            manifestBytes += encoder.encode(path).length + 18;
            if (++count > MAX_MANIFEST_FILES || manifestBytes > MAX_MANIFEST_BYTES) {
                throw new Error(i18n.t('scanLimit'));
            }
        };
    }

    function appendSelectedFiles(files: FileWithMeta[]): number {
        if (s.flowState !== "IDLE") return 0;
        const seen = new PortableFilePaths();
        for (const item of s.selectedFiles) seen.add(item.path);
        const accepted: FileWithMeta[] = [];
        let addedSize = 0;
        let rejected = 0;

        for (const item of files) {
            let safePath: string;
            try {
                // Never promote the parent directory to a file if its leaf was stripped.
                const leaf = item.path.split(/[/\\]/).pop()!;
                if (!sanitizeRelativePath(leaf)) {
                    rejected++;
                    continue;
                }
                safePath = validateManifestPath(sanitizeRelativePath(item.path));
            } catch {
                rejected++;
                continue;
            }
            if (!seen.add(safePath)) {
                rejected++;
                continue;
            }
            accepted.push({ file: item.file, path: safePath });
            addedSize += item.file.size;
        }

        if (accepted.length > 0) {
            const combined = [...s.selectedFiles, ...accepted];
            const size = encode(buildManifest(combined, s.totalSelectionSize + addedSize)).byteLength;
            if (size > MAX_MANIFEST_BYTES) {
                skipped = 0;
                throw new Error(i18n.t('listLimit'));
            }
            s.searchQuery = "";
            s.selectedFiles = combined;
            s.totalSelectionSize += addedSize;
            s.peerRole = "sender";
        }
        if (rejected > 0) {
            s.log(`Ignored ${rejected} unsafe or colliding file path(s).`);
            skipped += rejected;
        }
        return accepted.length;
    }

    function removeFile(index: number) {
        if (s.flowState !== "IDLE") return;
        const removedPath = s.selectedFiles[index].path;
        s.totalSelectionSize -= s.selectedFiles[index].file.size;
        let newArr = [...s.selectedFiles];
        newArr.splice(index, 1);
        s.selectedFiles = newArr;
        s.log(`Removed file: ${removedPath}`);
        if (s.selectedFiles.length === 0) {
            s.resetToHome();
        }
    }

    function clearAllFiles(e: Event) {
        e.stopPropagation();
        if (s.flowState !== "IDLE") return;
        s.resetToHome();
        s.log("Cleared all files.");
    }

    function removeMultipleFiles(indexes: number[]) {
        if (s.flowState !== "IDLE") return;
        const set = new Set(indexes);
        let removedSize = 0;
        s.selectedFiles = s.selectedFiles.filter((item, i) => {
            if (set.has(i)) {
                removedSize += item.file.size;
                return false;
            }
            return true;
        });
        s.totalSelectionSize -= removedSize;
        if (s.selectedFiles.length === 0) {
            s.resetToHome();
        }
        s.log(`Removed ${indexes.length} file(s)`);
    }

    // --- File input handlers ---
    function handleFileSelect(e: Event) {
        const input = e.target as HTMLInputElement;
        const scanEpoch = beginSelectionScan();
        if (scanEpoch === null) {
            input.value = "";
            return;
        }
        s.currentPage = 0;
        const filesList = input.files;
        if (!filesList || filesList.length === 0) {
            finishSelectionScan(scanEpoch);
            return;
        }
        const files = filesList;
        setTimeout(() => {
            try {
                if (!scanIsCurrent(scanEpoch)) return;
                const consume = selectionScanBudget(scanEpoch);
                const newFiles: FileWithMeta[] = [];
                for (const file of files) {
                    const path = file.webkitRelativePath || file.name;
                    if (path.split("/").some(isJunkFile)) { noteSkipped(); continue; }
                    consume(path);
                    newFiles.push({ file, path });
                }
                appendSelectedFiles(newFiles);
                s.log(
                    `Selected ${s.selectedFiles.length} file(s). Total: ${formatBytes(s.totalSelectionSize)}`,
                );
            } catch (error) {
                if (scanIsCurrent(scanEpoch)) {
                    skipped = 0;
                    s.showToast(error instanceof Error ? error.message : i18n.t('readSelection'));
                }
            } finally {
                finishSelectionScan(scanEpoch);
                input.value = "";
            }
        }, 50);
    }

    async function handleDrop(e: DragEvent) {
        e.preventDefault();
        const scanEpoch = beginSelectionScan();
        if (scanEpoch === null) return;
        s.currentPage = 0;
        try {
            if (!e.dataTransfer) return;
            const consume = selectionScanBudget(scanEpoch);
            let handledFileItem = false;
            const entries: FileSystemEntry[] = [];
            const results: FileWithMeta[] = [];
            for (const item of Array.from(e.dataTransfer.items ?? [])) {
                if (item.kind !== "file") continue;
                const entry = item.webkitGetAsEntry?.();
                if (entry) {
                    handledFileItem = true;
                    entries.push(entry);
                } else {
                    const file = item.getAsFile();
                    if (!file) continue;
                    handledFileItem = true;
                    if (isJunkFile(file.name)) { noteSkipped(); continue; }
                    consume(file.name);
                    results.push({ file, path: file.name });
                }
            }
            if (!handledFileItem) {
                for (const file of e.dataTransfer.files) {
                    if (isJunkFile(file.name)) { noteSkipped(); continue; }
                    consume(file.name);
                    results.push({ file, path: file.name });
                }
            }
            for (const entry of entries) {
                results.push(...await traverseDropEntry(entry, "", consume, noteSkipped));
            }
            if (!scanIsCurrent(scanEpoch)) return;
            appendSelectedFiles(results);
            s.log(
                `Selected ${s.selectedFiles.length} file(s). Total: ${formatBytes(s.totalSelectionSize)}`,
            );
        } catch (error) {
            if (scanIsCurrent(scanEpoch)) {
                skipped = 0;
                s.log(`Could not read dropped files: ${String(error)}`);
                s.showToast(error instanceof Error ? error.message : i18n.t('readDrop'));
            }
        } finally {
            finishSelectionScan(scanEpoch);
        }
    }

    function handlePasteLink() {
        pasteLinkHelper(s, apiBase);
    }

    async function selectFilesTauri() {
        if (!isTauri()) return;
        const scanEpoch = beginSelectionScan();
        if (scanEpoch === null) return;
        s.currentPage = 0;
        try {
            const { open } = await import('@tauri-apps/plugin-dialog');
            const selected = await open({
                multiple: true,
                directory: false,
                title: 'Select Files'
            });
            if (!selected) return;

            const paths = Array.isArray(selected) ? selected : [selected];
            const filesWithMeta = await getTauriFilesFromPaths(paths, selectionScanBudget(scanEpoch));
            if (!scanIsCurrent(scanEpoch)) return;
            appendSelectedFiles(filesWithMeta);

            if (s.selectedFiles.length > 0) {
                s.log(
                    `Selected ${s.selectedFiles.length} file(s) via native dialog. Total: ${(s.totalSelectionSize / 1024 / 1024).toFixed(2)} MB`
                );
            }
        } catch (err) {
            if (scanIsCurrent(scanEpoch)) {
                skipped = 0;
                console.error('Tauri open files error:', err);
                s.showToast(err instanceof Error ? err.message : i18n.t('pickFile'));
            }
        } finally {
            finishSelectionScan(scanEpoch);
        }
    }

    async function selectFolderTauri() {
        if (!isTauri()) return;
        const scanEpoch = beginSelectionScan();
        if (scanEpoch === null) return;
        s.currentPage = 0;
        try {
            const { open } = await import('@tauri-apps/plugin-dialog');
            const selected = await open({
                multiple: false,
                directory: true,
                recursive: true,
                title: 'Select Folder'
            });
            if (!selected || typeof selected !== 'string') return;

            s.log(`Scanning native directory recursively: ${selected}`);
            
            const filesWithMeta = await readDirRecursive(selected, selectionScanBudget(scanEpoch), noteSkipped);
            if (!scanIsCurrent(scanEpoch)) return;
            if (filesWithMeta.length === 0) {
                s.showToast(i18n.t('folderEmpty'));
                return;
            }

            appendSelectedFiles(filesWithMeta);

            if (s.selectedFiles.length > 0) {
                s.log(
                    `Selected folder via native dialog (${filesWithMeta.length} files). Total: ${(s.totalSelectionSize / 1024 / 1024).toFixed(2)} MB`
                );
            }
        } catch (err) {
            if (scanIsCurrent(scanEpoch)) {
                skipped = 0;
                console.error('Tauri open folder error:', err);
                s.showToast(err instanceof Error ? err.message : i18n.t('pickFolder'));
            }
        } finally {
            finishSelectionScan(scanEpoch);
        }
    }

    function triggerFileSelect() {
        if (s.flowState !== "IDLE" || s.isScanningFiles) return;
        if (isTauri()) {
            selectFilesTauri();
        } else {
            s.fileInput?.click();
        }
    }

    function triggerFolderSelect() {
        if (s.flowState !== "IDLE" || s.isScanningFiles) return;
        if (isTauri()) {
            selectFolderTauri();
        } else {
            s.folderInput?.click();
        }
    }

    function createSession() {
        if (
            s.flowState !== "IDLE" ||
            s.isScanningFiles ||
            !s.isWorkerReady ||
            s.selectedFiles.length === 0
        ) return;

		if (s.selectedFiles.length > MAX_MANIFEST_FILES) {
			s.log(`Selection contains too many files (${s.selectedFiles.length}; maximum ${MAX_MANIFEST_FILES}).`);
			s.showToast(i18n.t('tooMany'));
			return;
		}
		const manifestBytes = encode(buildManifest(s.selectedFiles, s.totalSelectionSize)).byteLength;
		if (manifestBytes > MAX_MANIFEST_BYTES) {
			s.log(`Manifest is too large (${manifestBytes} bytes; maximum ${MAX_MANIFEST_BYTES}).`);
			s.showToast(i18n.t('tooLong'));
			return;
		}
		const totalSize = s.selectedFiles.reduce((sum, item) => sum + item.file.size, 0);
		if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
			s.log('Selection size exceeds the supported safe integer range.');
			s.showToast(i18n.t('tooLarge'));
			return;
		}

        // Freeze the exact list used by both manifest generation and sender streaming.
        s.selectedFiles = s.selectedFiles.map((item) => ({ ...item }));
		s.totalSelectionSize = totalSize;
        initWebRTC(s, (rid) => setupWebRTC(s, rid, apiBase));
    }

    // --- Lifecycle ---
    onMount(() => {
        const preventDefault = (e: DragEvent) => e.preventDefault();
        const dropHandler = (e: DragEvent) => {
            e.preventDefault();
            void handleDrop(e);
        };
        const unloadHandler = () => {
            s.webrtc?.close();
        };

        window.addEventListener('dragover', preventDefault as EventListener);
        window.addEventListener('drop', dropHandler as EventListener);
        window.addEventListener('beforeunload', unloadHandler);

        const cleanup = initCryptoOrchestrator(s, apiBase);
        return () => {
            window.removeEventListener('dragover', preventDefault as EventListener);
            window.removeEventListener('drop', dropHandler as EventListener);
            window.removeEventListener('beforeunload', unloadHandler);
            cleanup();
        };
    });

</script>


    <Header disabled={s.committingOutput} onHome={() => s.resetToHome()} />

    <main class:selected={s.flowState === "IDLE" && s.selectedFiles.length > 0} class="container {s.flowState !== 'IDLE' ? 'active-mode' : ''}">
        {#if s.flowState === "IDLE"}
            <div class="hero-block">
                <div class="tag">
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>
                    {i18n.t('tag')}</div>
                <h1>{i18n.t('title')} <span>{i18n.t('private')}</span></h1>
                <p class="desc">
                    {i18n.t('desc')}
                </p>
            </div>
        {/if}

        <div class="neu-panel">
            {#if s.flowState === "IDLE"}
                <!-- DROP ZONE -->
                <DropZone
                    {s}
                    {fileTree}
                    {explorerFiles}
                    {triggerFileSelect}
                    {removeFile}
                    {removeMultipleFiles}
                    {clearAllFiles}
                />

                <!-- BUTTONS ROW -->
                <div class="buttons-row">
                    <button class="btn btn-colored" disabled={s.isScanningFiles} onclick={triggerFileSelect}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                            <line x1="12" y1="5" x2="12" y2="19"/>
                            <line x1="5" y1="12" x2="19" y2="12"/>
                        </svg>
                        {i18n.t('selectFiles')}
                    </button>
                    <button class="btn btn-colored-blue" disabled={s.isScanningFiles} onclick={triggerFolderSelect}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
                        </svg>
                        {i18n.t('selectFolder')}
                    </button>
                </div>

                {#if s.workerFailed}
                    <div role="alert">
                        <p>{i18n.t('failed')}</p>
                        <button class="btn btn-colored" onclick={() => s.retryWorker?.()}>{i18n.t('retry')}</button>
                    </div>
                {:else if s.selectedFiles.length > 0}
                    <!-- If files are ready to send, show P2P session button -->
                    {#if s.searchQuery}
                        <p role="status">{i18n.t('filtered', {n: s.selectedFiles.length})}</p>
                    {/if}
                    <div class="action-buttons">
                        <button
                            class="btn btn-colored share"
                            onclick={createSession}
                            disabled={!s.isWorkerReady || s.isScanningFiles || s.flowState !== "IDLE"}
                        >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                                <circle cx="18" cy="5" r="3" />
                                <circle cx="6" cy="12" r="3" />
                                <circle cx="18" cy="19" r="3" />
                                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                                <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                            </svg>
                            {s.isWorkerReady ? i18n.t('createSession') : i18n.t('loadingEngine')}
                        </button>
                    </div>
                {/if}

                <!-- RECEIVE SECTION -->
                <form class="receive-section" onsubmit={(event) => { event.preventDefault(); handlePasteLink(); }}>
                    <label for="receive-input">{i18n.t('receiveStream')}</label>
                    <div class="input-group">
                        <input
                            id="receive-input"
                            class="link-input"
                            type="text"
                            bind:value={s.pasteLinkInput}
                            placeholder={i18n.t('pastePlaceholder')}
                        />
                        <button class="btn-open" type="submit">
                            {i18n.t('open')}
                        </button>
                    </div>
                </form>
            {:else}
                <!-- ACTIVE TRANSFER PANEL -->
                {#if s.peerRole === "sender"}
                    <SenderView {s} />
                {:else if s.peerRole === "receiver"}
                    <ReceiverView {s} />
                {/if}
            {/if}
        </div>

        <!-- Hidden file inputs — always in DOM -->
        <input
            type="file"
            multiple
            bind:this={s.fileInput}
            onchange={handleFileSelect}
            style="display: none;"
        />
        <input
            type="file"
            webkitdirectory
            multiple
            bind:this={s.folderInput}
            onchange={handleFileSelect}
            style="display: none;"
        />

        <ConnectionLog state={s} />
    </main>


{#if s.toastMessage}
    <div role="status" class="toast">{s.toastMessage}</div>
{/if}

<style>
    .container {
        max-width: 1100px;
        margin: 0 auto;
        padding: clamp(2rem, 9vh, 7rem) 1.5rem 4rem;
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1.03fr);
        gap: clamp(2rem, 6vw, 5rem);
        align-items: center;
    }
    .container.active-mode {
        display: block;
        max-width: 720px;
        padding-top: 1.5rem;
    }
    .hero-block { padding-bottom: 2rem; }
    .tag {
        display: inline-flex; align-items: center; gap: .45rem; font-size: .78rem; font-weight: 600;
        color: var(--purple); margin-bottom: 1.45rem; letter-spacing: .025em;
    }
    h1 {
        font: 700 clamp(3rem,5.8vw,4.6rem)/1.06 var(--font-display);
        letter-spacing: -.055em; text-wrap: balance;
    }
    h1 span { display: block; color: var(--purple); }
    :global(html[lang="ru"]) h1 { font-size: clamp(2.8rem,4.9vw,4.1rem); }
    .desc {
        margin-top: 1.6rem; max-width: 26rem; font-size: 1.08rem;
        line-height: 1.65; color: var(--text-secondary); text-wrap: pretty;
    }
    .neu-panel {
        min-width: 0; border-radius: 30px; padding: clamp(1.5rem, 3vw, 2.4rem);
        background: var(--bg-color); box-shadow: var(--shadow-out); border: var(--panel-border);
        display: flex; flex-direction: column; gap: 1.45rem;
    }
    .selected { align-items: start; padding-top: 2rem; }
    .selected .hero-block { padding-top: 3rem; }
    .selected .neu-panel { gap: 1rem; padding: 1.4rem; }
    .buttons-row { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 1rem; }
    .btn, .btn-open {
        padding: .85rem .65rem; min-height: 50px; border-radius: 14px; line-height: 1.2;
        font-size: .94rem; font-weight: 600; border: var(--panel-border); cursor: pointer;
        color: var(--purple); background: var(--bg-color); box-shadow: var(--shadow-out);
        display: inline-flex; align-items: center; justify-content: center; gap: .4rem;
        transition: box-shadow .18s, transform .18s;
    }
    .btn svg { flex-shrink: 0; }
    .btn-colored-blue { color: var(--blue); }
    .btn:hover:not(:disabled), .btn-open:hover { box-shadow: var(--shadow-btn-hover); transform: translateY(-1px); }
    .btn:active:not(:disabled), .btn-open:active { box-shadow: var(--shadow-in); transform: translateY(1px); }
    .btn:disabled { opacity: .6; cursor: not-allowed; }
    .btn.share {
        background: var(--action); color: white; width: 100%; min-height: 54px;
        font-size: 1.05rem; border: none; box-shadow: 0 5px 14px #5728bb35;
    }
    .btn.share:hover:not(:disabled) { filter: brightness(1.07); }
    .neu-panel > [role="status"], [role="alert"] p { margin-bottom: .7rem; color: var(--text-secondary); font-size: .9rem; }
    .receive-section { display: grid; gap: .7rem; border-top: 1px solid var(--border-highlight); padding-top: 1.25rem; }
    .receive-section label { font-size: .88rem; font-weight: 600; color: var(--text-secondary); }
    .input-group { display: flex; box-shadow: var(--shadow-in); border-radius: 15px; padding: .3rem; min-width: 0; }
    .input-group input {
        min-width: 0; flex: 1; background: transparent; border: none; padding: 0 .7rem;
        color: var(--text-primary); font-size: .94rem; border-radius: 10px;
    }
    .btn-open { min-height: 44px; padding: .6rem 1rem; font-size: .9rem; border-radius: 12px; }
    .toast {
        position: fixed; top: max(1rem, env(safe-area-inset-top)); left: 50%; transform: translateX(-50%);
        background: var(--text-primary); color: var(--bg-color); width: max-content; max-width: min(94vw, 32rem);
        padding: .85rem 1.25rem; overflow-wrap: anywhere; border-radius: 16px; font-size: .92rem;
        font-weight: 500; z-index: 9999; pointer-events: none;
    }
    @media (max-width: 900px) {
        .container { grid-template-columns: minmax(0,1fr); gap: 1.7rem; padding: 1.6rem 1rem 3rem; max-width: 590px; }
        .hero-block { text-align: center; padding-bottom: 0; }
        .tag { display: none; }
        h1, :global(html[lang="ru"]) h1 { font-size: clamp(1.7rem,6.7vw,2.5rem); line-height: 1.15; }
        h1 span { display: inline; }
        .desc { font-size: .95rem; margin: .75rem auto 0; line-height: 1.5; text-wrap: balance; }
        .selected .hero-block { display: none; }
        .selected { padding-top: .5rem; }
        .action-buttons { position: sticky; bottom: .8rem; z-index: 2; }
    }
    @media (max-width: 600px) {
        .container, .container.active-mode { padding: .8rem .8rem 2rem; gap: 1.35rem; }
        .neu-panel, .selected .neu-panel { padding: 1.05rem; gap: 1.1rem; border-radius: 22px; }
        .buttons-row { gap: .75rem; }
        .btn { font-size: .88rem; padding: .7rem .35rem; gap: .3rem; }
        .input-group input { font-size: 1rem; padding: 0 .45rem; }
        .btn-open { padding: .5rem .65rem; }
        .selected { padding-bottom: calc(7rem + env(safe-area-inset-bottom)); }
        .selected :global(input), .selected :global(button) { scroll-margin-bottom: 7rem; }
        .action-buttons {
            position: fixed; inset: auto 0 0; z-index: 10; padding: .75rem 1rem calc(.75rem + env(safe-area-inset-bottom));
            background: var(--bg-color); border-top: 1px solid var(--border-highlight); box-shadow: 0 -6px 18px #0001;
        }
        .receive-section { padding-top: 1rem; }
    }
</style>
