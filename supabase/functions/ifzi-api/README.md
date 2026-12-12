# IFZI Supabase Edge Function

This is the first server-side port of the existing IFZI Worker API. It keeps the existing
HTTP routes and wallet-session JWT format, while executing the existing parameterized SQL
against Supabase PostgreSQL through a small D1-compatibility adapter.

## Important deployment status

- The function source is prepared in this branch; it is not deployed yet.
- The website still points to the existing Cloudflare Worker.
- Keep Cloudflare running until the new function passes the endpoint and transaction tests.
- Do not place any secret in GitHub, the website, or browser JavaScript.

## Supabase runtime configuration

Supabase injects `SUPABASE_DB_URL` into Edge Functions. Set the following additional
function secrets in the Supabase Dashboard under Edge Functions -> Secrets:

Required for core wallet/mining/admin features:
- `JWT_SECRET`: new random secret, at least 32 characters.
- `ADMIN_SECRET`: separate new random secret, at least 32 characters.
- `TON_BOOST_RECEIVER`: TON address that receives the optional 0.05 TON boost payment.
- `PRESALE_TREASURY`: official TON treasury address for presale payments.

Recommended / feature-specific:
- `TELEGRAM_BOT_TOKEN`: needed to validate Telegram Mini App identity.
- `RESEND_API_KEY`, `PRESALE_NOTIFY_EMAIL`, `PRESALE_FROM_EMAIL`: email notifications.
- `SITE_ORIGIN`: defaults to https://fahwaofficial.github.io
- `SITE_DOMAIN`: defaults to fahwaofficial.github.io
- `JETTON_MASTER`: defaults to the IFZI master address.
- `JETTON_DECIMALS`: defaults to 9.
- `MINING_POOL_IFZI`: defaults to 8400000.
- `MIN_WITHDRAW_IFZI`: defaults to 10000.
- `TONAPI_BASE`: defaults to https://tonapi.io.
- `TON_BOOST_AMOUNT_NANO`: defaults to 50000000 (0.05 TON).
- `TON_BOOST_REWARD_IFZI`: defaults to 5000.
- `TASK_REWARD_IFZI`: defaults to 1000.
- `DAILY_CHECKIN_REWARD_IFZI`: defaults to 10.

Never share the values of `JWT_SECRET`, `ADMIN_SECRET`, Telegram token, Resend key, database
password, or any Supabase secret key in chat or commit them to Git.

## Compatibility note

The adapter translates D1 positional placeholders to PostgreSQL placeholders, SQLite integer
casts to BIGINT, and D1 batch `changes()` checks to the preceding PostgreSQL statement's
affected-row count. Each D1 batch is run in a PostgreSQL transaction. This needs live
integration testing before production cutover, especially mining claims, check-ins, boosts,
task approvals, and withdrawal refunds.
