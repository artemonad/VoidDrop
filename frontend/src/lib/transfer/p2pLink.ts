/**
 * Handles pasting a VoidDrop link or code to join a P2P session
 */
export function parseP2PLink(input: string): { roomId: string; pskHex: string; hashContent: string } | null {
    if (!input || input.length > 2_048) return null;
    let hashContent = "";
    if (input.includes("#")) {
        const parts = input.split("#");
        hashContent = parts[parts.length - 1];
    } else if (/^https?:\/\//i.test(input)) {
        return null;
    } else {
        hashContent = input;
    }

    try {
        hashContent = decodeURIComponent(hashContent.trim());
    } catch {
        return null;
    }
    if (hashContent.length > 256) return null;

    let sepIdx = -1;
    for (const sep of [":", ";", "^"]) {
        const idx = hashContent.indexOf(sep);
        if (idx !== -1) {
            sepIdx = idx;
            break;
        }
    }
    if (sepIdx === -1) return null;

    const roomId = hashContent.substring(0, sepIdx);
    const pskHex = hashContent.substring(sepIdx + 1);
    const canonicalV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!canonicalV4.test(roomId) || !/^[0-9a-f]{64}$/i.test(pskHex)) return null;
    return { roomId: roomId.toLowerCase(), pskHex: pskHex.toLowerCase(), hashContent: `${roomId.toLowerCase()}:${pskHex.toLowerCase()}` };
}
