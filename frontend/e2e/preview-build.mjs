import { preview } from 'vite';

// Serve the exact static adapter output, including deep links, without Vite HMR.
await preview({
    configFile: false,
    build: { outDir: '.svelte-kit/test-build' },
    preview: {
        host: '127.0.0.1', port: 5198, strictPort: true,
        headers: {
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Embedder-Policy': 'credentialless',
        },
    },
});
