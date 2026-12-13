# Fill one website login from Bitwarden

Use the official [Bitwarden Password Manager CLI](https://bitwarden.com/help/cli/) on a trusted laptop.
It can point to a self-hosted Vaultwarden server. The accounts manager needs no vault connection.
This is an owner-run helper for the [Website](site.md) kind. Apps cannot start it or choose an item.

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

The helper runs the command after `--` twice, with a request and then an encrypted reply on stdin.
The manager only accepts these operations from its authenticated local CLI. Never use a command supplied
by a web page or an agent. Disable shell tracing and keep the pipe private.

In **Accounts**, check the origin, account, item fingerprint and request code against the helper's output.
Choose **Fill once** and touch the laptop reader within 60 seconds. Deny unexpected requests.
Review and submit the form in the live view, handle any extra verification there, then close that tab.
The helper never presses submit. A site can see and act on a value as soon as it is filled.
An approval in chat records permission. Only the helper reports a confirmed fill.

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
signer fingerprint, document public key and expiry. Approval metadata is visible to chat and approval
subscribers. The helper encrypts just the username and password with a fresh AES-GCM key wrapped by
RSA-OAEP for that document, binding both operations to the request ID. The manager and extractor
relay ciphertext. The manager consumes its in-memory authorization on the first attempt. The extension
consumes the key before decryption and rechecks the form before assigning the password.

Trust the laptop, signer, manager host, installed code and destination site. The [CLI session](https://bitwarden.com/help/cli/#using-a-session-key)
can decrypt the vault. It goes to the local `bw` child and the helper locks the profile before forwarding
the encrypted login. A process with access to the laptop user's memory or environment could steal the session.
Keep agents out of that OS account. The site and its scripts receive the login, and existing app grants
to use the resulting signed-in session still apply. This approval grants no new browser or purchase permissions.
