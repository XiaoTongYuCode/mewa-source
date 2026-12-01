import { Router, urlencoded, type Request } from "express";
import type { BillingService } from "./billing.js";
import { HttpError } from "./http-error.js";
import type { StateCommands } from "./state-commands.js";

interface BillingRoutesOptions {
  billing?: BillingService;
  actor(req: Request): { id: string };
  commands?: Pick<StateCommands, "refresh">;
}

/** Separate routers preserve the public callback and browser middleware boundaries. */
export function createBillingRoutes({ billing, actor, commands }: BillingRoutesOptions) {
  const notifications = Router(), overview = Router(), commerceRoutes = Router();
  const admin = billing?.adminRouter ?? Router().use((_req, _res, next) => next(new HttpError(503, "管理入口尚未启用。", "ADMIN_UNAVAILABLE")));

  // Signed form notifications authenticate independently of browser sessions.
  // Acknowledge only after the order and entitlement transaction commits.
  notifications.post("/api/payments/alipay/notify", urlencoded({ extended: false, limit: "32kb", parameterLimit: 100 }), async (req, res) => {
    res.set("Cache-Control", "no-store").type("text/plain");
    if (!req.is("application/x-www-form-urlencoded") || !billing?.commerce.paymentAvailable || !req.body ||
      Object.values(req.body).some(value => typeof value !== "string")) { res.status(400).send("failure"); return; }
    try { await billing.commerce.handleNotification(req.body); res.send("success"); }
    catch { res.status(400).send("failure"); }
  });

  const privateRead = async <T>(req: Request, ownerId: string, read: () => Promise<T>): Promise<T> => {
    const value = await read();
    // A different API can revoke this session during PostgreSQL I/O. Redis
    // fanout is optional, so refresh before releasing the private response.
    await commands?.refresh();
    if (actor(req).id !== ownerId) throw new HttpError(401, "登录状态已变化", "AUTH_REQUIRED");
    return value;
  };
  overview.get("/api/billing", async (req, res) => {
    const owner = actor(req);
    if (!billing) throw new HttpError(503, "套餐与用量暂时不可用，请稍后重试。", "BILLING_UNAVAILABLE");
    if (req.query.cursor !== undefined && (typeof req.query.cursor !== "string" || req.query.cursor.length > 1000)) throw new HttpError(400, "用量分页参数无效。", "USAGE_CURSOR_INVALID");
    res.set("Cache-Control", "private, no-store").json(await privateRead(req, owner.id, () => billing.overview(owner.id, req.query.cursor as string | undefined)));
  });

  const commerceFor = (req: Request) => {
    const owner = actor(req);
    if (!billing) throw new HttpError(503, "套餐购买暂时不可用。", "BILLING_UNAVAILABLE");
    return { commerce: billing.commerce, ownerId: owner.id };
  };
  commerceRoutes.get("/api/commerce/account", async (req, res) => {
    const { commerce, ownerId } = commerceFor(req);
    res.json(await privateRead(req, ownerId, () => commerce.readAccount(ownerId)));
  });
  commerceRoutes.get("/api/commerce/orders", async (req, res) => {
    const { commerce, ownerId } = commerceFor(req);
    if (req.query.page !== undefined && typeof req.query.page !== "string") throw new HttpError(400, "分页无效。", "ORDER_PAGE_INVALID");
    res.json(await privateRead(req, ownerId, () => commerce.orders(ownerId, { page: req.query.page === undefined ? 1 : Number(req.query.page) })));
  });
  commerceRoutes.post("/api/commerce/orders", async (req, res) => {
    const { commerce, ownerId } = commerceFor(req);
    res.status(201).json(await commerce.createOrder(ownerId, req.body));
  });
  commerceRoutes.get("/api/commerce/orders/:id", async (req, res) => {
    const { commerce, ownerId } = commerceFor(req);
    res.json(await privateRead(req, ownerId, () => commerce.order(ownerId, String(req.params.id))));
  });
  commerceRoutes.post("/api/commerce/orders/:id/refresh", async (req, res) => {
    const { commerce, ownerId } = commerceFor(req);
    res.json(await commerce.refreshOrder(ownerId, String(req.params.id)));
  });
  return { notifications, overview, commerce: commerceRoutes, admin };
}
