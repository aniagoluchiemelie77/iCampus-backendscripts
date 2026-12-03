import express from "express";
import {
  protect,
  verifyAdmin,
  idempotencyMiddleware,
} from "../middleware/auth.js";
import {
  createTicket,
  getLiveChatSession,
  adminUpdateTicketStatus,
} from "../controllers/ticketingController.js";
import { fetchActiveTickets } from "../controllers/fetchActions.js";

const router = express.Router();

router.post("/create-ticket", protect, idempotencyMiddleware, createTicket);
router.get("/live-chat-session", protect, getLiveChatSession);
router.patch(
  "/:ticketRefId/status",
  protect,
  verifyAdmin,
  idempotencyMiddleware,
  adminUpdateTicketStatus,
);
router.get("/fetch-all", protect, verifyAdmin, fetchActiveTickets);

export default router;