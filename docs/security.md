# Security and privacy

[日本語](ja/security.md)

## Browser data and consent

The HTTP sender uses `credentials: "omit"` and `referrerPolicy: "no-referrer"` and rejects redirects. Relative collection paths resolve against the page origin. Collection requires HTTPS. Anonymous same-origin loopback is available for local development. Browsers may still send an Origin header, and the infrastructure can see connection information such as IP addresses. [Fetch Standard](https://fetch.spec.whatwg.org/)

The collector starts with collection disabled. The host supplies the consent state. Liatris sets no cookies. Use the in-memory session store for tab-only tracking. IndexedDB shares an opaque, scoped session ID among same-origin tabs and across reloads. The ID rotates on the next eligible activity after session expiry. Expiry alone does not schedule background deletion. A scoped session ID and search metadata can still be linkable data. [W3C Privacy Principles](https://www.w3.org/TR/privacy-principles/)

Completed withdrawal clears the shared session and unsent events for the collection scope. The durable queue keeps a generation ID, a lineage ID and a revision in IndexedDB for that origin, tenant and application. These values distinguish current grants from delayed withdrawal notices. The lineage ID can link grants in the same scope within that browser across sessions and withdrawals. The SDK sends the values only between browser tabs when coordinating withdrawal and omits them from collection records. They have no automatic expiry and persist until the site's IndexedDB data is cleared. If deletion is interrupted, the queue also keeps a cleanup marker and the withdrawn generation until cleanup completes. [Durable delivery](delivery.md)

Keep query text disabled unless there is a specific approved purpose. Use a declared event with an opaque query ID and count metadata for search measurements that do not need text. Keep form values, account and device IDs, full URLs, and credentials out of custom fields. Apply server-side data validation and minimization even when the host already does it. Configure separate retention periods for raw events, security logs, and aggregates. Review deletion across sinks, backups and queued data. The browser test receiver prints only accepted record categories. [OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)

## Authenticate each intake

Prefer a first-party collection endpoint. For authenticated delivery the host provides a short-lived, write-only bearer credential at send time. Keep it in memory. Configure the verifier to trust a specific issuer or credential store. The verifier must authenticate the token before returning claims. For a signed token, use an established JOSE library, restrict algorithms and trusted keys, and handle key rotation and claim validation. An opaque token can be verified against a trusted credential store. [RFC 6750](https://www.rfc-editor.org/rfc/rfc6750.html) · [RFC 8725](https://www.rfc-editor.org/rfc/rfc8725.html) · [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html)

The receiver checks audience, expiration, `liatris:write`, tenant and application before reading and validating the bounded body. The host routes requests to the receiver configured for that collection scope. The receiver checks the submitted profile hash against its configured hash. Apply CORS and Origin checks at the gateway or in the host HTTP server, alongside bearer authentication. An anonymous token issuance endpoint also needs quotas and abuse controls. Keep sensitive conversions such as completed purchases backed by trusted server events. [OWASP API Security Top 10](https://api-security.owasp.org/editions/2023/en/0x11-t10/)

For an external endpoint, allow only the exact approved origins in CORS and `connect-src`. Handle the `OPTIONS` preflight and allow the `Authorization` and `Content-Type` request headers. Expose `Retry-After` when you use it to signal a retry delay. Keep long-lived secrets, signing keys, and downstream credentials on the server. Restrict the forwarding identity to writing to the selected destination. [Content Security Policy](https://www.w3.org/TR/CSP3/)

## Production readiness

The reference receiver accepts uncompressed JSON up to 32 KiB per record and 32 records or 128 KiB per batch, whichever limit is reached first. The body read defaults to a 10-second deadline following authorization. The reference SQLite sink commits before acknowledgement and deduplicates by scope and event ID. The browser test server applies security headers and socket restrictions to its local page. Before external deployment, establish header and total timeouts, authorization capacity and deadlines, pre-auth and per-tenant quotas, replay and idempotency controls, durable acknowledgements, and audit-log redaction at the gateway and sinks.

Verify that revocation aborts active requests and prevents queued sends, including across tabs. Test that the credential used for a retry matches the same tenant and application. Validate retention and deletion against the actual storage setup. Verify release checksums and dependency and runtime security updates. The [roadmap](roadmap.md) tracks these release conditions. [NIST Secure Software Development Framework](https://csrc.nist.gov/pubs/sp/800/218/final)
