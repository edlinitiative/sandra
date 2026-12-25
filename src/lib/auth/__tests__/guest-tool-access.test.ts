/**
 * Guests (anonymous web visitors, unlinked WhatsApp / Instagram / voice users)
 * must only ever be offered — and only ever be able to execute — public tools.
 * Internal tools (GitHub repo / PR lookups, Drive, Gmail, Docs, admin tooling)
 * are enforced server-side through tool scopes, not just the prompt.
 *
 * During the 2026-12-18 probe, anonymous sessions called lookupRepoInfo (15×)
 * and getGithubPrStatus (5×); this test pins that shut.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/db/repos', () => ({ getActiveRepos: vi.fn().mockResolvedValue([]), getRepoByOwnerAndName: vi.fn() }));
vi.mock('../../tools/dynamic-loader', () => ({ ensureDynamicToolsLoaded: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }));

import '@/lib/tools';
import { toolRegistry } from '@/lib/tools/registry';
import { executeTool } from '@/lib/tools/executor';
import { getScopesForRole, hasRequiredScopes, GUEST_FORBIDDEN_SCOPES } from '../permissions';
import { AuthError } from '@/lib/utils';

/**
 * The complete set of global tools a guest may be offered. Adding a tool here
 * is a deliberate decision that it is safe for anonymous internet users.
 */
const PUBLIC_TOOLS = new Set([
  'searchKnowledgeBase',
  'getEdLightInitiatives',
  'getCourseInventory',
  'getProgramsAndScholarships',
  'getLatestNews',
  'getProgramDeadlines',
  'getContactInfo',
  'recommendCourses',
  'translateText',
  'summarizeDocument', // URL mode goes through the SSRF guard; Drive/Gmail need tenant membership
  'webSearch',
  'searchScholarships',
  'getLearningPath',
  'checkApplicationDeadline',
]);

const INTERNAL_TOOLS = ['lookupRepoInfo', 'getGithubPrStatus', 'createGithubIssue', 'searchDrive', 'readDriveFile', 'readGmail', 'sendGmail', 'draftGmail', 'replyGmail', 'createGoogleDoc', 'createSpreadsheet', 'shareDriveFile', 'listContacts'];

describe('guest tool access', () => {
  const guestScopes = getScopesForRole('guest');

  it('guest role holds none of the internal scopes', () => {
    for (const s of GUEST_FORBIDDEN_SCOPES) expect(guestScopes).not.toContain(s);
  });

  it('only public tools are available to guests', () => {
    const offered = toolRegistry
      .getAll()
      .filter((t) => hasRequiredScopes(guestScopes, t.requiredScopes))
      .map((t) => t.name);
    const unexpected = offered.filter((n) => !PUBLIC_TOOLS.has(n));
    expect(unexpected).toEqual([]);
  });

  it.each(INTERNAL_TOOLS)('%s is not available to guests', (name) => {
    const tool = toolRegistry.get(name);
    if (!tool) return; // not registered in this build
    expect(hasRequiredScopes(guestScopes, tool.requiredScopes)).toBe(false);
  });

  it('GitHub repo / PR tools are staff-only (educator, admin) — not students or guests', () => {
    for (const name of ['lookupRepoInfo', 'getGithubPrStatus']) {
      const tool = toolRegistry.get(name)!;
      expect(tool).toBeDefined();
      expect(hasRequiredScopes(getScopesForRole('guest'), tool.requiredScopes)).toBe(false);
      expect(hasRequiredScopes(getScopesForRole('student'), tool.requiredScopes)).toBe(false);
      expect(hasRequiredScopes(getScopesForRole('educator'), tool.requiredScopes)).toBe(true);
      expect(hasRequiredScopes(getScopesForRole('admin'), tool.requiredScopes)).toBe(true);
    }
  });

  it('the executor refuses lookupRepoInfo / getGithubPrStatus for guest scopes even if the model calls them', async () => {
    const ctx = { sessionId: 's', userId: 'anon', scopes: guestScopes };
    await expect(executeTool('lookupRepoInfo', {}, ctx)).rejects.toThrow(AuthError);
    await expect(
      executeTool('getGithubPrStatus', { owner: 'edlinitiative', repo: 'sandra', pullNumber: 1 }, ctx),
    ).rejects.toThrow(AuthError);
  });

  it('the executor lets staff scopes past the permission check', async () => {
    const ctx = { sessionId: 's', userId: 'staff', scopes: getScopesForRole('educator') };
    const result = await executeTool('lookupRepoInfo', {}, ctx);
    expect(result.success).toBe(true);
  });
});
