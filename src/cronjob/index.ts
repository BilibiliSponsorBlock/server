import { config } from "../config";
import { Logger } from "../utils/logger";
import { refreshCidJob } from "./refreshCid";

export function startAllCrons(): void {
    if (config?.crons?.enabled && !config.readOnly) {
        Logger.info("Crons started");

        if (config.mode === "production") {
            refreshCidJob.start();
        }
    } else {
        Logger.info("Crons disabled");
    }
}
