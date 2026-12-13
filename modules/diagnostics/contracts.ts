// Disposable verification-policy qualification control.
/** Structural evidence shared by domain owners and consumers. */
export type Fact = string | number | boolean;
export const statuses = ["available", "partial", "unavailable", "unknown", "disabled", "truncated"] as const;
export type Evidence = {
  readonly source: string;
  readonly status: typeof statuses[number];
  readonly reason?: string;
  /** Time of a known source observation, not the report read time. */
  readonly sourceObservedAt?: number;
  readonly facts?: Readonly<Record<string, Fact>>;
};
