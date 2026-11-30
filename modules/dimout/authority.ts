/**
 * Declared economic source authority and its fixed ordering.
 *
 * A source declares its own authority in configuration; its observations never
 * raise or lower it. Consumers select the highest-ranked available source for a
 * scope. This file owns only the authority vocabulary and the order; it does
 * not choose between conflicting facts, apply configured source precedence or
 * judge freshness.
 *
 * Dependency direction: root economic modules import this file. It imports
 * nothing.
 */

export type EconomicAuthority = "authoritative" | "declared" | "estimated";

/**
 * Authority order: `authoritative` outranks `declared`, which outranks
 * `estimated`. Consumers rely on the relative order, not on the numeric scale.
 */
export const AUTHORITY_RANK: Readonly<Record<EconomicAuthority, number>> = Object.freeze({
  authoritative: 3,
  declared: 2,
  estimated: 1,
});
