# Allowance acquisition

Read the repository root `AGENTS.md` and this module's `README.md` before changing this module. Read the issue #498 owner lock and J498-01–07 acceptance table before changing acquisition behavior.

## Ownership

Pi owns sign-in, credential refresh, and account selection. The host adapter may resolve auth only through Pi's model-specific registry API. Never read auth files, refresh tokens, retain credentials, log credentials, or send auth to an endpoint outside its fixed provider origin.

Acquisition owns one bounded, read-only usage request and provider-specific decoding. Economics owns fact validation, continuity, publication, and retirement. Dimout owns pressure and preference. Host composition owns activation, authority checks, and lifecycle cancellation.

Use the existing Pi model registry. Admit only configured physical candidates whose provider, API, origin, and credentials agree. Reject custom/native provider overrides, missing keys, mixed credentials, unsupported scopes, and ambiguous bindings. Keep raw credentials in the request path only.

## Safety

Keep usage reads separate from inference requests. Never probe inference, change transport, forward inference headers, follow redirects, replay user work, or acquire data from inspect or preview. Keep startup and refresh asynchronous. Disabled, pinned, unconfigured, and unsupported states send no usage request.

Bound provider inventory, candidate count, response bytes, decoded windows, concurrent work, request time, retry spacing, and retained state at runtime. Check combined host and refresh cancellation before and after each native auth lookup. An uncancellable retired auth lookup keeps its capacity until it settles. Start no additional lookup after cancellation. Reject late results after cancellation, retirement, config replacement, or session replacement.

HTTP 401/403 retires affected runtime facts and watermarks before revoking their source handles. Preserve manual and unrelated-provider facts. A transient error does not renew evidence or erase still-fresh facts. Retry only on later eligible demand. Honor valid `Retry-After`; invalid values use bounded backoff.

Provider parsers accept only explicit fields, units, identities, and absolute future reset deadlines. Missing peers remain unknown. Conflicting, malformed, or unqualified windows do not publish. Do not infer limits, accounts, regions, or meter meaning from model names, provider IDs, token prefixes, or unverified claims.

## Qualification and release

Controlled fixtures prove implementation behavior, not provider authorization, meter semantics, or account authority. Preserve the accepted point-in-time Codex witness and the owner's Kimi live-qualification deferral linked in README.md. Kimi remains enabled and live-unverified. Account agreement during acquisition is not an atomic dispatch binding or proof of model consumption semantics. Keep all seven native journeys, current revision checks and required independent reviews as promotion gates. Do not repeat live requests or broaden provider claims without authorization.

Update provider tests, host integration tests, documentation, and the acceptance map when behavior changes. Run module tests, affected native tests, `npm run typecheck`, `npm run test:quick`, and the repository checks required by root guidance. Record exact commands, results, limitations, and remaining qualification risks.
