/** Shared on-disk names for GitNexus repository indexes. */
export const GITNEXUS_DIR = '.gitnexus';
export const INDEX_METADATA_FILE = 'gitnexus.json';
// Dual-written mirror kept for consumers that still use the pre-rename name.
export const LEGACY_METADATA_FILE = 'meta.json';
export const LBUG_DIRECTORY = 'lbug';
export const CONTENT_RETENTION_SCHEMA_VERSION = 1;

/** Persistent branch admission locks live outside branches/, under the local
 * slot or the shared member's external gate. */
export const BRANCH_ADMISSION_DIR = '.branch-admission';
