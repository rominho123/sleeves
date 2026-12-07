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

## Save History, Crate and Playlists to the account

So that every device (Safari, the home-screen app, a computer) shows the same History, Crate and Playlists, the helper keeps them per Discogs account in a free Redis store:

1. In the Vercel project, open **Storage**, choose **Create Database** (or Browse Marketplace) > **Upstash for Redis**, pick the free plan and create it.
2. Connect it to this project (all environments). Vercel adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` by itself.
   A Redis Cloud store (or any Redis) works too: it adds `REDIS_URL`, which the helper also reads.
3. Redeploy the helper. Its home page then says "Account sync: on (store answers PONG)", or what's wrong with the store.

Without a store, Sleeves keeps working and saves everything on each device only.
