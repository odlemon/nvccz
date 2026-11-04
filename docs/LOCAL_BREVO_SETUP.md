# Local Brevo testing

The backend supports Brevo SMTP through the existing Events mailer. The approved
HTML templates and inline artwork use SMTP without a template migration.

Local settings live in the ignored backend `.env`. Development-server settings
are independent; this local setup does not switch the deployed mail provider.

## Required account setup

1. Create or sign in to a Brevo account at https://app.brevo.com/.
2. Open SMTP & API → SMTP. Copy the displayed **SMTP Login**, then generate an
   **SMTP key**. This is different from the account password and HTTP API key.
3. Add the login/key to the existing blank values in `.env`:

```dotenv
MAIL_PROVIDER=brevo
BREVO_SMTP_HOST=smtp-relay.brevo.com
BREVO_SMTP_PORT=587
BREVO_SMTP_USER=
BREVO_SMTP_KEY=
EMAIL_FROM_ADDRESS=events@matanho.com
```

4. In Brevo, verify that sender address and authenticate `matanho.com` using the
   exact domain-authentication records Brevo supplies. Preserve the domain's
   existing receiving-mail settings and DMARC record; do not add a second DMARC
   record. If another address is already verified, use it for the initial test.
5. Confirm that the account is permitted to send transactional email. Account
   verification/approval may be required by Brevo.
6. Restart the local API after editing `.env` (environment-file edits alone may
   not restart the watcher).

The Events sender display name stays **ZB Events Team**. Missing Brevo credentials
cause a clear error; the app does not fall back to paid ZeptoMail delivery.
Existing local mail controls permit the Events test messages and block unrelated
application notifications.

## Verify and send one announcement

Run from the backend repository:

```powershell
npx ts-node --transpile-only scripts/test-brevo-events.ts
npx ts-node --transpile-only scripts/test-brevo-events.ts --send --to nyashakarata1@gmail.com
```

The first command verifies SMTP authentication without sending email. The second
sends exactly one Save the Date announcement. SMTP acceptance does not confirm
inbox placement: check Gmail's message headers for SPF, DKIM and DMARC results,
and inspect both the inbox and spam folder.

Brevo's current free plan allows 300 email sends per day. Announcements,
invitations and retries each count toward that account allowance.

Official references:
- https://help.brevo.com/hc/en-us/articles/7924908994450-Send-transactional-emails-using-Brevo-SMTP
- https://help.brevo.com/hc/en-us/articles/7959631848850-Create-and-manage-your-SMTP-keys
- https://help.brevo.com/hc/en-us/articles/12163873383186-Authenticate-your-domain-with-Brevo-Brevo-code-DKIM-DMARC
