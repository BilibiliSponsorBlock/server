import express, { Router } from "express";
import path from "path";

/** Resolve from the server root, just like config.json5 and the database paths. */
export function createWebHosting(distDirectory = path.resolve("web", "dist")): Router {
    const router = Router();
    const root = path.resolve(distDirectory);

    // Reserve the API namespace even if a build happens to contain an api directory.
    router.use("/api", (_req, res) => { res.sendStatus(404); });
    router.use(express.static(root, {
        dotfiles: "ignore",
        index: false,
        redirect: false,
        // Revalidate after deployments so HTML never pins an obsolete asset bundle.
        maxAge: 0,
    }));
    router.get(["/", "/rank", "/community"], (_req, res, next) => {
        res.sendFile("index.html", { root, maxAge: 0 }, (error) => {
            if (!error) return;
            // A source-only checkout remains a working API server.
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return next();
            next(error);
        });
    });
    return router;
}
