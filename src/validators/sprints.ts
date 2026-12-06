import { body } from "express-validator";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// Sprint dates are plain dates (YYYY-MM-DD), like an issue's due date
const sprintDate = (field: string, label: string) =>
  body(field)
    .optional({ values: "falsy" })
    .isString()
    .withMessage(`${label} must be a date (YYYY-MM-DD)`)
    .bail()
    .matches(DATE_ONLY)
    .withMessage(`${label} must be a date (YYYY-MM-DD)`)
    .bail()
    .isISO8601({ strict: true })
    .withMessage(`${label} is not a real calendar date`);

export const createSprintRules = [
  body("name")
    .exists({ values: "falsy" })
    .withMessage("Sprint name is required")
    .bail()
    .isString()
    .withMessage("Sprint name must be text")
    .bail()
    .trim()
    .isLength({ min: 2, max: 50 })
    .withMessage("Sprint name must be between 2 and 50 characters"),

  body("goal")
    .optional({ values: "falsy" })
    .isString()
    .withMessage("Goal must be text")
    .bail()
    .trim()
    .isLength({ max: 200 })
    .withMessage("Goal must be 200 characters or fewer"),

  sprintDate("startDate", "Start date"),

  sprintDate("endDate", "End date")
    .bail()
    .custom((endDate: string, { req }) => {
      const startDate = req.body?.startDate as string | undefined;
      // Plain YYYY-MM-DD strings compare correctly as text
      return !startDate || endDate > startDate;
    })
    .withMessage("End date must be after the start date"),
];
