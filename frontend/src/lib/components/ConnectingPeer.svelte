<script lang="ts">
    import { i18n } from "$lib/i18n.svelte";
    let { onCancel }: { onCancel: () => void } = $props();
</script>

<div class="connecting-loader">
    <div class="radar-ping"></div>
    <svg
        width="32"
        height="32"
        viewBox="0 0 24 24"
        fill="none"
        stroke="var(--purple)"
        stroke-width="2.5"
        stroke-linecap="round"
        stroke-linejoin="round"
        class="connecting-icon animate-pulse"
    >
        <circle cx="12" cy="12" r="2" />
        <path d="M16.24 7.76a6 6 0 0 1 0 8.49" />
        <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
        <path d="M7.76 16.24a6 6 0 0 1 0-8.49" />
        <path d="M4.93 19.07a10 10 0 0 1 0-14.14" />
    </svg>
</div>
<p class="status-title" style="margin-top: 1rem;">{i18n.t('connectingPeer')}</p>
<p class="status-desc text-muted">{i18n.t('establishingHandshake')}</p>
<button
    class="btn btn-reset"
    onclick={onCancel}
    style="width: 100%; margin-top: 1.5rem;"
>{i18n.t('cancel')}</button>

<style>
    .connecting-loader {
        position: relative;
        width: 64px;
        height: 64px;
        display: flex;
        align-items: center;
        justify-content: center;
    }
    .radar-ping {
        position: absolute;
        width: 100%;
        height: 100%;
        border-radius: 50%;
        background: rgba(167, 139, 250, 0.15);
        animation: ping 1.5s cubic-bezier(0, 0, 0.2, 1) infinite;
    }
    @keyframes ping {
        75%, 100% {
            transform: scale(2);
            opacity: 0;
        }
    }
    .connecting-icon {
        color: var(--purple);
    }
    .animate-pulse {
        animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
    }
    @keyframes pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: .5; }
    }
    .status-title { font-size: 1.25rem; font-weight: 600; margin-bottom: 0.5rem; }
    .status-desc { color: var(--text-secondary); font-size: 0.9rem; margin: 0 0 1.5rem; }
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
