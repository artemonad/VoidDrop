import { sanitizeRelativePath } from "../tauriFs";

export interface ValidatedManifestFile {
    path: string;
    size: number;
    mime?: string;
}

export interface ValidatedManifest {
    type: "single" | "bundle";
    name?: string;
    totalSize: number;
    files: ValidatedManifestFile[];
    offline?: boolean;
}

// A receiver selection mask is currently sent as one CBOR control frame. Keep
// the boolean array comfortably below the 32 KiB DataChannel control cap.
export const MAX_MANIFEST_FILES = 16_000;
export const MAX_MANIFEST_PATH_BYTES = 4_096;

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;
const WINDOWS_INVALID_CHARS = /[<>:"|?*\u0000-\u001f]/;
const pathEncoder = new TextEncoder();

export class PortableFilePaths {
    private files = new Set<string>();
    private directories = new Set<string>();

    add(path: string): boolean {
        // Keep one code point per character. Full uppercasing expands ß and ligatures.
        const lower = path.normalize("NFC").toLowerCase();
        const key = Array.from(lower, ch => {
            const upper = ch.toUpperCase();
            return upper.length === ch.length ? upper : ch;
        }).join("").normalize("NFC");
        if (this.files.has(key) || this.directories.has(key)) return false;

        const parents: string[] = [];
        for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
            const parent = key.substring(0, slash);
            if (this.files.has(parent)) return false;
            parents.push(parent);
        }
        this.files.add(key);
        for (const parent of parents) this.directories.add(parent);
        return true;
    }
}

function assertSafeInteger(value: unknown, field: string): asserts value is number {
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
        throw new Error(`${field} must be a non-negative safe integer`);
    }
}

export function validateManifestPath(value: unknown): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new Error("Manifest file path must be a non-empty string");
    }
    if (pathEncoder.encode(value).length > MAX_MANIFEST_PATH_BYTES) {
        throw new Error("Manifest file path is too long");
    }

    const normalized = value.replaceAll("\\", "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
        throw new Error("Absolute manifest paths are not allowed");
    }

    const parts = normalized.split("/");
    if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
        throw new Error("Manifest path contains an unsafe component");
    }

    for (const part of parts) {
        if (
            WINDOWS_INVALID_CHARS.test(part) ||
            WINDOWS_RESERVED_NAME.test(part) ||
            part.endsWith(".") ||
            part.endsWith(" ") ||
            pathEncoder.encode(part).length > 255
        ) {
            throw new Error(`Manifest path component is not portable: ${part}`);
        }
    }

    return parts.join("/");
}

export function validateManifest(value: unknown): ValidatedManifest {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Manifest must be an object");
    }

    const candidate = value as Record<string, unknown>;
    if (candidate.type !== "single" && candidate.type !== "bundle") {
        throw new Error("Manifest type must be single or bundle");
    }
    if (!Array.isArray(candidate.files) || candidate.files.length === 0) {
        throw new Error("Manifest must contain at least one file");
    }
    if (candidate.files.length > MAX_MANIFEST_FILES) {
        throw new Error("Manifest contains too many files");
    }
    if (candidate.type === "single" && candidate.files.length !== 1) {
        throw new Error("Single-file manifest must contain exactly one file");
    }

    assertSafeInteger(candidate.totalSize, "Manifest totalSize");

    const seenPaths = new PortableFilePaths();
    let calculatedTotal = 0;
    const files = candidate.files.map((entry, index): ValidatedManifestFile => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            throw new Error(`Manifest file ${index} must be an object`);
        }
        const file = entry as Record<string, unknown>;
        const path = validateManifestPath(file.path);
        assertSafeInteger(file.size, `Manifest file ${index} size`);
        if (file.mime !== undefined && (typeof file.mime !== "string" || file.mime.length > 255)) {
            throw new Error(`Manifest file ${index} has an invalid MIME type`);
        }

        const outputPath = validateManifestPath(sanitizeRelativePath(path));
        if (!seenPaths.add(outputPath)) {
            throw new Error(`Manifest contains a colliding path: ${path}`);
        }

        calculatedTotal += file.size;
        if (!Number.isSafeInteger(calculatedTotal)) {
            throw new Error("Manifest total size exceeds the safe integer range");
        }

        return {
            path,
            size: file.size,
            ...(file.mime ? { mime: file.mime } : {}),
        };
    });

    if (calculatedTotal !== candidate.totalSize) {
        throw new Error(
            `Manifest totalSize mismatch: declared ${candidate.totalSize}, calculated ${calculatedTotal}`,
        );
    }

    if (candidate.name !== undefined && (typeof candidate.name !== "string" || candidate.name.length > 255)) {
        throw new Error("Manifest name is invalid");
    }

    return {
        type: candidate.type,
        ...(candidate.name ? { name: candidate.name } : {}),
        totalSize: candidate.totalSize,
        files,
        ...(candidate.offline === true ? { offline: true } : {}),
    };
}
