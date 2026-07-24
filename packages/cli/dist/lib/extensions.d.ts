import type { Extension } from '@electric-sql/pglite';
export interface ExtensionDetection {
    /** Extensions found in the SQL dump */
    found: string[];
    /** Extensions that will be loaded */
    loaded: string[];
    /** Extensions that are built-in (always available) */
    builtIn: string[];
    /** Extensions that couldn't be loaded (no PGlite package) */
    unavailable: string[];
}
/**
 * Parse SQL dump for CREATE EXTENSION statements
 */
export declare function detectExtensions(sql: string): string[];
/**
 * Load available PGlite extensions based on what's detected in the dump.
 * Returns loaded extensions object for PGlite.create(), plus detection info.
 */
export declare function loadExtensions(sql: string): Promise<{
    extensions: Record<string, Extension>;
    detection: ExtensionDetection;
}>;
