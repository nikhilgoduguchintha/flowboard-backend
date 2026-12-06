import { body } from "express-validator";
import type { IssueType, IssuePriority } from "../types/index.js";

// ─── Allowed Values ───────────────────────────────────────────────────────────

export const ISSUE_TYPES: IssueType[] = ["epic", "story", "task", "bug", "subtask"];

export const ISSUE_PRIORITIES: IssuePriority[] = ["critical", "high", "medium", "low"];

export const ISSUE_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "testing",
  "done",
  "resolved",
  "closed",
] as const;

// Statuses each type can use: every type moves through the board's columns;
// testing, resolved and closed are a bug's own steps.
// Keep in step with flowboard-frontend/src/utils/statusColors.ts.
const BUG_ONLY_STATUSES = ["testing", "resolved", "closed"];

export function isStatusAllowed(type: string, status: string): boolean {
  return type === "bug" || !BUG_ONLY_STATUSES.includes(status);
}

export const BUG_ONLY_MESSAGE = "Testing, Resolved and Closed are for bugs only";

// ─── Field Rules ──────────────────────────────────────────────────────────────
// Nullable fields accept `null` to clear them. An empty string is NOT a way to
// clear a value — it's rejected like any other invalid input.
// `optional({ values: "null" })` skips validation for undefined and null only.

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const title = () =>
  body("title")
    .exists({ values: "null" })
    .withMessage("Title is required")
    .bail()
    .isString()
    .withMessage("Title must be text")
    .bail()
    .trim()
    .isLength({ min: 3, max: 200 })
    .withMessage("Title must be between 3 and 200 characters");

const description = () =>
  body("description")
    .optional({ values: "null" })
    .isString()
    .withMessage("Description must be text, or null to clear it")
    .bail()
    .trim()
    .notEmpty()
    .withMessage("Description can't be empty — send null to clear it")
    .isLength({ max: 10_000 })
    .withMessage("Description must be 10,000 characters or fewer");

const status = () =>
  body("status")
    .isIn(ISSUE_STATUSES)
    .withMessage(`Status must be one of: ${ISSUE_STATUSES.join(", ")}`);

const priority = () =>
  body("priority")
    .isIn(ISSUE_PRIORITIES)
    .withMessage(`Priority must be one of: ${ISSUE_PRIORITIES.join(", ")}`);

const uuidOrNull = (field: string, label: string, clearVerb: string) =>
  body(field)
    .optional({ values: "null" })
    .isUUID()
    .withMessage(`${label} must be a valid ID, or null to ${clearVerb}`);

const storyPoints = () =>
  body("storyPoints")
    .optional({ values: "null" })
    .custom((v) => typeof v === "number")
    .withMessage("Story points must be a number, or null for no estimate")
    .bail()
    .isInt({ min: 0, max: 100 })
    .withMessage("Story points must be a whole number between 0 and 100");

const dueDate = () =>
  body("dueDate")
    .optional({ values: "null" })
    .isString()
    .withMessage("Due date must be a date (YYYY-MM-DD), or null to clear it")
    .bail()
    .matches(DATE_ONLY)
    .withMessage("Due date must be a date (YYYY-MM-DD), or null to clear it")
    .bail()
    .isISO8601({ strict: true })
    .withMessage("Due date is not a real calendar date");

const typeFields = () =>
  body("typeFields")
    .optional()
    .isObject()
    .withMessage("typeFields must be an object");

// ─── Route Rule Sets ──────────────────────────────────────────────────────────

export const createIssueRules = [
  body("type")
    .isIn(ISSUE_TYPES)
    .withMessage(`Type must be one of: ${ISSUE_TYPES.join(", ")}`),
  title(),
  description(),
  status()
    .optional()
    .bail()
    .custom((value: string, { req }) => isStatusAllowed(req.body?.type, value))
    .withMessage(BUG_ONLY_MESSAGE),
  priority().optional(),
  uuidOrNull("assigneeId", "Assignee", "leave it unassigned"),
  uuidOrNull("sprintId", "Sprint", "keep it in the backlog"),
  uuidOrNull("parentId", "Parent issue", "have no parent"),
  storyPoints(),
  dueDate(),
  typeFields(),
];

export const updateIssueRules = [
  title().optional(),
  description(),
  status().optional(),
  priority().optional(),
  uuidOrNull("assigneeId", "Assignee", "unassign"),
  uuidOrNull("sprintId", "Sprint", "move it to the backlog"),
  storyPoints(),
  dueDate(),
  typeFields(),
];

export const updateStatusRules = [status()];
