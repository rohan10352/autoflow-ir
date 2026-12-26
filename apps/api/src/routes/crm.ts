import type { FastifyInstance } from "fastify";
import { crmContacts, crmDeals, crmPipelines, crmStages } from "@autoflow/db";
import { and, asc, desc, eq, ilike, or, sql } from "drizzle-orm";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { idParams, name, uuid, assert, rows } from "../util/validation.js";
import { validateDealRefs } from "../services/workflow-safety.js";
const optionalText = z.string().max(512).nullable().optional();
const currency = z.string().regex(/^[A-Z]{3}$/);
const date = z.string().date().nullable().optional();
const contact = z.object({ firstName: name, lastName: optionalText, email: z.string().email().max(254).nullable().optional(), phone: optionalText,
  company: optionalText, jobTitle: optionalText, telegramId: z.string().regex(/^-?\d{1,20}$/).nullable().optional(),
  status: z.enum(["lead", "active", "customer", "churned", "archived"]).optional(), source: optionalText,
  tags: z.array(z.string().max(80)).max(30).optional(), customFields: z.record(z.unknown()).optional(), lastInteractionAt: z.string().datetime().nullable().optional() }).strict();
const deal = z.object({ title: name, pipelineId: uuid, stageId: uuid, contactId: uuid.nullable().optional(), valueMinor: z.number().int().nonnegative().safe().optional(),
  currency: currency.optional(), expectedCloseDate: date, lostReason: optionalText }).strict();
export async function crmRoutes(app: FastifyInstance): Promise<void> {
  const read = { preHandler: [app.requireAuth] };
  const write = { preHandler: [app.requireAuth, app.requireWrite] };
  app.get("/crm/contacts", read, async (req) => {
    const q = z.object({ q: z.string().trim().max(100).optional(), status: contact.shape.status, limit: z.coerce.number().int().min(1).max(200).default(50) }).strict().parse(req.query);
    const filters = [eq(crmContacts.workspaceId, req.auth!.workspaceId)];
    if (q.status) filters.push(eq(crmContacts.status, q.status));
    if (q.q) filters.push(or(ilike(crmContacts.firstName, `%${q.q}%`), ilike(crmContacts.lastName, `%${q.q}%`), ilike(crmContacts.email, `%${q.q}%`), ilike(crmContacts.phone, `%${q.q}%`))!);
    return { contacts: await app.db.select().from(crmContacts).where(and(...filters)).orderBy(desc(crmContacts.updatedAt)).limit(q.limit) };
  });
  app.post("/crm/contacts", write, async (req, reply) => {
    const b = contact.parse(req.body);
    const { lastInteractionAt: _lia, ...rest } = b;
    const [row] = await app.db.insert(crmContacts).values({ ...rest, workspaceId: req.auth!.workspaceId, lastInteractionAt: _lia ? new Date(_lia) : null }).returning();
    return reply.code(201).send({ contact: row });
  });
  app.put("/crm/contacts/:id", write, async (req) => {
    const { id } = idParams.parse(req.params); const b = contact.partial().parse(req.body);
    const { lastInteractionAt: _lia, ...rest } = b;
    const patch = { ...rest, ...(_lia !== undefined ? { lastInteractionAt: _lia ? new Date(_lia) : null } : {}), updatedAt: new Date() };
    const [row] = await app.db.update(crmContacts).set(patch).where(and(eq(crmContacts.id, id), eq(crmContacts.workspaceId, req.auth!.workspaceId))).returning();
    assert(row); return { contact: row };
  });
  app.delete("/crm/contacts/:id", write, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const [row] = await app.db.update(crmContacts).set({ status: "archived", updatedAt: new Date() }).where(and(eq(crmContacts.id, id), eq(crmContacts.workspaceId, req.auth!.workspaceId))).returning({ id: crmContacts.id });
    assert(row); return reply.code(204).send();
  });
  app.get("/crm/pipelines", read, async (req) => {
    const pipelines = await app.db.select().from(crmPipelines).where(eq(crmPipelines.workspaceId, req.auth!.workspaceId)).orderBy(asc(crmPipelines.position)).limit(100);
    const result = [];
    for (const p of pipelines) result.push({ ...p, stages: await app.db.select().from(crmStages).where(eq(crmStages.pipelineId, p.id)).orderBy(asc(crmStages.position)) });
    return { pipelines: result };
  });
  app.post("/crm/pipelines", write, async (req, reply) => {
    const b = z.object({ name, stages: z.array(name).min(1).max(30).optional(), currency: currency.default("IRR") }).strict().parse(req.body);
    const pipeline = await app.db.transaction(async (tx) => {
      const [p] = await tx.insert(crmPipelines).values({ name: b.name, workspaceId: req.auth!.workspaceId, slug: `pipeline-${randomUUID()}`, currency: b.currency }).returning();
      assert(p);
      const names = b.stages ?? ["جدید", "در حال مذاکره", "برد", "باخت"];
      await tx.insert(crmStages).values(names.map((name, position) => ({ pipelineId: p.id, name, position, kind: name === "برد" ? "won" : name === "باخت" ? "lost" : "open" })));
      return p;
    }); return reply.code(201).send({ pipeline });
  });
  app.get("/crm/deals", read, async (req) => {
    const q = z.object({ pipelineId: uuid.optional() }).strict().parse(req.query);
    const deals = await app.db.select().from(crmDeals).where(and(eq(crmDeals.workspaceId, req.auth!.workspaceId), q.pipelineId ? eq(crmDeals.pipelineId, q.pipelineId) : undefined)).orderBy(desc(crmDeals.updatedAt)).limit(200);
    return { deals, wonTotalMinor: deals.reduce((n, d) => n + (d.status === "won" ? Number(d.valueMinor) : 0), 0) };
  });
  app.post("/crm/deals", write, async (req, reply) => {
    const b = deal.parse(req.body);
    const row = await app.db.transaction(async (tx) => {
      const stage = await validateDealRefs(tx, req.auth!.workspaceId, b.pipelineId, b.stageId, b.contactId);
      const [row] = await tx.insert(crmDeals).values({ ...b, workspaceId: req.auth!.workspaceId, status: stage.kind,
        closedAt: stage.kind === "open" ? null : new Date() }).returning(); return row;
    }); return reply.code(201).send({ deal: row });
  });
  app.put("/crm/deals/:id", write, async (req) => {
    const { id } = idParams.parse(req.params); const b = deal.omit({ pipelineId: true }).partial().parse(req.body);
    const row = await app.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(crmDeals).where(and(eq(crmDeals.id, id), eq(crmDeals.workspaceId, req.auth!.workspaceId))).for("update").limit(1);
      assert(existing);
      const stage = await validateDealRefs(tx, req.auth!.workspaceId, existing.pipelineId, b.stageId ?? existing.stageId, b.contactId === undefined ? existing.contactId : b.contactId);
      const [updated] = await tx.update(crmDeals).set({ ...b, status: stage.kind, closedAt: stage.kind === "open" ? null : existing.closedAt ?? new Date(), updatedAt: new Date() })
        .where(and(eq(crmDeals.id, id), eq(crmDeals.workspaceId, req.auth!.workspaceId))).returning(); return updated;
    }); return { deal: row };
  });
  app.get("/crm/summary", read, async (req) => ({ byStage: rows(await app.db.execute(sql`
    select s.id as stage_id, s.name as stage_name, s.kind, count(d.id)::int as deals, coalesce(sum(d.value_minor), 0)::text as value_minor
    from crm_stages s join crm_pipelines p on p.id = s.pipeline_id and p.workspace_id = ${req.auth!.workspaceId}::uuid
    left join crm_deals d on d.stage_id = s.id and d.workspace_id = ${req.auth!.workspaceId}::uuid
    group by s.id, s.name, s.kind, s.position order by s.position`)) }));
}
