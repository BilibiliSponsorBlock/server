import { config } from "../config";
import { Logger } from "../utils/logger";
import { dumpDatabaseJob } from "./dumpDatabase";
import { refreshCidJob } from "./refreshCid";

export function startAllCrons(): void {
    if (config?.crons?.enabled && !config.readOnly) {
        Logger.info("Crons started");

        if (config.mode === "production") {
            dumpDatabaseJob.start();
            refreshCidJob.start();
        }
    } else {
        Logger.info("Crons disabled");
    }
}
