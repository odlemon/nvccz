// @ts-nocheck
import express from "express";
import { PortfolioValuationController } from "../controllers/PortfolioValuationController";
import { authenticate } from "../middleware/authenticate";
import { authorize, requirePortfolioDataRead } from "../middleware/permissionAuth";

const router = express.Router();

// Portfolio Valuation Routes
router.post("/", authenticate, authorize(["admin", "ceo", "cfo"]), PortfolioValuationController.createPortfolioValuation);
router.get("/", authenticate, requirePortfolioDataRead(), PortfolioValuationController.getAllPortfolioValuations);
router.get("/:id", authenticate, requirePortfolioDataRead(), PortfolioValuationController.getPortfolioValuationById);
router.put("/:id", authenticate, requirePortfolioDataRead(), PortfolioValuationController.updatePortfolioValuation);
router.delete("/:id", authenticate, authorize(["admin", "ceo", "cfo"]), PortfolioValuationController.deletePortfolioValuation);

// Portfolio Valuation Activity Routes
router.post("/:id/activities", authenticate, requirePortfolioDataRead(), PortfolioValuationController.createPortfolioValuationActivity);
router.get("/:id/activities", authenticate, requirePortfolioDataRead(), PortfolioValuationController.getPortfolioValuationActivities);

// Portfolio Valuation Summary Routes
router.get("/summary/quarterly", authenticate, requirePortfolioDataRead(), PortfolioValuationController.getQuarterlyValuationSummary);

// Portfolio Valuation Analytics Routes
router.get("/analytics/summary", authenticate, requirePortfolioDataRead(), PortfolioValuationController.getValuationAnalytics);

export default router;
