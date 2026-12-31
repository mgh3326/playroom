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
| `node bin/playroom.mjs rm ID` | Removes one folder. |
| `node bin/playroom.mjs prune [--dry-run]` | Removes the expired folders, and only those. |
| `node bin/playroom.mjs size` | How much of the bucket is in use. |

The id is the part of the address between `/p/` and the last `/`.

An upload that fails removes what it had sent. One that is killed half way (Ctrl-C, a closed laptop) leaves files that nobody can open; `list` shows it as `incomplete` and `rm` removes it.

## Limits

- A folder stays 1 to 60 days; 14 if you do not say.
- At most 2,000 files, 100 MB for one file, 300 MB for one folder. 1 MB is 1,000,000 bytes.
- At most 2 GB in the whole bucket. `put` refuses what would not fit and names folders to remove. Two uploads running at once are each checked on their own.
- Links, dot files (also `.DS_Store`) and names containing `..` are refused.
- Cloudflare's API allows about 1,200 requests in five minutes. A folder with very many files can have to wait, or fail and need another try.

What the worker answers:

- `/p/<id>/` gives `index.html`. Only files that were uploaded are served; anything else is the same `404`.
- After the end date: `410`.
- `GET` and `HEAD` only, with `Range` support. No cookies, no CORS, and search engines are told to stay away.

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

`deploy` prints the worker's address; that is `PLAYROOM_ORIGIN`. Keep the bucket private: do not turn on its public `r2.dev` address or give it a domain.

For the command, create an R2 API token with **Admin Read & Write** (the permission is called `Workers R2 Storage Write`) and use its token value. An "Object Read & Write" token does not work: those are for R2's S3 API only, and the command uses Cloudflare's REST API. Be aware of what you are creating: this token reaches every bucket in the account, and can create and delete buckets and change their settings. Guard it, and delete it when you stop using it.

After the first deploy, `put` a small folder and `rm` it, to see that the token can do both.

For another bucket name, change `bucket_name` in `wrangler.jsonc` and set `PLAYROOM_BUCKET` to the same value.

## Taking everything down

To close one folder, `rm ID`. To stop serving all of them at once, delete the worker:

```sh
env -u CLOUDFLARE_API_TOKEN npx wrangler delete
```

Then remove the data. Run `node bin/playroom.mjs list` and `rm` each folder, including the `incomplete` ones, until `size` shows nothing used; a bucket can only be deleted when empty:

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
