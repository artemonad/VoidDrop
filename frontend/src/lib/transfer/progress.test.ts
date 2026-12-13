import { expect, it } from 'vitest';
import { rate, remaining } from './progress';

it('measures acknowledged bytes over the elapsed time of the rolling window', () => {
    const samples = [{time: 0, bytes: 0}, {time: 1000, bytes: 600}, {time: 4000, bytes: 1200}];
    expect(rate(samples)).toBe(300);
    expect(rate(samples, 2)).toBe(200);
    expect(rate(samples.slice(0, 1))).toBe(0);
    expect(rate([{time: 1, bytes: 120}, {time: 1, bytes: 130}])).toBe(0);
});

it('does not guess an ETA for stalled, empty or completed transfers', () => {
    expect(remaining(0, 100, 0)).toBeNull();
    expect(remaining(0, 0, 10)).toBeNull();
    expect(remaining(100, 100, 10)).toBeNull();
    expect(remaining(11, 100, 10)).toEqual({ amount: 9, unit: 'second' });
    expect(remaining(0, 120, 1)).toEqual({ amount: 2, unit: 'minute' });
    expect(remaining(0, 5400, 1)).toEqual({ amount: 1.5, unit: 'hour' });
});
