# Bound & Shelved

A reading tracker that runs in the browser on a phone or computer. It's hosted on GitHub Pages, and the data lives in a private Google Sheet behind a Google Apps Script web app.

- `index.html`, `app.css`, `app.js`: the app. There's no build step: edit the files and push.
- `manifest.webmanifest`, `icons/`: let it be added to a phone's home screen as an app.
- `backend/Code.gs`: the Apps Script API (paste it into the Sheet's Apps Script project). `backend/Migrate.gs` holds the one-time data clean-up.

## Privacy

This repo is public, so it never contains the reading data, the Sheet's ID or the secret key. Each device is connected once with a setup link:

```
https://<user>.github.io/bound-and-shelved/#api=<Apps Script exec URL>&key=<secret key>
```

The page saves both values on that device (localStorage) and removes them from the address bar. Everything after `#` stays in the browser and is never sent to GitHub.

## How saving works

The last copy of the data is kept on the device, so the bookcase opens instantly, and the page refreshes it from the Sheet in the background. Every change shows on screen right away and goes into a queue on the device. The queue is sent to the Sheet in the background and retried until it saves, so a change made offline is kept. The "Saved / Saving… / Not saved yet" label next to the tabs shows where the queue stands.

## Reading status

A book with no reads is a future read. A read with status `READING` is in process. Only reads that are finished count toward totals and goals.

## Covers

When a book is added, or its cover is changed, the page sends that book's title and author to Apple's search (`itunes.apple.com`) and Open Library to look for covers. Neither needs a key. The chosen picture's link is saved in the Sheet's `cover_url` column. A picture link or an Amazon print-edition page link can be pasted instead, or a snipped picture or photo. Those are shrunk in the browser and saved as text in `cover_url`, about 24,000 characters at most in normal cases.

## Updating the app

After changing any file, bump the `?v=` number on `app.css` and `app.js` in `index.html` so phones pick up the new version.
