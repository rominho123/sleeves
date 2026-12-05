# Sleeves sign-in helper

A free Vercel Function that powers **Connect with Discogs**. Discogs sign-in (OAuth) needs a secret key that can't live in a public web page, so this small helper keeps it and signs Sleeves' requests to Discogs.

It used to run on Cloudflare Workers, but Discogs answers 429 (too many requests) to Workers' shared IP addresses.

## Set up

1. On vercel.com (free Hobby plan), sign in with GitHub and choose Add New > Project, then import `rominho123/sleeves`.
2. Before deploying, set Root Directory to `helper`, and under Environment Variables add:
   - `DISCOGS_KEY`: the Consumer Key from discogs.com/settings/developers
   - `DISCOGS_SECRET`: the Consumer Secret
   - `APP_URL`: `https://rominho123.github.io/sleeves/`
3. Deploy, then set the Discogs app's Callback URL to `https://<your-project>.vercel.app/callback`.
4. Put the helper's address in `HELPER` near the top of `index.html`.
