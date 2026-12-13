export interface FileEntry {
    path: string;
    size: number;
    mime?: string;
}

export interface ContainerManifest {
    type: 'single' | 'bundle';
    totalSize: number;
    files: FileEntry[];
}
