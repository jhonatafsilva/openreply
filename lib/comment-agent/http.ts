import { NextResponse } from "next/server";
import { getCurrentWorkspaceContext, canManageWorkspace } from "@/lib/workspace-access";
import { serviceWorkspace } from "@/lib/integrations/service-workspace";
import type { ServiceScope } from "@/lib/integrations/auth";

/**
 * Workspace for an agent-draft route: a service key with the scope, or the
 * signed-in session (owners and admins for campaigns:write).
 */
export async function agentWorkspace(
  request: Request,
  scope: ServiceScope
): Promise<{ workspaceId: string } | Response> {
  const service = await serviceWorkspace(request, scope);
  if (service instanceof Response) return service;
  if (service) return service;
  const context = await getCurrentWorkspaceContext();
  if (!context) return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  if (scope === "campaigns:write" && !canManageWorkspace(context.role)) {
    return NextResponse.json({ success: false, error: "Only owners and admins can review agent drafts" }, { status: 403 });
  }
  return { workspaceId: context.workspaceId };
}

export const jsonError = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status, headers: { "Cache-Control": "no-store" } });
