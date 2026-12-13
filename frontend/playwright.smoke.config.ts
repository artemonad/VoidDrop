import { defineConfig } from '@playwright/test';

const local = process.env.VOIDDROP_SMOKE_LOCAL === '1';
const localApi = 'http://127.0.0.1:3358';
const localSite = 'http://127.0.0.1:5198';
const baseURL = local ? localSite : (process.env.VOIDDROP_SMOKE_URL ?? 'https://voiddrop.ru');
if (process.env.VOIDDROP_SMOKE_TURN === '1' && new URL(baseURL).protocol !== 'https:') {
    throw new Error('TURN smoke checks require an HTTPS site URL.');
}

export default defineConfig({
    testDir: './e2e',
    testMatch: 'deployment.smoke.ts',
    outputDir: 'test-results/smoke',
    reporter: 'list',
    timeout: 90_000,
    expect: { timeout: 15_000 },
    retries: 0,
    workers: 1,
    webServer: local ? [
        {
            command: 'cargo run --locked --manifest-path ../backend/Cargo.toml',
            url: `${localApi}/health`,
            timeout: 180_000,
            env: {
                PORT: '3358',
                BIND_ADDRESS: '127.0.0.1',
                CORS_ORIGINS: localSite,
                OFFLINE_DOWNLOAD_DIR: process.env.VOIDDROP_SMOKE_OFFLINE_DIR ?? '',
                TURN_SERVER_URL: '',
                TURN_SHARED_SECRET: '',
            },
        },
        {
            command: 'npm run build && node e2e/preview-build.mjs',
            timeout: 120_000,
            url: localSite,
            env: { PUBLIC_API_BASE: localApi, VOIDDROP_TEST_BUILD: '1' },
        },
    ] : undefined,
    use: {
        baseURL,
        browserName: 'chromium',
        channel: process.env.VOIDDROP_SMOKE_CHANNEL || undefined,
        proxy: process.env.VOIDDROP_SMOKE_PROXY ? { server: process.env.VOIDDROP_SMOKE_PROXY } : undefined,
        headless: true,
        acceptDownloads: true,
        trace: 'off',
        screenshot: 'off',
        video: 'off',
    },
});
