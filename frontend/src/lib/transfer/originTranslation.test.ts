import { describe, it, expect, vi } from 'vitest';

vi.mock('$lib/isTauri', () => ({ isTauri: () => false }));

import { translatePublicOrigin } from './senderEngine';

describe('Origin Translation Logic', () => {
    it('translates tauri://localhost to https://voiddrop.ru', () => {
        const origin = 'tauri://localhost';
        expect(translatePublicOrigin(origin, '')).toBe('https://voiddrop.ru');
    });

    it('keeps the local web origin on port 1420', () => {
        const origin = 'http://localhost:1420';
        expect(translatePublicOrigin(origin, '')).toBe(origin);
    });

    it('keeps the local web origin on port 5173', () => {
        const origin = 'http://localhost:5173';
        expect(translatePublicOrigin(origin, '')).toBe(origin);
    });

    it('keeps production domain https://voiddrop.ru as is', () => {
        const origin = 'https://voiddrop.ru';
        expect(translatePublicOrigin(origin, '')).toBe('https://voiddrop.ru');
    });

    it('keeps subdomain mapping https://custom.voiddrop.ru as is', () => {
        const origin = 'https://custom.voiddrop.ru';
        expect(translatePublicOrigin(origin, '')).toBe('https://custom.voiddrop.ru');
    });

    it('uses a configured public origin for self-hosted desktop builds', () => {
        expect(translatePublicOrigin('http://127.0.0.1:1420', 'https://share.example/')).toBe('https://share.example');
    });
});
