// @ts-nocheck
import express from "express";
import { roleController } from "../controllers/RoleController";
import { authenticate } from "../middleware/authenticate";
import { authorize } from "../middleware/authenticate";
import { requireCeoOrAdmin } from "../middleware/permissionAuth";
import { RbacService } from "../services/RbacService";

const router = express.Router();

// All routes require authentication
router.use(authenticate);

/**
 * Shared staff RBAC endpoints. They sit before /:id routes so `rbac` is never
 * interpreted as a role id. Effective access is intentionally read from the
 * role loaded by authenticate on every request, making updates immediate.
 */
router.get("/rbac/effective", async (req, res, next) => {
  try {
    res.json({ success: true, data: await RbacService.effective((req as any).user) });
  } catch (error) { next(error); }
});
const requirePortfolioPolicyAdmin = (req: any, res: any, next: any) => {
  if (!RbacService.isPortfolioPolicyAdmin(req.user)) return res.status(403).json({ success: false, message: "Portfolio policy administration requires a platform administrator." });
  next();
};
router.get("/rbac/portfolio/effective", async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.effectivePortfolio((req as any).user) }); } catch (error) { next(error); }
});
router.get("/rbac/portfolio/catalog", async (_req, res, next) => {
  try { res.json({ success: true, data: await RbacService.portfolioCatalogue() }); } catch (error) { next(error); }
});
router.get("/rbac/portfolio/roles", requirePortfolioPolicyAdmin, async (_req, res, next) => {
  try { res.json({ success: true, data: await RbacService.portfolioRoles() }); } catch (error) { next(error); }
});
router.get("/rbac/portfolio/history", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.portfolioHistory(req.query.subjectId ? String(req.query.subjectId) : undefined) }); } catch (error) { next(error); }
});
router.post("/rbac/portfolio/roles", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.status(201).json({ success: true, data: await RbacService.createPortfolioRole(req.body, (req as any).user) }); } catch (error: any) { res.status(/exists/i.test(error?.message || "") ? 409 : 422).json({ success: false, message: error?.message || "Unable to create Portfolio role." }); }
});
router.put("/rbac/portfolio/roles/:id/draft", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.savePortfolioDraft(req.params.id, req.body?.permissions, Number(req.body?.expectedRevision ?? -1), (req as any).user) }); } catch (error: any) { res.status(error?.code === "CONFLICT" ? 409 : 422).json({ success: false, message: error?.message || "Unable to save Portfolio policy." }); }
});
router.post("/rbac/portfolio/roles/:id/activate", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.activatePortfolioRole(req.params.id, Number(req.body?.expectedRevision ?? -1), (req as any).user) }); } catch (error: any) { res.status(error?.code === "CONFLICT" ? 409 : 422).json({ success: false, message: error?.message || "Unable to activate Portfolio policy." }); }
});
router.post("/rbac/portfolio/roles/:id/disable", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.setPortfolioRoleStatus(req.params.id, "disabled", Number(req.body?.expectedRevision ?? -1), (req as any).user) }); } catch (error: any) { res.status(error?.code === "CONFLICT" ? 409 : 422).json({ success: false, message: error?.message || "Unable to disable Portfolio policy." }); }
});
router.post("/rbac/portfolio/roles/:id/preview", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.previewPortfolioRole(req.params.id) }); } catch (error: any) { res.status(/not found/i.test(error?.message || "") ? 404 : 422).json({ success: false, message: error?.message || "Unable to preview Portfolio policy." }); }
});
router.post("/rbac/portfolio/roles/:id/restore", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.setPortfolioRoleStatus(req.params.id, "enabled", Number(req.body?.expectedRevision ?? -1), (req as any).user) }); } catch (error: any) { res.status(error?.code === "CONFLICT" ? 409 : 422).json({ success: false, message: error?.message || "Unable to restore Portfolio policy." }); }
});
router.put("/rbac/portfolio/assignments/:userId", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.assignPortfolioRole(req.params.userId, String(req.body?.subjectId || ""), (req as any).user) }); } catch (error: any) { res.status(422).json({ success: false, message: error?.message || "Unable to assign Portfolio role." }); }
});
router.delete("/rbac/portfolio/assignments/:userId", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.removePortfolioRole(req.params.userId, (req as any).user) }); } catch (error: any) { res.status(/not found/i.test(error?.message || "") ? 404 : 422).json({ success: false, message: error?.message || "Unable to remove Portfolio role." }); }
});
router.delete("/rbac/portfolio/roles/:id", requirePortfolioPolicyAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.deletePortfolioRole(req.params.id) }); } catch (error: any) { res.status(/not found/i.test(error?.message || "") ? 404 : 422).json({ success: false, message: error?.message || "Unable to delete Portfolio role." }); }
});
router.get("/rbac/catalog", requireCeoOrAdmin(), async (_req, res, next) => {
  try { res.json({ success: true, data: await RbacService.catalogue() }); } catch (error) { next(error); }
});
router.get("/rbac/matrix", requireCeoOrAdmin(), async (_req, res, next) => {
  try { res.json({ success: true, data: await RbacService.matrix() }); } catch (error) { next(error); }
});
router.post("/rbac/roles", requireCeoOrAdmin(), async (req, res) => {
  try { res.status(201).json({ success: true, data: await RbacService.createRole(req.body, (req as any).user) }); } catch (error: any) { res.status(/exists/i.test(error?.message || "") ? 409 : 400).json({ success: false, message: error?.message || "Unable to create role." }); }
});
router.put("/:id/rbac-grants", requireCeoOrAdmin(), async (req, res, next) => {
  try { res.json({ success: true, data: await RbacService.replaceGrants(req.params.id, req.body?.permissions, (req as any).user) }); } catch (error: any) { res.status(/not found/i.test(error?.message || "") ? 404 : 400).json({ success: false, message: error?.message || "Unable to update role grants." }); }
});
router.post("/rbac/assign", requireCeoOrAdmin(), async (req, res) => {
  try { res.json({ success: true, data: await RbacService.assignRole(String(req.body?.userId || ""), String(req.body?.roleId || ""), (req as any).user) }); } catch (error: any) { res.status(/not found/i.test(error?.message || "") ? 404 : 400).json({ success: false, message: error?.message || "Unable to assign role." }); }
});
router.delete("/rbac/roles/:id", requireCeoOrAdmin(), async (req, res) => {
  try { res.json({ success: true, data: await RbacService.deleteRole(req.params.id, (req as any).user) }); } catch (error: any) { res.status(/not found/i.test(error?.message || "") ? 404 : 400).json({ success: false, message: error?.message || "Unable to delete role." }); }
});

/*
 * @swagger - DISABLED
 * /roles:
 *   post:
 *     summary: Create a new role
 *     description: Create a new role with custom permissions (Admin only)
 *     tags: [Roles]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateRoleRequest'
 *     responses:
 *       201:
 *         description: Role created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Role created successfully
 *                 data:
 *                   $ref: '#/components/schemas/Role'
 *       400:
 *         description: Bad request - missing required fields
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Forbidden - insufficient permissions
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Conflict - role name already exists
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post("/", requireCeoOrAdmin(), roleController.createRole);

/*
 * @swagger - DISABLED
 * /roles:
 *   get:
 *     summary: Get all roles
 *     description: Retrieve a list of all roles with user counts (Admin only)
 *     tags: [Roles]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Roles retrieved successfully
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
 *                     allOf:
 *                       - $ref: '#/components/schemas/Role'
 *                       - type: object
 *                         properties:
 *                           _count:
 *                             type: object
 *                             properties:
 *                               users:
 *                                 type: integer
 *                                 example: 1
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Forbidden - insufficient permissions
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get("/", requireCeoOrAdmin(), roleController.getAllRoles);

/*
 * @swagger - DISABLED
 * /roles/{id}:
 *   get:
 *     summary: Get role by ID
 *     description: Retrieve a specific role by ID with assigned users (Admin only)
 *     tags: [Roles]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Role ID
 *         example: clx1234567890abcdef
 *     responses:
 *       200:
 *         description: Role retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   allOf:
 *                     - $ref: '#/components/schemas/Role'
 *                     - type: object
 *                       properties:
 *                         users:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               id:
 *                                 type: string
 *                                 example: clx1234567890abcdef
 *                               firstName:
 *                                 type: string
 *                                 example: John
 *                               lastName:
 *                                 type: string
 *                                 example: Doe
 *                               email:
 *                                 type: string
 *                                 example: john@example.com
 *                               createdAt:
 *                                 type: string
 *                                 format: date-time
 *                         _count:
 *                           type: object
 *                           properties:
 *                             users:
 *                               type: integer
 *                               example: 1
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Forbidden - insufficient permissions
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Role not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get("/:id", requireCeoOrAdmin(), roleController.getRoleById);

/*
 * @swagger - DISABLED
 * /roles/{id}:
 *   put:
 *     summary: Update role
 *     description: Update role information and permissions (Admin only)
 *     tags: [Roles]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Role ID
 *         example: clx1234567890abcdef
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateRoleRequest'
 *     responses:
 *       200:
 *         description: Role updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Role updated successfully
 *                 data:
 *                   $ref: '#/components/schemas/Role'
 *       400:
 *         description: Bad request
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Forbidden - insufficient permissions
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Role not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Conflict - role name already exists
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.put("/:id", requireCeoOrAdmin(), roleController.updateRole);

/*
 * @swagger - DISABLED
 * /roles/{id}:
 *   delete:
 *     summary: Delete role
 *     description: Delete a role (Admin only, cannot delete roles with assigned users)
 *     tags: [Roles]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Role ID
 *         example: clx1234567890abcdef
 *     responses:
 *       200:
 *         description: Role deleted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Role deleted successfully
 *       400:
 *         description: Bad request - role has assigned users
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Forbidden - insufficient permissions
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Role not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.delete("/:id", requireCeoOrAdmin(), roleController.deleteRole);

/*
 * @swagger - DISABLED
 * /roles/{id}/permissions:
 *   get:
 *     summary: Get role permissions
 *     description: Retrieve permissions for a specific role (Admin only)
 *     tags: [Roles]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Role ID
 *         example: clx1234567890abcdef
 *     responses:
 *       200:
 *         description: Role permissions retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     roleId:
 *                       type: string
 *                       example: clx1234567890abcdef
 *                     roleName:
 *                       type: string
 *                       example: moderator
 *                     permissions:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Permission'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Forbidden - insufficient permissions
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Role not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get("/:id/permissions", requireCeoOrAdmin(), roleController.getRolePermissions);

export default router; 
