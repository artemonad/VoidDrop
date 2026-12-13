// Average over actual elapsed time so that background timer throttling doesn't distort the ETA.
export type Sample = { bytes: number; time: number };

export function rate(samples: Sample[], windowSize = 6): number {
    if (samples.length < 2) return 0;
    const first = samples[Math.max(0, samples.length - windowSize)];
    const last = samples[samples.length - 1];
    const elapsed = last.time - first.time;
    return elapsed > 0 ? Math.max(0, last.bytes - first.bytes) * 1000 / elapsed : 0;
}

export function remaining(bytes: number, total: number, speed: number) {
    if (speed <= 0 || bytes >= total) return null;
    const seconds = Math.ceil((total - bytes) / speed);
    if (seconds < 60) return { amount: seconds, unit: 'second' } as const;
    if (seconds < 3600) return { amount: Math.ceil(seconds / 60), unit: 'minute' } as const;
    return { amount: Math.ceil(seconds / 360) / 10, unit: 'hour' } as const;
}
