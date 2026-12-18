# IFZI owner campaign invite system

## Access model

Campaign creation and reporting are restricted to the owner Telegram account `297930454` (`@fahwaam`) and the existing private admin secret. Campaign records and member-level reports are not exposed through public endpoints.

## Create and distribute links

Use the **Invite campaigns** section in `Admin.html`. Each campaign has a unique, globally constrained code and a link of the form:

`https://t.me/ifzi_bot?start=camp_<code>`

Use a separate code for each directory, Telegram channel, influencer, or ad placement. Pausing a code stops new campaign attribution but does not erase historical visits or existing members.

## What is measured

- Unique Telegram IDs that sent the bot a tagged `/start` command.
- Total tagged `/start` commands, including repeat starts.
- Users who later connected a wallet and were attributed to that campaign.
- Each attributed user's Telegram numeric ID, username (when available), display name, latest mining level, cumulative gross mining claims, current in-bot available balance, and direct invite count.
- A collapsible second-level list of users invited by each campaign member.

A Telegram link click without a bot `/start` event cannot be counted by this implementation. The unique-start metric is therefore not a raw click counter.

## Reward split

The owner share is configurable from 0% to 10%; the miner receives the remainder. The selected share is snapshotted when a mining cycle starts. Changing a campaign's share affects only cycles started after the change. Existing running cycles and already claimed rewards are not recalculated.

The existing referral split activation cutoff remains in force. Cycles started before that cutoff retain their original reward treatment. Ordinary non-campaign referrals retain the established 10% inviter share.

The campaign's owner is the existing IFZI account whose Telegram numeric ID is `297930454`. Campaign attribution only applies when the tagged bot start was recorded for the same Telegram ID, and it never overwrites an existing referral relationship.

## Safety and privacy

- Campaign tables have RLS enabled and direct `anon` / `authenticated` table access revoked.
- Management endpoints require the existing admin secret and verify that the configured owner account exists.
- Member details are available only in the private admin dashboard.
- No wallet addresses are included in campaign member reports.
- Pausing campaigns preserves history.
- The system does not change existing balances, referral relationships, or historical claims.

## Deployment checklist

1. Apply the two campaign migrations in timestamp order.
2. Deploy the updated `ifzi-api` Edge Function.
3. Publish the updated `IFZI.html` and `Admin.html`.
4. Create a test campaign with 0% owner share.
5. Send the test link from a separate Telegram account; verify one unique start and one wallet-connected conversion.
6. Start a test mining cycle and verify the snapshot share is 0% before claiming.
7. Test a second campaign at 10%, verify the miner/owner split, then test pause/resume.
8. Confirm an ordinary `ref_<telegram_id>` referral still follows the existing path.
