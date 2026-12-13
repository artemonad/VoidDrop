<script lang="ts">
	import { page } from '$app/state';
	import { beforeNavigate } from '$app/navigation';
	import DownloadSession from './DownloadSession.svelte';

	let hashChange = $state(0);
	function updateHash() {
		hashChange++;
	}
	let committingOutput = $state(false);
	let hash = $state(globalThis.location?.hash ?? '');
	beforeNavigate(({ cancel }) => {
		if (committingOutput) cancel();
	});
	$effect(() => {
		page.url.href;
		hashChange;
		if (committingOutput && location.hash !== hash) {
			history.replaceState(history.state, '', location.pathname + location.search + hash);
			return;
		}
		hash = location.hash;
	});
</script>

<svelte:window onhashchange={updateHash} />

{#key page.params.id + ':' + hash}
	<DownloadSession bind:committingOutput fileId={page.params.id ?? ''} hash={hash.slice(1)} />
{/key}
