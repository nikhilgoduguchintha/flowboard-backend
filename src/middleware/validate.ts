import type { Request, Response, NextFunction, RequestHandler } from "express";
import { validationResult, type ValidationChain } from "express-validator";

// Runs express-validator chains and, if any fail, responds 400 with:
//   { error: "<first message>", fields: { <field>: "<message>", ... } }
// `fields` uses the request body's field names (e.g. dueDate, assigneeId) so
// the frontend can show each message under the matching form input.

export function validate(chains: ValidationChain[]): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    await Promise.all(chains.map((chain) => chain.run(req)));

    const result = validationResult(req);
    if (result.isEmpty()) {
      next();
      return;
    }

    const fields: Record<string, string> = {};
    for (const err of result.array()) {
      // Keep only the first message per field
      if (err.type === "field" && !(err.path in fields)) {
        fields[err.path] = String(err.msg);
      }
    }

    const messages = Object.values(fields);
    res.status(400).json({
      error: messages[0] ?? "Invalid request",
      fields,
    });
  };
}
