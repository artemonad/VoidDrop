<script lang="ts">
    import Logo from './Logo.svelte';
    import SpecModal from './SpecModal.svelte';
    import { i18n } from '$lib/i18n.svelte';

    let { disabled = false, onHome }: { disabled?: boolean; onHome?: () => void } = $props();
    let showSpecification = $state(false);

    function toggleTheme() {
        const light = document.documentElement.classList.toggle('light');
        try { localStorage.setItem('theme', light ? 'light' : 'dark'); }
        catch { /* Theme changes still work in memory. */ }
    }
</script>

<header class="neu-header">
    <a href="/" class="logo" aria-disabled={disabled} onclick={(event) => {
        if (disabled || onHome) event.preventDefault();
        if (!disabled) onHome?.();
    }}>
        <Logo />VoidDrop
    </a>
    <div class="nav-controls">
        <button class="locale" title={i18n.t('language')} aria-label={i18n.t('language')}
            onclick={() => i18n.setLocale(i18n.currentLocale === 'en' ? 'ru' : 'en')}>
            {i18n.currentLocale === 'en' ? 'RU' : 'EN'}
        </button>
        <button class="btn-theme-toggle" onclick={toggleTheme} title={i18n.t('theme')} aria-label={i18n.t('theme')}>
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <g class="sun"><circle cx="12" cy="12" r="4.5"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M19 5l-1.5 1.5m-11 11L5 19"/></g>
                <path class="moon" d="M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z"/>
            </svg>
        </button>
        <button class="btn-spec" onclick={() => showSpecification = true} title={i18n.t('specification')} aria-label={i18n.t('specification')}>
            <svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                <circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.25"/>
            </svg>
        </button>
    </div>
</header>
<SpecModal bind:show={showSpecification} />

<style>
    header, .logo, .nav-controls, button { display: flex; align-items: center; }
    header {
        max-width: 1100px; margin: auto; padding: 2rem 1.5rem 1rem;
        justify-content: space-between; -webkit-app-region: drag;
    }
    .logo, .nav-controls { -webkit-app-region: no-drag; }
    .logo { text-decoration: none; font: 700 1.5rem var(--font-display); letter-spacing: -.04em; gap: .45rem; color: var(--text-primary); }
    .nav-controls { gap: .8rem; }
    button {
        border-radius: 50%; height: 44px; width: 44px; justify-content: center;
        background: var(--bg-color); color: var(--text-secondary); font: 700 .85rem var(--font-sans);
        border: var(--panel-border); box-shadow: var(--shadow-out); cursor: pointer;
    }
    button:hover { color: var(--purple); box-shadow: var(--shadow-btn-hover); }
    button:active { box-shadow: var(--shadow-in); }
    .moon, :global(.light) .sun { display: none; }
    :global(.light) .moon { display: block; }
    @media (max-width: 600px) {
        header { padding: .9rem .85rem; }
        .nav-controls { gap: .4rem; }
        .logo { font-size: 1.25rem; gap: .25rem; }
    }
</style>
