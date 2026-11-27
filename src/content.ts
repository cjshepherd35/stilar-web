// Upload, list and delete user content.
//
// Files go to R2 through the upload Worker; each item's metadata is one Firestore document in
// userContent/{itemId}. The document is written last, after its files are stored, so the headset
// never sees an item whose file is not there yet.

import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  where,
  type Timestamp,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { db, usernameOf } from './firebase';

const UPLOAD_URL = (import.meta.env.VITE_UPLOAD_URL as string).replace(/\/$/, '');
const FILES_BASE = ((import.meta.env.VITE_FILES_BASE_URL as string) || `${UPLOAD_URL}/files`).replace(/\/$/, '');

export type ContentKind = 'model' | 'video';

/** Shape of a userContent document. The Unity loader reads these same field names. */
export interface ContentDoc {
  ownerUid: string;
  ownerName: string;
  title: string;
  kind: ContentKind;
  /** R2 key of the GLB or MP4. Clients build the URL from their own configured base. */
  fileKey: string;
  thumbKey?: string;
  sizeBytes: number;
  /** Model: height of its bounds once placed. Video: height of the screen quad. */
  heightMeters: number;
  /** Euler degrees applied to the model before placement (scans often arrive Z-up). */
  rotX?: number;
  rotY?: number;
  rotZ?: number;
  /** Video only: width / height. */
  aspect?: number;
  /** Model only: animation clip names found in the GLB. */
  animations?: string[];
  /** true puts it in every user's palette, not just the owner's. */
  public: boolean;
  createdAt: Timestamp;
}

export interface ContentItem extends ContentDoc {
  id: string;
}

export const LIMITS: Record<ContentKind, number> = { model: 50 * 1024 * 1024, video: 100 * 1024 * 1024 };

export const fileUrl = (key: string) => `${FILES_BASE}/${key}`;

export function kindOf(file: File): ContentKind | null {
  const name = file.name.toLowerCase();
  if (name.endsWith('.glb')) return 'model';
  if (name.endsWith('.mp4')) return 'video';
  return null;
}

export interface NewItem {
  file: File;
  kind: ContentKind;
  thumbnail: Blob | null;
  title: string;
  heightMeters: number;
  rotX: number;
  rotY: number;
  rotZ: number;
  aspect?: number;
  animations?: string[];
  isPublic: boolean;
}

export async function saveItem(user: User, item: NewItem, onProgress: (fraction: number) => void): Promise<string> {
  // Firestore makes the id locally; the files are stored under it before the document exists.
  const ref = doc(collection(db, 'userContent'));
  const slot = item.kind === 'model' ? 'model.glb' : 'video.mp4';
  const token = await user.getIdToken();

  try {
    const total = item.file.size + (item.thumbnail?.size ?? 0);
    const main = await put(token, ref.id, slot, item.file, (sent) => onProgress(sent / total));
    let thumbKey: string | undefined;
    if (item.thumbnail) {
      const thumb = await put(token, ref.id, 'thumb.png', item.thumbnail,
        (sent) => onProgress((item.file.size + sent) / total));
      thumbKey = thumb.key;
    }

    const data: Record<string, unknown> = {
      ownerUid: user.uid,
      ownerName: usernameOf(user),
      title: item.title.trim(),
      kind: item.kind,
      fileKey: main.key,
      sizeBytes: item.file.size,
      heightMeters: item.heightMeters,
      rotX: item.rotX,
      rotY: item.rotY,
      rotZ: item.rotZ,
      public: item.isPublic,
      createdAt: serverTimestamp(),
    };
    if (thumbKey) data.thumbKey = thumbKey;
    if (item.kind === 'video' && item.aspect) data.aspect = item.aspect;
    if (item.kind === 'model') data.animations = item.animations ?? [];

    await setDoc(ref, data);
    return ref.id;
  } catch (e) {
    // Files without a document are invisible but still cost storage; clear them.
    await removeFiles(token, ref.id).catch(() => {});
    throw e;
  }
}

export async function listMyItems(user: User): Promise<ContentItem[]> {
  // Sorted here rather than with orderBy, which would need a composite index for this query.
  const snap = await getDocs(query(collection(db, 'userContent'), where('ownerUid', '==', user.uid)));
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as ContentDoc) }))
    .sort((a, b) => (b.createdAt?.toMillis() ?? 0) - (a.createdAt?.toMillis() ?? 0));
}

export async function deleteItem(user: User, id: string): Promise<void> {
  // Document first: once it is gone the item leaves every palette, even if the file delete fails.
  await deleteDoc(doc(db, 'userContent', id));
  await removeFiles(await user.getIdToken(), id);
}

async function removeFiles(token: string, id: string): Promise<void> {
  const res = await fetch(`${UPLOAD_URL}/upload/${id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(await errorText(res));
}

/** PUT through XHR rather than fetch, because fetch cannot report upload progress. */
function put(token: string, id: string, slot: string, body: Blob, onSent: (bytes: number) => void): Promise<{ key: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${UPLOAD_URL}/upload/${id}/${slot}`);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => onSent(e.loaded);
    xhr.onload = () => {
      let parsed: { key?: string; error?: string } = {};
      try { parsed = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && parsed.key) resolve({ key: parsed.key });
      else reject(new Error(parsed.error ?? `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Could not reach the upload server.'));
    xhr.send(body);
  });
}

async function errorText(res: Response): Promise<string> {
  try { return ((await res.json()) as { error?: string }).error ?? `HTTP ${res.status}`; }
  catch { return `HTTP ${res.status}`; }
}
