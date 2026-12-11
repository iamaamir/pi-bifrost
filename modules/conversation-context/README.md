# Conversation context

This host-neutral capability selects ordinary text from one prior settled
exchange in a host-supplied routing-time message array. It does not obtain
history from a host. It does not own user consent, settlement, session or
branch authority, cache eligibility, classifier instructions, credentials,
transport, routing or dispatch.

## Contract

`captureClassifierHistory(messages, current, settled)` accepts a structural
message array and exact object identities for the current user and previous
settled user/assistant. It returns a fresh `ClassifierHistory` or no history.
The host proves those identities and authorizes access before calling.

The algorithm examines at most 32 tail messages and 32 content blocks. It
accepts at most 16,000 UTF-16 source units and 6,000 UTF-8 JSON bytes for the
returned history, including escaping and structure. It rejects missing,
ambiguous, non-text or oversized evidence. Tool payloads and reasoning are
not returned. Recognizable credentials and fenced code are removed on a
best-effort basis; sensitive ordinary text can remain.

The module performs no I/O, retains no messages or history, and imports no
Pi or SDK package. The Pi adapter in
[modules/pi/classifier-context.ts](../pi/classifier-context.ts) owns acquisition
and lifecycle authority. The existing classifier and cache owners decide
whether and where a request is sent. This is not a public Router SDK API.

## Example

Given a host-authorized settled user message `{ role: "user", content: "Check the tests" }` and assistant message `{ role: "assistant", content: "Tests passed" }`, followed by a current user message, the function returns `{ user: "Check the tests", assistant: "Tests passed" }` when the supplied identities match. Missing proof returns `undefined`.

## Verify

```sh
node --test --experimental-strip-types modules/conversation-context/tests/*.test.ts
npm run test:quick
npm run test:integration
```

Native tests remain in the system integration suite. Existing shared
mutation discovery and fault controls apply; this extraction does not add a
scheduled mutation target.
