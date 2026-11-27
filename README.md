# stilAR Uploads

The companion website where stilAR users add their own 3D models (`.glb`, animations included)
and videos (`.mp4`). Saved items show up in that user's object palette on the Quest.

- **Site** (`index.html`, `src/`): Vite + TypeScript, hosted on Firebase Hosting. Signs in with
  the same accounts as the headset (username `colt` = Firebase user `colt@sunar.local`).
- **Upload Worker** (`worker/`): a Cloudflare Worker that checks the caller's Firebase sign-in
  token and stores files in the R2 bucket `stilar-user-content` under `user-content/{uid}/{itemId}/`.
  That bucket is separate from the Addressables one, so a Unity content publish never touches user files.
- **Metadata**: one Firestore document per item in `userContent/{itemId}`.
- **Rules**: `firestore.rules` is the full rule set for the whole Firebase project, Quest app
  included. A copy lives in the Unity repo (`StyleARDemo/firestore.rules`). Deploying either one
  replaces everything, so keep the two files identical.

## Limits

| Type  | Formats | Max size |
|-------|---------|----------|
| Model | `.glb`  | 50 MB    |
| Video | `.mp4` (H.264) | 100 MB |
| Thumbnail (made by the site) | `.png` | 1 MB |

The Worker checks each file's first bytes as well as its size, so a renamed file is refused.

## Run it locally

Two terminals:

```powershell
cd worker; npm install; npm run dev
```

```powershell
npm install; npm run dev
```

Then open http://localhost:5173. `.env.local` (copy it from `.env.example`) holds the Firebase
config. Locally the Worker keeps files on disk in `worker/.wrangler/`, not in the real bucket, but
sign-in and Firestore are the real project.

## Deploy rules (needed before the first save)

```powershell
npx firebase-tools login
```

```powershell
npx firebase-tools deploy --only firestore:rules
```

## Go live (later)

1. `cd worker`, then `npx wrangler login`, then `npx wrangler r2 bucket create stilar-user-content`.
2. In the Cloudflare dashboard, enable the bucket's **Public Development URL** (or attach a domain).
3. `npx wrangler deploy` (prints the Worker's `https://stilar-upload.<you>.workers.dev` URL).
4. Put that URL in `VITE_UPLOAD_URL` and the bucket URL in `VITE_FILES_BASE_URL` (`.env.local`).
5. `npm run build`, then `npx firebase-tools deploy --only hosting`. The site is then at
   https://stylear-c025e.web.app.

## Document fields (`userContent/{itemId}`)

The Quest loader reads these names; the rules reject any other field.

| Field | Type | Notes |
|-------|------|-------|
| `ownerUid` | string | Firebase uid; must match the caller |
| `ownerName` | string | username; must match the caller's account |
| `title` | string | 1–60 chars |
| `kind` | `"model"` \| `"video"` | |
| `fileKey` | string | `user-content/{uid}/{itemId}/model.glb` or `video.mp4` |
| `thumbKey` | string? | `…/thumb.png` |
| `sizeBytes` | int | |
| `heightMeters` | number | model: bounds height when placed; video: screen height |
| `rotX`, `rotY`, `rotZ` | number? | Euler degrees, models only |
| `aspect` | number? | video width / height |
| `animations` | string[]? | clip names in the GLB |
| `public` | bool | true = in every user's palette; false = owner's palette only |
| `createdAt` | timestamp | server time |

Files are addressed by key, never by a stored URL: each client adds its own base URL, so a
document cannot point the headset at an arbitrary site.

Everyone can read the documents (Live view shows placed items to viewers who are not signed in).
Only the owner can create, change or delete one, and the owner, file location and creation time
cannot change after creation.
