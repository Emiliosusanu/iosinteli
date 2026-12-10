import test from 'node:test';
import assert from 'node:assert/strict';
import { bookRetailRefetchInterval } from '../src/lib/booksReadRecovery.ts';
test('partial reads and pending background refresh get bounded foreground follow-up reads', () => {
 assert.equal(bookRetailRefetchInterval({state:{data:{failedRequests:1},dataUpdateCount:1}}),5000);
 assert.equal(bookRetailRefetchInterval({state:{data:{failedRequests:1},dataUpdateCount:3}}),false);
 assert.equal(bookRetailRefetchInterval({state:{data:{pendingRequests:1},dataUpdateCount:29}}),2000);
 assert.equal(bookRetailRefetchInterval({state:{data:{pendingRequests:1},dataUpdateCount:30}}),false);
 assert.equal(bookRetailRefetchInterval({state:{data:{pendingRequests:0,failedRequests:0}}}),false);
});
