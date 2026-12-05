# Sleeves sign-in helper

A free Cloudflare Worker that powers **Connect with Discogs**. Discogs sign-in (OAuth) needs a secret key that can't live in a public web page, so this small helper keeps it and signs Sleeves' requests to Discogs.

## Set up

1. On Discogs, go to Settings > Developers > Create an Application. Name it Sleeves.
2. On Cloudflare (free account), go to Workers & Pages > Create > Worker, name it `sleeves-auth`, deploy, then Edit code, paste `worker.js` and Deploy.
3. Back on Discogs, set the app's Callback URL to `https://sleeves-auth.<your-subdomain>.workers.dev/callback`.
4. On the Worker, open Settings > Variables and Secrets and add:
   - `DISCOGS_KEY`: the Consumer Key (Text)
   - `DISCOGS_SECRET`: the Consumer Secret (Secret)
   - `APP_URL`: `https://rominho123.github.io/sleeves/` (Text)
5. Put the Worker's address in `HELPER` near the top of `index.html`.
