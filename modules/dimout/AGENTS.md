# Dimout ownership

Follow the root [agent guide](../../AGENTS.md) and [ADR 0031](../../docs/adr/0031-dimout-allowance-pressure.md).

- Keep rule validation and pure pressure projection here. Economics never imports Dimout.
- Use Economics for scope matching, source precedence, and allowance ratios. Do not create a new snapshot or admission rule.
- Return only configured alternatives from the supplied pool. Keep neutral and observe outcomes side-effect free.
- Keep grants, routing composition, admission, dispatch, and affinity promotion in their existing owners. Test host effects at the host boundary, not with a pure projection test alone.
