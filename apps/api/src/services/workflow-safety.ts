import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { credentials, crmContacts, crmDeals, crmPipelines, crmStages, nodes } from "@autoflow/db";
import { getActivationIssues, validateDefinition, type WorkflowDefinition } from "@autoflow/core";
import { NODE_TYPES } from "@autoflow/engine";
import { CronExpressionParser } from "cron-parser";
import type { Database } from "../jobs/queue.js";
import { ApiError, assert, uuid } from "../util/validation.js";
export function parseDefinition(value: unknown): WorkflowDefinition {
  // Core validation is the single authority for structure, ports, loops and data shapes.
  const valid = validateDefinition(value);
  assert(valid.ok, "invalid_definition", 422);
  return valid.value;
}
export async function scopedCredential(db: Database, ws: string, id: string, type?: string) {
  uuid.parse(id);
  const [credential] = await db.select().from(credentials).where(and(eq(credentials.id, id), eq(credentials.workspaceId, ws))).limit(1);
  assert(credential && (!type || credential.type === type), "invalid_credential", 422);
  return credential;
}
export async function validateDealRefs(db: Database, ws: string, pipelineId: string, stageId: string, contactId?: string | null) {
  const [pipeline] = await db.select().from(crmPipelines).where(and(eq(crmPipelines.id, uuid.parse(pipelineId)), eq(crmPipelines.workspaceId, ws))).limit(1);
  const [stage] = await db.select().from(crmStages).where(and(eq(crmStages.id, uuid.parse(stageId)), eq(crmStages.pipelineId, pipelineId))).limit(1);
  assert(pipeline && stage, "invalid_pipeline_stage", 422);
  if (contactId) {
    const [contact] = await db.select().from(crmContacts).where(and(eq(crmContacts.id, uuid.parse(contactId)), eq(crmContacts.workspaceId, ws))).limit(1);
    assert(contact, "invalid_contact", 422);
  }
  return stage;
}
export function nextSchedule(cron: string, timezone: string, after = new Date()): Date {
  // Exactly five fields: no seconds/frequency escalation on the free-tier sweep.
  assert(cron.trim().split(/\s+/).length === 5, "invalid_schedule", 422);
  try { return CronExpressionParser.parse(cron, { tz: timezone, currentDate: after }).next().toDate(); }
  catch { assert(false, "invalid_schedule", 422); }
}
/**
 * Tenant-scoped reference checks for saved definitions. publish=true additionally
 * enforces core activation safety (getActivationIssues) and known node types.
 */
export async function validateWorkflowSafety(db: Database, ws: string, input: WorkflowDefinition, publish: boolean, workflowId?: string) {
  const def = parseDefinition(input);
  if (publish) {
    const issues = getActivationIssues(def);
    if (issues.length > 0) throw new ApiError(422, "activation_blocked");
  }
  for (const n of def.nodes) {
    const c = n.config;
    if (publish) {
      // Unknown types would silently no-op in the engine registry.
      assert(NODE_TYPES.includes(n.type), "unknown_node_type", 422);
      if (["trigger.telegram", "action.telegram.sendMessage", "action.telegram.sendPhoto", "action.telegram.editMessageText", "action.telegram.deleteMessage", "action.telegram.answerCallbackQuery"].includes(n.type) || n.type.startsWith("action.github.")) {
        assert(c.credentialId, "missing_credential", 422);
      }
    }
    // Resource references must be static UUIDs. Runtime expressions may not choose another tenant's IDs.
    for (const [k, value] of Object.entries(c)) if (/^(credentialId|contactId|pipelineId|stageId|dealId|gatewayId)$/.test(k) && value != null) uuid.parse(value);
    if (c.credentialId) {
      const telegram = typeof n.type === "string" && (n.type.startsWith("trigger.telegram") || n.type.startsWith("action.telegram."));
      const github = typeof n.type === "string" && (n.type.startsWith("trigger.github") || n.type.startsWith("action.github."));
      await scopedCredential(db, ws, String(c.credentialId), telegram ? "telegram_bot" : github ? "github_pat" : undefined);
    }
    if (c.contactId) {
      const [row] = await db.select().from(crmContacts).where(and(eq(crmContacts.id, String(c.contactId)), eq(crmContacts.workspaceId, ws))).limit(1);
      assert(row, "invalid_contact", 422);
    }
    if (c.pipelineId) {
      const [row] = await db.select().from(crmPipelines).where(and(eq(crmPipelines.id, String(c.pipelineId)), eq(crmPipelines.workspaceId, ws))).limit(1);
      assert(row, "invalid_pipeline", 422);
    }
    if (c.stageId) {
      const [row] = await db.select({ stage: crmStages, pipeline: crmPipelines }).from(crmStages).innerJoin(crmPipelines, eq(crmPipelines.id, crmStages.pipelineId))
        .where(and(eq(crmStages.id, String(c.stageId)), eq(crmPipelines.workspaceId, ws))).limit(1);
      assert(row && (!c.pipelineId || row.stage.pipelineId === c.pipelineId), "invalid_stage", 422);
    }
    if (c.dealId) {
      const [row] = await db.select().from(crmDeals).where(and(eq(crmDeals.id, String(c.dealId)), eq(crmDeals.workspaceId, ws))).limit(1);
      assert(row, "invalid_deal", 422);
    }
    if (n.type === "trigger.schedule") nextSchedule(String(c.cron ?? ""), String(c.timezone ?? "Asia/Tehran"));
    if (["trigger.telegram", "trigger.webhook"].includes(n.type)) {
      const path = z.string().regex(/^[A-Za-z0-9_-]{12,120}$/).parse(c.path);
      const samePath = def.nodes.filter((x) => ["trigger.telegram", "trigger.webhook"].includes(x.type) && x.config.path === path);
      assert(samePath.length === 1, "webhook_path_conflict", 409);
      const matches = await db.select({ workflowId: nodes.workflowId }).from(nodes).where(eq(nodes.webhookPath, path)).limit(2);
      assert(matches.every((m) => m.workflowId === workflowId), "webhook_path_conflict", 409);
      if (publish && n.type === "trigger.webhook") assert(typeof c.secret === "string" && c.secret.length >= 32, "webhook_secret_required", 422);
    }
    if (publish && n.type === "action.http") {
      // Static HTTPS target; dynamic hosts are governed by AUTOFLOW_HTTP_ALLOWED_HOSTS in the engine.
      assert(typeof c.url === "string" && c.url.startsWith("https://") && !c.url.includes("{{"), "static_https_url_required", 422);
    }
  }
  return def;
}
