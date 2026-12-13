<script lang="ts">
    import { i18n } from "$lib/i18n.svelte";
    import { formatBytes } from "$lib/formatBytes";
    /**
     * FileExplorer — Unified file list/tree view with toolbar.
     *
     * Used by both the sender page (+page.svelte) and the download page (f/[id]/+page.svelte).
     *
     * Modes:
     * - "sender": files have remove buttons, no checkboxes
     * - "receiver": files have selection checkboxes, no remove buttons
     */
    import type { TreeNode } from "$lib/fileTree";

    interface FileEntry {
        path: string;
        size: number;
        originalIndex: number;
        file?: File; // only present in sender mode
    }

    interface Props {
        /** List of files to display (already mapped to { path, size, originalIndex }) */
        files: FileEntry[];
        /** Pre-built tree (from buildFileTree or equivalent) */
        fileTree: TreeNode;
        /** "sender" shows remove buttons; "receiver" shows checkboxes */
        mode: "sender" | "receiver";

        // --- View state (two-way bindable) ---
        viewMode: "list" | "tree";
        searchQuery: string;
        sortMode: string;
        currentPage: number;
        treeOpenState: Set<string>;

        // --- Receiver mode: selection state ---
        selectedFiles?: boolean[];

        // --- Sender mode: callbacks ---
        onRemoveFile?: (index: number) => void;
        onRemoveMultiple?: (indexes: number[]) => void;
        onClearAll?: (e: Event) => void;
    }

    let {
        files,
        fileTree,
        mode,
        viewMode = $bindable("list"),
        searchQuery = $bindable(""),
        sortMode = $bindable("name_asc"),
        currentPage = $bindable(0),
        treeOpenState = $bindable(new Set()),
        selectedFiles = $bindable([]),
        onRemoveFile,
        onRemoveMultiple,
        onClearAll,
    }: Props = $props();

    // --- Internal derived state ---
    let filteredFiles = $derived(
        files
            .filter((f) =>
                f.path.toLowerCase().includes(searchQuery.toLowerCase()),
            )
            .sort(compareFiles),
    );

    function compareFiles(a: { path: string; size: number }, b: { path: string; size: number }) {
        if (sortMode === "name_asc") return a.path.localeCompare(b.path);
        if (sortMode === "name_desc") return b.path.localeCompare(a.path);
        if (sortMode === "size_asc") return a.size - b.size;
        if (sortMode === "size_desc") return b.size - a.size;
        return 0;
    }

    let displayedPage = $derived(Math.min(currentPage, Math.max(0, Math.ceil(filteredFiles.length / 100) - 1)));
    $effect(() => {
        if (displayedPage !== currentPage) currentPage = displayedPage;
    });

    function toggleTreeFolder(path: string) {
        if (treeOpenState.has(path)) treeOpenState.delete(path);
        else treeOpenState.add(path);
        treeOpenState = new Set(treeOpenState);
    }

    function toggleFolderSelection(indexes: number[]) {
        if (!selectedFiles) return;
        const allSelected = indexes.every((i) => selectedFiles![i]);
        for (const i of indexes) {
            selectedFiles![i] = !allSelected;
        }
    }

    function indeterminateAction(node: HTMLInputElement, value: boolean) {
        node.indeterminate = value;
        return {
            update(v: boolean) {
                node.indeterminate = v;
            }
        };
    }


</script>

<!-- Toolbar: view toggle, search, sort, clear -->
<div
    class="list-toolbar" class:receiver={mode === "receiver"}
    role="presentation"
    onclick={(e) => e.stopPropagation()}
>
    <div class="view-toggle" style="display: flex; gap: 0.5rem;">
        <button
            class="btn-page {viewMode === 'list' ? 'active-toggle' : ''}"
            onclick={() => (viewMode = "list")}
        >{i18n.t('list')}</button>
        <button
            class="btn-page {viewMode === 'tree' ? 'active-toggle' : ''}"
            onclick={() => (viewMode = "tree")}
            disabled={!!searchQuery}
            title={searchQuery ? i18n.t('noTree') : ""}
        >{i18n.t('tree')}</button>
    </div>
    <input
        type="text"
        placeholder={i18n.t('search')} aria-label={i18n.t('search')}
        bind:value={searchQuery}
        oninput={() => { currentPage = 0; viewMode = "list"; }}
        class="search-input"
    />
    <select
        bind:value={sortMode}
        onchange={() => (currentPage = 0)}
        class="sort-select" aria-label={i18n.t('sort')}
    >
        <option value="name_asc">{i18n.t('az')}</option>
        <option value="name_desc">{i18n.t('za')}</option>
        <option value="size_desc">{i18n.t('large')}</option>
        <option value="size_asc">{i18n.t('small')}</option>
    </select>
    {#if mode === "sender" && onClearAll}
        <button
            class="btn-clear-all"
            onclick={onClearAll}
            title={i18n.t('removeAll')}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                <line x1="10" y1="11" x2="10" y2="17"></line>
                <line x1="14" y1="11" x2="14" y2="17"></line>
            </svg>
        </button>
    {/if}
</div>

<!-- Tree View -->
{#if viewMode === "tree"}
    {#snippet renderTreeNode(node: TreeNode, depth: number)}
        <div class="tree-node" style="padding-left: {depth ? .8 : 0}rem;">
            {#if node.isDirectory}
                <div
                    class="file-item folder-item"
                    style="cursor: pointer; background: rgba(0,0,0,0.03);"
                    role="presentation"
                    onclick={() => toggleTreeFolder(node.path)}
                >
                    {#if mode === "receiver" && selectedFiles}
                        <input
                            type="checkbox"
                            checked={node.allOriginalIndexes.every((i) => selectedFiles![i])}
                            use:indeterminateAction={node.allOriginalIndexes.some((i) => selectedFiles![i]) && !node.allOriginalIndexes.every((i) => selectedFiles![i])}
                            onclick={(e) => { e.stopPropagation(); toggleFolderSelection(node.allOriginalIndexes); }}
                        />
                    {/if}
                    {#if treeOpenState.has(node.path)}
                        <svg class="folder-icon-svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                            <path d="M2 10h20"></path>
                        </svg>
                    {:else}
                        <svg class="folder-icon-svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                        </svg>
                    {/if}
                    <span class="file-name" style="font-weight: bold;">{node.name}</span>
                    <span class="file-size text-muted">{formatBytes(node.size)}</span>
                    {#if mode === "sender" && onRemoveMultiple}
                        <button
                            class="btn-remove"
                            onclick={(e) => { e.stopPropagation(); onRemoveMultiple(node.allOriginalIndexes); }}
                            title={i18n.t('removeFolder')} aria-label={i18n.t('removeFolder')}
                        >✕</button>
                    {/if}
                </div>
                {#if treeOpenState.has(node.path)}
                    {#each Object.values(node.children).sort(compareFiles) as child}
                        {@render renderTreeNode(child, depth + 1)}
                    {/each}
                {/if}
            {:else}
                <div class="file-item">
                    {#if mode === "receiver" && selectedFiles && node.originalIndex !== undefined}
                        <input type="checkbox" bind:checked={selectedFiles[node.originalIndex]} />
                    {/if}
                    <svg class="file-icon-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"></path>
                        <polyline points="14 2 14 8 20 8"></polyline>
                    </svg>
                    <span class="file-name" title={node.path}>{node.name}</span>
                    <span class="file-size text-muted">{formatBytes(node.size)}</span>
                    {#if mode === "sender" && onRemoveMultiple}
                        <button
                            class="btn-remove"
                            onclick={(e) => { e.stopPropagation(); onRemoveMultiple(node.allOriginalIndexes); }}
                            title={i18n.t('remove')} aria-label={i18n.t('remove')}
                        >✕</button>
                    {/if}
                </div>
            {/if}
        </div>
    {/snippet}

    <div class="selected-files-list">
        <div style="min-width: 0;">
            {#each Object.values(fileTree.children).sort(compareFiles) as rootChild}
                {@render renderTreeNode(rootChild, 0)}
            {/each}
        </div>
    </div>
{:else}
    <!-- List View -->
    <div class="selected-files-list">
        {#each filteredFiles.slice(displayedPage * 100, (displayedPage + 1) * 100) as fileMeta}
            <div class="file-item">
                {#if mode === "receiver" && selectedFiles}
                    <label class="file-label" style="display: flex; align-items: center; gap: 0.5rem; cursor: pointer; flex: 1; min-width: 0; overflow: hidden;">
                        <input type="checkbox" bind:checked={selectedFiles[fileMeta.originalIndex]} />
                        <svg class="file-icon-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"></path>
                            <polyline points="14 2 14 8 20 8"></polyline>
                        </svg>
                        <span class="file-name" title={fileMeta.path}>{fileMeta.path}</span>
                    </label>
                {:else}
                    <div style="display: flex; align-items: center; gap: 0.5rem; flex: 1; min-width: 0;">
                        <svg class="file-icon-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"></path>
                            <polyline points="14 2 14 8 20 8"></polyline>
                        </svg>
                        <span class="file-name" title={fileMeta.path}>{fileMeta.path}</span>
                    </div>
                {/if}
                <span class="file-size text-muted">{formatBytes(fileMeta.size)}</span>
                {#if mode === "sender" && onRemoveFile}
                    <button
                        class="btn-remove"
                        onclick={(e) => { e.stopPropagation(); onRemoveFile(fileMeta.originalIndex); }}
                        title={i18n.t('remove')} aria-label={i18n.t('remove')}
                    >✕</button>
                {/if}
            </div>
        {/each}
        {#if filteredFiles.length === 0}
            <div class="text-center text-muted" style="padding: 2rem 0;">
                {i18n.t('noMatches')}
            </div>
        {/if}
        {#if filteredFiles.length > 100}
            <div class="pagination">
                <button
                    class="btn-page"
                    disabled={currentPage === 0}
                    onclick={(e) => { e.stopPropagation(); currentPage--; }}
                >&lt;</button>
                <span class="page-info">{i18n.t('page', {n: currentPage+1, total: Math.ceil(filteredFiles.length/100)})}</span>
                <button
                    class="btn-page"
                    disabled={(currentPage + 1) * 100 >= filteredFiles.length}
                    onclick={(e) => { e.stopPropagation(); currentPage++; }}
                >&gt;</button>
            </div>
        {/if}
    </div>
{/if}

<style>
    .list-toolbar {
        display: grid; margin: .9rem 0 .75rem; gap: .55rem;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
        align-items: center;
    }
    .receiver .view-toggle { grid-column: 1 / -1; }
    .view-toggle { grid-column: 1 / 3; grid-row: 1; }
    .view-toggle button { flex: 1; min-height: 40px; }
    .btn-clear-all { grid-column: 3; grid-row: 1; width: 44px; height: 44px; }
    .search-input { grid-column: 1; }
    .sort-select { grid-column: 2 / -1; min-width: 0; }
    .sort-select, .search-input { width: 100%; min-height: 42px; }
    .file-item:has(input) { min-height: 44px; }
    @media (max-width: 600px) {
        .list-toolbar { grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr) 44px; }
        .list-toolbar .search-input { font-size: 1rem; padding: .45rem; }
        .list-toolbar .sort-select { font-size: .83rem; padding: .3rem; }
    }

    .search-input {
        min-width: 0;
        flex: 1;
        background: var(--bg-color);
        box-shadow: var(--shadow-in);
        border: var(--panel-border);
        color: var(--text-primary);
        padding: 0.5rem 1rem;
        border-radius: 12px;
        font-family: var(--font-sans);
        transition: all 0.3s ease;
        outline: none;
    }
    
    .search-input:focus {
        border-color: var(--purple);
    }

    .sort-select {
        background: var(--bg-color);
        box-shadow: var(--shadow-in);
        border: var(--panel-border);
        color: var(--text-primary);
        padding: 0.5rem;
        border-radius: 12px;
        font-family: var(--font-sans);
        cursor: pointer;
        outline: none;
        transition: all 0.3s ease;
    }
    
    .sort-select:focus {
        border-color: var(--purple);
    }

    .sort-select option {
        background: var(--bg-color);
        color: var(--text-primary);
    }

    .btn-clear-all {
        background: var(--bg-color);
        box-shadow: var(--shadow-out);
        border: var(--panel-border);
        color: var(--color-error);
        padding: 0.5rem;
        border-radius: 12px;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: all 0.2s cubic-bezier(0.175, 0.885, 0.32, 1.275);
    }
    
    .btn-clear-all:hover {
        box-shadow: var(--shadow-btn-hover);
        transform: translateY(-1px);
        color: #ef4444;
    }
    
    .btn-clear-all:active {
        box-shadow: var(--shadow-in);
        transform: translateY(1px);
    }

    .selected-files-list {
        margin: 0 auto 0;
        max-height: min(36vh, 330px);
        overflow-y: auto;
        overflow-x: auto;
        background: var(--bg-color);
        box-shadow: var(--shadow-in);
        border: var(--panel-border);
        border-radius: 16px;
        padding: 0.3rem;
        width: 100%;
        text-align: left;
        scrollbar-width: thin;
        scrollbar-color: rgba(139, 92, 246, 0.4) transparent;
        transition: all 0.3s ease;
    }
    
    .selected-files-list::-webkit-scrollbar {
        width: 6px;
        height: 6px;
    }
    .selected-files-list::-webkit-scrollbar-track {
        background: transparent;
    }
    .selected-files-list::-webkit-scrollbar-thumb {
        background-color: var(--bg-color);
        box-shadow: var(--scroll-thumb-shadow);
        border-radius: 3px;
    }

    .folder-icon-svg {
        color: var(--purple);
        fill: rgba(139, 92, 246, 0.12);
        flex-shrink: 0;
        margin-right: 0;
    }
    
    .file-icon-svg {
        color: var(--blue);
        fill: rgba(59, 130, 246, 0.16);
        flex-shrink: 0;
        margin-right: 0;
        transition: all 0.3s ease;
    }

    .file-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0.12rem 0.25rem 0.12rem 0.6rem;
        gap: 0.5rem;
        border-bottom: 1px solid var(--border-highlight);
        font-size: 0.85rem;
        max-width: 100%;
        overflow: hidden;
        border-radius: 8px;
        transition: background-color 0.2s ease;
    }
    
    .file-item:hover {
        background-color: rgba(139, 92, 246, 0.05);
    }
    
    .file-item:last-child {
        border-bottom: none;
    }

    .file-label {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        flex: 1;
        cursor: pointer;
        overflow: hidden;
    }

    .file-label input[type="checkbox"],
    .file-item input[type="checkbox"] {
        accent-color: var(--purple);
        cursor: pointer;
        width: 18px;
        height: 18px;
        flex-shrink: 0;
    }

    .file-name {
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        flex: 1;
        min-width: 0;
        font-size: 0.85rem;
        color: var(--text-primary);
    }

    .file-size {
        font-size: 0.75rem;
        color: var(--text-secondary);
        min-width: 0;
        text-align: right;
        white-space: nowrap;
        flex-shrink: 0;
    }

    .text-muted {
        color: var(--text-secondary);
    }
    
    .text-center {
        text-align: center;
    }

    .btn-remove {
        background: none;
        border: none;
        color: var(--color-error);
        cursor: pointer;
        font-size: 0.9rem;
        padding: 0.2rem 0.4rem;
        opacity: .95;
        min-width: 44px; min-height: 44px; border-radius: 12px;
        transition: opacity 0.15s, transform 0.15s;
        flex-shrink: 0;
    }
    
    .btn-remove:hover {
        opacity: 1;
        transform: scale(1.1);
    }

    .pagination {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 0.75rem;
        margin-top: 0.75rem;
        padding: 0.5rem 0;
    }
    
    .page-info {
        font-size: 0.8rem;
        color: var(--text-secondary);
    }

    .btn-page {
        padding: 0.4rem 1rem;
        background: var(--bg-color);
        box-shadow: var(--shadow-out);
        border: var(--panel-border);
        color: var(--text-primary);
        border-radius: 12px;
        cursor: pointer;
        transition: all 0.2s cubic-bezier(0.175, 0.885, 0.32, 1.275);
        font-family: var(--font-sans);
        font-size: 0.8rem;
        font-weight: 500;
    }
    
    .btn-page:hover:not(:disabled) {
        box-shadow: var(--shadow-btn-hover);
        transform: translateY(-1px);
    }
    
    .btn-page:active:not(:disabled) {
        box-shadow: var(--shadow-in);
        transform: translateY(1px);
    }
    
    .btn-page.active-toggle {
        box-shadow: var(--shadow-in);
        color: var(--purple);
        font-weight: 700;
    }
    
    .btn-page:disabled {
        opacity: 0.4;
        cursor: not-allowed;
    }
</style>
