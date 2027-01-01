# Alahele live server

Reads TheBus's Web API and gives Alahele's own pages live arrivals, bus positions and canceled trips. It runs on Cloudflare as the Worker **alahele-live**, at https://live.alahele.app.

- `src/feed.js` – what to read, how often, and what the phones get.
- `src/notices.js` – TheBus's notices of detours, closed stops and routes that aren't running. It has no feed for them, so the six lists on www.thebus.org are read (since December 2026 most closures are on Updates/ServiceDisruption.asp, whole) every 10 minutes while someone has the app open. Only facts are passed on (stop, routes, dates) with a link, never TheBus's text. `/health` shows how many there are, how old they are and any error.
- `src/accuracy.js` – how close TheBus's live times were to when the bus really passed, from the buses' own positions. Only counts are kept, for 120 days, and nothing about riders. Read it at https://live.alahele.app/accuracy. It needs about two weeks of buses before it says anything useful.
- `src/study.js` – the hours it listens by itself for that, when nobody has the app open: about 20,000 calls a day. `SCORE` = `off` in Cloudflare (Settings › Variables) turns it off.
- `src/worker.js` – the web address, the lock (only Alahele's pages may read it) and the reading loop.
- `src/testers.js` – the optional testers' list. The form on https://alahele.app/testers sends sign-ups here. The list opens at https://live.alahele.app/testers with a password.
- `live-stops.json`, at the top of this repository – which stops to read at each time of day, made from the timetable. A running server also picks up the newest published copy by itself.
- `wrangler.toml` – the settings. A push to `main` that changes this folder or `live-stops.json` publishes it. This folder is not part of the website.

**The TheBus key is not in this repository.** It is a secret named `THEBUS_KEY` in Cloudflare: Workers › alahele-live › Settings › Variables and Secrets.

**The password for the testers' list isn't here either.** It is a secret named `TESTERS_KEY`, in the same place. Until it's set, sign-ups are kept but nobody can read them.

**Is it working?** Open https://live.alahele.app/health. `tools/outside/watch.py` looks at it, the site and TheBus's closures twice an hour (the Outside check in the Actions tab), and GitHub emails the owner when something is wrong.

Route and arrival data provided by permission of Oahu Transit Services, Inc.
