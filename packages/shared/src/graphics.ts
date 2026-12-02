// The graphics attached to a rundown (RG, Nov 17, 2026), kept in UT's Box (Google Drive until Dec 1, 2026).
// They're kept for good (RG, Dec 2, 2026: Box has no limit); the rule deleting them two weeks after the air
// date, for the Drive's free 15 GB, is gone.

/** The rundown items that get a file attached: every graphic and clip, not music or permanent graphics. */
export const ATTACHABLE_TYPES = ['L3', 'OTSL', 'OTSR', 'FSG', 'TEASE', 'LITES', 'VO', 'SOT', 'PKG'] as const;

export function isAttachable(type: string): boolean {
  return (ATTACHABLE_TYPES as readonly string[]).includes(type);
}

/** A file attached to one of a rundown's graphics. */
export interface AttachedGraphic {
  elementId: string;
  driveFileId: string;
  fileName: string;
  size: number;
  md5: string | null;
  uploadedBy: string | null;
  uploadedAt: number;
  /** An L3, OTSL or OTSR graphic being converted to the right format on GitHub's machines (Nov 17, 2026). */
  converting?: boolean;
  /** Where it's kept: UT's Box, or the Google Drive from before (Dec 1, 2026). Missing from an older website: the Drive. */
  storage?: 'box' | 'drive';
  /** What was wrong with it, once the converted copy replaced it. */
  fixes?: string[] | null;
  /** Why it couldn't be converted (the original stays on the graphic). */
  convertError?: string | null;
}
