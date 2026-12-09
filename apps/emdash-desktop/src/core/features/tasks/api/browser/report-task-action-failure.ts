import { toast } from '@emdash/ui/react/primitives';
import { extractErrorMessage } from './utils';

/**
 * Rejection handler for fire-and-forget task actions (archive, restore, pin, link issue).
 * The task stores roll back their optimistic change and rethrow; this tells the user why.
 */
export function reportTaskActionFailure(title: string): (error: unknown) => void {
  return (error) => {
    toast.error(title, { description: extractErrorMessage(error) });
  };
}

/** Awaits a batch of task actions and raises one toast for however many of them failed. */
export async function reportTaskActionFailures(
  actions: Promise<unknown>[],
  title: (failedCount: number) => string
): Promise<void> {
  const results = await Promise.allSettled(actions);
  const failures = results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected'
  );
  const [firstFailure] = failures;
  if (!firstFailure) return;
  reportTaskActionFailure(title(failures.length))(firstFailure.reason);
}
