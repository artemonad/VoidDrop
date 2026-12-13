<script lang="ts">
    import { i18n } from "$lib/i18n.svelte";
    import Logo from "./Logo.svelte";
    function openModal(dialog: HTMLDialogElement) {
        dialog.showModal();
        return { destroy: () => dialog.close() };
    }

    let {
        show = $bindable(false)
    }: {
        show: boolean;
    } = $props();
</script>

{#if show}
    <dialog class="spec-overlay" use:openModal aria-labelledby="spec-title"
        oncancel={() => show = false}>
        <div class="spec-header">
            <a href="/" class="logo" onclick={(e) => { e.preventDefault(); show = false; }}>
                <Logo size={24} />
                <span>VoidDrop</span>
            </a>
            <button class="btn-spec-close" onclick={() => show = false} aria-label={i18n.t('closeSpec')}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
                <span>{i18n.t('close')}</span>
            </button>
        </div>
        
        <div class="spec-content">
            <div class="spec-title-row">
                <h2 id="spec-title">{i18n.t('specTitle')}</h2>
                <p>{i18n.t('specLead')}</p>
            </div>
            
            <div class="spec-card">
                <h3>{i18n.t('keys')}</h3>
                <p>{i18n.t('keyInfo')}</p>
            </div>
            <div class="spec-card">
                <h3>{i18n.t('encryption')}</h3>
                <p>{i18n.t('encryptInfo')}</p>
            </div>
            <div class="spec-card">
                <h3>{i18n.t('route')}</h3>
                <p>{i18n.t('routeInfo')}</p>
            </div>
            <div class="spec-card">
                <h3>{i18n.t('integrity')}</h3>
                <p>{i18n.t('verifyInfo')}</p>
            </div>
        </div>
    </dialog>
{/if}

<style>
    .spec-overlay {
        position: fixed;
        top: 0;
        left: 0;
        border: 0;
        color: var(--text-primary);
        max-width: none;
        max-height: none;
        width: 100vw;
        height: 100vh;
        background: var(--bg-color);
        z-index: 1000;
        display: flex;
        flex-direction: column;
        overflow-y: auto;
        padding: 1.5rem;
        box-sizing: border-box;
        animation: slideUp 0.4s cubic-bezier(0.16, 1, 0.3, 1);
    }

    @keyframes slideUp {
        from { transform: translateY(100%); }
        to { transform: translateY(0); }
    }

    .spec-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        width: 100%;
        max-width: 800px;
        margin: 0 auto 2rem;
    }

    .logo {
        font-family: var(--font-display);
        font-size: 1.4rem;
        font-weight: 700;
        text-decoration: none;
        color: var(--text-primary);
        display: flex;
        align-items: center;
        gap: 0.6rem;
    }

    .btn-spec-close {
        display: inline-flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.6rem 1.2rem;
        border-radius: 12px;
        background-color: var(--bg-color);
        border: none;
        box-shadow: var(--shadow-out);
        color: var(--text-secondary);
        font-weight: 600;
        font-size: 0.85rem;
        cursor: pointer;
        transition: all 0.3s ease;
        outline: none;
    }

    .btn-spec-close:hover {
        box-shadow: var(--shadow-in);
        color: var(--text-primary);
    }

    .spec-content {
        width: 100%;
        max-width: 800px;
        margin: 0 auto;
        display: flex;
        flex-direction: column;
        gap: 1.5rem;
        padding-bottom: 3rem;
    }

    .spec-title-row {
        text-align: center;
        margin-bottom: 1rem;
    }

    .spec-title-row h2 {
        font-size: 1.8rem;
        font-weight: 700;
        color: var(--text-primary);
        margin: 0 0 0.5rem;
    }

    .spec-title-row p {
        color: var(--text-secondary);
        font-size: 0.95rem;
        margin: 0;
    }

    .spec-card {
        background: var(--bg-color);
        box-shadow: var(--shadow-out);
        border-radius: 20px;
        padding: 2rem;
        border: 1px solid var(--border-highlight);
    }

    .spec-card h3 {
        margin-top: 0;
        font-size: 1.25rem;
        color: var(--text-primary);
        margin-bottom: 1rem;
    }

    .spec-card p {
        color: var(--text-secondary);
        line-height: 1.6;
        font-size: 0.92rem;
        margin: 0 0 1rem;
    }

    .spec-card p:last-child {
        margin-bottom: 0;
    }

    @media (max-width: 540px) {
        .spec-overlay, .spec-card { padding: 1rem; overflow-wrap: anywhere; }
        .btn-spec-close { min-height: 44px; }
        .btn-spec-close span { display: none; }
    }
</style>
