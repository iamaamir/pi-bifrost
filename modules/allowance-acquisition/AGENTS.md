# Allowance acquisition

Read the root AGENTS.md and local README.md. Own only provider acquisition and qualification. Do not import root configuration, routing, Dimout or UI, acquire credentials, perform extra requests, store economic snapshots or grant routing authority. Reuse Economics' reported-fact contracts. Keep host-neutral protocol facts in `protocols/` and Pi qualification and lifecycle in `pi/`. Protocols may import only other pure protocols and the existing type-only reported-fact contract. Do not treat one producer's proof as another's. Validate external data; contain internal acquisition faults at the host boundary. Do not duplicate Economics validation. Keep collection bounded and synchronous; failures remain unavailable. Wire new qualified implementations explicitly. Do not expose a public adapter API.

Verify local module tests and the actual affected native host integration.
