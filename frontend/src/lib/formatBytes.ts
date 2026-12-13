import { i18n } from "./i18n.svelte";

export function formatBytes(bytes: number): string {
    if (i18n.currentLocale === 'ru') {
        const index = bytes < 1024 ? 0 : bytes < 1048576 ? 1 : bytes < 1073741824 ? 2 : 3;
        const amount = (bytes / 1024 ** index).toLocaleString('ru', { maximumFractionDigits: 2 });
        return amount + ' ' + ['Б', 'КБ', 'МБ', 'ГБ'][index];
    }
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(2)} MB`;
    return `${(bytes / 1073741824).toFixed(2)} GB`;
}
