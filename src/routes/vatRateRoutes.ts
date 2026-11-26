// @ts-nocheck
import { Router } from "express";
import { authenticate } from "../middleware/authenticate";
import { authorize } from "../middleware/permissionAuth";
import { VatRateController } from "../controllers/VatRateController";

// Who may use these routes is decided by the Accounting access guard in front of every accounting router
// (src/middleware/accountingAccessGuard.ts); the role-name lists that stood here refused the Finance Manager and auditors.
const router = Router();

router.use(authenticate);

/**
 * VAT rate per currency (Accounting Settings > VAT rates). The default VAT on invoices, bills, cashbook entries and expenses
 * is the document currency's rate here (15% when a currency has no row); a rate chosen on the document overrides it.
 * GET  /accounting/vat-rates/by-currency               -> [{ currencyId, code, name, isDefault, rateDecimal, ratePercent, stored, updatedAt }]
 * PUT  /accounting/vat-rates/by-currency/:currencyId   { ratePercent } (0-100) or { rateDecimal } (0-1)
 */
router.get("/by-currency", async (_req, res) => {
  try {
    const { VATService } = await import("../services/VATService");
    res.json({ success: true, data: await VATService.listCurrencyRates() });
  } catch (e) {
    res.status(500).json({ success: false, message: "VAT rates by currency could not be loaded" });
  }
});
router.put("/by-currency/:currencyId", async (req, res) => {
  try {
    const user = req.user || {};
    const { isModulePrivilegedUser, userHasEffectivePermission } = await import("../config/cfoModulePermissions");
    const allowed = /admin/i.test(String(user.role?.name || user.role || "")) || isModulePrivilegedUser(user) || userHasEffectivePermission(user, "manage_accounting");
    if (!allowed) return res.status(403).json({ success: false, message: "Only the CFO, an administrator or someone who manages Accounting can change VAT rates." });
    const body = req.body || {};
    const rate = body.ratePercent != null && body.ratePercent !== "" ? Number(body.ratePercent) / 100 : Number(body.rateDecimal);
    if (!Number.isFinite(rate) || rate < 0 || rate > 1) return res.status(400).json({ success: false, message: "ratePercent must be a number from 0 to 100" });
    const { prisma } = await import("../utils/database");
    const cur = await prisma.currency.findUnique({ where: { id: req.params.currencyId }, select: { id: true, code: true } });
    if (!cur) return res.status(400).json({ success: false, message: "currencyId does not match a currency" });
    const { VATService } = await import("../services/VATService");
    const before = (await VATService.listCurrencyRates()).find((r) => r.currencyId === cur.id);
    const rounded = Math.round(rate * 1e6) / 1e6;
    await VATService.setCurrencyRate(cur.id, rounded, user.id);
    const { default: AuditService } = await import("../services/AuditService");
    await AuditService.log({ userId: user.id, action: "UPDATE", entityType: "CurrencyVatRate", entityId: cur.id, oldValues: { currency: cur.code, ratePercent: before?.ratePercent }, newValues: { currency: cur.code, ratePercent: Math.round(rounded * 1e6) / 1e4 } }).catch(() => undefined);
    const after = (await VATService.listCurrencyRates()).find((r) => r.currencyId === cur.id);
    res.json({ success: true, message: `${cur.code} VAT rate set to ${after?.ratePercent}%`, data: after });
  } catch (e) {
    res.status(500).json({ success: false, message: "The VAT rate could not be saved" });
  }
});

/**
 * @swagger
 * tags:
 *   name: VAT Rates
 *   description: Manage VAT rates. Only one rate can be active at a time — the active rate is what all services use for VAT calculations.
 */

/**
 * @swagger
 * /api/accounting/vat-rates:
 *   get:
 *     summary: List all VAT rates
 *     description: Returns all VAT rates, active one first.
 *     tags: [VAT Rates]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of VAT rates
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/VatRate'
 */
router.get("/", VatRateController.list);

/**
 * @swagger
 * /api/accounting/vat-rates/active:
 *   get:
 *     summary: Get the currently active VAT rate
 *     description: Returns the single active VAT rate used by all accounting services.
 *     tags: [VAT Rates]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Active VAT rate
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/VatRate'
 */
router.get("/active", VatRateController.getActive);

/**
 * @swagger
 * /api/accounting/vat-rates:
 *   post:
 *     summary: Create a new VAT rate
 *     description: |
 *       Creates a new VAT rate. If `isActive` is `true` and another rate is already active,
 *       the request will be **rejected with 409** — deactivate the current rate first.
 *       Only one rate can be active at any time.
 *     tags: [VAT Rates]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, rateDecimal]
 *             properties:
 *               name:
 *                 type: string
 *                 example: "Standard VAT 15%"
 *               rateDecimal:
 *                 type: number
 *                 description: Decimal multiplier between 0 and 1 (e.g. 0.15 = 15%, 0.155 = 15.5%)
 *                 example: 0.15
 *               isActive:
 *                 type: boolean
 *                 description: Set to true to make this the active rate (fails if another is active)
 *                 example: false
 *     responses:
 *       201:
 *         description: VAT rate created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/VatRate'
 *       409:
 *         description: Another VAT rate is already active
 */
router.post("/", VatRateController.create);

/**
 * @swagger
 * /api/accounting/vat-rates/{id}:
 *   put:
 *     summary: Update a VAT rate
 *     description: |
 *       Update the name or decimal rate. Setting `isActive` to `true` will fail with **409**
 *       if a different rate is already active — use the `/set-active` endpoint to switch.
 *     tags: [VAT Rates]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: VAT rate ID
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 example: "Standard VAT 15%"
 *               rateDecimal:
 *                 type: number
 *                 example: 0.15
 *               isActive:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: VAT rate updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/VatRate'
 *       404:
 *         description: VAT rate not found
 *       409:
 *         description: Another VAT rate is already active
 */
router.put("/:id", VatRateController.update);

/**
 * @swagger
 * /api/accounting/vat-rates/{id}/set-active:
 *   post:
 *     summary: Switch the active VAT rate
 *     description: |
 *       Marks this rate as active. Will **fail with 409** if a different rate is currently active —
 *       you must first deactivate the current one via `PUT /:id` with `isActive: false`.
 *     tags: [VAT Rates]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: VAT rate ID to activate
 *     responses:
 *       200:
 *         description: Active VAT rate switched
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/VatRate'
 *       404:
 *         description: VAT rate not found
 *       409:
 *         description: Another VAT rate is already active — deactivate it first
 */
router.post("/:id/set-active", VatRateController.setActive);

/**
 * @swagger
 * /api/accounting/vat-rates/{id}:
 *   delete:
 *     summary: Delete a VAT rate
 *     description: Permanently deletes a VAT rate. The **active rate cannot be deleted** — deactivate it first.
 *     tags: [VAT Rates]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: VAT rate ID
 *     responses:
 *       200:
 *         description: VAT rate deleted
 *       400:
 *         description: Cannot delete the active VAT rate
 *       404:
 *         description: VAT rate not found
 */
router.delete("/:id", VatRateController.remove);

export default router;

