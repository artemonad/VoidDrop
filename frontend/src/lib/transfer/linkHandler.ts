import { i18n } from "$lib/i18n.svelte";
import { goto } from "$app/navigation";
import { isTauri } from "$lib/isTauri";
import { translatePublicOrigin } from "./senderEngine";
import type { TransferState } from './transferState.svelte';
import { joinP2PSession } from './receiverEngine';
import { setupWebRTC } from './cryptoOrchestrator';

import { parseP2PLink } from './p2pLink';

export { parseP2PLink } from './p2pLink';

export function handlePasteLink(s: TransferState, apiBase: string): void {
    const parsed = parseP2PLink(s.pasteLinkInput);
    if (!parsed) {
        const input = s.pasteLinkInput.trim();
        if (/^(?:https?:\/\/[^/?#]+)?\/f\/[A-Za-z0-9_-]{1,128}#[0-9a-f]{64}$/i.test(input)) {
            try {
                const url = new URL(input, window.location.href);
                if (url.origin === window.location.origin ||
                    (isTauri() && url.origin === translatePublicOrigin(window.location.origin))) {
                    void goto(url.pathname + url.hash).catch(() => s.showToast(i18n.t('openError')));
                } else {
                    window.location.assign(url.href);
                }
                return;
            } catch {
                s.showToast(i18n.t('invalid'));
                return;
            }
        }
        s.showToast(i18n.t('invalid'));
        return;
    }
    if (!s.isWorkerReady) {
        s.showToast(i18n.t('waitEngine'));
        return;
    }

    window.location.hash = parsed.hashContent;
    s.log("Joining P2P session from pasted link...");
    joinP2PSession(s, parsed.roomId, parsed.pskHex, (rid: string) =>
        setupWebRTC(s, rid, apiBase),
    );
}
