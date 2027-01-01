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

Pictures are `.png .jpg .jpeg .webp .gif .avif`, sent as they are. A page loads only the items near the one on screen, but keep pictures small: at 4 Mbit/s, 400 kB takes most of a second. `node example/make.mjs` draws the example's pictures again (the film needs `ffmpeg`).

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

## Play mode for step-by-step play

For a folder whose page is a game, `/p/<id>/~play/` adds an ordinary web panel
outside the game picture. The panel loads `/p/<id>/~step/` in a frame: that is the
folder's `index.html` with a `<base href="/p/<id>/">` and one script before every
other script, so relative files still load from the folder root; an existing first
`<base href>` is resolved against the ordinary folder URL and preserved instead,
and `/p/<id>/~step/<path>` aliases `/p/<id>/<path>` for code that resolves files
against `location.href`. Both addresses obey the folder's expiry and refusals, and
nothing is written to the bucket.
Uploading a folder with a top-level `~play` or `~step` is refused. The ordinary
`/p/<id>/` address answers exactly as it did before.

### Clock and input

While **게임을 불러오는 중** shows elapsed seconds, the clock runs in real time
and checks the largest visible canvas up to four times a second for a picture
with more than one colour. The first such picture starts the `readyAfterMs`
countdown (default 3000 ms), and early actions wait for the clock to stop
when it expires, 60 seconds after load if the canvas stays flat, or immediately
when you press **멈추고 시작**.
After that, time moves only in steps of 1/60 second. In each step the timers due at
that time run first, then the frame; `requestAnimationFrame` timestamps,
`performance.now`, `Date.now()` and `new Date()` all use the same game clock.
Network and decoding promises keep running normally. Sound is muted in this mode.

Actions are sent from one text box (Enter or **보내기**) or from the action
buttons. Korean and English action words are accepted, with `초` or `s` for
seconds and `도` or `deg` for degrees:

| Action | Meaning |
|---|---|
| `누르기 X,Y 0.3초` / `press X,Y 0.3s` | touch and hold at picture pixel `X,Y` for 0.3 seconds |
| `끌기 X,Y에서 X,Y 0.5초` / `drag X,Y to X,Y 0.5s` | touch and drag along the straight line for 0.5 seconds |
| `키 W 0.5초` / `key W 0.5s` | hold a key for 0.5 seconds |
| `기다리기 1초` / `wait 1s` | let 1 second pass with no input |
| `<hold name> 0.5초` | hold that named control for 0.5 seconds |
| `<wheel name> 왼쪽 90도` / `<wheel name> right 90deg` | drag a finger along the wheel's arc; it stays down |
| `<release name>` | lift the wheel finger (default `<name> 놓기`) |

`X,Y` are pixels of the picture shown, measured from its top-left corner. Join
actions with ` + ` to make separate fingers act together, for example
`가속 0.5초 + 핸들 왼쪽 90도`. An action can have up to five
parts. Each part can request up to 10 seconds, rounded to the nearest 1/60-second
step with a minimum of one step.

A press, drag, named hold or key stays down for the requested steps. One more
step draws its release. For example, `key W 0.5s` takes 30 steps down and one
step up, or 0.517 seconds in all. A wait or wheel turn takes just its requested
steps. A turn defaults to 0.5 seconds and leaves the finger down until a wheel
release, which takes one step. Parts joined with ` + ` start together, so the
longest part, including its release if needed, sets the action's duration.

The panel refuses the whole action before sending input or advancing time if
a word is unknown, a limit is exceeded, or a coordinate falls outside the picture.
That includes the starting point and every step of a wheel turn. An action can
use each key or wheel only once. For example, `W` and `w` name the same key,
and a wheel turn and its release must be sent as separate actions.

The actions become ordinary pointer, touch, mouse and key events on the game
canvas, spread over the steps. No game function is called and no game state is
read. Each step runs all frame callbacks and captures the full-size PNG in
one browser task, letting promises finish between callbacks and before capture.
Before and after pictures that are equal are shown with **화면이 그대로예요**.

### `playroom-play.json`

An optional JSON file in the folder names the controls and tunes the ready
moment. `put` checks it before uploading anything and refuses a broken file; the
file is served with the folder like any other static file. Unknown fields and
wrong types are refused.

```json
{
  "readyAfterMs": 3000,
  "size": "390x844",
  "controls": {
    "가속": { "hold": { "x": 0.75, "y": 0.75 } },
    "핸들": {
      "wheel": { "centre": { "x": 0.25, "y": 0.75 }, "radius": 0.15, "startAngle": 0 },
      "release": "핸들 놓기"
    }
  }
}
```

- `readyAfterMs`: optional whole number of milliseconds from 0 to 60000; default 3000.
- `size`: optional starting viewport, `"390x844"` (default) or `"844x390"`.
- `controls`: optional object. Each control name is a word or phrase used in actions.
  - `hold`: `{ "x": 0..1, "y": 0..1 }`, a point as fractions of the canvas's shown width and height.
  - `wheel`: `centre` (`{ "x": 0..1, "y": 0..1 }` fractions of the canvas), `radius` (fraction of the canvas's shorter side, above 0 and at most 1), and `startAngle` (degrees, increasing clockwise from the right on screen). `left`/`왼쪽` decreases the angle and `right`/`오른쪽` increases it. The finger goes down at the start angle, follows the arc over the steps and stays down until its release word is sent; after a release, the next turn starts at `startAngle` again.
  - `release`: optional word or phrase for a wheel; default `<control name> 놓기`. A release must not collide with a built-in action or another control name.
- Colour/centre keyword aliases accepted for compatibility: `center` for `centre`, and `start`/`start_angle` for `startAngle`.

### Panel, records and saves

Set `"size": "844x390"` in `playroom-play.json` for landscape or use the default
`"390x844"` for portrait. `put` rejects other sizes. The iframe starts at the
selected size and grows to fit larger canvases. Either size button restarts the
game at that size, just like **처음부터**. The 390 px panel sits beside the game
when there is room and below it otherwise. The panel shows a
status line (`멈춤 · 게임 시간 12.5초 · 동작 14번`), action buttons, the text box,
the before and after pictures stacked to fit the panel in either orientation
with original pixel coordinates along all four edges, the visible page text plus an
optional `window.playroomWords()` return, then the action history newest first
with a one-line memo for every action. Every control is an ordinary button, text
input or text with an accessible name. The panel page also answers
`window.playroomPlay.send("가속 0.5초")` with a promise of the same line of record.

**기록 받기** downloads one self-contained HTML file with the pictures inside,
limited to 20 MB; if it would be larger, older pictures are shrunk first. If the
record still exceeds the limit, the panel shows an error and cancels the download.
**글 기록 받기** downloads a text file with one line per action: number, words
sent, game seconds, wall seconds, visible text, changed or not, memo. Game
seconds is the stepped game time at the end of the action; wall seconds is the
real time since the page started loading. Both start with the title, folder
date, folder size, browser, and the sentence that this play stood still between
actions. **처음부터** keeps the finished record for download and reloads the
game with a new record.

In step mode the frame's `localStorage` and `sessionStorage` keys and IndexedDB
database names are prefixed with `~step:`, so they do not mix with a person's
normal play on the same host. The game still sees its own unprefixed names.
A store that cannot be separated is a browser store outside these APIs: cookies,
Cache Storage and service workers, Origin Private File System (OPFS), and any
WebSQL or other storage the page may use remain shared with normal pages on the
same host.

If `webglcontextlost` fires, or a canvas that once showed a picture becomes one
flat colour, the status says **화면이 사라짐**, actions stop, and the record keeps
the action number and the wall time since loading. When WebGL is unavailable at
the start, the panel shows a plain message instead of an empty game.

### What play mode cannot tell

The record never reads game state and never shows distances, angles, positions or
answers of its own; it reports only what was sent, the clocks, the visible text,
whether the picture changed, and the memo. It cannot tell difficulty, feel, or
whether the player hurried. Hidden page text is not visible text, and text drawn
inside the canvas is only recorded if `window.playroomWords()` returns it. A
canvas made unreadable by cross-origin pictures cannot be captured as a PNG. It
does not replay or edit earlier actions, does not run the game on the server,
and cannot tell you what a game does with its sound because sound is muted in
this mode.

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
