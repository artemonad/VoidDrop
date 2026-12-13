import { describe, expect, it } from "vitest";
import { validateManifest, validateManifestPath } from "./manifestValidation";

describe("validateManifest", () => {
    it("accepts a well-formed manifest", () => {
        expect(validateManifest({
            type: "bundle",
            totalSize: 3,
            files: [
                { path: "folder/a.txt", size: 1 },
                { path: "folder/b.txt", size: 2, mime: "text/plain" },
            ],
        }).totalSize).toBe(3);
    });

    it.each([
        "../secret.txt",
        "/absolute.txt",
        "C:/absolute.txt",
        "folder//file.txt",
        "folder/CON",
        "folder/a:b.txt",
        "folder/trailing. ",
    ])("rejects unsafe path %s", (path) => {
        expect(() => validateManifestPath(path)).toThrow();
    });

    it("rejects canonical/case-insensitive collisions", () => {
        expect(() => validateManifest({
            type: "bundle",
            totalSize: 2,
            files: [
                { path: "Folder/A.txt", size: 1 },
                { path: "folder/a.txt", size: 1 },
            ],
        })).toThrow(/colliding path/);
    });

    it.each([
        ["ΟΣ1.png", "οσ1.png"],
        ["οσ1.png", "ΟΣ1.png"],
        ["ΟΣ1", "οσ1/photo.png"],
        ["Reports", "reports/summary.txt"],
        ["reports/summary.txt", "Reports"],
    ])("rejects a file and directory at the same output path (%s, %s)", (first, second) => {
        expect(() => validateManifest({
            type: "bundle",
            totalSize: 2,
            files: [{ path: first, size: 1 }, { path: second, size: 1 }],
        })).toThrow(/colliding path/);
    });

    it("measures portable names in UTF-8 bytes", () => {
        expect(validateManifestPath("я".repeat(127))).toHaveLength(127);
        expect(() => validateManifestPath("я".repeat(128))).toThrow(/not portable/);
    });

    it("rejects mismatched totals and unsafe sizes", () => {
        expect(() => validateManifest({
            type: "single",
            totalSize: 2,
            files: [{ path: "a.txt", size: 1 }],
        })).toThrow(/totalSize mismatch/);
        expect(() => validateManifest({
            type: "single",
            totalSize: -1,
            files: [{ path: "a.txt", size: -1 }],
        })).toThrow(/non-negative/);
    });
});

it('preserves distinct filenames when uppercase expands a ligature or sharp s', () => {
    const files = ['Maße.txt', 'Masse.txt', 'ﬀ.txt', 'ff.txt'].map(path => ({ path, size: 1 }));
    expect(validateManifest({ type: 'bundle', totalSize: 4, files }).files).toEqual(files);
});
