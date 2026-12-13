import { describe, expect, it } from 'vitest';
import { parseP2PLink } from './linkHandler';

const room = '123e4567-e89b-42d3-a456-426614174000';
const key = 'ab'.repeat(32);

describe('parseP2PLink', () => {
    it('parses a canonical fragment link', () => {
        expect(parseP2PLink(`https://voiddrop.ru/#${room}:${key}`)).toEqual({
            roomId: room,
            pskHex: key,
            hashContent: `${room}:${key}`,
        });
    });

    it('parses a raw code even when the UUID starts with a letter', () => {
		const letterRoom = 'a23e4567-e89b-42d3-a456-426614174000';
		expect(parseP2PLink(`${letterRoom}:${key}`)?.roomId).toBe(letterRoom);
	});

    it.each([
        '/#%',
        'https://voiddrop.ru/',
        `${room}:`,
        `${room}:${'a'.repeat(63)}`,
        `${room}:${'a'.repeat(65)}`,
        `${room}:${'zz'.repeat(32)}`,
        `not-a-uuid:${key}`,
        `${room}:${key}00`,
    ])('rejects malformed input %s without throwing', (input) => {
        expect(() => parseP2PLink(input)).not.toThrow();
        expect(parseP2PLink(input)).toBeNull();
    });
});
