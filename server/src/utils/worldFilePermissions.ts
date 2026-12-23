/**
 * SEED1a (2026-12-23) — permissions for the game's own world content.
 *
 * FileSystemNode.permissions defaults to {} — `others` undefined, so canRead
 * denies every player (only a directory with no access requirement passes).
 * The dungeon writers and dynamicContentService set nothing: 35 of 113
 * dark-network files in the dev DB could not be `cat`-ed or downloaded.
 * Every system writer of world content uses these; hidden / encrypted /
 * requiredAccessLevel are what gate a file, never a missing permission.
 */
export const WORLD_FILE_PERMISSIONS = { owner: 15, faction: 5, others: 1, requiredAccessLevel: 0 } as const;
export const WORLD_DIR_PERMISSIONS = { owner: 15, faction: 5, others: 5, requiredAccessLevel: 0 } as const;
