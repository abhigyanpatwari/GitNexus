/** Namespaced Laravel queue contract ID with JSON-tuple payload (case-sensitive). */
export function laravelQueueContractId(physicalBrokerId: string, queueName: string): string {
  return `laravel-queue::${JSON.stringify([physicalBrokerId, queueName])}`;
}
