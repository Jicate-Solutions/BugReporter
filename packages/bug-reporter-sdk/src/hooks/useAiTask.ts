import { useCallback, useEffect, useRef, useState } from 'react';
import {
  runAiTask,
  type AiTaskError,
  type AiTaskOutcome,
  type AiTaskStatus,
} from '../api/ai';
import { useBugReporter } from './useBugReporter';

export interface UseAiTaskOptions {
  /** Stop waiting after this long. Default 180000 (3 minutes). */
  timeoutMs?: number;
  /** First wait between polls. Default 2500. */
  pollMs?: number;
}

export interface UseAiTaskResult<TResult = unknown> {
  /** Enqueue `task` and wait for it. Resolves with the settled outcome. */
  run: (
    task: string,
    payload?: Record<string, unknown>,
    options?: { dedupe_key?: string }
  ) => Promise<AiTaskOutcome<TResult>>;
  /** `idle` before the first run, `running` while waiting, then how it settled. */
  status: 'idle' | 'running' | AiTaskStatus;
  result: TResult | null;
  error: AiTaskError | null;
  loading: boolean;
  job_id: string | null;
}

/**
 * Run approved AI tasks from a component, using the apiKey and apiUrl already
 * given to BugReporterProvider. Works even when the provider's widget is
 * switched off (`enabled={false}`); only the key and URL are needed.
 *
 * Only for apps the platform does not ask a server key of; any other app gets
 * `rejected` with `SERVER_KEY_REQUIRED` (see the README).
 *
 * If `run` is called again before the first finishes, only the newest run
 * updates the hook's state (both promises still resolve).
 */
export function useAiTask<TResult = unknown>(
  options: UseAiTaskOptions = {}
): UseAiTaskResult<TResult> {
  const { config } = useBugReporter();
  const { timeoutMs, pollMs } = options;

  const [status, setStatus] = useState<UseAiTaskResult['status']>('idle');
  const [result, setResult] = useState<TResult | null>(null);
  const [error, setError] = useState<AiTaskError | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);

  const latest = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback<UseAiTaskResult<TResult>['run']>(
    async (task, payload, runOptions) => {
      const ticket = ++latest.current;
      setStatus('running');
      setResult(null);
      setError(null);
      setJobId(null);

      let outcome: AiTaskOutcome<TResult>;
      try {
        outcome = await runAiTask<TResult>({
          task,
          payload,
          dedupe_key: runOptions?.dedupe_key,
          apiKey: config.apiKey,
          apiUrl: config.apiUrl,
          debug: config.debug,
          timeoutMs,
          pollMs,
        });
      } catch (thrown) {
        // Only a missing apiKey / apiUrl / task throws: a wiring mistake.
        outcome = {
          status: 'rejected',
          result: null,
          error: { code: 'not_configured', message: (thrown as Error).message },
          job_id: null,
        };
      }

      if (mounted.current && ticket === latest.current) {
        setStatus(outcome.status);
        setResult(outcome.result);
        setError(outcome.error);
        setJobId(outcome.job_id);
      }
      return outcome;
    },
    [config.apiKey, config.apiUrl, config.debug, timeoutMs, pollMs]
  );

  return {
    run,
    status,
    result,
    error,
    loading: status === 'running',
    job_id: jobId,
  };
}
