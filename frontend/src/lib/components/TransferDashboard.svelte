<script lang="ts">
    import { onMount } from 'svelte';
    import type { TransferState } from '$lib/transfer/transferState.svelte';
    import { rate, remaining, type Sample } from '$lib/transfer/progress';
    import { formatBytes } from '$lib/formatBytes';
    import { i18n } from '$lib/i18n.svelte';

    let { bytes, total, s }: { bytes: number; total: number; s?: TransferState } = $props();
    let samples = $state.raw<Sample[]>([]);
    let speeds = $state.raw<number[]>([]);
    let speed = $derived(rate(samples));
    let eta = $derived(remaining(bytes, total, speed));
    let percent = $derived(total > 0 ? Math.min(100, bytes * 100 / total) : 0);
    let peak = $derived(Math.max(0, ...speeds));
    let points = $derived(speeds.map((v, i) =>
        `${i * 300 / Math.max(speeds.length - 1, 1)},${38 - 34 * v / Math.max(peak, 1)}`
    ).join(' '));

    onMount(() => {
        samples = [{ bytes, time: performance.now() }];
        const timer = setInterval(() => {
            samples = [...samples.slice(-5), { bytes, time: performance.now() }];
            speeds = [...speeds.slice(-29), rate(samples, 2)];
        }, 1000);
        return () => clearInterval(timer);
    });
</script>

<div class="meter">
    {#if total > 0}
        <div class="summary">
            <strong>{percent.toLocaleString(i18n.currentLocale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%</strong>
            <span>{formatBytes(bytes)} / {formatBytes(total)}</span>
        </div>
        <div role="progressbar" aria-label={i18n.t('progress')} aria-valuenow={Math.floor(percent)} class="progress-bar-container">
            <div class="progress-bar" style:width={percent + '%'}></div>
        </div>
        <div class="metrics">
            <div>
                {i18n.t('speed')}
                <b>{samples.length > 1 ? formatBytes(Math.round(speed)) + i18n.t('perSecond') : '—'}</b>
            </div>
            <div>
                {i18n.t('eta')}
                <b>{eta ? '≈ ' + eta.amount.toLocaleString(i18n.currentLocale) + ' ' + i18n.t(eta.unit) : '—'}</b>
            </div>
        </div>
        {#if speeds.length >= 2}
            <svg viewBox="0 0 300 40" preserveAspectRatio="none" aria-hidden="true">
                <defs>
                    <linearGradient id="chartFill" x2="0" y2="1">
                        <stop stop-color="var(--blue)" stop-opacity=".26"/>
                        <stop offset="1" stop-color="var(--blue)" stop-opacity="0"/>
                    </linearGradient>
                </defs>
                <polygon points={'0,40 ' + points + ' 300,40'} fill="url(#chartFill)"/>
                <polyline {points} fill="none" stroke="var(--blue)" stroke-width="2" vector-effect="non-scaling-stroke"/>
            </svg>
            <span>{i18n.t('peak')} · {formatBytes(Math.round(peak))}{i18n.t('perSecond')}</span>
        {/if}
    {/if}
    {#if s}
        <p>
            {#if s.isReconnecting}
                {i18n.t('reconnect', {n: s.reconnectAttempts})}
            {:else}
                {i18n.t(s.connectionType === 'local' ? 'lan' : s.connectionType)}
                {#if s.relayTransport} · {s.relayTransport.toUpperCase()}{/if}
                {#if s.pingMs >= 0} · {Math.round(s.pingMs)} {i18n.t('ms')}{/if}
            {/if}
        </p>
    {/if}
</div>

<style>
    .meter {
        width: 100%; margin: 1rem 0; text-align: left; font-size: .84rem;
        font-variant-numeric: tabular-nums; color: var(--text-secondary);
    }
    .summary, .metrics { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: .6rem; }
    strong { color: var(--text-primary); font: 700 2rem var(--font-display); }
    .progress-bar-container { height: 12px; background: var(--border-highlight); border-radius: 12px; margin: .6rem 0 1rem; overflow: hidden; }
    .progress-bar { height: 100%; border-radius: inherit; background: linear-gradient(90deg, var(--purple),var(--blue)); transition: width .15s linear; }
    .metrics > div:last-child { text-align: right; }
    b { display: block; color: var(--text-primary); font-size: 1.09rem; }
    svg { display: block; width: 100%; height: 44px; margin-top: .6rem; }
    p { margin-top: .5rem; }
</style>
