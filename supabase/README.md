# IFZI Supabase migration foundation

This branch prepares the Supabase PostgreSQL database schema for IFZI. It mirrors the
existing Cloudflare D1 schema and four migrations without changing the live Worker or website.

## Status
- [x] PostgreSQL schema for users, wallet challenges, mining cycles, balances, claims,
  withdrawals, pool accounting, tasks, streaks, TON boosts, presale and audit records.
- [x] Row Level Security enabled on every application table. No browser-facing policies.
- [ ] Apply migration in Supabase SQL Editor.
- [ ] Port and test the complete API in a Supabase Edge Function.
- [ ] Configure server-side secrets.
- [ ] Switch IFZI.html only after every endpoint passes tests.

## Apply the database migration
1. Open the Supabase project dashboard.
2. Select SQL Editor -> New query.
3. Open supabase/migrations/20261212000000_ifzi_schema.sql in this branch.
4. Copy the complete SQL into the editor and click Run.
5. Confirm success. Do not paste any service-role key into SQL or GitHub.

This migration is designed for the new, empty Supabase project. It does not touch Cloudflare D1.

## Security
The publishable key is intended for browser use, but it does not authorize privileged writes.
Never expose service_role, sb_secret_*, database passwords, JWT signing secrets, admin secrets,
or Telegram bot tokens in IFZI.html, GitHub commits, or chat messages.

The browser must never directly mutate balances, mining cycles, claims, pool state, or withdrawal
status. Those operations must be validated in server-side Edge Functions using server-only
credentials and atomic database transactions/RPCs.

## Existing production system
The current website still calls the Cloudflare Worker configured in IFZI.html. Keep that
endpoint active until the replacement API implements and passes tests for wallet connect,
mining start/status/claim, user profile, withdrawals, pool status, task submissions/check-ins,
boosts, presale and admin operations. Do not switch the frontend early.

## Supabase project
- Project ref: ujaohrvinlqyicnkqjwi
- Region: eu-west-1
- Project URL: https://ujaohrvinlqyicnkqjwi.supabase.co

The publishable key is intentionally not stored in this repository.
