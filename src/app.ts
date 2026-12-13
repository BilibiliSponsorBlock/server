import { getOverview } from "./routes/getOverview";
import { mirrorRouter } from "./service/mirror/routes";
import { mirrorWriteMiddleware } from "./service/mirror/operations";
import { businessReady } from "./service/mirror/status";
import { getLeaderboard } from "./routes/getLeaderboard";
import { createWebHosting } from "./middleware/webHosting";
import { getCommunityStats } from "./routes/getCommunityStats";
import { setContributionCacheHeaders } from "./utils/cacheHeaders";
import { getContributionStats } from "./routes/getContributionStats";
import express, { RequestHandler, Router } from "express";
import ExpressPromiseRouter from "express-promise-router";
import { Server } from "http";
import { config } from "./config";
import { apiCspMiddleware } from "./middleware/apiCsp";
import { corsMiddleware } from "./middleware/cors";
import { cacheMiddleware } from "./middleware/etag";
import { loggerMiddleware } from "./middleware/logger";
import { rateLimitMiddleware } from "./middleware/requestRateLimit";
import { userCounter } from "./middleware/userCounter";
import { addUserAsTempVIP } from "./routes/addUserAsTempVIP";
import { addUserAsVIP } from "./routes/addUserAsVIP";
import { deleteLockCategoriesEndpoint } from "./routes/deleteLockCategories";
import { addFeature, getFeatureFlag } from "./routes/feature";
import { getIsUserVIP } from "./routes/getIsUserVIP";
import { getLockCategories } from "./routes/getLockCategories";
import { getLockCategoriesByHash } from "./routes/getLockCategoriesByHash";
import { getLockReason } from "./routes/getLockReason";
import { getPortVideo, getPortVideoByHash, updatePortedSegments } from "./routes/getPortVideo";
import { getReady } from "./routes/getReady";
import { getUpdate, postUpdate } from "./routes/update";
import { getOta, warmOtaConfig } from "./routes/getOta";
import { getSavedTimeForUser } from "./routes/getSavedTimeForUser";
import { endpoint as getSearchSegments } from "./routes/getSearchSegments";
import { endpoint as getSegmentInfo } from "./routes/getSegmentInfo";
import { getSkipSegments, getSkipSegmentsByHash } from "./routes/getSkipSegments";
import { getStatus } from "./routes/getStatus";
import { getUserID } from "./routes/getUserID";
import { getWrapped } from "./routes/getWrapped";
import { endpoint as getUserInfo } from "./routes/getUserInfo";
import { getUsername } from "./routes/getUsername";
import { getUserStats } from "./routes/getUserStats";
import { endpoint as getVideoLabels } from "./routes/getVideoLabel";
import { getVideoLabelsByHash } from "./routes/getVideoLabelByHash";
import { getViewsForUser } from "./routes/getViewsForUser";
import { getCapabilities } from "./routes/getCapabilities";
import { postClearCache } from "./routes/postClearCache";
import { postLockCategories } from "./routes/postLockCategories";
import { postPortVideo } from "./routes/postPortVideo";
import { getCidReplacement, postCidReplacement } from "./routes/cidReplacement";
import { requireVIP } from "./middleware/requireVIP";
import { postPurgeAllSegments } from "./routes/postPurgeAllSegments";
import { postSegmentShift } from "./routes/postSegmentShift";
import { postSkipSegments } from "./routes/postSkipSegments";
import { postWarning } from "./routes/postWarning";
import { setUsername } from "./routes/setUsername";
import { shadowBanUser } from "./routes/shadowBanUser";
import { viewedVideoSponsorTime } from "./routes/viewedVideoSponsorTime";
import { voteOnPortVideo } from "./routes/voteOnPortVideo";
import { getUserID as voteGetUserID, voteOnSponsorTime } from "./routes/voteOnSponsorTime";

export function createServer(callback: () => void): Server {
    // Create a service (the app object is just a callback).
    const app = express();

    const router = ExpressPromiseRouter();
    app.use(router);
    app.disable("x-powered-by");
    app.set("etag", false); // disable built in etag

    //setup CORS correctly
    router.use(corsMiddleware);
    router.use(loggerMiddleware);
    // Include parser errors in the update endpoint no-store contract.
    router.use("/api/update", (req, res, next) => {
        res.setHeader("Cache-Control", "no-store");
        delete req.headers["if-none-match"];
        delete req.headers["if-modified-since"];
        next();
    });
    // Cover parser failures and rate limits before successful snapshots set their cache TTL.
    router.use(["/api/overview", "/api/leaderboard"], (req, res, next) => {
        setContributionCacheHeaders(res);
        delete req.headers["if-none-match"];
        delete req.headers["if-modified-since"];
        next();
    });
    router.use("/api/", apiCspMiddleware);
    router.use((req, res, next) => {
        if (config.mode === "mirror" && req.get("X-BSB-Statistics-Proxy") === "1") return res.sendStatus(503);
        if (!businessReady() && !/^\/api\/(mirror|ready|status|capabilities)(\/|$)/i.test(req.path)) {
            res.status(503).json({ error: "Mirror is initializing" });
            return;
        }
        next();
    });
    // router.use(hostHeader);
    router.use((req, res, next) => {
        if (!/^\/api\//i.test(req.path) && req.path !== "/etag") return next();
        cacheMiddleware(req, res, next);
    });
    router.use("/api/mirror", (_req, res, next) => {
        res.setHeader("Cache-Control", "no-store");
        next();
    }, express.json({ limit: config.mirror.requestMaxBytes }), rateLimitMiddleware({
        windowMs: 60000, max: 600, statusCode: 429, message: "Too many mirror requests",
    }, undefined, "rl:mirror:"), mirrorRouter());
    router.use(express.json());
    router.use(mirrorWriteMiddleware);

    if (config.userCounterURL) router.use(userCounter);

    // Setup pretty JSON
    if (config.mode === "development") app.set("json spaces", 2);

    // Set production mode
    app.set("env", config.mode === "mirror" ? "production" : config.mode || "production");

    warmOtaConfig();
    const server = app.listen(config.port, callback);

    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;

    setupRoutes(router, server);
    app.use(createWebHosting());

    return server;
}

/* eslint-disable @typescript-eslint/no-misused-promises */
function setupRoutes(router: Router, server: Server) {
    // Rate limit endpoint lists
    const voteEndpoints: RequestHandler[] = [voteOnSponsorTime];
    const viewEndpoints: RequestHandler[] = [viewedVideoSponsorTime];
    if (config.rateLimit && config.redisRateLimit) {
        if (config.rateLimit.vote) voteEndpoints.unshift(rateLimitMiddleware(config.rateLimit.vote, voteGetUserID));
        if (config.rateLimit.view) viewEndpoints.unshift(rateLimitMiddleware(config.rateLimit.view));
    }

    //add the skip segments functions
    router.get("/api/skipSegments", getSkipSegments);
    router.post("/api/skipSegments", postSkipSegments);

    // add the privacy protecting skip segments functions
    router.get("/api/skipSegments/:prefix", getSkipSegmentsByHash);

    router.post("/api/cidReplacement", requireVIP, rateLimitMiddleware({
        windowMs: 3600000, max: 20, statusCode: 429, message: "Too many CID reports, please retry later",
    }, undefined, "rl:cidReplacement:"), postCidReplacement);
    router.get("/api/cidReplacement", requireVIP, getCidReplacement);

    // get all segments that match a search
    router.get("/api/searchSegments", getSearchSegments);

    //voting endpoint
    router.get("/api/voteOnSponsorTime", ...voteEndpoints);
    router.post("/api/voteOnSponsorTime", ...voteEndpoints);

    //Endpoint when a submission is skipped
    router.get("/api/viewedVideoSponsorTime", ...viewEndpoints);
    router.post("/api/viewedVideoSponsorTime", ...viewEndpoints);

    // username
    router.post("/api/setUsername", setUsername);
    router.get("/api/getUsername", getUsername);
    // get userID from username
    router.get("/api/userID", getUserID);

    // user stats
    router.get("/api/getViewsForUser", getViewsForUser);
    router.get("/api/getSavedTimeForUser", getSavedTimeForUser);
    router.get("/api/contributionStats", (_req, res, next) => { setContributionCacheHeaders(res); next(); }, rateLimitMiddleware({ windowMs: 60000, max: 60, statusCode: 429, passOnStoreError: true, message: "Too many contribution statistics requests" }, undefined, "rl:contributions:"), getContributionStats);
    router.get("/api/communityStats", (_req, res, next) => { setContributionCacheHeaders(res); next(); }, rateLimitMiddleware({ windowMs: 60000, max: 60, statusCode: 429, passOnStoreError: true, message: "Too many community statistics requests" }, undefined, "rl:community:"), getCommunityStats);
    router.get("/api/overview", rateLimitMiddleware({ windowMs: 60000, max: 60, statusCode: 429, passOnStoreError: true, message: "Too many overview requests" }, undefined, "rl:overview:"), getOverview);
    router.get("/api/leaderboard", rateLimitMiddleware({ windowMs: 60000, max: 60, statusCode: 429, passOnStoreError: true, message: "Too many leaderboard requests" }, undefined, "rl:leaderboard:"), getLeaderboard);
    router.get("/api/wrapped", rateLimitMiddleware({ windowMs: 60000, max: 10, statusCode: 429, passOnStoreError: true, message: "Too many wrapped requests" }, undefined, "rl:wrapped:"), getWrapped);
    router.get("/api/userInfo", getUserInfo);
    router.get("/api/userStats", getUserStats);

    // server status
    router.get("/api/status/:value", (req, res) => getStatus(req, res, server));
    router.get("/api/status", (req, res) => getStatus(req, res, server));
    router.get("/api/ready", (req, res) => getReady(req, res, server));
    router.get("/api/ota", getOta);
    router.get("/api/update", getUpdate);
    router.post("/api/update", postUpdate);
    router.get("/api/capabilities", getCapabilities);

    //submit video to lock categories
    router.post("/api/lockCategories", postLockCategories);
    // get lock categories from userID
    router.get("/api/lockCategories", getLockCategories);
    router.get("/api/lockCategories/:prefix", getLockCategoriesByHash);
    router.get("/api/lockReason", getLockReason);
    // delete
    router.delete("/api/lockCategories", deleteLockCategoriesEndpoint);

    //Endpoint used to hide a certain user's data
    router.post("/api/shadowBanUser", shadowBanUser);
    //sent user a warning
    router.post("/api/warnUser", postWarning);

    // VIP
    router.post("/api/addUserAsVIP", addUserAsVIP);
    router.post("/api/addUserAsTempVIP", addUserAsTempVIP);
    router.get("/api/isUserVIP", getIsUserVIP);

    router.post("/api/segmentShift", postSegmentShift);

    //get segment info
    router.get("/api/segmentInfo", getSegmentInfo);

    //clear cache as VIP
    router.post("/api/clearCache", postClearCache);
    router.post("/api/purgeAllSegments", postPurgeAllSegments);

    // feature
    router.post("/api/feature", addFeature);
    router.get("/api/featureFlag/:name", getFeatureFlag);

    // labels
    router.get("/api/videoLabels", getVideoLabels);
    router.get("/api/videoLabels/:prefix", getVideoLabelsByHash);

    // port videos
    router.get("/api/portVideo", getPortVideo);
    router.get("/api/portVideo/:prefix", getPortVideoByHash);
    router.post("/api/portVideo", postPortVideo);
    router.post("/api/votePort", voteOnPortVideo);
    router.post("/api/updatePortedSegments", updatePortedSegments);
}
