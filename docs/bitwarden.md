# Fill one website login from Bitwarden

Use the official [Bitwarden Password Manager CLI](https://bitwarden.com/help/cli/) on a trusted laptop.
It can point to a self-hosted Vaultwarden server. The accounts manager needs no vault connection.
This is an owner-run helper for the [Website](site.md) kind. You can fill manually or let one app
request a fill. Only you can start the helper, choose an item and approve the destination.

## Set up once

1. Pair a laptop in **Approvers** and test the fingerprint reader in the **Accounts** chat. Compare the
   approval key fingerprint from the laptop signer's status with the `approval` field of
   `bun packages/manager/src/cli.ts desk status` on the manager. Pin that value as `APPROVAL_FP` on the laptop.
2. Install Bun and the official `bw` on the laptop. Use a dedicated CLI profile in a private OS account.
   For a fresh profile, `bw config server https://vault.example.com` selects a self-hosted server.
   Check the server with `bw status`, sign in interactively with `bw login`, then run `bw lock`.
   Keep `BW_SESSION` unset. If using `BITWARDENCLI_APPDATA_DIR`, set it for every invocation.
3. From a trusted checkout of the same release, build a single laptop file with
   `bun build scripts/bitwarden-login.ts --target=bun --outfile bitwarden-login.mjs`.
   Keep it outside the repository. Check that the laptop can run the manager's CLI over authenticated SSH
   without a password prompt. Verify the host key beforehand.

## Fill once

Open the website account's live view, check its address and click into the username field.
Choose the Bitwarden login yourself. Set `ACCOUNT` to the website account ID, `ORIGIN` to its exact
canonical HTTPS origin (including a non-default port, with no path or trailing slash), and `ITEM_ID`
to the selected item's UUID. Use the laptop's private terminal. Substitute the SSH host and release directory.

```sh
bw unlock --raw | bun bitwarden-login.mjs "$ACCOUNT" "$ORIGIN" "$ITEM_ID" "$APPROVAL_FP" -- \
  ssh -T -o BatchMode=yes manager 'cd accounts && bun packages/manager/src/cli.ts bitwarden'
```

The helper runs the command after `--` with a request and then an encrypted reply on stdin.
The manager only accepts these operations from its authenticated local CLI. Never use a command supplied
by a web page or an agent. Disable shell tracing and keep the pipe private.

In **Accounts**, check the origin, account, item fingerprint and request code against the helper's output.
Choose **Fill once** and touch the laptop reader within 60 seconds. Deny unexpected requests.
Review and submit the form in the live view, handle any extra verification there, then close that tab.
The helper never presses submit. A site can see and act on a value as soon as it is filled.
An approval in chat records permission. A confirmed fill requires a separate response from the document.

## Let an app request a fill

Use `bun packages/manager/src/cli.ts apps` on the manager to check the app ID and its grants.
Pin the ID as `APP_ID` on the laptop. The app needs a standing `browser` write or manage grant on
the Website account. Dry runs and temporary leases cannot authorize a fill. Use a dedicated app.
Apps with `accounts` manage access for Website accounts have direct control of the live view
and cannot request fills. Only grant that separate permission to apps you trust with the live view.

For a single request, use the same private laptop terminal and settings as above.

```sh
bw unlock --raw | bun bitwarden-login.mjs "$ACCOUNT" "$ORIGIN" "$ITEM_ID" "$APPROVAL_FP" \
  --for-app "$APP_ID" -- ssh -T -o BatchMode=yes manager 'cd accounts && bun packages/manager/src/cli.ts bitwarden'
```

The laptop holds the fresh session for up to five minutes waiting for one request. The app opens
the sign-in page through `browser.open`, focuses the username field and calls `browser.fillLogin`
with just the active tab ID. For example, the registered browser CLI can run
`bun scripts/browse.ts fill-login --account "$ACCOUNT" --tab "$TAB_ID"`.
Check the app ID and tab as well as the site, account, item and request in **Accounts**.
Each fill needs its own fingerprint approval within 60 seconds. The app receives only
`{ "filled": true }` on success. Submit in the live view and close the tab yourself.

### Keep a listener ready with the vault locked

If you already have a trusted local program that can issue a fresh CLI session, the laptop can
wait for successive requests. Set `SESSION_PROGRAM` to its absolute path. The program runs with
no arguments or stdin, only after the laptop has verified the signed approval. It must return
just the fresh `bw unlock --raw` session on stdout for the same private profile within 30 seconds
and before the approval expires. It may prompt locally. Protect it and the helper from modification
by apps or agents. Never store a master password or reusable session in a script or service file.

```sh
bun bitwarden-login.mjs "$ACCOUNT" "$ORIGIN" "$ITEM_ID" "$APPROVAL_FP" \
  --serve "$APP_ID" "$SESSION_PROGRAM" -- ssh -T -o BatchMode=yes manager 'cd accounts && bun packages/manager/src/cli.ts bitwarden'
```

The listener renews its wait every five minutes and after each confirmed fill, with a new request
ID. It exits on refusal, failed verification, a failed lock or a transport error. Stop it to withdraw
availability. The manager holds one listener per account in memory. It never queues requests for
an absent helper. A failed or expired attempt needs a fresh request and approval.

## What can fail

- The top-level page must be active, focused and fully loaded. Use a single visible username or email
  and one empty password field in one POST form that submits to the same origin. Cross-origin submissions, frames,
  ambiguous fields, password changes and detected checkpoints are refused. Use the live view for other forms.
- The helper reads one item by UUID, after checking the signature itself. It requires a matching stored
  HTTPS origin and refuses trash, reprompts and hidden passwords. Only ordinary default, domain and host URI
  entries qualify. The helper always checks the exact origin, even for a domain entry. Explicit prefix,
  regex, exact-path and never-match entries cannot authorize a fill.
- Reloads, field replacement, changes of URL or submission target, expiry, and loss of the matching key
  can invalidate a request. An existing username must match. Check the live view before starting over.
  Browser operations from apps pause during the request. An unused request times out within a minute.
  After a fill attempt, close the tab to resume them. If the helper exits unexpectedly, run `bw lock`.

## Trust boundaries

The laptop creates a random request ID. The extension makes a non-exportable private key inside the
document's isolated world. The signed statement binds the request, account, tab, origin, item digest,
signer fingerprint, document public key, expiry and requesting app ID when present. Approval metadata is visible to chat and approval
subscribers. The helper encrypts just the username and password with a fresh AES-GCM key wrapped by
RSA-OAEP for that document, binding both operations to the request ID. The manager and extractor
relay ciphertext. The manager consumes its in-memory authorization on the first attempt. The extension
consumes the key before decryption and rechecks the form before assigning the password.

Trust the laptop, signer, manager host, installed code and destination site. The [CLI session](https://bitwarden.com/help/cli/#using-a-session-key)
can decrypt the vault. It goes to the local `bw` child and the helper locks the profile before forwarding
the encrypted login. A process with access to the laptop user's memory or environment could steal the session.
Keep agents out of that OS account. The site and its scripts receive the login, and existing app grants
to use the resulting signed-in session still apply. This approval grants no new browser or purchase permissions.
