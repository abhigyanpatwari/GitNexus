/** The effective, JSON-safe dispatch limit. Unset or invalid means unlimited. */
export function propertyDispatchBudget(): number | null {
  const value = Number(process.env.GITNEXUS_MAX_PROPERTY_DISPATCH_EDGES_PER_KEY);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Pre-budget metadata has the same meaning as an explicit unlimited setting. */
export function propertyDispatchBudgetMismatch(recorded: unknown): boolean {
  return (recorded ?? null) !== propertyDispatchBudget();
}
