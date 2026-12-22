# Weekly UX scan

Run every Monday after plugin/core/theme updates and maintenance:

```bash
node tools/ux-scan/scan.mjs
```

Needs Node 22+ and Google Chrome; nothing to install. It takes about 10 minutes and
opens `~/Desktop/mccollisters-ux-scans/<date-time>/report.html` when done
(screenshots are in `shots/` next to it).

What it does, as a logged-out first-time visitor (so it sees NitroPack's cached pages):

- Loads every URL in the Yoast sitemaps, plus a 404 probe, at desktop (1440px) and mobile (390px).
- Flags: HTTP errors, WordPress critical errors / PHP notices, missing header/footer/H1,
  sideways scrolling, broken images, failed requests, JavaScript errors, mixed content,
  layout shift and slow loads.
- Feature checks: homepage facility search (75019 → US suggestions, list not cut off),
  auto quote embeds respond, forms render, Locations store list is populated,
  header navigation is present.
- Checks every internal link it found for 4xx/5xx.
- Compares with the previous scan and marks anything that changed as **NEW**, plus
  pages whose height changed by more than 20% (look at the screenshot).

Options: `--base http://localhost:8080` (scan the local copy), `--only /,/locations/`
(just some paths), `--concurrency 3`, `--out <dir>`.

`tools/` is excluded from the Kinsta deploy.
