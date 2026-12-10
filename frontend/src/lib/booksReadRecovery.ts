/** Do not keep hammering a deferred listing forever. Foreground only (hook).
 * Partial transient failures get two follow-up reads; pending work gets one minute.
 */
export function bookRetailRefetchInterval(query: { state: {
  data?: { pendingRequests?: number; failedRequests?: number }; dataUpdateCount?: number;
} }): number | false {
  const { data, dataUpdateCount = 1 } = query.state;
  if ((data?.pendingRequests ?? 0) > 0 && dataUpdateCount < 30) return 2000;
  if ((data?.failedRequests ?? 0) > 0 && dataUpdateCount < 3) return 5000;
  return false;
}
