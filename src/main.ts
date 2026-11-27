import '@google/model-viewer';
import { onAuthStateChanged, signOut, type User } from 'firebase/auth';
import { auth, describeAuthError, signIn, signUp, usernameOf, validateCredentials } from './firebase';
import { deleteItem, fileUrl, kindOf, LIMITS, listMyItems, saveItem, type ContentKind, type ContentItem } from './content';

/** The parts of <model-viewer> this page uses. */
interface ModelViewer extends HTMLElement {
  src: string | null;
  orientation: string;
  loaded: boolean;
  availableAnimations: string[];
  getDimensions(): { x: number; y: number; z: number };
  toBlob(options?: { mimeType?: string; idealAspect?: boolean }): Promise<Blob>;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const el = {
  who: $('who'), whoName: $('who-name'), signOut: $<HTMLButtonElement>('sign-out'),
  authSection: $('auth'), authForm: $<HTMLFormElement>('auth-form'),
  username: $<HTMLInputElement>('username'), password: $<HTMLInputElement>('password'),
  signUp: $<HTMLButtonElement>('sign-up'), authMsg: $('auth-msg'),
  app: $('app'), drop: $('drop'), file: $<HTMLInputElement>('file'),
  editor: $('editor'), mv: $<ModelViewer>('mv'), vid: $<HTMLVideoElement>('vid'),
  form: $<HTMLFormElement>('item-form'), title: $<HTMLInputElement>('title'),
  height: $<HTMLInputElement>('height'), rotFields: $('rot-fields'),
  rotX: $<HTMLInputElement>('rotX'), rotY: $<HTMLInputElement>('rotY'), rotZ: $<HTMLInputElement>('rotZ'),
  anims: $('anims'), isPublic: $<HTMLInputElement>('public'),
  save: $<HTMLButtonElement>('save'), cancel: $<HTMLButtonElement>('cancel'),
  progress: $<HTMLProgressElement>('progress'), saveMsg: $('save-msg'), status: $('status'),
  items: $<HTMLUListElement>('items'), listMsg: $('list-msg'),
};

let user: User | null = null;
let pending: { file: File; kind: ContentKind; objectUrl: string } | null = null;

// ---------- Auth ----------

onAuthStateChanged(auth, (u) => {
  user = u;
  el.authSection.hidden = !!u;
  el.app.hidden = !u;
  el.who.hidden = !u;
  if (u) {
    el.whoName.textContent = usernameOf(u);
    void refreshList();
  } else {
    clearEditor();
  }
});

el.authForm.addEventListener('submit', (e) => {
  e.preventDefault();
  void authenticate(false);
});
el.signUp.addEventListener('click', () => void authenticate(true));
el.signOut.addEventListener('click', () => void signOut(auth));

async function authenticate(creating: boolean) {
  const problem = validateCredentials(el.username.value, el.password.value);
  if (problem) return setMsg(el.authMsg, problem, true);
  setMsg(el.authMsg, creating ? 'Creating account…' : 'Signing in…');
  try {
    await (creating ? signUp : signIn)(el.username.value, el.password.value);
    setMsg(el.authMsg, '');
    el.password.value = '';
  } catch (e) {
    setMsg(el.authMsg, describeAuthError(e), true);
  }
}

// ---------- Picking a file ----------

el.file.addEventListener('change', () => {
  const f = el.file.files?.[0];
  if (f) pick(f);
});
el.drop.addEventListener('dragover', (e) => { e.preventDefault(); el.drop.classList.add('over'); });
el.drop.addEventListener('dragleave', () => el.drop.classList.remove('over'));
el.drop.addEventListener('drop', (e) => {
  e.preventDefault();
  el.drop.classList.remove('over');
  const f = e.dataTransfer?.files[0];
  if (f) pick(f);
});

function pick(file: File) {
  const kind = kindOf(file);
  if (!kind) return setMsg(el.status, 'Only .glb models and .mp4 videos for now.', true);
  if (file.size > LIMITS[kind])
    return setMsg(el.status, `That file is ${mb(file.size)}; the limit for a ${kind} is ${mb(LIMITS[kind])}.`, true);

  clearEditor();
  setMsg(el.status, '');
  pending = { file, kind, objectUrl: URL.createObjectURL(file) };
  el.editor.hidden = false;
  el.title.value = file.name.replace(/\.[^.]+$/, '').slice(0, 60);
  el.rotFields.hidden = kind !== 'model';
  el.save.disabled = true; // until the preview has loaded and we know its size

  if (kind === 'model') {
    el.mv.hidden = false;
    el.mv.src = pending.objectUrl;
    applyRotation();
  } else {
    el.vid.hidden = false;
    el.vid.src = pending.objectUrl;
  }
  setMsg(el.saveMsg, 'Loading preview…');
}

el.mv.addEventListener('load', () => {
  if (!pending || pending.kind !== 'model') return;
  const d = el.mv.getDimensions();
  // Keep the model's own size when it is plausible for a room; scans often come in at odd scales.
  el.height.value = String(round(d.y >= 0.05 && d.y <= 3 ? d.y : 0.5));
  const anims = el.mv.availableAnimations ?? [];
  el.anims.textContent = anims.length
    ? `Animations: ${anims.join(', ')} (the first one plays on the headset).`
    : 'No animations in this file.';
  el.save.disabled = false;
  setMsg(el.saveMsg, `${mb(pending.file.size)} — ready to save.`);
});
el.mv.addEventListener('error', () => {
  setMsg(el.saveMsg, 'That GLB could not be read. Re-export it and try again.', true);
  el.save.disabled = true;
});

el.vid.addEventListener('loadedmetadata', () => {
  if (!pending || pending.kind !== 'video') return;
  el.height.value = '0.5';
  el.anims.textContent = `${el.vid.videoWidth}×${el.vid.videoHeight}, ${Math.round(el.vid.duration)} s. Plays looped on a screen in the room.`;
  el.vid.currentTime = Math.min(1, el.vid.duration / 2); // a frame that is less likely to be black
  el.save.disabled = false;
  setMsg(el.saveMsg, `${mb(pending.file.size)} — ready to save.`);
});
el.vid.addEventListener('error', () => {
  setMsg(el.saveMsg, 'That video could not be played here. Use H.264 MP4.', true);
  el.save.disabled = true;
});

for (const input of [el.rotX, el.rotY, el.rotZ]) input.addEventListener('input', applyRotation);

function applyRotation() {
  // model-viewer's orientation is "roll pitch yaw", i.e. Z X Y.
  el.mv.orientation = `${num(el.rotZ)}deg ${num(el.rotX)}deg ${num(el.rotY)}deg`;
}

el.cancel.addEventListener('click', clearEditor);

function clearEditor() {
  if (pending) URL.revokeObjectURL(pending.objectUrl);
  pending = null;
  el.editor.hidden = true;
  el.mv.hidden = true;
  el.mv.removeAttribute('src');
  el.vid.hidden = true;
  el.vid.removeAttribute('src');
  el.vid.load();
  el.file.value = '';
  el.form.reset();
  el.anims.textContent = '';
  el.progress.hidden = true;
  setMsg(el.saveMsg, '');
}

// ---------- Saving ----------

el.form.addEventListener('submit', (e) => {
  e.preventDefault();
  void save();
});

async function save() {
  if (!user || !pending) return;
  const height = num(el.height);
  if (!(height > 0 && height <= 20)) return setMsg(el.saveMsg, 'Height must be between 0.01 and 20 metres.', true);
  if (!el.title.value.trim()) return setMsg(el.saveMsg, 'Give it a name.', true);

  el.save.disabled = el.cancel.disabled = true;
  el.progress.hidden = false;
  el.progress.value = 0;
  setMsg(el.saveMsg, 'Uploading…');
  try {
    const { file, kind } = pending;
    await saveItem(user, {
      file,
      kind,
      thumbnail: await thumbnail(kind).catch(() => null),
      title: el.title.value,
      heightMeters: round(height),
      rotX: kind === 'model' ? num(el.rotX) : 0,
      rotY: kind === 'model' ? num(el.rotY) : 0,
      rotZ: kind === 'model' ? num(el.rotZ) : 0,
      aspect: kind === 'video' && el.vid.videoHeight ? el.vid.videoWidth / el.vid.videoHeight : undefined,
      animations: kind === 'model' ? [...(el.mv.availableAnimations ?? [])] : undefined,
      isPublic: el.isPublic.checked,
    }, (f) => (el.progress.value = f));
    clearEditor();
    setMsg(el.status, 'Saved. It will be in your palette next time the headset loads it.');
    await refreshList();
  } catch (e) {
    setMsg(el.saveMsg, (e as Error).message, true);
  } finally {
    el.save.disabled = el.cancel.disabled = false;
  }
}

/** A small PNG of the current preview, for the palette tile. */
async function thumbnail(kind: ContentKind): Promise<Blob> {
  const source: Blob | HTMLVideoElement = kind === 'model'
    ? await el.mv.toBlob({ mimeType: 'image/png', idealAspect: false })
    : el.vid;
  const image = source instanceof Blob ? await createImageBitmap(source) : source;
  const w = image instanceof HTMLVideoElement ? image.videoWidth : image.width;
  const h = image instanceof HTMLVideoElement ? image.videoHeight : image.height;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const scale = Math.min(size / w, size / h);
  ctx.drawImage(image, (size - w * scale) / 2, (size - h * scale) / 2, w * scale, h * scale);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('no thumbnail'))), 'image/png'));
}

// ---------- My content ----------

async function refreshList() {
  if (!user) return;
  el.listMsg.textContent = 'Loading…';
  try {
    const items = await listMyItems(user);
    el.items.replaceChildren(...items.map(renderItem));
    el.listMsg.textContent = items.length ? '' : 'Nothing yet. Add a model or video above.';
  } catch (e) {
    el.listMsg.textContent = `Could not load your content: ${(e as Error).message}`;
  }
}

function renderItem(item: ContentItem): HTMLLIElement {
  const li = document.createElement('li');
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  if (item.thumbKey) img.src = fileUrl(item.thumbKey);
  const title = document.createElement('strong');
  title.textContent = item.title;
  const meta = document.createElement('span');
  meta.className = 'muted';
  meta.textContent = `${item.kind === 'model' ? '3D model' : 'Video'} · ${mb(item.sizeBytes)} · ${item.heightMeters} m${item.public ? ' · shared' : ''}`;
  const del = document.createElement('button');
  del.textContent = 'Delete';
  del.className = 'link danger';
  del.addEventListener('click', async () => {
    if (!user || !confirm(`Delete "${item.title}"? Anywhere you placed it, it will disappear.`)) return;
    del.disabled = true;
    try {
      await deleteItem(user, item.id);
      await refreshList();
    } catch (e) {
      alert(`Delete failed: ${(e as Error).message}`);
      del.disabled = false;
    }
  });
  li.append(img, title, meta, del);
  return li;
}

// ---------- Helpers ----------

function setMsg(target: HTMLElement, text: string, isError = false) {
  target.textContent = text;
  target.classList.toggle('error', isError);
}

const num = (input: HTMLInputElement) => Number(input.value) || 0;
const round = (n: number) => Math.round(n * 100) / 100;
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
