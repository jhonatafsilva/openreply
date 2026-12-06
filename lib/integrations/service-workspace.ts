import { authenticateService, requireScope, type ServiceScope } from "./auth";
import { apiError, checkOrigin } from "./http";

/**
 * Lets a dashboard route also accept a workspace service key.
 *
 * - No Authorization header: returns undefined, and the route keeps its own
 *   session logic unchanged.
 * - A valid key with the scope: returns its workspace. Keys belong to the
 *   workspace and only owners/admins can create them, so a key acts with the
 *   admin role.
 * - Anything else: returns the error Response to send back (401, 403, 429...).
 */
export async function serviceWorkspace(
  request: Request,
  scope: ServiceScope
): Promise<{ workspaceId: string } | Response | undefined> {
  if (!request.headers.has("authorization")) return undefined;
  try {
    checkOrigin(request);
    const service = await authenticateService(request);
    requireScope(service, scope);
    return { workspaceId: service.workspaceId };
  } catch (error) {
    return apiError(error);
  }
}
