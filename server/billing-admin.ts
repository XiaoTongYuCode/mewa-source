import { Router } from "express";
import type { Pool } from "pg";
import type { BillingConfiguration } from "./billing-config.js";
import { createAdminAccounts, type AdminGrant } from "./admin-accounts.js";
import { createAdminAuth, type AdminCodeSender } from "./admin-auth.js";
import { HttpError } from "./http-error.js";
import type { CommerceService } from "./commerce.js";
import type { PendingUsageReceipt, UsageReconciliationInput, UsageEvent } from "../src/billing-types.js";

export function createBillingAdminRouter(
  pool: Pool,
  config: BillingConfiguration,
  env: NodeJS.ProcessEnv,
  grant: AdminGrant,
  sendCode?: AdminCodeSender,
  commerce?: CommerceService,
  usageRecovery?: {
    unresolvedUsage(ownerId?: string): Promise<PendingUsageReceipt[]>;
    reconcileUsage(ownerId: string, eventId: string, input: UsageReconciliationInput, operator: string): Promise<UsageEvent>;
  },
  officialMessages?: Router,
) {
  const router = Router();
  router.use(createAdminAuth(pool, env, sendCode));
  if (officialMessages) router.use("/official", officialMessages);
  router.get("/plans", async (_req, res) => res.json(await config.catalog()));
  router.put("/plans", async (req, res) =>
    res.json(await config.save(req.body)),
  );
  router.get("/usage", async (req, res) =>
    res.json(
      await config.statistics(
        req.query.days === undefined
          ? 30
          : typeof req.query.days === "string"
            ? Number(req.query.days)
            : NaN,
      ),
    ),
  );
  const accounts = createAdminAccounts(pool, config, grant, commerce?.enabled ?? false);
  const query = (value: unknown, fallback: string) => {
    if (value === undefined) return fallback;
    if (typeof value !== "string")
      throw new HttpError(400, "用户筛选条件无效。", "ACCOUNT_FILTER_INVALID");
    return value;
  };
  router.get("/accounts", async (req, res) =>
    res.json(
      await accounts.list({
        days: Number(query(req.query.days, "30")),
        page: Number(query(req.query.page, "1")),
        search: query(req.query.search, ""),
        plan: query(req.query.plan, "all"),
        activity: query(req.query.activity, "all"),
        sort: query(req.query.sort, "active"),
      }),
    ),
  );
  router.get("/activity", async (req, res) =>
    res.json(await accounts.analytics(Number(query(req.query.days, "30")))),
  );
  router.get("/accounts/:id", async (req, res) =>
    res.json(
      await accounts.detail(
        String(req.params.id),
        Number(query(req.query.days, "30")),
      ),
    ),
  );
  router.put("/accounts/:id/plan", async (req, res) =>
    res.json(await accounts.changePlan(String(req.params.id), req.body)),
  );
  if (commerce) {
    router.get("/usage-reset", async (_req, res) => res.json(await commerce.usageResetPreview()));
    router.post("/usage-reset", async (req, res) => res.json(await commerce.resetUsage(req.body, res.locals.adminEmail)));
    router.get("/commerce/summary", async (_req, res) => res.json(await commerce.adminSummary()));
    router.get("/commerce/orders", async (req, res) => res.json(await commerce.adminOrders({
      page: Number(query(req.query.page, "1")), search: query(req.query.search, ""), status: query(req.query.status, ""),
    })));
    router.get("/commerce/orders/:id", async (req, res) => {
      const id = String(req.params.id);
      const row = (await pool.query("SELECT owner_id FROM mewa_commerce_orders WHERE id::text=$1", [id])).rows[0];
      if (!row) throw new HttpError(404, "订单不存在。", "ORDER_NOT_FOUND");
      res.json(await commerce.order(row.owner_id, id));
    });
    router.post("/commerce/orders/:id/refund", async (req, res) => res.json(await commerce.requestRefund(String(req.params.id), req.body, res.locals.adminEmail)));
    router.post("/commerce/reconcile", async (req, res) => res.json(await commerce.reconcile(req.body)));
    router.get("/commerce/reconciliation", async (_req, res) => res.json(await commerce.reconciliationRuns()));
  }
  if (usageRecovery) {
    router.get("/commerce/usage-unresolved", async (req, res) => res.json(await usageRecovery.unresolvedUsage(req.query.ownerId === undefined ? undefined : query(req.query.ownerId, ""))));
    router.post("/commerce/usage-reconcile", async (req, res) => {
      if (typeof req.body.ownerId !== "string" || typeof req.body.eventId !== "string") throw new HttpError(400, "用量记录无效。", "USAGE_RECONCILIATION_INVALID");
      res.json(await usageRecovery.reconcileUsage(req.body.ownerId, req.body.eventId, req.body, res.locals.adminEmail));
    });
  }
  router.use((_req, _res) => {
    throw new HttpError(404, "管理接口不存在。", "NOT_FOUND");
  });
  return router;
}
