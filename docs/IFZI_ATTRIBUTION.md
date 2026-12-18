# IFZI acquisition attribution

This document describes the first-touch acquisition tracking layer for the IFZI Telegram Mini App.

## Status

- Database table: `public.ifzi_attribution_first_touch` created in Supabase project `ujaohrvinlqyicnkqjwi`.
- Row Level Security: enabled.
- Direct access for `anon` and `authenticated`: revoked.
- Existing `users`, balances, mining cycles, claims, and referral relationships: not modified.
- Runtime event capture and admin reporting: pending integration and verification. Do not treat this schema-only stage as live analytics.

## Intended flow

1. A visitor opens a tagged Telegram bot deep link, for example `https://t.me/ifzi_bot?start=src_ton_directory`.
2. The Telegram webhook validates the update secret and records the first source against the numeric Telegram ID. Existing first-touch data must never be overwritten by later visits.
3. When the verified Telegram identity opens the Mini App, the API records the app-open milestone.
4. When the user connects a TON wallet, the API links the attribution row to the existing IFZI user record. It must not create a second user or change balances.
5. The first successful mining start records the mining milestone.
6. Admin-only reporting aggregates visitors, Mini App opens, wallet connections, and mining starts by source and campaign.

## Source code convention

Use lowercase, URL-safe source codes of 2–64 characters. Suggested examples:

| Channel | Start payload |
| --- | --- |
| TON directory | `src_ton_directory` |
| Telegram community post | `src_tg_community` |
| Reddit | `src_reddit` |
| X post | `src_x` |
| GitHub listing | `src_github` |

Referral payloads such as `ref_<telegram_id>` must remain separate from acquisition source codes and must continue to use the existing referral logic.

## Data model

The first-touch row is keyed by Telegram numeric ID and stores the original source, optional campaign, raw start payload, first-seen timestamp, linked IFZI user ID, and milestone timestamps.

No wallet address, Telegram username, IP address, or browser fingerprint is needed for source attribution. Do not add invasive tracking.

## Required verification before enabling

- Confirm the Telegram webhook accepts a tagged `/start` payload.
- Confirm a referral payload still follows the existing referral path and is not counted as a marketing source.
- Confirm first-touch values are immutable after repeat visits.
- Confirm a linked existing user retains the same user ID, rewards, referrals, and mining history.
- Confirm only authenticated admin endpoints can read aggregate or row-level attribution data.
- Confirm the Mini App open, wallet connection, and mining-start milestones are each recorded once.
