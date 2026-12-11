# Security

Please report a vulnerability privately through GitHub: **Security > Report a vulnerability** on
this repository. You will get a first answer within 72 hours on working days.

## How Tape protects you

- The helper only accepts messages from the Tape extension (native messaging `allowed_origins`).
- Updates are signed with an Ed25519 key kept offline. The helper checks the signature against
  the public key built into it, checks the version is newer, and only downloads from GitHub.
- Your cookies are read on your computer by yt-dlp and only sent to the site they belong to.

Update signing public key (base64, SPKI DER):

```
MCowBQYDK2VwAyEAlfjwQpYOTyk8rvvCnGg49J9U+w8bQR+nFO8LVZP14io=
```

## Audit

No third-party audit.
