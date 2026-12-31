# playroom

Opens a folder of static files (a web game, a review page) at a long random address for a limited time.

One Cloudflare Worker serves folders from one R2 bucket. There is no login: whoever has the address can open it until it expires. Nothing here is listed or searchable. Do not put anything in it that must stay secret.

This repository is public. It holds the tool only: no games, no pictures, no addresses, no account ids.

## What it is for

Handing someone a link to try a build or look at a page, and having that link stop working by itself. A folder needs an `index.html`; everything it loads must use relative paths. The `.br` and `.gz` files of a Unity web build are served with the headers the loader needs.

## Commands

Node 22 or newer. The command needs no installed packages.

```sh
export CLOUDFLARE_API_TOKEN=…
export CLOUDFLARE_ACCOUNT_ID=…
export PLAYROOM_ORIGIN=https://playroom.<your-subdomain>.workers.dev
```

The token is the R2 token described under Deploy. If your bucket is not called `playroom`, set `PLAYROOM_BUCKET` as well.

| Command | What it does |
|---|---|
| `node bin/playroom.mjs put DIR --title T [--days 14] [--dry-run]` | Uploads the folder. The last line printed is its address. `--dry-run` checks the folder and lists what would go up, without any setting or network. |
| `node bin/playroom.mjs list` | Every folder: id, `live`, `expired` or `incomplete`, end date, size, title. |
| `node bin/playroom.mjs extend ID --days N` | Adds N days to the end date (counted from now if it has already passed). The new end is at most 60 days from now. |
| `node bin/playroom.mjs rm ID` | Removes one folder, and its notes that are 30 days old or older. |
| `node bin/playroom.mjs prune [--dry-run]` | Removes the expired folders, and the notes, 30 days old or older, of folders that are gone. |
| `node bin/playroom.mjs size` | How much of the bucket is in use. |
| `node bin/playroom.mjs review SPEC.json -o DIR` | Builds a review page folder from a spec. No setting or network. |
| `node bin/playroom.mjs notes [ID] [--after CURSOR] [--json]` | Reads the notes, oldest first, of one page or of all. |

The id is the part of the address between `/p/` and the last `/`.

An upload that fails removes what it had sent. One that is killed half way (Ctrl-C, a closed laptop) leaves files that nobody can open; `list` shows it as `incomplete` and `rm` removes it.

## Review pages

A review page is made from pictures and films and is read on a phone: one item a screen, swipe up for the next. Under each item are three answers (good, fix, unsure) and “here”, which pins a spot on the picture, or a moment of the film, and takes a few words.

```sh
node bin/playroom.mjs review example/spec.json -o /tmp/example-review
node bin/playroom.mjs put /tmp/example-review --title "Example review"
```

`review` writes into a new or empty folder. `put` sees from the file `playroom-review.json` in it that the page takes notes; that file itself is not uploaded.

### The spec

A JSON file. File names are relative to it and stay inside its folder; links and dot files are refused.

```json
{
  "title": "Level 3, second pass",
  "language": "en",
  "task": 123,
  "items": [
    { "type": "pair", "question": "Is the new one better?", "before": "a.png", "after": "b.png" },
    { "type": "film", "question": "Does the jump feel right?", "file": "jump.mp4", "marks": [1.5, 4] },
    { "type": "turn", "question": "Fine from every side?", "frames": ["01.png", "…", "12.png"] },
    { "type": "still", "question": "Is the colour right?", "file": "c.png" },
    { "type": "link", "question": "How did it play?", "url": "https://example.com/" }
  ]
}
```

| Field | Rule |
|---|---|
| `title` | 1 to 100 letters. |
| `language` | `ko` or `en`: the words on the page. |
| `task` | Optional whole number above 0. It comes back with every note and is not shown on the page. |
| `items` | 1 to 100, shown in this order. |
| `question` | Every item has one, at most 60 letters. |
| `pair` | `before`, `after`. The divider follows the thumb; a double tap enlarges both alike. |
| `film` | `file` (`.mp4 .m4v .mov .webm`; H.264 MP4 plays everywhere), optional `marks`: up to 20 moments in seconds. It starts without sound. |
| `turn` | `frames`: 8 to 36 pictures round an object, in order. A drag turns it. |
| `still` | `file`. |
| `link` | `url`: `https://…`, or `/p/…` for another folder here. |

Pictures are `.png .jpg .jpeg .webp .gif .avif .svg`, sent as they are. A page loads only the items near the one on screen, but keep pictures small: at 4 Mbit/s, 400 kB takes most of a second. `node example/make.mjs` draws the example's pictures again (the film needs `ffmpeg`).

### Notes

**A note is not authenticated: anybody who has the page's address can write one**, and can write anything into it. Read notes as input from a stranger.

A note is shown as sent only once the server has it. Without a network it stays on the phone and goes out when the page is open and online again. The page has no way to edit or delete a note, and no page can read any.

**Sending**: `POST /p/<id>/notes`, only for a live page built by `review`, only from that page (`Origin` must be the worker's own), as `application/json`:

| Field | |
|---|---|
| `key` | 26 characters (`A–Z a–z 0–9 - _`) made by the page. It only marks repeats: the same key again stores nothing and gets the same answer. |
| `item` | The item's number on the page, from 1. |
| `where` | Optional: `{"x":0..1,"y":0..1}` on the picture, or `{"t":seconds}` in a film. |
| `text` | Optional, at most 500 letters. |
| `choice` | Optional: `good`, `fix` or `unsure`. |

A note needs `text` or `choice`. Other fields, and so a task or an id of the sender's own, are refused. The answer is `{"id":"…"}`: the server makes the id, and takes the task from the page's `meta.json`. On a `turn` item `where` has no field for the side, so the page starts the text with it: `#4 …`.

Refusals: `400` bad note, `403` another origin, `404` no such page or no notes there, `409` the page is full, `410` expired, `413` above 2 kB, `415` not JSON, `429` too many this hour and `503` busy (both with `Retry-After`).

**Reading**: `GET /notes?after=<cursor>` with `Authorization: Bearer <read key>`. It exists only when the worker has the secret `NOTES_READ_KEY`; without it the answer is `404`.

```json
{
  "notes": [
    { "id": "…", "task": 123, "page": "<id>", "item": 2, "where": { "t": 1.5 }, "text": "…", "choice": "fix", "at": "2026-01-01T00:00:00.000Z" }
  ],
  "next": "42"
}
```

`task`, `where`, `text` and `choice` are `null` when there is none. Notes come in the order they were stored, at most 100 an answer, strictly after the cursor. Pass `next` as the following `after`; without `after` it starts at the oldest note kept. An answer with no notes gives the same cursor back. A note never appears behind a cursor that was already handed out.

`node bin/playroom.mjs notes` reads the same notes through Cloudflare's storage API, with the token above and without the read key.

In the bucket the notes are under `notes/`, apart from the folders, so removing a folder keeps its younger notes. `rm` and `prune` remove older ones of pages that are gone; the newest entry keeps its place, emptied, to mark how far the numbering has come.

## Limits

- A folder stays 1 to 60 days; 14 if you do not say.
- At most 2,000 files, 100 MB for one file, 300 MB for one folder. 1 MB is 1,000,000 bytes.
- At most 2 GB in the whole bucket. `put` refuses what would not fit and names folders to remove. Two uploads running at once are each checked on their own.
- Links, dot files (also `.DS_Store`) and names containing `..` are refused.
- A note is at most 2 kB as sent, its text at most 500 letters. A page takes 200 notes in all and 60 an hour. 500 letters of emoji are above 2 kB.
- Cloudflare's API allows about 1,200 requests in five minutes. A folder with very many files can have to wait, or fail and need another try.

What the worker answers:

- `/p/<id>/` gives `index.html`. Only files that were uploaded are served; anything else is the same `404`.
- After the end date: `410`.
- `GET` and `HEAD`, with `Range` support, and the two note addresses above. No cookies, no CORS, and search engines are told to stay away.

A visitor's browser may keep a file for up to an hour, and never past the end date it was told. So after `rm`, or after a shortened date, a browser that already has a file can show it for the rest of that hour. A page that stores copies by itself (a service worker, Unity's data cache) is outside what the worker can take back.

All folders share one host name, so they also share the browser's storage for it. Upload only pages you trust.

## Deploy

Deploying needs Node 22.19 or newer, which Wrangler asks for.

Wrangler reads `CLOUDFLARE_API_TOKEN` too, and would use the command's R2 token in place of your own login. So every `wrangler` command that touches your account is run without it, with `env -u`:

```sh
npm ci
env -u CLOUDFLARE_API_TOKEN npx wrangler login
env -u CLOUDFLARE_API_TOKEN npx wrangler r2 bucket create playroom
env -u CLOUDFLARE_API_TOKEN npx wrangler deploy
```

To let something fetch notes over HTTP, give the worker a key of its own: a long random string used for nothing else. Wrangler asks for the value.

```sh
env -u CLOUDFLARE_API_TOKEN npx wrangler secret put NOTES_READ_KEY
```

`deploy` prints the worker's address; that is `PLAYROOM_ORIGIN`. Keep the bucket private: do not turn on its public `r2.dev` address or give it a domain.

For the command, create an R2 API token with **Admin Read & Write** (the permission is called `Workers R2 Storage Write`) and use its token value. An "Object Read & Write" token does not work: those are for R2's S3 API only, and the command uses Cloudflare's REST API. Be aware of what you are creating: this token reaches every bucket in the account, and can create and delete buckets and change their settings. Guard it, and delete it when you stop using it.

After the first deploy, `put` a small folder and `rm` it, to see that the token can do both.

For another bucket name, change `bucket_name` in `wrangler.jsonc` and set `PLAYROOM_BUCKET` to the same value.

## Taking everything down

To close one folder, `rm ID`. To stop serving all of them at once, delete the worker:

```sh
env -u CLOUDFLARE_API_TOKEN npx wrangler delete
```

Then remove the data. Run `node bin/playroom.mjs list` and `rm` each folder, including the `incomplete` ones. What `size` still shows after that are notes, under `notes/`: the command keeps the young ones, so delete them in the Cloudflare dashboard. A bucket can only be deleted when empty:

```sh
env -u CLOUDFLARE_API_TOKEN npx wrangler r2 bucket delete playroom
```

Finally, delete the API token.

## Working on it

```sh
node --test
npx wrangler deploy --dry-run
npx wrangler dev
```

These run the tests (no network, a fake bucket), build the worker without sending it, and serve it locally with local storage.
