export function holdScreenAwake(): () => void {
    if (!navigator.wakeLock) return () => {};
    let active = true;
    let pending = false;
    let lock: WakeLockSentinel | undefined;

    async function request() {
        if (!active || pending || (lock && !lock.released) || document.visibilityState !== 'visible') return;
        pending = true;
        try {
            const acquired = await navigator.wakeLock.request('screen');
            if (active && document.visibilityState === 'visible') lock = acquired;
            else await acquired.release();
        } catch {
            // Wake Lock is optional on this device.
        } finally {
            pending = false;
        }
    }

    document.addEventListener('visibilitychange', request);
    void request();
    return () => {
        active = false;
        document.removeEventListener('visibilitychange', request);
        void lock?.release().catch(() => {});
    };
}
