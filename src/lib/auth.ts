import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export function extractBearer(req: Request): string | null {
  const value = req.header("authorization");
  if (!value) {
    return null;
  }

  const [scheme, token] = value.split(" ");
  if (!scheme || !token || scheme.toLowerCase() !== "bearer") {
    return null;
  }

  return token;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) {
    return false;
  }

  return timingSafeEqual(a, b);
}

export function requireBearer(expected: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearer(req);
    if (!token || !safeEqual(token, expected)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    return next();
  };
}

export function maybeRequireBearer(expected: string | null, required: boolean) {
  if (!required) {
    return (_req: Request, _res: Response, next: NextFunction) => next();
  }

  if (!expected) {
    throw new Error("Missing expected bearer token");
  }

  return requireBearer(expected);
}

export function tokenFingerprint(req: Request): string | null {
  const token = extractBearer(req);
  if (!token) {
    return null;
  }

  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}
