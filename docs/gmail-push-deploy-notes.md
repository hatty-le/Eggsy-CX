# gmail-push: what's live

`supabase/functions/gmail-push/` now matches the live function (Supabase v24, deployed 4 Dec 2026, verify_jwt off).

## Changes that were in GitHub but never deployed

These three commits changed gmail-push in the repo but never went live. Today's update replaces those files with the live version, so the changes below are no longer in the current files. They're still in git history if wanted:

- `1f23c88` Add an MMC inbox that pulls Murder Mystery Cases out of the other channels (gmail-push part only)
- `ff70457` Clear the MMC flag after a colleague or Marty forward
- `9728027` Draft a holding reply when a ticket is forwarded to a colleague

Note: since 4 Dec 2026, anything forwarded by email is non-customer email, and the database drops drafts on those threads, so the holding-reply change would need rethinking before it is used.

## Deploying

Deploy all five files together: index.ts, colleague-forward.ts, colleague-slack.ts, mail-rules.ts, format.ts.
