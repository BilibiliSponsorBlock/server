import { Request, Response } from "express";
import { config } from "../config";
import { isMirror } from "../service/mirror/status";

export function getCapabilities(_req: Request, res: Response): Response {
    res.setHeader("Cache-Control", "no-store");
    return res.send({
        apiVersion: 1,
        role: isMirror() ? "mirror" : "primary",
        readOnly: config.readOnly,
        writePolicy: config.readOnly ? "disabled" : isMirror() ? "forwarded" : "local",
        dataSource: isMirror() ? "replicated" : "authoritative",
        cidReplacement: {
            reporting: !isMirror() && !config.readOnly && config.cidReplacement.enabled && config.redis.enabled,
            endpoint: "/api/cidReplacement",
            requiresVIP: true,
            singlePartOnly: true,
        },
    });
}
