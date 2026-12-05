/**
 * Publication gate: a result revision is visible only if it is the exam's ACTIVE revision AND
 * its scheduled time has arrived. Both conditions are evaluated against the same clock reading.
 */
export function isPublished(input: { scheduledFor: Date; activeRevisionId: string | null; revisionId: string }, now: Date): boolean {
  return input.activeRevisionId === input.revisionId && now.getTime() >= input.scheduledFor.getTime();
}
