/**
 * U3.1 install-gating detection tests:
 *  - isAppNotInstalledError is TRUE only for a 403 whose scrubbed body says
 *    "Resource not accessible by integration" (case-insensitive);
 *  - it is FALSE for other 403s, other statuses, and non-GithubApiError values.
 */
import { describe, expect, it } from 'vitest';
import {
  GithubApiError,
  isAppNotInstalledError,
  isNotFoundError,
} from '../../../src/background/github/client.js';

describe('isAppNotInstalledError', () => {
  it('is true for a 403 with "Resource not accessible by integration"', () => {
    const err = new GithubApiError(
      403,
      'GitHub API 403 Forbidden: {"message":"Resource not accessible by integration"}',
      '{"message":"Resource not accessible by integration"}',
    );
    expect(isAppNotInstalledError(err)).toBe(true);
  });

  it('matches case-insensitively on the body snippet', () => {
    const err = new GithubApiError(403, 'forbidden', 'resource NOT ACCESSIBLE by INTEGRATION');
    expect(isAppNotInstalledError(err)).toBe(true);
  });

  it('is false for a 403 without the integration message (e.g. rate limit)', () => {
    const err = new GithubApiError(403, 'forbidden', '{"message":"API rate limit exceeded"}');
    expect(isAppNotInstalledError(err)).toBe(false);
  });

  it('is false for a non-403 status even with a matching body', () => {
    const err = new GithubApiError(404, 'not found', 'Resource not accessible by integration');
    expect(isAppNotInstalledError(err)).toBe(false);
  });

  it('is false for a non-GithubApiError value', () => {
    expect(isAppNotInstalledError(new Error('Resource not accessible by integration'))).toBe(false);
    expect(isAppNotInstalledError(undefined)).toBe(false);
    expect(isAppNotInstalledError('403 not accessible by integration')).toBe(false);
  });
});

describe('isNotFoundError', () => {
  it('is true for a 404 GithubApiError (App has no access → GitHub hides existence)', () => {
    const err = new GithubApiError(404, 'GitHub API 404 Not Found', '{"message":"Not Found"}');
    expect(isNotFoundError(err)).toBe(true);
  });

  it('is false for non-404 statuses and non-GithubApiError values', () => {
    expect(isNotFoundError(new GithubApiError(403, 'forbidden', ''))).toBe(false);
    expect(isNotFoundError(new GithubApiError(500, 'server error', ''))).toBe(false);
    expect(isNotFoundError(new Error('Not Found'))).toBe(false);
    expect(isNotFoundError(undefined)).toBe(false);
  });
});
