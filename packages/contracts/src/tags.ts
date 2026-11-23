/** Longest tag, in characters, after normalisation. */
export const TAG_MAX_CHARS = 40;
/** Most tags one entry or source may carry. */
export const TAG_MAX_PER_OBJECT = 20;
/** Most tags one query, listing or change may name. */
export const TAG_MAX_PER_REQUEST = 20;

export type TagTargetKind = 'wiki' | 'raw';

export interface TagUsage {
  /** As first written in this space. Compared without regard to case. */
  tag: string;
  /** Active entries that carry it. */
  wikis: number;
  /** Active sources that carry it. */
  raws: number;
}

/** `GET /spaces/{spaceId}/tags` */
export interface TagListResponse {
  tags: TagUsage[];
}

/**
 * `POST /spaces/{spaceId}/tags`: adds tags to one entry or source and takes others off.
 * Both lists are sets: doing the same change twice leaves the same result, and two callers
 * changing different tags do not undo each other.
 */
export interface TagChangeRequest {
  kind: TagTargetKind;
  /** Entry id or source id. */
  id: string;
  add?: string[];
  remove?: string[];
}

export interface TagChangeResponse {
  kind: TagTargetKind;
  id: string;
  /** Every tag the object carries after the change, in alphabetical order. */
  tags: string[];
}

// ---- Admin API ----

/**
 * `POST /admin/spaces/{space}/tags/rename`. When `to` is already a tag of the space the two
 * are merged. Renaming `policy` also renames `policy/hr` to follow.
 */
export interface AdminTagRenameRequest {
  from: string;
  to: string;
}

/** `POST /admin/spaces/{space}/tags/delete`: takes the tag, and everything under it, off every object. */
export interface AdminTagDeleteRequest {
  tag: string;
}

export interface AdminTagChangeResponse {
  /** Objects whose tags changed. */
  wikis: number;
  raws: number;
}
