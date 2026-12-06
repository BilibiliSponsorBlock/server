import { Request, Response } from "express";
import { config } from "../config";

export function getCapabilities(_req: Request, res: Response): Response {
    res.setHeader("Cache-Control", "no-store");
    return res.send({
        apiVersion: 1,
        role: "primary",
        readOnly: config.readOnly,
        writePolicy: config.readOnly ? "disabled" : "local",
        dataSource: "authoritative",
        cidReplacement: {
            reporting: !config.readOnly && config.cidReplacement.enabled && config.redis.enabled,
            endpoint: "/api/cidReplacement",
            requiresVIP: true,
            singlePartOnly: true,
        },
        contentLabels: {
            enabled: config.contentLabels.enabled,
            categoriesEndpoint: "/api/contentLabels/categories",
            labelEndpoint: "/api/contentLabels",
            feedEndpoint: "/api/contentLabels/list",
            voteEndpoint: "/api/contentLabels/vote",
        },
    });
}
