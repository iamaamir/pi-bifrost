# Conversation context instructions

Read the root [AGENTS.md](../../AGENTS.md), [module design guide](../../docs/module-design-guide.md)
and [README.md](README.md).

- Keep the capability host-neutral and effect-free. Accept structural host
  messages and exact identities; do not import Pi or adapters.
- Preserve the bounded tail, total content-block, source-unit and serialized
  UTF-8 limits. Reject unproved or oversized history; never scan a raw transcript.
- Never retain context or grant transport, lifecycle, cache or routing authority.
- Treat redaction as best effort, not a privacy guarantee.
- Keep direct tests in `tests/` at this module's first level. Native host,
  transport and package evidence belongs at its existing system boundary.
- Preserve fault-sensitive assertions and shared test discovery. Do not add
  a scheduled mutation target without authorization.
