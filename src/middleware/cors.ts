import { NextFunction, Request, Response } from "express";

export function corsMiddleware(req: Request, res: Response, next: NextFunction): void {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "*");
    res.header("Access-Control-Allow-Headers", "*, Authorization");
    res.header("Access-Control-Expose-Headers", "X-Mirror-Write-Status, X-Mirror-Operation-ID");
    next();
}
