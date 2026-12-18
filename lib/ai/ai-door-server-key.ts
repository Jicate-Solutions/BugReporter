import type { NextRequest, NextResponse } from 'next/server';
import type { ApiResponse } from '@boobalan_jkkn/shared';
import { checkServerKey } from '@/lib/middleware/server-key-auth';

/**
 * Server key on the public AI door (/api/v1/public/ai/run, POST and GET).
 *
 * The X-API-Key ships to browsers as NEXT_PUBLIC_*, so on its own it lets
 * anyone who opens an app's page start AI jobs on that app's menu and read
 * their results. Kenavo's public key was abused that way on 17 Dec 2026.
 *
 * Every app now also needs X-Server-Key (the same per-app server-only key the
 * email-scoped reporter routes use, lib/middleware/server-key-auth.ts), with
 * ONE exception: the seven apps that already had AI switched on when this
 * guard was written. They keep working on the public key alone until each is
 * issued a server key and taken off this list.
 *
 * The exception is in code on purpose, keyed by application id (slugs are only
 * unique within one organization). A settings flag could be wiped by the app
 * form or changed by an app manager; this list can only change through a
 * reviewed PR. settings.ai.require_server_key === true lets a listed app turn
 * the guard on early; nothing in settings can turn it off.
 */
export const AI_DOOR_LEGACY_APP_IDS: ReadonlySet<string> = new Set([
  '206e9116-5e72-456d-b4e3-0ed219e0c33e', // ai-door-dogfood
  '0a3b315e-e22a-4d83-a499-e0c805839988', // quotation-office
  '65d273f1-c15a-4019-8918-7ee4c98b7cf6', // loopmind
  '3a59870e-fa7d-4eef-b906-e6ffe8eb4da7', // plug-the-leak
  '50d9c4fa-da78-44d1-99f7-86358d26ed02', // jkkn-pms
  '67709239-b4d4-4b4d-ba60-5da172cd02e3', // spotted
  'b86b4bc4-5b07-41db-b97e-737dc4cfe558' // devangar-plus-ai
]);

/** True when this app must send X-Server-Key to use the AI door. */
export function aiDoorNeedsServerKey(applicationId: string, settings: unknown): boolean {
  if (!AI_DOOR_LEGACY_APP_IDS.has(applicationId)) return true;
  const ai = (settings as { ai?: { require_server_key?: unknown } } | null | undefined)?.ai;
  return ai?.require_server_key === true;
}

/**
 * null when the call may go on; otherwise the 401 to send (fail closed: no
 * header, wrong key, public key resent, no key issued, or lookup error).
 */
export async function aiDoorServerKeyRefusal<T>(
  request: NextRequest,
  application: { id: string; settings?: unknown }
): Promise<NextResponse<ApiResponse<T>> | null> {
  if (!aiDoorNeedsServerKey(application.id, application.settings)) return null;
  return checkServerKey<T>(request, application.id);
}
